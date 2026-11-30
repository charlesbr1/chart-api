/**
 * Render the user-annotations overlay via the virtualized drawing scene (chart-render/drawings).
 *
 * Same public API as before — bind(main, drawHooks), render(svgId, state, opts) — and visually/parse-faithful
 * output (scene-types.js mirrors the legacy markup; coords serialize as "12" vs the old "12.0" but parse
 * identically), so this is a drop-in. The win: cost scales with what's
 * VISIBLE, not with how many lines exist (cull + keyed reconcile + pooled nodes), instead of rebuilding
 * every node every frame.
 *
 * Arcade contract preserved with ZERO arcade change: the scene always full-renders (pan group stays at
 * translate(0), coords baked at the live transform), so `line.user-line` x1/y1 are absolute screen
 * coords — exactly what arcade/helpers.js reads. The arcade:overlay-rendered dispatch is kept so the
 * arcade line cache invalidates. Cosmetics (color/blink/glow/dash) and fire state are read LIVE off the
 * shared reducer line objects (line-settings/fire-effect mutate them in place), reflected on re-render.
 *
 * bind(main, drawHooks) — registers `main` (chartCoords, barToX, priceToY, makePriceToY, formatPrice,
 * FIB_AUX_LEVELS) per-svgId for the drawHooks keys (fallback = last bind); unbind(svgId) releases it.
 * makePriceToY(c) returns a prepared price→y closure built once per render, byte-identical to priceToY.
 * opts.extraClass MUST include a leading space when non-empty (e.g. ' submitted').
 */
import { createDrawingScene } from '../chart-render/drawings/scene.ts';
import { setFibLevels, lineFamilyDraw, lineArrowPoints, boxGeomPart } from '../chart-render/drawings/types.ts';
import type { Drawing, DrawCtx, RegistryEntry } from '../chart-render/drawings/types.ts';
import { ANNOTATION_REGISTRY } from './scene-types.ts';
import { LADDER_FRACS, LINE_PRESET, RANGE3_MODE } from './state.ts';   // #112 + line family + #49 range3: the draft preview reads the SAME shared defaults the reducer commits (no drift)
import type { ChartCoords } from '../chart-render/chart-coords.ts';   // the CANONICAL per-call coordinate snapshot — render.ts's Main, events.ts's Main, and chart/main-adapter.ts all speak this one type (events.ts's comment points back here)

// ── coordinate-adapter surface this renderer reads off `main` (the per-svgId chart coordinate provider —
// editor.js's editorMain / training's TrainingMain / chart/main-adapter.ts, each typed `any` at its
// producer). render.ts dereferences ONLY a few of these closures + FIB_AUX_LEVELS; modelled as the contract
// it consumes, not the producers' opaque `any`. The coordinate snapshot threaded through every closure is the
// shared ChartCoords (render reads only svg/padX/padR/padT/chartH/slot off it, but it passes the WHOLE `c`
// straight from chartCoords() into barToX/priceToY/makePriceToY/pixelToData, so the closures take the full
// canonical type — interface-segregating `c` here would break the contravariant param against events.ts/main-adapter). ──
/** one fib retracement level (ratio/label + the per-level CSS class + author profit-target flag) */
interface FibLevelDef { ratio: number; label: string; cls: string; key?: boolean }
interface Main {
  chartCoords(svgId: string): ChartCoords | null;
  barToX(c: ChartCoords, bar: number): number;
  priceToY(c: ChartCoords, price: number): number;
  makePriceToY(c: ChartCoords): (price: number) => number;
  pixelToData?: (c: ChartCoords, x: number, y: number) => { bar: number; price: number };
  formatPrice(v: number): string;
  FIB_AUX_LEVELS: FibLevelDef[];
}
/** the registration table bind() walks — svgId keys this main owns (values are the per-svgId hook bag, unread here) */
type DrawHooks = Record<string, unknown>;

// ── public render inputs (the reducer state + caller opts) the exported render() takes ──────────────
/** opts.extraClass MUST carry its own leading space when non-empty (e.g. ' submitted'). */
interface RenderOpts { extraClass?: string; pfGrid?: PfDraftGrid | null }
/** DP-3 P5: the ACTIVE P&F lattice the draft preview derives through (the grid-locked tools' WYSIWYG). */
interface PfDraftGrid { stamp: { edgeOf: (k: number) => number; levelOf: (p: number) => number }; len: number }
/** the slice of the reducer's AnnotationsState render() reads (committed lines + the transient draft + the
 *  hover/select/drag/tool fields buildView consumes). lines/draft are the subsystem's open-bag shapes. */
interface RenderState extends ViewState {
  lines: ReadonlyArray<Record<string, unknown>>;
  draft: Draft | null;
}

// ── transient draft / preview shape (the in-progress drawing following the cursor) renderDraft reads ──
/** an in-progress anchor in data space (+ the snap flag for the amber/sky halo). */
interface DraftPoint { bar: number; price: number; snapped?: boolean }
/** the reducer's draft bag during a placement gesture: a partial kind:'…' drawing. Fields are per-kind
 *  (2-anchor families carry p1/p2/preview; the pen/poly families stream points[]); all optional. */
interface Draft {
  kind: string;
  p1?: DraftPoint | null;
  p2?: DraftPoint | null;
  preview?: DraftPoint | null;
  points?: DraftPoint[];
  style?: string;
}
/** the line-family placement flags (the LINE_PRESET ray/xline/arrow bags, each a partial set). */
interface LineFlags { extendLeft?: boolean; extendRight?: boolean; arrowStart?: boolean; arrowEnd?: boolean }

let _main: Main | null = null;  // fallback (last bind) — read only when no per-svgId entry exists
const _mainsById: Record<string, Main> = {};   // svgId -> main adapter (registered from bind's drawHooks keys)
const _mainFor = (svgId: string): Main | null => (svgId != null && _mainsById[svgId]) || _main;

function overlayIdFor(svgId: string): string {
  // Every game chart is a createChart INSTANCE (svgId 'g-<game>', not a 'chart-' id) → 'overlay-g-<game>'; the
  // public chart.html instance is 'overlay-wosc-1'. The legacy renderChart `overlay-<id>-draw` suffix is gone (no
  // renderChart game chart remains, P3 complete).
  return `overlay-${svgId.replace('chart-', '')}`;
}

// Invalidate the arcade line cache (it caches trends/hlines until this fires). NOT chart-rendered —
// that would make arcades re-anchor their whole level (see arcade/manager.ts + git history).
function notifyArcade(svgId: string): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('arcade:overlay-rendered', { detail: { svgId } }));
  }
}

/** the per-overlay halo gradient ids (minted per chart target in ensurePane, referenced by url(#…)) */
interface Halo { sky: string; amber: string; ruby: string }
/** one overlay's live render state: the scene + its DOM group refs + the last lines-array ref (setData-on-change). */
interface Pane {
  overlay: SVGSVGElement;
  panG: SVGGElement;
  draftG: SVGGElement;
  scene: ReturnType<typeof createDrawingScene>;
  lastLines: ReadonlyArray<Record<string, unknown>> | null;
  halo: Halo;
}
// Per-overlay scene + group refs + last lines-array ref (to setData only on geometry change).
const _panes = new Map<string, Pane>();   // svgId -> { overlay, panG, draftG, scene, lastLines }

const SVGNS = 'http://www.w3.org/2000/svg';
const DEFS_HTML = (sky: string, amb: string, ruby: string): string => `<defs>
  <radialGradient id="${sky}" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="rgba(76,201,240,0.55)"/><stop offset="45%" stop-color="rgba(76,201,240,0.18)"/><stop offset="100%" stop-color="rgba(76,201,240,0)"/></radialGradient>
  <radialGradient id="${amb}" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="rgba(245,200,80,0.6)"/><stop offset="45%" stop-color="rgba(245,200,80,0.20)"/><stop offset="100%" stop-color="rgba(245,200,80,0)"/></radialGradient>
  <radialGradient id="${ruby}" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="rgba(220,60,90,0.6)"/><stop offset="45%" stop-color="rgba(220,60,90,0.20)"/><stop offset="100%" stop-color="rgba(220,60,90,0)"/></radialGradient>
</defs>`;

export function bind(main: Main, drawHooks: DrawHooks): void {
  _main = main;
  // Register the per-svgId main for every svgId this main owns (the drawHooks keys), so two
  // drawing-enabled charts render through their OWN coordinates. Single-instance: every read
  // resolves to the one main (≡ the fallback) → byte-identical.
  for (const svgId in (drawHooks || {})) _mainsById[svgId] = main;
  // The scene's fib geometry (extent/hit-test) keys off these ratios — sync to the app's set.
  if (main && Array.isArray(main.FIB_AUX_LEVELS)) setFibLevels(main.FIB_AUX_LEVELS);
}

// Register ONE svgId's render main WITHOUT touching the last-bind fallback (_main) or the global fib levels —
// the render-side pair of events.registerDrawContext: a coexisting drawing instance (e.g. a game's createChart
// on training.html) binds its OWN svgId's coordinates so its overlay renders correctly, while every other
// (page-primary) chart keeps rendering through the bind() fallback untouched. Paired with unbind(svgId).
export function bindOne(svgId: string, main: Main): void {
  if (svgId == null || !main) return;
  _mainsById[svgId] = main;
}

// Release a chart's per-svgId render state on destroy (paired with bind/ensurePane) — else a never-reused
// svgId (public createChart mints monotonic 'wosc-N' ids) would retain the destroyed chart's adapter AND
// its pane (scene + pooled DOM). events.js detachChart() calls this.
export function unbind(svgId: string): void {
  if (svgId == null) return;
  delete _mainsById[svgId];
  const p = _panes.get(svgId);
  if (p) { if (p.scene) p.scene.destroy(); _panes.delete(svgId); }
}

// (Re)create the defs + ua-content/ua-draft groups + scene inside the overlay. clearChartDom() may wipe
// the overlay between games, so we rebuild whenever our content group is no longer attached to it.
function ensurePane(svgId: string, overlay: SVGSVGElement, target: string): Pane {
  let p = _panes.get(svgId);
  if (p && p.overlay === overlay && overlay.contains(p.panG)) return p;
  if (p && p.scene) p.scene.destroy();   // overlay was wiped (clearChartDom) — release the old scene explicitly
  const sky = `halo-sky-${target}`, amb = `halo-amber-${target}`, ruby = `halo-ruby-${target}`;
  overlay.innerHTML = DEFS_HTML(sky, amb, ruby);
  const panG = document.createElementNS(SVGNS, 'g'); panG.setAttribute('class', 'ua-content');
  const draftG = document.createElementNS(SVGNS, 'g'); draftG.setAttribute('class', 'ua-draft');
  overlay.appendChild(panG); overlay.appendChild(draftG);
  // One render group (pan === fixed): the bridge always full-renders (translate 0), so the pan/fixed
  // split is unnecessary here, and a single group + the reorder pass preserve the legacy z-order
  // (paint = line index) rather than painting hlines/fib above trendlines. indexKind:'linear' keeps the
  // cull order ascending-by-id (so z-order == creation order at ANY count); annotation counts are small,
  // so linear's O(n) cull is negligible and not worth HSIG's non-ascending order.
  const scene = createDrawingScene({
    // ANNOTATION_REGISTRY is the app's RegistryEntry table (each kind implements the engine contract); it's
    // imported from scene-types.ts, whose own type-authoring is a separate F1 target, so its inferred export
    // type is still looser than Record<string,RegistryEntry> — assert it to the contract the scene drives.
    panGroup: panG, fixedGroup: panG, registry: ANNOTATION_REGISTRY as unknown as Record<string, RegistryEntry>, typeOf: (d: Drawing) => d.kind,
    indexKind: 'linear', createEl: (tag) => document.createElementNS(SVGNS, tag),
    // Zoom-out LOD so thousands of drawings stay high-FPS: sub-~3px drawings fade out (smoothstep [3,6]px),
    // and hlines within ~8px in screen-y collapse to one + a "+N" badge. Size-cull is inert at normal zoom
    // (everything > 6px); the hline merge only triggers on near-coincident lines, and is arcade-safe either
    // way — a faded line keeps its class+coords (still a wall), a dropped one is ≤3% opacity / sub-pixel from
    // its survivor, and a survivor's coords are never moved. `{}` = enable with the engine defaults
    // (drop 3 / fade 6 / merge cell 12×8 px) — single source of truth in lod.js, no duplicated thresholds.
    lod: {},
  });
  p = { overlay, panG, draftG, scene, lastLines: null, halo: { sky, amber: amb, ruby } };
  _panes.set(svgId, p);
  return p;
}

// The state surface buildView reads. The synthetic no-state path (render below) passes `{ tool: null }`, so
// every field except `tool` is optional — each read tolerates undefined (hoverIdx>=0 / selIdx==null /
// dragging&&… / hoverPart) exactly as it does on the real reducer state.
interface ViewState {
  tool: string | null;
  hoverIdx?: number;
  selIdx?: number | null;
  dragging?: { idx?: number } | null;
  hoverPart?: string | null;
}
// The render `view` buildView produces: the cull window + the baked projections + the app render inputs
// (halo/fibLevels/erase/extraClass/hoverPart) the scene threads onto ctx.view and renderDraft reads. A
// superset of the engine's DrawView (Record<string,any> & priceHi/priceLo/protect), so it satisfies
// scene.render(view: DrawView) structurally.
interface BuiltView {
  viewStart: number; viewEnd: number; renderStart: number; renderEnd: number;
  tf: { tx: number; sx: number };
  priceLo: number; priceHi: number;
  barToX: (bar: number) => number; priceToY: (price: number) => number;
  xR: number; padX: number; padT: number; chartH: number; slot: number; fmt: (v: number) => string;
  hoverId: number;
  protect: (id: number) => boolean;
  eraseMode: boolean; extraClass: string; hoverPart: string | null | undefined;
  halo: Halo; fibLevels: FibLevelDef[];
  pfGrid: PfDraftGrid | null;   // DP-3 P5 — null off the pf type
}

function buildView(c: ChartCoords, state: ViewState, opts: RenderOpts | undefined, halo: Halo, vbH: number, _main: Main): BuiltView {   // _main = the per-svgId main resolved by render()
  const ds = c.svg.dataset;
  const vs = parseInt(ds.viewStart as string, 10), ve = parseInt(ds.viewEnd as string, 10);
  const rsRaw = parseInt(ds.renderStart as string, 10), reRaw = parseInt(ds.renderEnd as string, 10);
  const hasWindow = Number.isFinite(vs) && Number.isFinite(ve);
  // ±1-bar pad: pixelToData returns FRACTIONAL bars, so a tip in [viewStart−0.5, viewStart) is on-screen
  // yet floor()s below viewStart — pad so it isn't culled a sub-candle early. No dataset window (legacy
  // charts) → full range (render all, no cull). Bridge always full-renders → the pad costs ~0.
  const renderStart = Number.isFinite(rsRaw) ? rsRaw : (hasWindow ? vs - 1 : -2147483648);
  const renderEnd = Number.isFinite(reRaw) ? reRaw : (hasWindow ? ve + 1 : 2147483647);
  // Price band = the FULL overlay height (not just the candle plot area), so a line is culled only when
  // truly off-screen — matching the legacy renderer, which drew at any y. Fallback: no price cull.
  let priceLo = -Infinity, priceHi = Infinity;
  if (typeof _main.pixelToData === 'function' && vbH > 0) {   // vbH===0 (hidden chart) would collapse the band → cull everything; leave it ±Infinity
    const top = _main.pixelToData(c, c.padX, 0), bot = _main.pixelToData(c, c.padX, vbH);
    if (top && bot && Number.isFinite(top.price) && Number.isFinite(bot.price)) { priceHi = Math.max(top.price, bot.price); priceLo = Math.min(top.price, bot.price); }
  }
  // Project price→y through a prepared scale closure built ONCE per render (mode resolved at build time,
  // no per-point bridge indirection) — the hot path at thousands of drawings. Byte-identical to the
  // per-call _main.priceToY (makePriceToY≡priceToY), so render/hit-test/draft stay pixel-unchanged.
  const py = _main.makePriceToY(c);
  return {
    viewStart: hasWindow ? vs : renderStart, viewEnd: hasWindow ? ve : renderEnd, renderStart, renderEnd,
    tf: { tx: 0, sx: 1 },                                   // always-render bakes coords via barToX; group stays at translate(0)
    priceLo, priceHi,
    barToX: (bar) => _main.barToX(c, bar), priceToY: py,
    xR: c.svg.clientWidth - c.padR, padX: c.padX, padT: c.padT, chartH: c.chartH, slot: c.slot, fmt: _main.formatPrice,   // slot = bit-stable px/bar for the LOD merge cell (pan-invariant) ; padT/chartH = pane top/height, for the position/ladder readout-box clamp+flip
    // engine id === reducer line index (setData assigns id=i). The PERSISTENT selection (selIdx) falls back to
    // the same hover-id when nothing is actively hovered, so a selected drawing keeps its highlight (the SELECTED
    // visual reuses the hover class) until you hover another or deselect — visual-only, never affects interaction.
    hoverId: (state.hoverIdx as number) >= 0 ? (state.hoverIdx as number) : (state.selIdx == null ? -1 : state.selIdx),
    protect: (id) => !!(state.dragging && state.dragging.idx === id),   // never LOD-cull the drawing being dragged (hover can clear mid-drag)
    eraseMode: state.tool === 'erase', extraClass: (opts && opts.extraClass) || '', hoverPart: state.hoverPart,
    pfGrid: (opts && opts.pfGrid) || null,
    halo, fibLevels: _main.FIB_AUX_LEVELS,
  };
}

export function render(svgId: string, state: RenderState | null, opts?: RenderOpts): void {
  const _main = _mainFor(svgId);   // per-svgId main; falls back to the last bind for a single-instance page
  if (!_main) return;
  // INVARIANT: overlayIdFor(svgId) resolves to the chart's <svg> annotation overlay (drawings-host mints it),
  // so the element is an SVGSVGElement; getElementById's HTMLElement|null can't know the tag — assert the SVG ref.
  const overlay = document.getElementById(overlayIdFor(svgId)) as SVGSVGElement | null;
  const c = _main.chartCoords(svgId);
  if (!overlay || !c) return;
  const vb = c.svg.viewBox && c.svg.viewBox.baseVal;
  const vbW = vb && vb.width ? vb.width : c.svg.clientWidth;
  const vbH = vb && vb.height ? vb.height : c.svg.clientHeight;
  overlay.setAttribute('viewBox', `0 0 ${vbW} ${vbH}`);
  overlay.setAttribute('preserveAspectRatio', 'none');
  const target = svgId.replace('chart-', '');
  const p = ensurePane(svgId, overlay, target);

  if (!state) { p.scene.setData([]); p.lastLines = null; p.scene.render(buildView(c, { tool: null }, opts, p.halo, vbH, _main)); p.draftG.innerHTML = ''; notifyArcade(svgId); return; }

  const view = buildView(c, state, opts, p.halo, vbH, _main);
  // setData only when the lines ARRAY ref changes (add/remove/drag — reducer slices). Cosmetic/fire
  // mutate the shared line objects in place (same ref) and are picked up by the re-render below.
  // state.lines is the subsystem's open-bag drawing array (Record<string,unknown>[]); the engine sees the same
  // runtime objects as its typed `Drawing` — bridge the readonly/open-bag seam to scene.setData's Drawing[].
  if (state.lines !== p.lastLines) { p.scene.setData(state.lines as Drawing[]); p.lastLines = state.lines; }
  p.scene.render(view);   // hover (view.hoverId) applied inside render — no separate setHover pass
  renderDraft(p.draftG, state, view);
  notifyArcade(svgId);
}

// Re-index ONE line's spatial extent after an IN-PLACE edit that changed its geometry (TextSettings
// mutates a label's text/fontPx/anchorPitch/align in place — all of which move text.barExtent — without
// slicing the lines array, so render()'s ref-equality setData would not pick it up). moveDrawing recomputes
// the extent from the live object and updates the cull index; it self-guards on identity (no-op if the
// line isn't the one the scene holds), so a stale/cleared pane is safe. O(1), fired only on user edits.
export function reindex(svgId: string, line: Drawing): void {
  const p = _panes.get(svgId);
  if (p && p.scene && line) p.scene.moveDrawing(line);
}

// Channel width (price offset) the cursor implies during a 3-click placement — mirrors the reducer's
// channelWidthAt (kept inline: render.js is DOM-glue, not in the typed module graph).
function channelDraftWidth(p1: DraftPoint, p2: DraftPoint, pt: DraftPoint): number {
  const span = p2.bar - p1.bar;
  const baseAt = span !== 0 ? p1.price + (p2.price - p1.price) * (pt.bar - p1.bar) / span : p1.price;
  return pt.price - baseAt;
}

// Transient draft/preview (the in-progress line following the cursor) — 0-2 elements, screen-space,
// class 'preview'/'hline-preview' so arcade skips it. Rebuilt each call (trivial).
function renderDraft(draftG: SVGGElement, state: RenderState, view: BuiltView): void {
  const d = state.draft;
  if (!d) { if (draftG.firstChild) draftG.innerHTML = ''; return; }
  const f1 = (v: number): string => v.toFixed(1);
  let html = '';
  if (d.p1) {
    const x1 = view.barToX(d.p1.bar), y1 = view.priceToY(d.p1.price);
    const g1 = d.p1.snapped ? view.halo.amber : view.halo.sky;
    const a1cls = d.p1.snapped ? 'user-anchor snapped' : 'user-anchor';
    html += `<circle class="user-anchor-halo" cx="${f1(x1)}" cy="${f1(y1)}" r="16" fill="url(#${g1})"/>`;
    html += `<circle class="${a1cls}" cx="${f1(x1)}" cy="${f1(y1)}" r="5"/>`;
    // channel phase B: the committed base line stays drawn between the 2nd click and the next move (when
    // preview is null) so it never blinks; the far edge + fill are added under `d.preview` below.
    if (d.kind === 'channel' && d.p2) {
      const bx2 = view.barToX(d.p2.bar), by2 = view.priceToY(d.p2.price);
      html += `<line class="channel-edge preview" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(bx2)}" y2="${f1(by2)}"/>`;
    }
    if (d.preview) {
      const x2 = view.barToX(d.preview.bar), y2 = view.priceToY(d.preview.price);
      if (d.kind === 'pfcounth' || d.kind === 'pftrend45') {
        // DP-3 P5 — WYSIWYG on the GRID: these two tools commit through the lattice (the horizontal count
        // snaps its level and discards the 2nd click's price; the 45° keeps only sign(Δlevel) and |Δcol| —
        // one box per column). A free-slope rubber band would aim the user along a line the commit cannot
        // honour, so the preview runs the COMMIT's own math (stampPfCount / stampPfTrend) through the live
        // lattice. Grid-less (unreachable — the arm gate needs the pf type) → the honest fallback shape.
        const g = view.pfGrid;
        const cA = Math.round(d.p1.bar), cB = Math.round(d.preview.bar);
        if (d.kind === 'pfcounth') {
          const y = g ? view.priceToY(g.stamp.edgeOf(Math.round(g.stamp.levelOf(d.p1.price)))) : y1;
          const xa = view.barToX(Math.min(cA, cB)), xb = view.barToX(Math.max(cA, cB));
          html += `<line class="user-line preview" x1="${f1(xa)}" y1="${f1(y)}" x2="${f1(xb)}" y2="${f1(y)}"/>`;
        } else {
          const span = Math.max(1, Math.abs(cB - cA));
          if (g) {
            const lvl0 = Math.round(g.stamp.levelOf(d.p1.price));
            const dLvl = g.stamp.levelOf(d.preview.price) - lvl0;
            const dir = (Number.isFinite(dLvl) ? dLvl : cB - cA) >= 0 ? 1 : -1;
            const ax = view.barToX(cA), ay = view.priceToY(g.stamp.edgeOf(lvl0));
            const bx = view.barToX(cA + span), by = view.priceToY(g.stamp.edgeOf(lvl0 + dir * span));
            html += `<line class="user-line pf-trend45 preview" x1="${f1(ax)}" y1="${f1(ay)}" x2="${f1(bx)}" y2="${f1(by)}"/>`;
          } else {
            html += `<line class="user-line pf-trend45 preview" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
          }
        }
      } else if (d.kind === 'fib') {
        const a1p = d.p1.price, a2p = d.preview.price, xL = Math.min(x1, x2);
        for (const lvl of view.fibLevels) { const y = view.priceToY(a2p + lvl.ratio * (a1p - a2p)); html += `<line class="fib-line ${lvl.cls} no-glow" style="opacity:0.55" x1="${f1(xL)}" y1="${f1(y)}" x2="${f1(view.xR)}" y2="${f1(y)}"/>`; }
        html += `<line class="fib-anchor-line" style="opacity:0.55" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
      } else if (d.kind === 'rect' || d.kind === 'ellipse') {
        // box family preview: rect or inscribed ellipse, via the SAME boxGeomPart the committed render uses
        const bg = boxGeomPart({ p1: d.p1, p2: d.preview, shape: d.kind === 'ellipse' ? 'ellipse' : undefined }, view as unknown as DrawCtx);   // boxGeomPart reads only ctx.barToX/priceToY; the render `view` carries both but isn't a full DrawCtx (no selectedId)
        const a = bg.attrs;
        html += bg.tag === 'ellipse'
          ? `<ellipse class="user-rect preview" cx="${a.cx}" cy="${a.cy}" rx="${a.rx}" ry="${a.ry}"/>`
          : `<rect class="user-rect preview" x="${a.x}" y="${a.y}" width="${a.width}" height="${a.height}"/>`;
      } else if (d.kind === 'measure') {
        // live ruler while dragging: zone + arrow + a minimal Δ% · bars readout at the cursor (the full
        // readout — duration, volume — appears on commit once the host stamps _stats)
        const up = d.preview.price >= d.p1.price;
        const dir = up ? ' up' : ' dn';
        const rx = Math.min(x1, x2), ry = Math.min(y1, y2), rw = Math.abs(x2 - x1), rh = Math.abs(y2 - y1);
        const pct = d.p1.price !== 0 ? ((d.preview.price - d.p1.price) / Math.abs(d.p1.price)) * 100 : 0;
        const bars = Math.abs(Math.round(d.preview.bar) - Math.round(d.p1.bar));
        const label = (pct >= 0 ? '+' : '−') + Math.abs(pct).toFixed(1).replace('.', ',') + ' % · ' + bars + ' b';
        html += `<rect class="user-measure-zone preview${dir}" x="${f1(rx)}" y="${f1(ry)}" width="${f1(rw)}" height="${f1(rh)}"/>`;
        html += `<line class="user-measure-arrow${dir}" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
        html += `<text class="user-measure-text" x="${f1(x2 + 10)}" y="${f1(y2 - 8)}">${label}</text>`;
      } else if (RANGE3_MODE[d.kind as keyof typeof RANGE3_MODE]) {
        // range3 (#49) forming: the band + the mode's edges/arrow + a minimal Δ readout at the cursor (the
        // full card — real duration — appears on commit once the host stamps _stats). mode = RANGE3_MODE[preset].
        const mode = RANGE3_MODE[d.kind as keyof typeof RANGE3_MODE];
        const up = d.preview.price >= d.p1.price, dir = up ? ' up' : ' dn';
        const xLo = Math.min(x1, x2), xHi = Math.max(x1, x2), yLo = Math.min(y1, y2), yHi = Math.max(y1, y2);
        const xm = (xLo + xHi) / 2, ym = (yLo + yHi) / 2;
        html += `<rect class="range3-fill preview${dir}" x="${f1(xLo)}" y="${f1(yLo)}" width="${f1(xHi - xLo)}" height="${f1(yHi - yLo)}"/>`;
        if (mode === 'price' || mode === 'both') {
          html += `<line class="range3-edge preview${dir}" x1="${f1(xLo)}" y1="${f1(yLo)}" x2="${f1(xHi)}" y2="${f1(yLo)}"/>`;
          html += `<line class="range3-edge preview${dir}" x1="${f1(xLo)}" y1="${f1(yHi)}" x2="${f1(xHi)}" y2="${f1(yHi)}"/>`;
          html += `<line class="range3-arrow${dir}" x1="${f1(xm)}" y1="${f1(yLo)}" x2="${f1(xm)}" y2="${f1(yHi)}"/>`;
        }
        if (mode === 'date' || mode === 'both') {
          html += `<line class="range3-edge preview${dir}" x1="${f1(xLo)}" y1="${f1(yLo)}" x2="${f1(xLo)}" y2="${f1(yHi)}"/>`;
          html += `<line class="range3-edge preview${dir}" x1="${f1(xHi)}" y1="${f1(yLo)}" x2="${f1(xHi)}" y2="${f1(yHi)}"/>`;
          html += `<line class="range3-arrow${dir}" x1="${f1(xLo)}" y1="${f1(ym)}" x2="${f1(xHi)}" y2="${f1(ym)}"/>`;
        }
        const pct = d.p1.price !== 0 ? ((d.preview.price - d.p1.price) / Math.abs(d.p1.price)) * 100 : 0;
        const bars = Math.abs(Math.round(d.preview.bar) - Math.round(d.p1.bar));
        const pctS = (pct >= 0 ? '+' : '−') + Math.abs(pct).toFixed(1).replace('.', ',') + ' %';
        const label = mode === 'price' ? pctS : (mode === 'date' ? bars + ' b' : pctS + ' · ' + bars + ' b');
        html += `<text class="range3-text" x="${f1(xHi + 10)}" y="${f1(ym - 4)}">${label}</text>`;
      } else if (d.kind === 'loupe') {
        // the span being selected: a full-height tinted band over whole parent bars (y overshoots are
        // clipped by the overlay viewBox — the committed render then fits the band to the child range)
        const bx1 = view.barToX(Math.round(Math.min(d.p1.bar, d.preview.bar)) - 0.5);
        const bx2 = view.barToX(Math.round(Math.max(d.p1.bar, d.preview.bar)) + 0.5);
        html += `<rect class="user-loupe-band preview" x="${f1(bx1)}" y="0" width="${f1(bx2 - bx1)}" height="99999"/>`;
      } else if (d.kind === 'channel') {
        if (d.p2) {
          // phase B: base line already drawn above (unconditional); add the parallel far edge + fill at the
          // width the cursor implies.
          const bx2 = view.barToX(d.p2.bar), by2 = view.priceToY(d.p2.price);
          const w = channelDraftWidth(d.p1, d.p2, d.preview);
          const fy1 = view.priceToY(d.p1.price + w), fy2 = view.priceToY(d.p2.price + w);
          html += `<polygon class="channel-fill preview" points="${f1(x1)},${f1(y1)} ${f1(bx2)},${f1(by2)} ${f1(bx2)},${f1(fy2)} ${f1(x1)},${f1(fy1)}"/>`;
          html += `<line class="channel-edge preview" x1="${f1(x1)}" y1="${f1(fy1)}" x2="${f1(bx2)}" y2="${f1(fy2)}"/>`;
        } else {
          html += `<line class="channel-edge preview" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;   // phase A: base line rubber-band
        }
      } else if (d.kind === 'poslong' || d.kind === 'posshort') {
        // position forming: a faint preview of the committed 3-level setup — entry + target (at cursor) + the
        // auto-mirrored stop (the reducer's 1:1 initial = 2·entry − target). Parity with the ladder preview.
        const sY = view.priceToY(2 * d.p1.price - d.preview.price);
        html += `<line class="user-pos-entry preview" style="opacity:0.6" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y1)}"/>`;
        html += `<line class="user-pos-tgt preview" style="opacity:0.6" x1="${f1(x1)}" y1="${f1(y2)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
        html += `<line class="user-pos-stop preview" style="opacity:0.6" x1="${f1(x1)}" y1="${f1(sY)}" x2="${f1(x2)}" y2="${f1(sY)}"/>`;
      } else if (d.kind === 'ladderlong' || d.kind === 'laddershort') {
        // ladder forming: the entry→cursor guide + faint horizontal rungs at the default fractions, so the
        // « échelle » reads as it's drawn (committed rungs land on these exact lines — shared LADDER_FRACS).
        const xL = Math.min(x1, x2), xR2 = Math.max(x1, x2);
        for (const fr of LADDER_FRACS) { const ry = view.priceToY(d.p1.price + (d.preview.price - d.p1.price) * fr); html += `<line class="user-lad-tp preview" x1="${f1(xL)}" y1="${f1(ry)}" x2="${f1(xR2)}" y2="${f1(ry)}"/>`; }
        html += `<line class="user-line preview" style="opacity:0.4" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
      } else if (d.kind === 'qfib') {
        // qfib (#95) forming: just the impulse guide (origin → cursor). The empirical retracement levels exist
        // only after commit (the host stamps _qfib at drag-settle), so the draft shows the 2-click impulse drawn.
        html += `<line class="qfib-impulse preview" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
      } else if (d.kind === 'nullodds') {
        // Cote nulle (#94) forming: a faint preview of the 3-level setup — entry + target (at cursor) + the auto-
        // mirrored stop (2·entry − target). The Race card exists only after commit (the host stamps _nullodds).
        const sY = view.priceToY(2 * d.p1.price - d.preview.price);
        html += `<line class="nullodds-entry preview" style="opacity:0.6" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y1)}"/>`;
        html += `<line class="nullodds-tgt preview" style="opacity:0.6" x1="${f1(x1)}" y1="${f1(y2)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
        html += `<line class="nullodds-stop preview" style="opacity:0.6" x1="${f1(x1)}" y1="${f1(sY)}" x2="${f1(x2)}" y2="${f1(sY)}"/>`;
      } else if (d.kind === 'volcone') {
        // Cône de volatilité (#97) forming: the anchor guide (base price, anchor → cursor x) + a faint reference
        // level at the cursor price. The empirical cone exists only after commit (the host stamps _volcone).
        html += `<line class="volcone-axis preview" style="opacity:0.6" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y1)}"/>`;
        html += `<line class="volcone-ref preview" x1="${f1(x1)}" y1="${f1(y2)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
      } else if (d.kind === 'levelaudit') {
        // Mémoire de niveau (#92) forming: the full-width band between the first edge (p1.price) and the cursor —
        // the zone IS the ±tolerance, drawn edge-to-edge so it reads as « all of history, this price band » (the
        // census + touch markers exist only after commit, when the host stamps _levelaudit).
        const yt = Math.min(y1, y2), yb = Math.max(y1, y2);
        html += `<rect class="levelaudit-fill preview" x="${f1(view.padX)}" y="${f1(yt)}" width="${f1(view.xR - view.padX)}" height="${f1(yb - yt)}"/>`;
        html += `<line class="levelaudit-edge preview" x1="${f1(view.padX)}" y1="${f1(yt)}" x2="${f1(view.xR)}" y2="${f1(yt)}"/>`;
        html += `<line class="levelaudit-edge preview" x1="${f1(view.padX)}" y1="${f1(yb)}" x2="${f1(view.xR)}" y2="${f1(yb)}"/>`;
      } else if (d.kind === 'callout') {
        // callout forming: a leader from the target (p1, first click) to the cursor (where the bubble will land);
        // the bubble box + text appear only on commit (the engine render sizes the box to the typed text).
        html += `<line class="callout-leader preview" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
      } else if (d.kind === 'ray' || d.kind === 'xline' || d.kind === 'arrow') {
        // line family preview: show the ray/extended-line/arrow extended + arrowhead as it will commit
        // (lineFamilyDraw is the same geometry the committed render uses; LINE_PRESET is the SAME shared map
        // the reducer commits from — no hand-copied flag list to drift).
        const flags: LineFlags = LINE_PRESET[d.kind as keyof typeof LINE_PRESET] || {};
        const g = lineFamilyDraw(view, Object.assign({ p1: d.p1, p2: d.preview }, flags));
        html += `<line class="user-line preview" x1="${f1(g.x1)}" y1="${f1(g.y1)}" x2="${f1(g.x2)}" y2="${f1(g.y2)}"/>`;
        if (flags.arrowEnd) html += `<polygon class="user-line-arrow preview" points="${lineArrowPoints(g.ax2, g.ay2, g.ax2 - g.ax1, g.ay2 - g.ay1)}"/>`;
      } else {
        html += `<line class="user-line preview" x1="${f1(x1)}" y1="${f1(y1)}" x2="${f1(x2)}" y2="${f1(y2)}"/>`;
      }
    }
  } else if (d.kind === 'pen' && Array.isArray(d.points) && d.points.length) {
    // The in-progress stroke: a plain polyline path of the streamed points (already min-step-filtered at
    // capture). Rebuilt per appended batch — only while the pointer is down, so the O(n) string is fine.
    let path = '';
    for (let i = 0; i < d.points.length; i++) {
      path += (i === 0 ? 'M' : 'L') + f1(view.barToX(d.points[i].bar)) + ' ' + f1(view.priceToY(d.points[i].price));
    }
    html += `<path class="user-pen${d.style === 'highlighter' ? ' user-pen--hl' : ''} preview" d="${path}" fill="none"/>`;
  } else if ((d.kind === 'polyline' || d.kind === 'triangle') && Array.isArray(d.points) && d.points.length) {
    // The in-progress poly: the placed vertices + a rubber-band edge to the cursor (d.preview). Vertex dots
    // show where each click landed; a click near the FIRST dot closes the polygon (events).
    let path = '';
    for (let i = 0; i < d.points.length; i++) path += (i === 0 ? 'M' : 'L') + f1(view.barToX(d.points[i].bar)) + ' ' + f1(view.priceToY(d.points[i].price));
    if (d.preview) path += 'L' + f1(view.barToX(d.preview.bar)) + ' ' + f1(view.priceToY(d.preview.price));
    html += `<path class="user-poly preview" d="${path}" fill="none"/>`;
    for (const p of d.points) html += `<circle class="user-anchor" cx="${f1(view.barToX(p.bar))}" cy="${f1(view.priceToY(p.price))}" r="4"/>`;
  } else if (d.kind === 'hline' && d.preview) {
    const y = view.priceToY(d.preview.price);
    html += `<line class="user-line hline-preview" x1="${f1(view.padX)}" y1="${f1(y)}" x2="${f1(view.xR)}" y2="${f1(y)}"/>`;
  }
  draftG.innerHTML = html;
}
