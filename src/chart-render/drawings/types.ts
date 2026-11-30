/**
 * Drawing-type registry. Each type is a small module implementing a uniform contract so the scene
 * (cull + reconcile + hit-test) is entirely type-agnostic — new tools drop in here with zero changes
 * to the engine. This is the seam that lets the toolset grow toward TradingView's (pen, channel, text,
 * and "and so on") without touching cull.js / scene.js / reconcile.js.
 *
 * Contract per type:
 *   barExtent(d)   → { b0, b1 }            inclusive bar span (for the spatial index)
 *   priceExtent(d) → { p0, p1 }            price span actually drawn (incl. fib extensions, pen bbox…)
 *   infinite?      : true                  horizontally unbounded (hline) → index culls by price only
 *   render(d, ctx) → part[]                see reconcile.js; parts go to 'pan' (bar-anchored, rides the
 *                                          pan fast-path) or 'fixed' (gutter/screen-anchored) groups
 *   hitTest(d, px, py, ctx) → key|null     topmost-wins precise test for hover/select/drag
 *
 * ctx (per render/hit-test): { barToX, priceToY, xR, padX, slot, hoverId, selectedId, fmt }
 *   slot = px/bar (bit-stable; pan-invariant) — for lodCell's pan-invariant x = bar*slot in the merge cell.
 * coordinates are computed at the render-time transform; the pan group translates from there.
 */
import { mergeAlphaFor, LOD_DROP_EPS } from './lod.ts';   // fib level-tiering reuses the LOD smoothstep + drop floor (lod.js is a leaf → no cycle)
import { loupe } from './loupe.ts';                       // the Loupe / X-Ray type lives in its own module (large render; loupe.js is a leaf → no cycle)
import { posladder, fmtQty, clampBoxY } from './posladder.ts';   // #112 ladder (leaf → no cycle); fmtQty (sub-1 sizing) + clampBoxY (shared readout-box top-clamp/flip) reused by position
import { measureRankGeom } from './measure-rank.ts';   // #96 rank: the geom fingerprint render validates against the stamp (single source → can't drift)
import { N_MIN as VC_N_MIN, NEFF_MIN as VC_NEFF_MIN, horizonOf as volconeHorizonOf } from './volcone.ts';   // #97: floor the reach line by the SAME thresholds the leaf uses + the SAME clamped horizon for the pre-stamp guide (volcone imports only stats-core → no cycle, unlike qfib→structure)
import { N_MIN as TR_N_MIN, NEFF_MIN as TR_NEFF_MIN, horizonOf as timerulerHorizonOf } from './timeruler.ts';   // #98 timeruler: same floors + clamped pre-stamp horizon (timeruler imports only stats-core/stats-cache → no cycle)
import { PF_COUNT_ENGINE } from './pfcounts.ts';   // DP-3 P5: the P&F count/45° engine entries (imports only types-of-this-file type-only + the pf stamp type → no cycle)
import { quantile } from '../../core/stats-core.ts';   // #95 qfib render reads its empirical levels off the stamped sorted+qs (pure; NOT qfib.js, which would pull structure.js → a module cycle)

/**
 * One reconcile.js render part (an SVG element spec). `attrs` is heterogeneous per tag (line x1/y1/x2/y2,
 * circle cx/cy/r, rect x/y/width/height, text x/y/…), so it's a loose record the reconciler sets generically.
 */
export interface Part {
  key: string;          // stable key within the drawing (diff identity)
  tag: string;          // SVG tag (line/circle/rect/text/path/polygon)
  group: string;        // render space — 'pan' (bar-anchored) or 'fixed' (gutter/screen)
  cls?: string;         // CSS class
  attrs: Attrs;         // element attributes
  text?: string;        // text content (for <text>)
  titleText?: string;   // optional native <title> hover tooltip child (reconcile.js gates on it)
}

/**
 * A loose SVG-attribute bag. Heterogeneous per tag (line x1/y1/x2/y2, circle cx/cy/r, rect x/y/width/height,
 * text x/y/font-size, path d, polygon points) and mutated generically (style/opacity/fill added after the
 * literal is built), so an open record is the honest shape — the reconciler sets it onto the element verbatim.
 */
export type Attrs = Record<string, any>;

/**
 * A drawing object. Opaque to the engine, heterogeneous per kind (line family carry p1/p2; rect/channel add
 * width/shape; pen/poly carry points[]; the empirical tools carry app-stamped `_qfib`/`_nullodds`/`_volcone`/
 * `_timeruler`/`_levelaudit`/`_stats`/`_rank` payloads). The open index reflects that genuinely-dynamic shape
 * (the per-kind methods read whichever fields their kind defines). `id`/`type` are the two engine-known fields.
 */
export type Drawing = { id?: number, type?: string } & Record<string, any>;

/** A 2-anchor point in data space (bar index + price). Most kinds pin p1/p2 to these. */
export type Anchor = { bar: number, price: number };

/**
 * The view escape-hatch on the render ctx (`scene.js` sets `_ctx.view = view`): app-specific fields the engine
 * never reads itself but a kind may (band corners for the full-height vline, the drag-protect predicate for the
 * fib level-tiering). Opaque/loose by design.
 */
export type DrawView = Record<string, any> & { priceHi?: number, priceLo?: number, protect?: (id: number) => boolean };

/**
 * Per render / hit-test context handed to every registry method. Mirrors the stable `_ctx` scene.js reuses:
 * the two projections (barToX/priceToY), the plot edges (padX/xR), the bit-stable px/bar (slot, for pan-invariant
 * lodCell x = bar*slot), the hover/select ids, the price formatter, and the `view` escape-hatch.
 */
export interface DrawCtx {
  barToX: (bar: number) => number;     // bar index → x px (render-time transform)
  priceToY: (price: number) => number; // price → y px (log-axis aware)
  xR: number;        // right plot edge (px)
  padX: number;      // left plot padding (px)
  padT?: number;     // top plot padding (px)
  chartH?: number;   // plot height (px)
  slot: number;      // bit-stable px/bar (pan-invariant; for lodCell x = bar*slot)
  hoverId: number;     // id of the hovered drawing (-1 = none)
  selectedId: number;  // id of the selected drawing (-1 = none)
  fmt: (v: number) => string;  // price formatter
  view?: DrawView;   // app escape-hatch (band corners, drag-protect predicate)
}

/**
 * A drawing-kind registry entry: the uniform contract the scene drives (cull + reconcile + hit-test) plus the
 * optional LOD hooks (size-cull / collision-merge). Typing the whole entry object once flows the param types
 * (Drawing/DrawCtx/…) into every method body. All methods are optional so a kind opts into only what it needs.
 */
export interface RegistryEntry {
  infinite?: boolean;  // horizontally unbounded (hline) / cull-exempt floating card
  barExtent?: (d: Drawing) => { b0: number, b1: number };  // inclusive bar span (spatial index)
  priceExtent?: (d: Drawing) => { p0: number, p1: number };  // price span actually drawn
  screenSize?: (d: Drawing, ctx: DrawCtx) => number;  // on-screen size px for the size-cull LOD
  lodCell?: (d: Drawing, ctx: DrawCtx, out: LodCell) => LodCell;  // pan-invariant collision cell (merge LOD)
  lodPriority?: (d: Drawing) => number;  // merge ordering (lower = kept; default id)
  lodBadge?: (d: Drawing, ctx: DrawCtx, n: number) => Part;  // the "+N" keeper badge part
  render: (d: Drawing, ctx: DrawCtx) => Part[];  // the SVG part specs
  hitTest: (d: Drawing, px: number, py: number, ctx: DrawCtx) => (string | null);  // topmost-wins hit key
}

/**
 * A pan-invariant collision cell filled by a kind's `lodCell(d,ctx,out)` (mirrors lod.js's LodCell): center
 * (x,y) px plus optional half-extents (mx,my).
 */
export type LodCell = { x: number, y: number, mx?: number, my?: number };

const f1 = (v: number): number => (Math.round(v * 10) / 10);   // 1-decimal, cheap, tidy DOM
/** Distance from point (px,py) to segment (x1,y1)-(x2,y2). */
function distToSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const C = x2 - x1, D = y2 - y1, len = C * C + D * D;
  let t = len > 0 ? ((px - x1) * C + (py - y1) * D) / len : -1; t = t < 0 ? 0 : t > 1 ? 1 : t;
  const dx = px - (x1 + t * C), dy = py - (y1 + t * D); return Math.hypot(dx, dy);
}
const stateCls = (d: Drawing, ctx: DrawCtx, base: string): string => base + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : ''));
// A floating readout CARD (measure/position/qfib/nullodds/volcone) is clamped to stay readable inside the pane, but
// those kinds are `infinite:true` (cull-exempt — so their full-width levels/rays never wrongly vanish). Without this
// guard the clamp PINS the card to the visible edge after the drawing's bars have panned fully off-screen (the levels
// scroll away but the card stays « collé sur le côté »). Show the card only while the drawing's x-extent OVERLAPS the
// pane; the clamp then keeps it readable near an edge, and it scrolls off naturally once the drawing leaves the view.
const cardOnScreen = (x1: number, x2: number, ctx: DrawCtx): boolean => Math.max(x1, x2) >= ctx.padX && Math.min(x1, x2) <= ctx.xR;

// Fire data-attrs consumed by arcade lemmings (arcade/helpers.js readFireAttrs). Emitted only while
// burning; the reconciler removes them when burning stops (stale-attr drop). Mirrors user-annotations/render.js.
export function addFire(attrs: Attrs, d: Drawing): Attrs {
  if (!d.burning) return attrs;
  attrs['data-burning'] = '1';
  attrs['data-fire-intensity'] = d.fireIntensity != null ? d.fireIntensity : 0.5;
  if (d.fireColor && d.fireColor.length === 3) attrs['data-fire-color'] = d.fireColor[0] + ',' + d.fireColor[1] + ',' + d.fireColor[2];
  if (d._fireState) attrs['data-fire-state'] = d._fireState;
  if (d._fireT0) attrs['data-fire-t0'] = d._fireT0;
  return attrs;
}

// Fib levels are config (ratios + labels). Set once; priceExtent/render read them.
/** one fib ratio band (key = author profit-target flag) */
export type FibLevel = { ratio: number, label: string, key?: boolean };
let FIB_LEVELS: FibLevel[] = [{ ratio: 0, label: '0' }, { ratio: 0.382, label: '0.382' }, { ratio: 0.5, label: '0.5' },
  { ratio: 0.618, label: '0.618' }, { ratio: 1, label: '1' }, { ratio: 1.618, label: '1.618' }];
export function setFibLevels(lv: FibLevel[]): void { if (Array.isArray(lv) && lv.length) FIB_LEVELS = lv; }

// ── line family (trendline / ray / extended line / arrow are ONE kind with params) ─────────────────
// trendline is the FUSED line kind. extendLeft/extendRight push the drawn segment FAR px PAST the pane
// edge(s) along the line direction so a ray/extended-line always spans the view (the overlay viewBox clips
// the overshoot) — the part therefore stays group 'pan' (bar-anchored → translate-safe) with no per-frame
// 'fixed' reflow. arrowStart/arrowEnd add a screen-space arrowhead AT the p1/p2 anchor pointing away from
// the other anchor. The class STAYS 'user-line' so the arcade wall-readers (getTrendlines/getHorizontalLines)
// keep reading it as a wall. Presets pose the defaults: trendline {} · ray {extendRight} · xline
// {extendLeft,extendRight} · arrow {arrowEnd} — all kind:'trendline', so the codec/drag/grader are unchanged.
const LINE_FAR = 100000;            // overshoot well past any realistic pane; the overlay clips it
const LINE_RIGHT_INF = 0x7fffffff;  // max Int32 (fits the SoA) — an extended line is never bar-culled on the extended side
const lineExtended = (d: Drawing): boolean => !!(d.extendLeft || d.extendRight);
// Drawn screen endpoints {x1,y1,x2,y2} (extended per the flags) + the raw anchor pixels {ax1,ay1,ax2,ay2}
// (arrowheads + hover handles ride the anchors). RAW px (render f1's them; hitTest uses them directly). The
// p1→p2 dir is oriented by SCREEN x so extendLeft/extendRight map to the geometric left/right end regardless
// of anchor order. A non-extended line returns the anchors verbatim → byte-identical to the pre-fusion render.
export function lineFamilyDraw(ctx: { barToX: (bar: number) => number, priceToY: (price: number) => number }, d: Drawing): { ax1: number, ay1: number, ax2: number, ay2: number, x1: number, y1: number, x2: number, y2: number } {
  const ax1 = ctx.barToX(d.p1.bar), ay1 = ctx.priceToY(d.p1.price);
  const ax2 = ctx.barToX(d.p2.bar), ay2 = ctx.priceToY(d.p2.price);
  let x1 = ax1, y1 = ay1, x2 = ax2, y2 = ay2;
  if (lineExtended(d)) {
    // orient the unit vector RIGHTWARD (+x) so extendLeft/extendRight always map to the geometric left/right
    // END regardless of which anchor was clicked first (a line drawn right-to-left has p2 on the left).
    const len = Math.hypot(ax2 - ax1, ay2 - ay1) || 1;
    let ux = (ax2 - ax1) / len, uy = (ay2 - ay1) / len;
    if (ux < 0) { ux = -ux; uy = -uy; }
    const p1Left = ax1 <= ax2;   // which ANCHOR is the screen-left end → it carries the left extension
    if (d.extendLeft) { if (p1Left) { x1 = ax1 - ux * LINE_FAR; y1 = ay1 - uy * LINE_FAR; } else { x2 = ax2 - ux * LINE_FAR; y2 = ay2 - uy * LINE_FAR; } }
    if (d.extendRight) { if (p1Left) { x2 = ax2 + ux * LINE_FAR; y2 = ay2 + uy * LINE_FAR; } else { x1 = ax1 + ux * LINE_FAR; y1 = ay1 + uy * LINE_FAR; } }
  }
  return { ax1, ay1, ax2, ay2, x1, y1, x2, y2 };
}
// Arrowhead polygon points at (tipX,tipY) opening along (dirX,dirY) — pure SCREEN-space decoration (never a
// measured angle). Shared by the engine + app registries (single source for the two renders).
export function lineArrowPoints(tipX: number, tipY: number, dirX: number, dirY: number, size: number = 9): string {
  const a = Math.atan2(dirY, dirX), s = size;
  return `${f1(tipX)},${f1(tipY)} ${f1(tipX - s * Math.cos(a - 0.45))},${f1(tipY - s * Math.sin(a - 0.45))} ${f1(tipX - s * Math.cos(a + 0.45))},${f1(tipY - s * Math.sin(a + 0.45))}`;
}
const trendline: RegistryEntry = {
  // extendLeft floors b0 at 0, NOT a negative sentinel: the chart never displays bars < 0, so [0, maxAnchor]
  // gives the identical cull result as (-inf, maxAnchor] for every real view (viewStart >= 0) AND keeps b >= 0,
  // which the HSIG index requires (its bit-shift cell math is undefined for negative bars — cull.js contract).
  // extendRight uses the RIGHT_INF sentinel exactly like fib (a known-safe b >= 0 span).
  barExtent: (d) => ({
    b0: d.extendLeft ? 0 : Math.min(d.p1.bar, d.p2.bar),
    b1: d.extendRight ? LINE_RIGHT_INF : Math.max(d.p1.bar, d.p2.bar),
  }),
  // an extended line crosses the whole chart → never price-culled (the measure/position finite sentinel);
  // a plain trendline keeps its tight price span → byte-identical cull.
  priceExtent: (d) => lineExtended(d)
    ? { p0: -1e15, p1: 1e15 }
    : { p0: Math.min(d.p1.price, d.p2.price), p1: Math.max(d.p1.price, d.p2.price) },
  // LOD size = on-screen anchor-segment length (both endpoints projected → log-axis correct). Sub-px →
  // fade/drop. An EXTENDED line spans the pane → never length-culled (Infinity, hline parity).
  screenSize: (d, ctx) => lineExtended(d) ? Infinity
    : Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(d.p2.price) - ctx.priceToY(d.p1.price)),
  render(d, ctx) {
    const g = lineFamilyDraw(ctx, d);
    const attrs: Attrs = { x1: f1(g.x1), y1: f1(g.y1), x2: f1(g.x2), y2: f1(g.y2) };
    if (d.color) attrs.style = `stroke:${d.color}`;
    addFire(attrs, d);
    const parts: Part[] = [{ key: 'line', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'user-line'), attrs }];
    if (d.arrowStart || d.arrowEnd) {
      const aStyle = d.color ? `fill:${d.color}` : null;
      if (d.arrowStart) { const ap = ({ points: lineArrowPoints(g.ax1, g.ay1, g.ax1 - g.ax2, g.ay1 - g.ay2) } as Attrs); if (aStyle) ap.style = aStyle; parts.push({ key: 'arS', tag: 'polygon', group: 'pan', cls: 'user-line-arrow', attrs: ap }); }
      if (d.arrowEnd) { const ap = ({ points: lineArrowPoints(g.ax2, g.ay2, g.ax2 - g.ax1, g.ay2 - g.ay1) } as Attrs); if (aStyle) ap.style = aStyle; parts.push({ key: 'arE', tag: 'polygon', group: 'pan', cls: 'user-line-arrow', attrs: ap }); }
    }
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) {
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(g.ax1), cy: f1(g.ay1), r: 5 } });
      parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(g.ax2), cy: f1(g.ay2), r: 5 } });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const g = lineFamilyDraw(ctx, d);
    if (Math.hypot(px - g.ax1, py - g.ay1) <= 9) return 'p1';
    if (Math.hypot(px - g.ax2, py - g.ay2) <= 9) return 'p2';
    return distToSeg(px, py, g.x1, g.y1, g.x2, g.y2) <= 6 ? 'line' : null;
  },
};

// ── hline (horizontally infinite) ───────────────────────────────────────────────────────────────
const hline: RegistryEntry = {
  infinite: true,
  barExtent: () => ({ b0: 0, b1: 0 }),
  priceExtent: (d) => ({ p0: d.price, p1: d.price }),
  screenSize: () => Infinity,   // full-width: never length-culled — its LOD is the y-spacing merge below
  // y-stacking merge: all hlines share cell.x=0 → they collide in 1-D y at priceToY(price). Keeper = lowest
  // id (default lodPriority); suppressed neighbours fade toward it. The "+N" badge sits at the right gutter.
  // Fills the caller-provided `out` cell (zero per-frame alloc); returns it.
  lodCell: (d, ctx, out) => { out.x = 0; out.y = ctx.priceToY(d.price); return out; },
  lodBadge: (d, ctx, n) => ({ key: 'lodN', tag: 'text', group: 'fixed', cls: 'lod-badge',
    attrs: { x: f1(ctx.xR - 12), y: f1(ctx.priceToY(d.price) - 4), 'text-anchor': 'end' }, text: '+' + n }),
  render(d, ctx) {
    const y = priceToYf(ctx, d.price);
    const attrs: Attrs = { x1: f1(ctx.padX), y1: y, x2: f1(ctx.xR), y2: y };
    if (d.color) attrs.style = `stroke:${d.color}`;
    addFire(attrs, d);
    return [{ key: 'line', tag: 'line', group: 'fixed', cls: stateCls(d, ctx, 'user-line'), attrs }];
  },
  hitTest(d, px, py, ctx) { return Math.abs(py - ctx.priceToY(d.price)) <= 5 ? 'line' : null; },
};

// ── vertical / time line (#7) ──────────────────────────────────────────────────────────────────
// A full-height marker at ONE bar (the dual of hline). Bar-anchored → group 'pan' (rides the
// horizontal pan); price-immune cull via a FINITE sentinel priceExtent (NOT infinite:true — that is
// the HORIZONTAL-infinite hline flavour). Spans the full overlay height through the band corners
// (view.priceHi/priceLo → y≈0..vbH), guarded finite so a hidden/headless chart (±Infinity band)
// omits the part instead of emitting a NaN line. Distinct `user-vline` class keeps the arcade
// wall-readers (getTrendlines/getHorizontalLines, which read `user-line`) from mis-claiming it.
const vline: RegistryEntry = {
  barExtent: (d) => ({ b0: d.bar, b1: d.bar }),
  priceExtent: () => ({ p0: -1e15, p1: 1e15 }),   // finite sentinel → bar-culled, never price-culled
  screenSize: () => Infinity,                       // full-height: never length-culled (bar-cull only)
  render(d, ctx) {
    const v = ctx.view;
    // priceHi/priceLo are OPTIONAL on the view escape-hatch — an absent corner is the same "no usable band"
    // condition as a ±Infinity one: coalesce to NaN so the finite-guard below omits the part (no NaN line).
    const T = v ? ctx.priceToY(v.priceHi ?? NaN) : NaN, B = v ? ctx.priceToY(v.priceLo ?? NaN) : NaN;
    if (!Number.isFinite(T) || !Number.isFinite(B)) return [];   // ±Infinity band (hidden chart) → no NaN line
    const x = barToXf(ctx, d.bar);
    const attrs: Attrs = { x1: x, y1: f1(T), x2: x, y2: f1(B) };
    if (d.color) attrs.style = `stroke:${d.color}`;
    const parts: Part[] = [{ key: 'line', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'user-vline'), attrs }];
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) {
      parts.push({ key: 'a', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x, cy: f1((T + B) / 2), r: 5 } });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) { return Math.abs(px - ctx.barToX(d.bar)) <= 5 ? 'line' : null; },
};

// ── fib (level rays + labels in fixed gutter group) ──────────────────────────────────────────────
// price of a level given its ratio (no allocation — used by extent/render/hit-test alike).
const fibPriceAt = (d: Drawing, ratio: number): number => d.p2.price + ratio * (d.p1.price - d.p2.price);
const RIGHT_INF = 0x7fffffff;   // max Int32 (fits the SoA) — fib rays extend rightward to the gutter

// ── fib intra-level LOD tiering (substep 4c) ──────────────────────────────────────────────────────
// As a fib's projected height shrinks (medium zoom-out), its levels crowd. Tier its OWN levels by
// importance, fading the price LABEL before the RAY, so it degrades gracefully and stays readable.
const FIB_RAY_PITCH = 2.5;    // px — a 1px ray reads fine bunched, fades only near-coincident
const FIB_LABEL_PITCH = 13;   // px — ~one fib-label line (font 10/11px × line-height) + breathing room
// LOWER = more important = processed first = shields the rest = kept longest. The author `key` flag
// (FIB_AUX_LEVELS marks the 1.618/2.0 profit-target extensions) wins; then swing anchors (0/1); then
// interior retracements; then plain extensions. Engine FIB_LEVELS carry no .key → that branch is inert
// → pure ratio bands (anchors > interiors > extensions), so the engine is byte-identical to the brief order.
function fibImportance(lv: FibLevel): number {
  if (lv.key) return 0;
  const r = lv.ratio;
  if (r === 0 || r === 1) return 1;
  if (r > 0 && r < 1) return 2;
  return 3;
}
// reused module scratch — zero per-render alloc; single-threaded, each fib fully consumes _fibRes into its
// parts before the next fib calls in (same discipline as lod.js's _v* scratch). NOT async/Worker-safe.
/** per-level tier-alpha scratch */
export type FibRes = { price: number[], y: number[], ray: number[], label: number[], n: number };
const _fibPrice = ([] as number[]), _fibY = ([] as number[]), _fibRay = ([] as number[]), _fibLabel = ([] as number[]), _fibOrd = ([] as number[]);
const _fibRes: FibRes = { price: _fibPrice, y: _fibY, ray: _fibRay, label: _fibLabel, n: 0 };
let _fibCmpLevels: FibLevel[] | null = null;
const _fibCmp = (a: number, b: number): number => {
  // INVARIANT: _fibCmp is invoked ONLY by the synchronous _fibOrd.sort(_fibCmp) below, which runs immediately
  // after _fibCmpLevels = levels (a non-null FibLevel[]). The scratch is single-threaded (not async/Worker), so
  // it is never null here; narrowing is impossible through the module-scope `let`, hence a justified cast.
  const lv = (_fibCmpLevels as FibLevel[]);
  const d = fibImportance(lv[a]) - fibImportance(lv[b]); return d !== 0 ? d : a - b;
};
// Per-level tier alphas → reused scratch {price[],y[],ray[],label[],n}. PINNED (hover/select/burning) or
// <2 levels → every alpha 1 (byte-identical to pre-4c). Else importance-ordered single-nearest GEOMETRIC
// y-shielding: each level fades by mergeAlphaFor(minGap/pitch), minGap = y-distance to its NEAREST
// MORE-IMPORTANT (already-processed) level. Two pitches → the label fades ~one line out while the ray
// lingers; label ≤ ray always (same gap, smaller ray pitch). NOT multiplied by the whole-fib size alpha —
// the scene's applyOpacity composes that in. POP-FREE: minGap = B(zoom)·(zoom-invariant price gap) and
// mergeAlphaFor is C1 + MONOTONE → each alpha is monotone in zoom (no throb), one EPS crossing (no remount).
export function fibLevelAlphas(d: Drawing, levels: FibLevel[], ctx: DrawCtx): FibRes {
  const n = levels.length, p1 = d.p1.price, p2 = d.p2.price;
  _fibRes.n = n;
  for (let i = 0; i < n; i++) {
    const price = p2 + levels[i].ratio * (p1 - p2);
    _fibPrice[i] = price; _fibY[i] = ctx.priceToY(price);
    _fibRay[i] = 1; _fibLabel[i] = 1;             // full default — also the value KEPT for NaN-y / pinned levels (no stale scratch)
  }
  // PINNED mirrors the scene's never-drop predicate (hover/select/fire + the caller drag predicate
  // view.protect) so a whole-fib-protected drawing is also FULL at the level layer — no half-state where
  // the size-cull is suppressed but levels still tier. view.protect is the bridge's drag hook (absent in
  // the plain engine ctx → guarded).
  // a drawing reaching render always carries its engine id (the scene keys drawings BY id), so the protect
  // drag-predicate (id: number) gets the present id — cast the optional `id?` field to its render-time invariant.
  const v = ctx.view, pinned = ctx.hoverId === d.id || ctx.selectedId === d.id || !!d.burning || !!(v && typeof v.protect === 'function' && v.protect((d.id as number)));
  if (pinned || n < 2) return _fibRes;
  for (let i = 0; i < n; i++) _fibOrd[i] = i;
  _fibOrd.length = n;
  _fibCmpLevels = levels; _fibOrd.sort(_fibCmp);  // ascending importance, tie → config index (stable, zoom-invariant keeper)
  for (let k = 1; k < n; k++) {                   // _fibOrd[0] = most important → never shielded → stays 1
    const i = _fibOrd[k], yi = _fibY[i];
    if (yi !== yi) continue;                      // NaN y (≤0 price, log axis) → stays full
    let minGap = Infinity;
    for (let m = 0; m < k; m++) { const yj = _fibY[_fibOrd[m]]; if (yj !== yj) continue; const g = Math.abs(yi - yj); if (g < minGap) minGap = g; }
    _fibRay[i] = mergeAlphaFor(minGap / FIB_RAY_PITCH);
    _fibLabel[i] = mergeAlphaFor(minGap / FIB_LABEL_PITCH);
  }
  return _fibRes;
}
// Bake a per-level tier alpha onto a part's attrs (shared by both fib renders). Returns false → OMIT the
// part (≤ drop floor → DOM shed). Mirrors applyOpacity's 0.01 rounding; sets NO attr at full (byte-identical).
export function fibBakeOpacity(attrs: Attrs, o: number): boolean {
  if (o <= LOD_DROP_EPS) return false;
  const r = Math.round(o * 100) / 100;
  if (r < 1) attrs.opacity = r;
  return true;
}
const fib: RegistryEntry = {
  // RIGHT-EXTENDING: rays run from the left anchor to the gutter, so the fib is visible whenever its
  // LEFT anchor is at-or-left-of the viewport's right edge — not only while an anchor is on-screen.
  // (A tight {min,max} bar extent would cull the fib the moment you pan past its anchors → vanish.)
  barExtent: (d) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: RIGHT_INF }),
  priceExtent(d) { let lo = Infinity, hi = -Infinity; for (let i = 0; i < FIB_LEVELS.length; i++) { const p = fibPriceAt(d, FIB_LEVELS[i].ratio); if (p < lo) lo = p; if (p > hi) hi = p; } return { p0: lo, p1: hi }; },
  // LOD size = the whole fib's on-screen HEIGHT (projected min↔max level y; log-axis correct). The whole
  // structure fades/drops when too short; per-level tiering (drop interior levels first) is substep 4.
  // NaN level projections (corrupt ≤0 price in log) are skipped by the strict <,> so a partial corruption
  // still measures the finite levels.
  screenSize(d, ctx) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < FIB_LEVELS.length; i++) { const y = ctx.priceToY(fibPriceAt(d, FIB_LEVELS[i].ratio)); if (y < lo) lo = y; if (y > hi) hi = y; }
    return hi > lo ? hi - lo : Infinity;   // no finite span (all-NaN / degenerate single-y fib) → keep, don't drop
  },
  // Per-level tiering (fibLevelAlphas): fade the LABEL before the RAY as levels crowd; bake the per-level
  // tier alpha as a part opacity (scene applyOpacity composes the whole-fib size alpha). Not crowded/pinned
  // → all alphas 1 → fibBakeOpacity sets no attr and pushes every part → byte-identical to the pre-4c render.
  render(d, ctx) {
    const xL = f1(Math.min(ctx.barToX(d.p1.bar), ctx.barToX(d.p2.bar))), xR = f1(ctx.xR);
    const res = fibLevelAlphas(d, FIB_LEVELS, ctx);
    const parts = [];
    for (let i = 0; i < res.n; i++) {
      const y = f1(res.y[i]);
      const rayAttrs = { x1: xL, y1: y, x2: xR, y2: y };
      if (fibBakeOpacity(rayAttrs, res.ray[i])) parts.push({ key: 'l' + i, tag: 'line', group: 'fixed', cls: 'fib-line', attrs: rayAttrs });
      const labAttrs = { x: f1(ctx.xR - 6), y: f1(y - 3), 'text-anchor': 'end' };
      if (fibBakeOpacity(labAttrs, res.label[i])) parts.push({ key: 't' + i, tag: 'text', group: 'fixed', cls: 'fib-label', attrs: labAttrs, text: FIB_LEVELS[i].label + ' · ' + ctx.fmt(res.price[i]) });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) { for (let i = 0; i < FIB_LEVELS.length; i++) if (Math.abs(py - ctx.priceToY(fibPriceAt(d, FIB_LEVELS[i].ratio))) <= 5) return 'line'; return null; },
};

// ── qfib / «Échelle de retracement empirique» (#95, the anti-fib) ─────────────────────────────────
// Same 2-anchor gesture as fib (p1 = impulse origin, p2 = impulse extreme), but the levels are EMPIRICAL
// quantiles of where comparable historical pullbacks ACTUALLY ended — host-stamped on d._qfib by makeDataHost
// (computeQfib, S-STATS). UNIFORM stroke weights (no golden level — the anti-numerology thesis). Reads the
// stamped result off d._qfib; the levels are read from sorted+qs (no engine import of qfib.js → no module cycle),
// the geom validated against LIVE anchors so a mid-drag never prints a stale population. The population CARD
// lives here (engine parts, pure) — the per-drawing analog of measure's readout cartouche, NOT a fixed HUD.
const QFIB_RIGHT = 0x7fffffff;   // rays extend right to the gutter (= fib's RIGHT_INF; local const keeps the section self-contained)
// price(frac) places the level in LOG space so the drawn line's depth EQUALS its stated % — UNLIKE fib's linear
// fibPriceAt. retraceFrac is itself a LOG fraction (retraceLogExtent/impulseLogExtent, qfib.js), so a frac=0.5 ray
// must sit at the price whose log-distance from the extreme is half the impulse's: price = anchor·(p1/p2)^frac.
// Linear interpolation (anchor+frac·extent) would draw a >30 % impulse's « P50 · 50 % » line at the wrong depth
// (a 2× move's 50 % line really lands at 41.5 % log-depth — the line contradicting its own label). This is scale-
// invariant (DESIGN inv. 9) and matches the harvester's log math. anchor=p2 (extreme, frac 0), anchor+extent=p1
// (origin, frac 1) — both up + down impulses share the one formula; anchor/p1 are render-guarded > 0 by computeQfibPoint.
/** stamped qfib frame {anchor,extent} */
const qfibPriceAt = (frame: any, frac: number): number => frame.anchor * Math.pow((frame.anchor + frame.extent) / frame.anchor, frac);
// The geom fingerprint render compares against the stamp — mirrors qfib.js qfibGeom() VERBATIM (inlined to avoid
// importing qfib.js, whose graph reaches structure.js → lifecycle.js → a user-annotations↔chart-render cycle).
const qfibLiveGeom = (d: Drawing): string => Math.round(d.p1.bar) + ',' + d.p1.price + ',' + Math.round(d.p2.bar) + ',' + d.p2.price;
/** the stamped qfib result (when its geom matches LIVE anchors) or null */
const qfibFresh = (d: Drawing): any => (d._qfib && d._qfib.geom === qfibLiveGeom(d)) ? d._qfib : null;
// The population card text (engine-side, pure) — the FIXED termination rule + n + ≲effective-N + the excluded
// shares + version + the derived-scope LITERAL « vs la période échantillonnée » are ON-SCREEN as <text> (the
// honesty doctrine; never hidden behind a tooltip). The result's `scope` field is always 'sampled-period' (DESIGN
// inv. 4 self-description) so the literal needs no per-render branch. « ? » grammar when provisional. Number + n +
// caveat are one atomic block (DESIGN §8).
const plN = (n: number, w: string): string => grp(n) + ' ' + w + (n > 1 ? 's' : '');   // count + noun with French singular/plural agreement (« 1 renversement » / « 2 renversements » ; the s lands on « terminé » in « non terminé »)
/** q the stamped qfib result */
function qfibCardLines(q: any): string[] {
  const dirW = q.dir === 'down' ? 'baisses' : 'hausses';
  const lines = ['Retracement · ' + dirW + ' · impulsions ' + q.band];
  // the structural exclusions (the honest-null story: on a random walk ~half the counter-moves reverse) are disclosed
  // in EVERY non-empty state — including below the floor, so a cell whose every counter-move reversed (reachedN 0 but
  // reversals exist) NEVER reads « aucun repli comparable » (a falsehood: there ARE comparable counter-moves).
  const excl = [];
  if (q.reversedN > 0) excl.push(plN(q.reversedN, 'renversement'));
  if (q.censoredN > 0) excl.push(plN(q.censoredN, 'non terminé'));
  if (q.status === 'below-floor') {
    // the floor gate is on reachedN (clean terminated retraces) — print THAT count, never q.n (= clean + censored +
    // reversed), which can read « N 42 < 30 » on a trending instrument (a literal falsehood, M1).
    if (q.reachedN === 0 && excl.length === 0) lines.push('aucun repli comparable mesuré sur cet actif');   // a GENUINELY empty cell (no comparable counter-move at all)
    else {
      if (q.reachedN === 0) lines.push('aucun repli terminé sur cet actif');                                 // counter-moves exist but none held inside the impulse → disclose them below
      else lines.push('échantillon insuffisant (N ' + plN(q.reachedN, 'retracement') + ' < 30)');
      if (excl.length) lines.push(excl.join(' · '));                                                          // no « (exclus) » below the floor: nothing is drawn to exclude FROM — these ARE the census
    }
  } else {
    const span = fmtDur(q.spanSec);
    lines.push('N ' + plN(q.reachedN, 'retracement') + ' · ≲ ' + grp(q.nEff) + ' indép.' + (span ? ' · sur ' + span : ''));
    if (excl.length) lines.push(excl.join(' · ') + ' (exclus)');
  }
  lines.push('fin = prochain pivot confirmé opposé · ' + q.version);   // the termination rule IS the tool — displayed + versioned
  if (q.status === 'pending') lines.push('intervalle (…) · vs la période échantillonnée');
  // « (N < 50) » is the reason ONLY for the thin sample (reachedN < BAND_MIN_N); a ≥ 50 sample that is provisional
  // = the band compute could not be established (a Worker degrade) → « intervalle indisponible » without the false « N < 50 ».
  else if (q.provisional) lines.push('intervalle indisponible' + (q.reachedN < 50 ? ' (N < 50)' : '') + ' · vs la période échantillonnée');
  else if (q.status !== 'below-floor') lines.push('vs la période échantillonnée');
  return lines;
}
// Card box geometry (px) — shared by render + hitTest so the box IS its own hit target (mirrors measureBox).
function qfibBox(d: Drawing, ctx: DrawCtx, lines: string[]): CardGeom {
  const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar), y1 = ctx.priceToY(d.p1.price), y2 = ctx.priceToY(d.p2.price);
  return cardGeom(ctx, lines, { xLo: Math.min(x1, x2), xHi: Math.max(x1, x2), center: true, yLo: Math.min(y1, y2), yHi: Math.max(y1, y2) });
}
const qfib: RegistryEntry = {
  infinite: true,   // cull-exempt (loupe/measure parity): the gutter rays + the floating card can be on-screen while the anchors' data bbox is not
  barExtent: (d) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: QFIB_RIGHT }),
  priceExtent(d) {                                   // span the drawn impulse + every stamped level (so the cull bbox is honest)
    let lo = Math.min(d.p1.price, d.p2.price), hi = Math.max(d.p1.price, d.p2.price);
    const q = qfibFresh(d);
    if (q && q.frame) for (let j = 0; j < q.qs.length; j++) { const p = qfibPriceAt(q.frame, quantile(q.sorted, q.qs[j])); if (p < lo) lo = p; if (p > hi) hi = p; }
    return { p0: lo, p1: hi };
  },
  screenSize: (d, ctx) => { const s = Math.abs(ctx.priceToY(d.p2.price) - ctx.priceToY(d.p1.price)); return s > 0 ? s : Infinity; },   // impulse on-screen height (log-axis correct); degenerate → keep
  render(d, ctx) {
    const parts = [];
    const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
    const y1 = ctx.priceToY(d.p1.price), y2 = ctx.priceToY(d.p2.price);
    // the drawn impulse guide — always shown (so the user sees their 2-click impulse while the stamp computes / during a drag)
    parts.push({ key: 'imp', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'qfib-impulse'), attrs: { x1: f1(x1), y1: f1(y1), x2: f1(x2), y2: f1(y2) } });
    const q = qfibFresh(d);
    if (q) {
      const xL = f1(Math.min(x1, x2)), xR = f1(ctx.xR);
      if (q.status !== 'below-floor') {
        // a band-less state (thin 30-49, or pending) marks BOTH the ray and its label provisional so the most
        // salient on-chart element carries the uncertainty, never a crisp bandless line (DESIGN §5.1).
        const prov = (q.provisional || q.status === 'pending') ? ' provisional' : '';
        for (let j = 0; j < q.qs.length; j++) {
          const frac = quantile(q.sorted, q.qs[j]);
          const price = qfibPriceAt(q.frame, frac);
          if (!(price > 0)) continue;   // defensive: a corrupt stamp (mismatched qs/sorted ⇒ quantile NaN, or a frame.anchor ≤ 0) must NEVER emit a NaN SVG attr; the real pipeline guards p1/p2>0 so this is robustness, not a live path
          const y = f1(ctx.priceToY(price));
          parts.push({ key: 'r' + j, tag: 'line', group: 'fixed', cls: 'qfib-line' + prov, attrs: { x1: xL, y1: y, x2: xR, y2: y } });   // UNIFORM weight — no golden level
          let lab = 'P' + Math.round(q.qs[j] * 100) + ' · ' + dec1(frac * 100) + ' %';
          const hasBand = q.ci && Number.isFinite(q.ci.lo[j]) && Number.isFinite(q.ci.hi[j]);
          if (hasBand && q.ci.lo[j] !== q.ci.hi[j]) lab += ' (' + dec1(q.ci.lo[j] * 100) + '–' + dec1(q.ci.hi[j] * 100) + ' %)';
          else lab += ' ?';   // « ? » whenever there is NO usable band — thin/pending (no ci), a collapsed support (NaN lo/hi, §5.1), or a degenerate band (lo===hi). A bare number would read as fully resolved (anti-conservative); every band-less rail carries « ? »
          parts.push({ key: 'rl' + j, tag: 'text', group: 'fixed', cls: 'qfib-label' + prov, attrs: { x: f1(ctx.xR - 6), y: f1(y - 3), 'text-anchor': 'end' }, text: lab });
        }
      }
      const lines = qfibCardLines(q), g = qfibBox(d, ctx, lines);
      if (g.onScreen) {   // the rays project to the gutter (persistent level references), but the population card hides once the impulse pans off-screen
        parts.push({ key: 'box', tag: 'rect', group: 'pan', cls: 'qfib-card' + (q.provisional || q.status === 'pending' || q.status === 'below-floor' ? ' provisional' : '') + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : '')), attrs: { x: f1(g.bx), y: f1(g.by), width: f1(g.w), height: f1(g.h), rx: 4 } });
        for (let i = 0; i < lines.length; i++) parts.push({ key: 'cx' + i, tag: 'text', group: 'pan', cls: 'qfib-card-text', attrs: { x: f1(g.bx + MEASURE_PAD), y: f1(g.by + 14 + i * MEASURE_LINE_H) }, text: lines[i] });
      }
    }
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) {
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(x1), cy: f1(y1), r: 5 } });
      parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(x2), cy: f1(y2), r: 5 } });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const x1 = ctx.barToX(d.p1.bar), y1 = ctx.priceToY(d.p1.price), x2 = ctx.barToX(d.p2.bar), y2 = ctx.priceToY(d.p2.price);
    if (Math.hypot(px - x1, py - y1) <= 9) return 'p1';
    if (Math.hypot(px - x2, py - y2) <= 9) return 'p2';
    const q = qfibFresh(d);
    if (q && q.status !== 'below-floor') {
      for (let j = 0; j < q.qs.length; j++) { if (Math.abs(py - ctx.priceToY(qfibPriceAt(q.frame, quantile(q.sorted, q.qs[j])))) <= 5) return 'line'; }
    }
    if (q) { const g = qfibBox(d, ctx, qfibCardLines(q)); if (g.onScreen && px >= g.bx && px <= g.bx + g.w && py >= g.by && py <= g.by + g.h) return 'line'; }
    if (distToSeg(px, py, x1, y1, x2, y2) <= 6) return 'line';   // the impulse guide → whole-drawing translate
    return null;
  },
};

// ── nullodds / «Cote nulle» (#94, the barrier-race anti-numerology tool) ──────────────────────────
// Same 3-level geometry as a Position (p1=entry, p2=target+horizon, d.stop=stop), but the card prints the RACE: the
// historical first-passage shares (target-first / stop-first / neither) of the ATR-normalised setup replayed on every
// closed bar, compared to the MEASURED « cote nulle » (a driftless version of this asset) — NEVER a single win-rate
// (DESIGN §9 inv. 8). Host-stamped on d._nullodds by makeDataHost (computeNullodds, S-STATS). Reads the result off
// d._nullodds (no leaf import → no module cycle); the geom (incl. the stop, a 3rd input) validated vs LIVE levels.
const nulloddsLiveGeom = (d: Drawing): string => Math.round(d.p1.bar) + ',' + d.p1.price + ',' + Math.round(d.p2.bar) + ',' + d.p2.price + ',' + d.stop;
/** the stamped nullodds result (geom-matched) or null */
const nulloddsFresh = (d: Drawing): any => (d._nullodds && d._nullodds.geom === nulloddsLiveGeom(d)) ? d._nullodds : null;
const noPct = (x: number): string => dec1(x * 100) + ' %';
/** b CI [lo,hi] */
const noCi = (b: number[] | null | undefined): string => (b && Number.isFinite(b[0]) && Number.isFinite(b[1]) && b[1] - b[0] > 1e-9) ? ' (' + dec1(b[0] * 100) + '–' + dec1(b[1] * 100) + ')' : '';
// The Race card (engine-side, pure) — the THREE shares + the ambiguous worst/best + the « cote nulle » + the no-edge
// verdict are ALL on-screen as <text> (the honesty doctrine; never a quotient, never hidden). « ? » when provisional.
const noRejeu = (k: number): string => grp(k) + (Math.round(k) === 1 ? ' rejeu' : ' rejeux');   // French singular/plural agreement
/** r the stamped nullodds result */
function nulloddsCardLines(r: any): string[] {
  const sideW = r.side === 'short' ? 'Vente' : 'Achat';
  // a wrong-side stop (the « upside-down » setup) refuses with a clear instruction, never a phantom-race verdict.
  if (r.degenerate) return ['Course barrière · ' + sideW, 'stop du mauvais côté — placez-le de l’autre côté de l’entrée'];
  const lines = ['Course barrière · ' + sideW + ' · ' + dec1(r.tUnits) + ' ATR cible / ' + dec1(r.sUnits) + ' ATR stop · H=' + grp(r.horizon)];   // distances are ATR-MULTIPLES (Wilder), not σ (std-dev): the tool computes no σ
  if (r.status === 'below-floor') {
    // the two refusal reasons (DESIGN §4): too few replays, or too few INDEPENDENT replays (overlapping windows).
    // when the drawn horizon dominated the census (wideHorizon), name the actionable cause so the user shrinks the box.
    const why = r.wideHorizon ? ' · horizon trop long pour l’historique' : '';
    if (r.n < 30) lines.push('échantillon insuffisant (' + noRejeu(r.n) + ' < 30)' + why);
    else lines.push('précision insuffisante (≲ ' + noRejeu(r.nEff) + ' indép. < 10)' + why);
  } else {
    const prov = (r.provisional || r.status === 'pending');
    const amb = Math.max(0, r.ambiguous.best - r.ambiguous.worst);   // the ambiguous share (intrabar-undecidable)
    const q = prov ? ' ?' : '';
    // the THREE shares — required all three (inv 8 — never a single win-rate). cible/stop carry the ambiguous BRACKET when amb>0.
    const cible = amb > 1e-9 ? noPct(r.ambiguous.worst) + '–' + noPct(r.ambiguous.best) : noPct(r.targetFirst) + (prov ? '' : noCi(r.ci && r.ci.targetFirst));
    const stop = amb > 1e-9 ? noPct(Math.max(0, r.stopFirst)) + '–' + noPct(Math.min(1, r.stopFirst + amb)) : noPct(r.stopFirst) + (prov ? '' : noCi(r.ci && r.ci.stopFirst));
    lines.push('cible ' + cible + ' · stop ' + stop + ' · ni l’un ni l’autre ' + noPct(r.neither) + q);
    if (amb > 1e-9) lines.push(noPct(amb) + ' indécidables intrabar (pire/meilleur)');   // required-visible (DESIGN §3/§9)
    // the « cote nulle » reference + the first-class verdict (DESIGN §8) — edge / no-edge / worse-than-random, factual
    if (r.status === 'pending') lines.push('cote nulle (…) · calcul en cours');
    // provisional has THREE honest causes — state the RIGHT one (never borrow « ≲ N indép. » when independence is fine):
    // horizon-too-long (≥50 replays but < 3 independent forward windows), thin (< 50 replays), or the null wasn't measurable.
    else if (prov) lines.push('cote nulle indisponible' + (r.wideHorizon ? ' (horizon trop long pour l’historique)' : r.n < 50 ? ' (< 50 rejeux)' : ''));
    else {
      const nul = 'cote nulle (marche sans biais) ' + noPct(r.nullShare);
      // status 'ok' (not no-edge) means the CI does NOT overlap [null ± 2·SE] (finalizeNullodds) — so the historical
      // share sits STRICTLY on one side of the null; the targetFirst vs nullShare comparison is unambiguous and an exact
      // tie cannot reach this branch (a tie would put the null inside the CI ⇒ no-edge). The split is descriptive, never a forecast.
      const verdict = r.status === 'no-edge' ? ' · aucun avantage mesuré'
        : (r.targetFirst > r.nullShare ? ' · avantage mesuré' : ' · sous la cote nulle');
      lines.push(nul + verdict);
    }
  }
  const span = fmtDur(r.spanSec);
  lines.push('N ' + noRejeu(r.n) + ' · ≲ ' + grp(r.nEff) + ' indép.' + (span ? ' · sur ' + span : '') + (r.censoredN > 0 ? ' · ' + grp(r.censoredN) + ' en cours (exclus)' : ''));
  lines.push('rejeu normalisé ATR · vs la période échantillonnée · ' + r.version);
  return lines;
}
function nulloddsBox(d: Drawing, ctx: DrawCtx, lines: string[]): CardGeom {
  const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar), xLo = Math.min(x1, x2), xHi = Math.max(x1, x2);
  const ys = [ctx.priceToY(d.p1.price), ctx.priceToY(d.p2.price), ctx.priceToY(d.stop)];
  return cardGeom(ctx, lines, { xLo, xHi, xLeft: xLo, yLo: Math.min(...ys), yHi: Math.max(...ys) });
}
const nullodds: RegistryEntry = {
  infinite: true,   // never-culled (position/measure parity): the floating card + the 3 levels are few, always-render beats a wrong vanish
  barExtent: (d) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: Math.max(d.p1.bar, d.p2.bar) }),
  priceExtent: () => ({ p0: -1e15, p1: 1e15 }),   // finite cull-exempt sentinel (the floating card)
  screenSize: (d, ctx) => { const s = Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(d.p1.price) - ctx.priceToY(d.stop)); return s > 0 ? s : Infinity; },
  render(d, ctx) {
    if (!(Number.isFinite(d.p1.price) && Number.isFinite(d.p2.price) && Number.isFinite(d.stop))) return [];   // corrupt level → render nothing, never a NaN attr
    const x1 = barToXf(ctx, d.p1.bar), x2 = barToXf(ctx, d.p2.bar);
    const xl = f1(Math.min(x1, x2)), w = f1(Math.abs(x2 - x1));
    const eY = priceToYf(ctx, d.p1.price), tY = priceToYf(ctx, d.p2.price), sY = priceToYf(ctx, d.stop);
    const sel = ctx.selectedId === d.id || ctx.hoverId === d.id;
    const parts: Part[] = [
      { key: 'rew', tag: 'rect', group: 'pan', cls: 'nullodds-reward', attrs: { x: xl, y: f1(Math.min(eY, tY)), width: w, height: f1(Math.abs(tY - eY)) } },
      { key: 'rsk', tag: 'rect', group: 'pan', cls: 'nullodds-risk', attrs: { x: xl, y: f1(Math.min(eY, sY)), width: w, height: f1(Math.abs(sY - eY)) } },
      { key: 'entry', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'nullodds-entry'), attrs: { x1, y1: eY, x2, y2: eY } },
      { key: 'tgt', tag: 'line', group: 'pan', cls: 'nullodds-tgt', attrs: { x1, y1: tY, x2, y2: tY } },
      { key: 'stop', tag: 'line', group: 'pan', cls: 'nullodds-stop', attrs: { x1, y1: sY, x2, y2: sY } },
    ];
    const r = nulloddsFresh(d);
    if (r) {
      const lines = nulloddsCardLines(r), b = nulloddsBox(d, ctx, lines);
      if (b.onScreen) {   // hide the floating card once the setup's bars pan off-screen (no « collé au bord »)
      const prov = r.provisional || r.status === 'pending' || r.status === 'below-floor';
      const belowNull = r.status === 'ok' && !prov && Number.isFinite(r.nullShare) && !(r.targetFirst > r.nullShare);   // worse-than-random ⇒ caution border; the !(>) matches the verdict TEXT's tie-handling exactly (a tie → « sous la cote »)
      parts.push({ key: 'box', tag: 'rect', group: 'pan', cls: 'nullodds-card' + (r.status === 'no-edge' ? ' no-edge' : '') + (belowNull ? ' below-null' : '') + (prov ? ' provisional' : '') + (sel ? ' selected' : ''), attrs: { x: f1(b.bx), y: f1(b.by), width: f1(b.w), height: f1(b.h), rx: 4 } });
      for (let i = 0; i < lines.length; i++) parts.push({ key: 'cx' + i, tag: 'text', group: 'pan', cls: 'nullodds-card-text', attrs: { x: f1(b.bx + MEASURE_PAD), y: f1(b.by + 14 + i * MEASURE_LINE_H) }, text: lines[i] });
      }
    }
    if (sel) {
      parts.push({ key: 'aE', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x1, cy: eY, r: 5 } });
      parts.push({ key: 'aT', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x2, cy: tY, r: 5 } });
      parts.push({ key: 'aS', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x2, cy: sY, r: 5 } });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
    const eY = ctx.priceToY(d.p1.price), tY = ctx.priceToY(d.p2.price), sY = ctx.priceToY(d.stop);
    if (Math.hypot(px - x2, py - tY) <= 9) return 'p2';      // target corner (right edge)
    if (Math.hypot(px - x2, py - sY) <= 9) return 'stop';    // stop handle (right edge, price-only)
    if (Math.hypot(px - x1, py - eY) <= 9) return 'p1';      // entry corner (left edge)
    const r = nulloddsFresh(d);
    if (r) { const b = nulloddsBox(d, ctx, nulloddsCardLines(r)); if (b.onScreen && px >= b.bx && px <= b.bx + b.w && py >= b.by && py <= b.by + b.h) return 'line'; }
    const xa = Math.min(x1, x2) - 4, xb = Math.max(x1, x2) + 4;
    if (px >= xa && px <= xb) { for (const y of [eY, tY, sY]) if (Math.abs(py - y) <= 5) return 'line'; }
    return null;
  },
};

// ── volcone / «Cône de volatilité» (#97, the per-horizon empirical forward-distribution tool) ─────
// 2-anchor gesture: p1 = the cone anchor (a base price at a bar); p2.bar sets the horizon, p2.price is a
// REFERENCE LEVEL the cone contextualises against the REACH (excursion) distribution. Host-stamped on
// d._volcone by makeDataHost (computeVolcone, S-STATS). The cone FANS from the anchor: per grid horizon, the
// empirical endpoint quantiles (where price CLOSED, the filled inner cone) + the excursion envelope (how far
// it REACHED with wicks, the dashed outer boundary). DESCRIPTIVE — uniform stroke weights, never « objectif »
// (DESIGN §4/§8). Reads d._volcone (no leaf import → no module cycle); the geom validated vs LIVE anchors.
/** frame stamped volcone frame {anchorPrice}; lr log-return */
const volconePriceAt = (frame: any, lr: number): number => frame.anchorPrice * Math.exp(lr);   // price(log-return) = anchor·exp(lr)
const volconeLiveGeom = (d: Drawing): string => Math.round(d.p1.bar) + ',' + d.p1.price + ',' + Math.round(d.p2.bar) + ',' + d.p2.price;
/** the stamped volcone result (geom-matched) or null */
const volconeFresh = (d: Drawing): any => (d._volcone && d._volcone.geom === volconeLiveGeom(d)) ? d._volcone : null;
// a log-return as a signed price-move % (the user thinks in price %, not log) — proper Unicode minus, French decimal
/** lr log-return */
const conePct = (lr: number): string => { const v = (Math.exp(lr) - 1) * 100; return (v >= 0 ? '+' : '−') + dec1(Math.abs(v)) + ' %'; };
/** rail a stamped quantile rail {sorted}; q quantile */
const coneQ = (rail: any, q: number): number => (rail && rail.sorted.length ? quantile(rail.sorted, q) : NaN);
// the indices of the horizons a rail DRAWS, as a CONTIGUOUS PREFIX [0..first-undrawn): the cone « runs out » where
// the sample gets too thin, it NEVER bridges across a suppressed interior horizon (which would fabricate a rail/fill
// segment). The leaf already enforces nEff monotone-in-h so the drawn set IS a prefix; breaking at the first undrawn
// horizon here is defense-in-depth — the render can never interpolate over a hole regardless of the predicate.
/** leaf per-horizon stamped cells; rail rail key; returns drawn horizon indices */
function coneDrawn(leaf: any[], rail: string): number[] { const a = []; for (let k = 0; k < leaf.length; k++) { if (!leaf[k][rail].sorted.length) break; a.push(k); } return a; }
// The floating population card — the reference-reach descriptive frequency + the drawn-horizon cone summary + n +
// ≲ effective-N + derived scope + version, ALL on-screen as <text> (the honesty doctrine; never hidden). « ? »
// grammar when provisional. The chart shows the cone SHAPE across horizons; the card carries the drawn-horizon numbers.
/** v the stamped volcone result */
function volconeCardLines(v: any): string[] {
  const lines = ['Cône de volatilité · H=' + grp(v.horizon)];
  if (v.status === 'below-floor') {
    // the shortest horizon holds the most data + the least overlap. The floor is on n AND nEff, so name the RIGHT
    // cause: too few replays (n < 30) vs too few INDEPENDENT ones (nEff < 10, the trending/autocorrelated case) —
    // never « N 59 < 30 » (a literal falsehood; the qfib/nullodds M1 fix).
    const e0 = v.leaf.length ? v.leaf[0].endpoint : { n: 0, nEff: 0 };
    if (e0.n < VC_N_MIN) lines.push('historique insuffisant (N ' + grp(e0.n) + ' < ' + VC_N_MIN + ')');
    else lines.push('précision insuffisante (≲ ' + grp(e0.nEff) + ' indép. < ' + VC_NEFF_MIN + ')');
    lines.push('vs la période échantillonnée · ' + v.version);
    return lines;
  }
  const prov = v.provisional || v.status === 'pending';
  // reference reach — the user's level as a DESCRIPTIVE FREQUENCY of historical H-bar excursions (never a forecast).
  // It carries its OWN n + ≲nEff (atomic-unit rule — never the endpoint footer's foreign counts), is FLOOR-gated by
  // the same NEFF_MIN/N_MIN the rails use (no crisp frequency on ~3 independent windows), and wears « ? » whenever it
  // has no usable band (regardless of the global prov flag — the qfib band-less rule, the most forecast-prone number).
  if (v.reach && Number.isFinite(v.refLevel)) {
    const rch = v.reach, arrow = rch.dir === 'up' ? '↑' : '↓';
    const lvlPct = (v.refLevel / v.frame.anchorPrice - 1) * 100;
    // a level within ±0.05 % of the anchor rounds to « +0 % » (dec1) yet pairs with a real reach — show « ≈ ancre » instead
    const lead = Math.abs(lvlPct) < 0.05 ? 'niveau ≈ ancre' : 'niveau ' + arrow + (lvlPct >= 0 ? '+' : '−') + dec1(Math.abs(lvlPct)) + ' %';
    const own = ' · N ' + grp(rch.n) + ' · ≲ ' + grp(rch.nEff) + ' indép.';
    const winH = ' fenêtres de ' + grp(v.horizon) + ' barres';   // the reach's OWN horizon H (self-binding — the cone-summary line below may show a SHORTER « ran-out » horizon)
    const b = Math.min(100, Math.ceil(300 / Math.max(1, rch.nEff)));   // rule-of-three 95% bound on an unobserved/saturated rate
    const pct = dec1(rch.reachFrac * 100);
    if (rch.nEff < VC_NEFF_MIN || rch.n < VC_N_MIN) lines.push(lead + ' · atteint ? · échantillon insuffisant' + own);   // below floor → no crisp frequency
    // OUT-OF-SUPPORT (a far target) — 0/N or N/N is NOT a true 0 %/100 %; « atteint dans 0,0 % » reads as a forecast of
    // impossibility (inv 1), and the bootstrap CI collapses to [0,0]/[1,1] by construction. State a COUNT-anchored,
    // grammatical frequency (« aucune des / toutes les fenêtres ») + the rule-of-three bound — never a fabricated point.
    else if (rch.reachFrac <= 0) lines.push(lead + ' · atteint dans aucune des' + winH + ' (< ' + b + ' %)' + own);
    else if (rch.reachFrac >= 1) lines.push(lead + ' · atteint dans toutes les' + winH + ' (> ' + (100 - b) + ' %)' + own);
    // ROUNDING seam: a strictly-interior frequency that ROUNDS to 0,0 %/100 % must not print the certainty/impossibility
    // string the exact-0/1 branch forbids — show a sub-boundary bound instead.
    else if (pct === '0') lines.push(lead + ' · atteint dans < 0,1 % des' + winH + own);
    else if (pct === '100') lines.push(lead + ' · atteint dans > 99,9 % des' + winH + own);
    else {
      const band = (rch.ci && Number.isFinite(rch.ci[0]) && Number.isFinite(rch.ci[1]) && rch.ci[1] - rch.ci[0] > 1e-9) ? ' (' + dec1(rch.ci[0] * 100) + '–' + dec1(rch.ci[1] * 100) + ' %)' : ' ?';
      lines.push(lead + ' · atteint dans ' + pct + ' % des' + winH + band + own);
    }
  }
  // the drawn-horizon cone summary (the longest horizon with a sample) + the endpoint cone's OWN N/≲nEff footer
  const epK = coneDrawn(v.leaf, 'endpoint');
  if (epK.length) {
    const k = epK[epK.length - 1], h = v.keys[k], cell = v.leaf[k];
    // « ? » fires when the terminal band is SUPPRESSED (collapsed support → NaN ci edge), not only when the global
    // result is provisional — a crisp P10–P90 must never print without its band (the qfib band-less rule).
    const bandless = !cell.endpoint.ci || !Number.isFinite(cell.endpoint.ci.lo[0]) || !Number.isFinite(cell.endpoint.ci.lo[v.qs.length - 1]);
    const ranOut = h < v.horizon ? ' (s’arrête — historique < ' + grp(v.horizon) + ')' : '';   // the cone ran out before the drawn H (modest history) — state it, don't leave « H=500 » beside « à 12 barres » unreconciled
    lines.push('à ' + grp(h) + ' barres' + ranOut + ' · clôture P10–P90 ' + conePct(coneQ(cell.endpoint, 0.1)) + '…' + conePct(coneQ(cell.endpoint, 0.9)) + (prov || bandless ? ' ?' : ''));
    // each excursion side renders ONLY when its own rail is drawn — exUp/exDown share n but differ in nEff, so one can
    // be undrawn while the other is drawn; calling conePct on an undrawn (empty) rail would print a literal « −NaN % ».
    const ex = [];
    if (cell.exUp.sorted.length) ex.push('↑ ' + conePct(coneQ(cell.exUp, 0.9)));
    if (cell.exDown.sorted.length) ex.push('↓ ' + conePct(coneQ(cell.exDown, 0.1)));
    if (ex.length) lines.push('extrême atteint ' + ex.join(' · '));
    const span = fmtDur(v.spanSec);
    lines.push('N ' + grp(cell.endpoint.n) + ' · ≲ ' + grp(cell.endpoint.nEff) + ' indép.' + (span ? ' · sur ' + span : ''));
  }
  if (v.status === 'pending') lines.push('bandes (…) · vs la période échantillonnée · ' + v.version);
  else if (prov) lines.push('bandes indisponibles · vs la période échantillonnée · ' + v.version);
  else if (epK.length) lines.push('cône indicatif · vs la période échantillonnée · ' + v.version);   // « cône indicatif » only when a cone rail was actually drawn (a reach-only card must not claim a cone)
  else lines.push('vs la période échantillonnée · ' + v.version);
  return lines;
}
function volconeBox(d: Drawing, ctx: DrawCtx, lines: string[]): CardGeom {
  const x1 = ctx.barToX(d.p1.bar);
  const H = (d._volcone && d._volcone.horizon) || volconeHorizonOf((d as { p1: Anchor, p2: Anchor }));   // pre-stamp fallback = the SAME clamped horizon the committed cone uses (no transient over-extent on a wide drag)
  const xT = ctx.barToX(d.p1.bar + H);   // the cone's terminal x — onScreen spans [anchor, anchor+horizon], not the 2 anchors
  const yA = ctx.priceToY(d.p1.price), yR = Number.isFinite(d.p2.price) ? ctx.priceToY(d.p2.price) : yA;
  return cardGeom(ctx, lines, { xLo: Math.min(x1, xT), xHi: Math.max(x1, xT), xLeft: x1, yLo: Math.min(yA, yR), yHi: Math.max(yA, yR) });
}
const volcone: RegistryEntry = {
  infinite: true,   // cull-exempt (the floating card + the projected cone can be on-screen while the anchor bbox is not)
  barExtent: (d) => { const H = volconeHorizonOf((d as { p1: Anchor, p2: Anchor })); return { b0: Math.round(d.p1.bar), b1: Math.round(d.p1.bar) + H }; },
  // cull-exempt on price (the finite sentinel — nullodds/measure/position parity): the cone projects far above/below
  // the anchor, and (unlike loupe) the app never re-indexes the line after the async band stamps in place, so a
  // data-derived bbox would leave the cull index on the bare [anchor,ref] band and the cone tail would vanish on a
  // vertical pan once the anchor scrolls off-screen. `infinite:true` only exempts the BAR axis; this exempts price.
  priceExtent: () => ({ p0: -1e15, p1: 1e15 }),
  screenSize: (d, ctx) => { const s = Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(Number.isFinite(d.p2.price) ? d.p2.price : d.p1.price) - ctx.priceToY(d.p1.price)); return s > 0 ? s : Infinity; },
  render(d, ctx) {
    if (!(Number.isFinite(d.p1.price) && Number.isFinite(d.p1.bar) && Number.isFinite(d.p2.bar))) return [];
    const parts = [];
    const anchorX = barToXf(ctx, d.p1.bar), anchorY = priceToYf(ctx, d.p1.price);
    const v = volconeFresh(d);
    if (v && v.frame && v.status !== 'below-floor') {
      const frame = v.frame, prov = (v.provisional || v.status === 'pending') ? ' provisional' : '';
      const xAt = (k: number) => barToXf(ctx, d.p1.bar + v.keys[k]);
      const yAt = (rail: string, k: number, q: number) => { const lr = quantile(v.leaf[k][rail].sorted, q); return Number.isFinite(lr) ? priceToYf(ctx, volconePriceAt(frame, lr)) : NaN; };
      const railPath = (rail: string, q: number, drawn: number[]) => { let dp = 'M' + anchorX + ' ' + anchorY; for (const k of drawn) { const y = yAt(rail, k, q); if (!Number.isFinite(y)) return null; dp += ' L' + xAt(k) + ' ' + y; } return dp; };
      const epK = coneDrawn(v.leaf, 'endpoint');
      // (1) the endpoint inter-decile FILL (P10..P90) — reads the cone at a glance (a visual band, not a privileged
      // level). Finite-guarded like railPath: a non-finite y (corrupt/partial stamp) drops the fill, never a « NaN » d.
      if (epK.length) {
        let up = '', dn = '', okFill = true;
        for (const k of epK) { const y = yAt('endpoint', k, 0.9); if (!Number.isFinite(y)) { okFill = false; break; } up += ' L' + xAt(k) + ' ' + y; }
        for (let i = epK.length - 1; okFill && i >= 0; i--) { const k = epK[i]; const y = yAt('endpoint', k, 0.1); if (!Number.isFinite(y)) { okFill = false; break; } dn += ' L' + xAt(k) + ' ' + y; }
        if (okFill) parts.push({ key: 'fill', tag: 'path', group: 'pan', cls: 'volcone-band' + prov, attrs: { d: 'M' + anchorX + ' ' + anchorY + up + dn + ' Z', fill: '' } });
      }
      // (2) the five endpoint quantile RAILS — UNIFORM weight (no golden level), the « where it closes » cone
      for (const q of v.qs) { const dp = railPath('endpoint', q, epK); if (dp) parts.push({ key: 'ep' + q, tag: 'path', group: 'fixed', cls: 'volcone-ep' + prov, attrs: { d: dp, fill: 'none' } }); }
      // (3) the excursion ENVELOPE (dashed) — how far price REACHED (wicks): exUp P90 up, exDown P10 down
      const upK = coneDrawn(v.leaf, 'exUp'), dnK = coneDrawn(v.leaf, 'exDown');
      const upPath = railPath('exUp', 0.9, upK); if (upPath) parts.push({ key: 'exu', tag: 'path', group: 'fixed', cls: 'volcone-ex' + prov, attrs: { d: upPath, fill: 'none' } });
      const dnPath = railPath('exDown', 0.1, dnK); if (dnPath) parts.push({ key: 'exd', tag: 'path', group: 'fixed', cls: 'volcone-ex' + prov, attrs: { d: dnPath, fill: 'none' } });
      // (4) terminal labels (compact) — at the open end, vertically spread; clamp to stay in-pane. Each label wears
      // « ? » when its OWN cell's sup-t band is suppressed (collapsed support → NaN ci edge) — a band-less rail label
      // must never read as fully resolved (the qfib rule; this is what makes the off-thread band DRIVE the render).
      if (epK.length) {
        const lk = epK[epK.length - 1], tx = xAt(lk);
        const right = tx < ctx.xR - 64, lx = f1(right ? tx + 5 : tx - 5), anc = right ? 'start' : 'end';
        const qi = (q: number) => v.qs.indexOf(q);
        const bandless = (rail: string, k: number, q: number) => { const c = v.leaf[k][rail].ci, j = qi(q); return !c || !Number.isFinite(c.lo[j]) || !Number.isFinite(c.hi[j]); };
        const lab = (key: string, rail: string, k: number, q: number, txt: string) => { const y = yAt(rail, k, q); if (Number.isFinite(y)) parts.push({ key, tag: 'text', group: 'fixed', cls: 'volcone-label' + prov, attrs: { x: lx, y: f1(y - 2), 'text-anchor': anc }, text: txt + (bandless(rail, k, q) ? ' ?' : '') }); };
        lab('lP90', 'endpoint', lk, 0.9, 'P90 ' + conePct(coneQ(v.leaf[lk].endpoint, 0.9)));
        lab('lP50', 'endpoint', lk, 0.5, 'P50 ' + conePct(coneQ(v.leaf[lk].endpoint, 0.5)));
        lab('lP10', 'endpoint', lk, 0.1, 'P10 ' + conePct(coneQ(v.leaf[lk].endpoint, 0.1)));
        if (upK.length) lab('lExU', 'exUp', upK[upK.length - 1], 0.9, '↑ ' + conePct(coneQ(v.leaf[upK[upK.length - 1]].exUp, 0.9)));
        if (dnK.length) lab('lExD', 'exDown', dnK[dnK.length - 1], 0.1, '↓ ' + conePct(coneQ(v.leaf[dnK[dnK.length - 1]].exDown, 0.1)));
      }
      // (5) the reference level the user drew — a horizontal marker across the cone span (descriptive, never « objectif »)
      if (v.refLevel > 0) {   // >0 (not just finite): a finite ≤0 refLevel would make priceToY NaN
        const ry = priceToYf(ctx, v.refLevel), rx2 = barToXf(ctx, d.p1.bar + v.horizon);
        parts.push({ key: 'ref', tag: 'line', group: 'fixed', cls: 'volcone-ref', attrs: { x1: anchorX, y1: ry, x2: rx2, y2: ry } });
      }
    }
    // the anchor guide (always — so the 2-click projection shows while the stamp computes / during a drag)
    if (v || ctx.selectedId === d.id || ctx.hoverId === d.id) {
      const rx2 = barToXf(ctx, d.p1.bar + (v ? v.horizon : volconeHorizonOf((d as { p1: Anchor, p2: Anchor }))));
      parts.push({ key: 'axis', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'volcone-axis'), attrs: { x1: anchorX, y1: anchorY, x2: rx2, y2: anchorY } });
    }
    if (v) {
      const lines = volconeCardLines(v), b = volconeBox(d, ctx, lines);
      if (b.onScreen) {   // hide the card once the cone's bar-span pans off-screen (no « collé au bord »)
        const cardProv = v.provisional || v.status === 'pending' || v.status === 'below-floor';
        parts.push({ key: 'box', tag: 'rect', group: 'pan', cls: 'volcone-card' + (cardProv ? ' provisional' : '') + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : '')), attrs: { x: f1(b.bx), y: f1(b.by), width: f1(b.w), height: f1(b.h), rx: 4 } });
        for (let i = 0; i < lines.length; i++) parts.push({ key: 'cx' + i, tag: 'text', group: 'pan', cls: 'volcone-card-text', attrs: { x: f1(b.bx + MEASURE_PAD), y: f1(b.by + 14 + i * MEASURE_LINE_H) }, text: lines[i] });
      }
    }
    if (ctx.selectedId === d.id || ctx.hoverId === d.id) {
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: anchorX, cy: anchorY, r: 5 } });
      if (Number.isFinite(d.p2.price)) parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: barToXf(ctx, d.p2.bar), cy: priceToYf(ctx, d.p2.price), r: 5 } });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const x1 = ctx.barToX(d.p1.bar), y1 = ctx.priceToY(d.p1.price);
    if (Math.hypot(px - x1, py - y1) <= 9) return 'p1';
    if (Number.isFinite(d.p2.price)) { const x2 = ctx.barToX(d.p2.bar), y2 = ctx.priceToY(d.p2.price); if (Math.hypot(px - x2, py - y2) <= 9) return 'p2'; }
    const v = volconeFresh(d);
    if (v) { const b = volconeBox(d, ctx, volconeCardLines(v)); if (b.onScreen && px >= b.bx && px <= b.bx + b.w && py >= b.by && py <= b.by + b.h) return 'line'; }
    // the anchor guide (anchor → terminal at the base price) → whole-drawing translate
    const rx2 = ctx.barToX(d.p1.bar + (v ? v.horizon : volconeHorizonOf((d as { p1: Anchor, p2: Anchor }))));
    if (distToSeg(px, py, x1, y1, rx2, y1) <= 6) return 'line';
    return null;
  },
};

// ── timeruler / «Règle des délais» (#98) — first-passage TIME to a drawn target (Kaplan-Meier) ──────────
// d._timeruler by makeDataHost (computeTimeruler, S-STATS). The user draws p1=base anchor, p2=target price + horizon
// (bar-width). For every closed historical bar the tool measures the FIRST-PASSAGE time to a comparable move and
// reports, per (dir × base = wick/close), the KM survival: « atteint dans H: X% · médiane si atteint: M barres ·
// jamais: Z% ». DESCRIPTIVE — never a forecast (DESIGN §4/§5.3). Reads d._timeruler (no leaf import cycle — types.js
// already imports the floors/horizon from timeruler.js, which pulls only stats-core/stats-cache). geom vs LIVE anchors.
const timerulerLiveGeom = (d: Drawing): string => Math.round(d.p1.bar) + ',' + d.p1.price + ',' + Math.round(d.p2.bar) + ',' + d.p2.price;
/** the stamped timeruler result (geom-matched) or null */
const timerulerFresh = (d: Drawing): any => (d._timeruler && d._timeruler.geom === timerulerLiveGeom(d)) ? d._timeruler : null;

// The floating population card: the drawn move + horizon, then per base (clôture = a bar CLOSES beyond / mèche = the
// intrabar wick touches) the reached share + the KM median (« si atteint », suppressed past the window) + the censored
// « jamais » share (makes the KM bias visible — the median is among the REACHED only) + n + ≲nEff + scope. Honesty: an
// out-of-support 0/N or N/N share is count-anchored (« aucune/toutes les fenêtres » + rule-of-three bound), never « 0 % ».
/** v the stamped timeruler result */
function timerulerCardLines(v: any): string[] {
  const arrow = v.dir === 'up' ? '↑' : '↓';
  const movePct = (v.refLevel / v.anchorPrice - 1) * 100;
  const moveLbl = Math.abs(movePct) < 0.05 ? '≈ ancre' : arrow + (movePct >= 0 ? '+' : '−') + dec1(Math.abs(movePct)) + ' %';
  const lines = ['Règle des délais · ' + moveLbl + ' · H=' + grp(v.horizon)];
  if (v.status === 'below-floor') {
    const cell = v.up || v.down || {};
    const c = cell.close || cell.wick || { n: 0, nEff: 0 };
    if (c.n < TR_N_MIN) lines.push('historique insuffisant (N ' + grp(c.n) + ' < ' + TR_N_MIN + ')');
    else lines.push('précision insuffisante (≲ ' + grp(c.nEff) + ' indép. < ' + TR_NEFF_MIN + ')');
    lines.push('vs la période échantillonnée · ' + v.version);
    return lines;
  }
  const prov = v.provisional || v.status === 'pending';
  const cell = v.up || v.down;
  const lbl: Record<string, string> = { close: 'clôture', wick: 'mèche' };
  for (const base of ['close', 'wick']) {   // close first = the CONFIRMED reach; wick = the optimistic intrabar touch
    const c = cell && cell[base];
    if (!c) continue;
    const n = c.n, nEff = c.nEff, reachedN = c.reachedN;
    const b = Math.min(100, Math.ceil(300 / Math.max(1, nEff)));   // rule-of-three 95% bound on a saturated/empty rate
    const reachedPct = (reachedN / n) * 100, pctStr = dec1(reachedPct);
    const own = ' · N ' + grp(n) + ' · ≲ ' + grp(nEff) + ' indép.';
    let head, med;
    // OUT-OF-SUPPORT honesty (mirror #97 reach): 0/N or N/N is NOT a true 0 %/100 % — count-anchored + rule-of-three.
    if (reachedN <= 0) { head = lbl[base] + ' : atteint dans aucune des ' + grp(n) + ' fenêtres (< ' + b + ' %)'; med = ''; }
    else if (reachedN >= n) {
      head = lbl[base] + ' : atteint dans toutes les ' + grp(n) + ' fenêtres (> ' + (100 - b) + ' %)';
      med = c.km && c.km.median != null ? ' · médiane ' + grp(c.km.median) + ' b' + medCi(c) : '';
    } else {
      const ci = c.ci && c.ci.reachedPct;
      const ciStr = (ci && Number.isFinite(ci[0]) && Number.isFinite(ci[1]) && ci[1] - ci[0] > 1e-9) ? ' (' + dec1(ci[0]) + '–' + dec1(ci[1]) + ' %)' : (prov ? ' ?' : '');
      const disp = pctStr === '0' ? '< 0,1' : (pctStr === '100' ? '> 99,9' : pctStr);   // rounding seam: never the certainty string for an interior share
      head = lbl[base] + ' : atteint ' + disp + ' %' + ciStr;
      // the KM median — « si atteint », SUPPRESSED when S(H) ≥ 0.5 (a reached-only median would be downward-biased)
      med = (c.km && c.km.median != null) ? ' · médiane ' + grp(c.km.median) + ' b' + medCi(c) : ' · médiane non atteinte en ' + grp(v.horizon) + ' b';
      // the censored share, explicit (the honesty point: the median ignores it) — SAME rounding seam as the reached
      // share: censoredN ≥ 1 here by construction, so a near-saturated sample must read « jamais < 0,1 % », never a
      // fabricated « jamais 0 % » (inv 1, the mirror of the seam above).
      const jPct = dec1(100 - reachedPct), jDisp = jPct === '0' ? '< 0,1' : (jPct === '100' ? '> 99,9' : jPct);
      med += ' · jamais ' + jDisp + ' %';
    }
    lines.push(head + med + own);
  }
  const span = fmtDur(v.spanSec);
  lines.push('vs la période échantillonnée' + (span ? ' · sur ' + span : '') + ' · ' + v.version);
  return lines;
}
// the KM-median CI (in bars). The median is an INTEGER-bar statistic, so the bracket is gated on the ROUNDED bounds
// being distinct (not the raw diff) — a sub-bar bootstrap interval like [11.95, 12.05] rounds to « (12–12) », a fake-
// precision zero-width bracket; suppress it (the qfib lo!==hi convention; every other CI uses dec1 so it can't collapse).
/** c a stamped per-base cell {ci} */
function medCi(c: any): string {
  const m = c.ci && c.ci.median;
  if (!(m && Number.isFinite(m[0]) && Number.isFinite(m[1]))) return '';
  const lo = Math.round(m[0]), hi = Math.round(m[1]);
  return hi > lo ? ' (' + grp(lo) + '–' + grp(hi) + ')' : '';
}
function timerulerBox(d: Drawing, ctx: DrawCtx, lines: string[]): CardGeom {
  const x1 = ctx.barToX(d.p1.bar);
  const H = (d._timeruler && d._timeruler.horizon) || timerulerHorizonOf((d as { p1: Anchor, p2: Anchor }));   // pre-stamp fallback = the SAME clamped horizon the committed result uses
  const xT = ctx.barToX(d.p1.bar + H);
  const yA = ctx.priceToY(d.p1.price), yR = Number.isFinite(d.p2.price) ? ctx.priceToY(d.p2.price) : yA;
  return cardGeom(ctx, lines, { xLo: Math.min(x1, xT), xHi: Math.max(x1, xT), xLeft: x1, yLo: Math.min(yA, yR), yHi: Math.max(yA, yR) });
}
const timeruler: RegistryEntry = {
  infinite: true,   // cull-exempt (the floating card + the projected ruler can be on-screen while the anchor bbox is not)
  barExtent: (d) => { const H = timerulerHorizonOf((d as { p1: Anchor, p2: Anchor })); return { b0: Math.round(d.p1.bar), b1: Math.round(d.p1.bar) + H }; },
  priceExtent: () => ({ p0: -1e15, p1: 1e15 }),   // the target line + median ticks project; cull-exempt on price (volcone/nullodds parity)
  screenSize: (d, ctx) => { const s = Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(Number.isFinite(d.p2.price) ? d.p2.price : d.p1.price) - ctx.priceToY(d.p1.price)); return s > 0 ? s : Infinity; },
  render(d, ctx) {
    if (!(Number.isFinite(d.p1.price) && Number.isFinite(d.p1.bar) && Number.isFinite(d.p2.bar))) return [];
    const parts = [];
    const anchorX = barToXf(ctx, d.p1.bar), anchorY = priceToYf(ctx, d.p1.price);
    const v = timerulerFresh(d);
    const H = v ? v.horizon : timerulerHorizonOf((d as { p1: Anchor, p2: Anchor }));
    const xT = barToXf(ctx, d.p1.bar + H);
    if (v && v.status !== 'below-floor') {
      const prov = (v.provisional || v.status === 'pending') ? ' provisional' : '';
      const ry = v.refLevel > 0 ? priceToYf(ctx, v.refLevel) : anchorY;
      // (1) the target level the user drew — a horizontal marker across the horizon span (descriptive, never « objectif »)
      if (v.refLevel > 0) parts.push({ key: 'target', tag: 'line', group: 'fixed', cls: 'timeruler-target' + prov, attrs: { x1: anchorX, y1: ry, x2: xT, y2: ry } });
      // (2) the median-time TICKS — a vertical mark at anchor + KM-median bars (the typical delay). CLOSE = solid (the
      // confirmed reach) + a label; WICK = dashed (the optimistic touch). Only when the median is identified (S(H)<0.5).
      const cell = v.up || v.down;
      const yLo = Math.min(anchorY, ry), yHi = Math.max(anchorY, ry);
      const wickC = cell && cell.wick, closeC = cell && cell.close;
      if (wickC && wickC.km && wickC.km.median != null) { const mx = barToXf(ctx, d.p1.bar + wickC.km.median); parts.push({ key: 'mw', tag: 'line', group: 'fixed', cls: 'timeruler-median-wick' + prov, attrs: { x1: mx, y1: yLo, x2: mx, y2: yHi } }); }
      if (closeC && closeC.km && closeC.km.median != null) {
        const mx = barToXf(ctx, d.p1.bar + closeC.km.median);
        parts.push({ key: 'mc', tag: 'line', group: 'fixed', cls: 'timeruler-median' + prov, attrs: { x1: mx, y1: yLo, x2: mx, y2: yHi } });
        const right = mx < ctx.xR - 48;
        parts.push({ key: 'mcl', tag: 'text', group: 'fixed', cls: 'timeruler-label' + prov, attrs: { x: f1(right ? mx + 4 : mx - 4), y: f1(yLo + 11), 'text-anchor': right ? 'start' : 'end' }, text: grp(closeC.km.median) + ' b' });
      }
    }
    // (3) the ruler baseline (anchor → terminal at the base price) — always, so the 2-click projection shows while computing
    if (v || ctx.selectedId === d.id || ctx.hoverId === d.id) {
      parts.push({ key: 'axis', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'timeruler-axis'), attrs: { x1: anchorX, y1: anchorY, x2: xT, y2: anchorY } });
    }
    // (4) the card
    if (v) {
      const lines = timerulerCardLines(v), b = timerulerBox(d, ctx, lines);
      if (b.onScreen) {   // hide the card once the ruler's bar-span pans off-screen (no « collé au bord »)
        const cardProv = v.provisional || v.status === 'pending' || v.status === 'below-floor';
        parts.push({ key: 'box', tag: 'rect', group: 'pan', cls: 'timeruler-card' + (cardProv ? ' provisional' : '') + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : '')), attrs: { x: f1(b.bx), y: f1(b.by), width: f1(b.w), height: f1(b.h), rx: 4 } });
        for (let i = 0; i < lines.length; i++) parts.push({ key: 'cx' + i, tag: 'text', group: 'pan', cls: 'timeruler-card-text', attrs: { x: f1(b.bx + MEASURE_PAD), y: f1(b.by + 14 + i * MEASURE_LINE_H) }, text: lines[i] });
      }
    }
    // (5) the anchors when selected/hover
    if (ctx.selectedId === d.id || ctx.hoverId === d.id) {
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: anchorX, cy: anchorY, r: 5 } });
      if (Number.isFinite(d.p2.price)) parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: barToXf(ctx, d.p2.bar), cy: priceToYf(ctx, d.p2.price), r: 5 } });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const x1 = ctx.barToX(d.p1.bar), y1 = ctx.priceToY(d.p1.price);
    if (Math.hypot(px - x1, py - y1) <= 9) return 'p1';
    if (Number.isFinite(d.p2.price)) { const x2 = ctx.barToX(d.p2.bar), y2 = ctx.priceToY(d.p2.price); if (Math.hypot(px - x2, py - y2) <= 9) return 'p2'; }
    const v = timerulerFresh(d);
    if (v) { const b = timerulerBox(d, ctx, timerulerCardLines(v)); if (b.onScreen && px >= b.bx && px <= b.bx + b.w && py >= b.by && py <= b.by + b.h) return 'line'; }
    const H = v ? v.horizon : timerulerHorizonOf((d as { p1: Anchor, p2: Anchor }));
    const rx2 = ctx.barToX(d.p1.bar + H);
    if (distToSeg(px, py, x1, y1, rx2, y1) <= 6) return 'line';
    return null;
  },
};

// ── levelaudit / « Mémoire de niveau » (#92) — a full-width price BAND + per-touch markers + census card ────
// The band is defined by its two edge PRICES only (full-width — the bars are vestigial; the census sweeps ALL
// closed bars, so the band renders edge-to-edge like an hline zone, NOT a time-boxed rect). p1/p2 carry the edges
// (order-independent → lo/hi). The stamped Ledger (_levelaudit) is host-computed at commit/drag-settle; render only
// prints. Reference: hline (full-width edges, group 'fixed') + timeruler (the fresh-guard + card idiom).
const levelauditLiveGeom = (d: Drawing): string => Math.min(d.p1.price, d.p2.price) + ',' + Math.max(d.p1.price, d.p2.price);
/** the stamped levelaudit ledger (geom-matched) or null */
const levelauditFresh = (d: Drawing): any => (d._levelaudit && d._levelaudit.geom === levelauditLiveGeom(d)) ? d._levelaudit : null;
const LA_PEN_PX_PER_ATR = 7, LA_PEN_CAP_ATR = 3;   // a touch marker's stub: a screen-space depth glyph (px per ATR of penetration, capped) — the measure-arrowhead convention (a marker, not a price-accurate element)
const laBand = (d: Drawing): { lo: number, hi: number } => ({ lo: Math.min(d.p1.price, d.p2.price), hi: Math.max(d.p1.price, d.p2.price) });
/** col a stamped census column {sorted} */
const laMed = (col: any): number | null => (col && col.sorted && col.sorted.length ? quantile(col.sorted, 0.5) : null);   // a column's descriptive median (null when the column is empty)
const laSigned = (v: number): string => { const s = dec1(Math.abs(v)); return (parseFloat(s.replace(',', '.')) === 0 ? s : (v < 0 ? '−' : '+') + s); };   // signed French decimal (a rounded-to-zero value carries no sign)

// The per-level census floor + the re-arm clearance, INLINED (types.js cannot import levelaudit.js — it pulls
// structure.js → the same module cycle qfib hits, see line 25). BOTH test-pinned to levelaudit.js's exported N_MIN /
// REARM_ATR (drawings.test). The re-arm clearance is the event-definition that SETS n (it groups a visit into ONE
// touch), so — like qfib's termination rule — the card must DISPLAY it (DESIGN §9/D7: the count-defining rule is « the tool »).
const LA_N_MIN = 4, LA_REARM_ATR = 0.5;
// The census card: the band + N contacts, the support/résistance split + the reaction/break COUNTS (never a
// fabricated « X % » on n=4 — DESIGN §9 inv 8/1), the descriptive medians (penetration ATR + range, reaction,
// recovery) + effort (« — » when vol===null, inv 13) + the confirmed-pivot count, then n + ≲nEff + scope + span.
// lo/hi are the live band edges (read from the drawing, not the stamp — full-width, the bars are vestigial).
/** v the stamped levelaudit ledger */
function levelauditCardLines(v: any, lo: number, hi: number, ctx: DrawCtx): string[] {
  const prov = v.provisional ? ' · test en cours' : '';
  const head = 'Mémoire de niveau · ' + ctx.fmt(lo) + '–' + ctx.fmt(hi);
  // the re-arm rule IS the event-definition that sets n (it groups a visit into ONE contact) — displayed + versioned
  // in EVERY state, the qfib « fin = … » precedent (a count-defining rule the user must SEE, not just read in the docs).
  const ruleLine = 'contact = visite entière · ré-armement ' + dec1(LA_REARM_ATR) + ' ATR · ' + v.version;
  if (v.status === 'below-floor') {
    // a touch IN PROGRESS with no settled contact yet must NOT also claim « aucun contact » (a contradiction — the
    // level IS being touched). Distinguish « aucun contact terminé, un test en cours » from a genuinely-never-touched
    // level (the qfib « aucun repli comparable » vs « aucun repli terminé » split). Drop the redundant head suffix then.
    const provNoContact = v.provisional && v.n <= 0;
    const lines = [head + (provNoContact ? '' : prov)];
    lines.push(v.n <= 0
      ? (v.provisional ? 'aucun contact terminé — un test est en cours' : 'aucun contact dans l\'historique échantillonné')
      : grp(v.n) + (v.n > 1 ? ' contacts' : ' contact') + ' < ' + LA_N_MIN + ' — échantillon insuffisant');
    lines.push('vs la période échantillonnée');
    lines.push(ruleLine);
    return lines;
  }
  const c = v.counts, sup = (c.dir && c.dir.above) || 0, res = (c.dir && c.dir.below) || 0;
  const react = (c.outcome && c.outcome.reaction) || 0, brk = (c.outcome && c.outcome['close-break']) || 0;
  const piv = (c.pivotGrade && c.pivotGrade.true) || 0;
  const lines = [head + ' · ' + grp(v.n) + ' contacts' + prov];
  lines.push(grp(sup) + ' en support · ' + grp(res) + ' en résistance · ' + grp(react) + ' réactions · ' + grp(brk) + ' cassures');
  const pen = v.columns.penetrationAtr;
  if (pen) {
    // gate the « étendue » bracket on the DISPLAYED (dec1-rounded) endpoints, not the raw floats — else a tight level
    // whose touches poke to near-identical depths prints a fake-precision « (étendue 0,5–0,5) »/« (0–0) » (the medCi
    // zero-width-bracket doctrine, ~line 727: suppress when the rounded bounds coincide).
    // laMed is null only for an empty column; here `pen` is truthy AND its sorted[] is dereferenced for dmn/dmx
    // just below, so the column is non-empty ⇒ laMed(pen) is a number. Cast away the empty-column null (unreachable).
    const med = (laMed(pen) as number), dmn = dec1(pen.sorted[0]), dmx = dec1(pen.sorted[pen.sorted.length - 1]);
    lines.push('pénétration méd. ' + dec1(med) + ' ATR' + (dmx !== dmn ? ' (étendue ' + dmn + '–' + dmx + ')' : ''));
  }
  // each censorable sub-median discloses its OWN contributing count when fewer than n (atomic-unit, DESIGN §9):
  // récup. drops the recent touches whose RECOVERY_BARS window is still open; effort drops the no-volume touches.
  const subN = (col: any) => (col && col.n > 0 && col.n < v.n) ? ' (sur ' + grp(col.n) + ')' : '';
  const reactCol = v.columns.reactionPct, recCol = v.columns.recoveryPct, effCol = v.columns.effort;
  const rc = laMed(reactCol), rv = laMed(recCol);
  // « rebond » = the bounce from the extreme to the exit (EVERY touch, a break too) — deliberately NOT « réaction »,
  // which is the OUTCOME count above; the word « réaction » here would collide with « N réactions » (a break shows a
  // small rebond yet counts as a cassure, so « 0 réactions … réaction méd. +0,2 % » would read as a contradiction).
  let l4 = rc != null ? 'rebond méd. ' + laSigned(rc) + ' %' + subN(reactCol) : '';
  if (rv != null) l4 += (l4 ? ' · ' : '') + 'récup. méd. ' + laSigned(rv) + ' %' + subN(recCol);
  if (l4) lines.push(l4);
  const ef = laMed(effCol);
  lines.push('effort méd. ' + (ef != null ? '×' + dec1(ef) + subN(effCol) : '—') + ' · pivots confirmés ' + grp(piv) + '/' + grp(v.n));
  const span = fmtDur(v.spanSec);
  lines.push('n ' + grp(v.n) + ' · ≲ ' + grp(v.nEff) + ' indép. · vs la période échantillonnée' + (span ? ' · sur ' + span : ''));
  lines.push(ruleLine);
  return lines;
}
// the card floats at the band's right side, clamped into the pane. The band is full-width, so xLo/xHi span the
// pane (cardOnScreen is always true) — the clamp keeps it readable; by is clamped/flipped around the band by clampBoxY.
function levelauditBox(d: Drawing, ctx: DrawCtx, lines: string[]): CardGeom {
  const { lo, hi } = laBand(d);
  const yLo = ctx.priceToY(lo), yHi = ctx.priceToY(hi);
  return cardGeom(ctx, lines, { xLo: ctx.padX, xHi: ctx.xR, xLeft: ctx.xR - 4, yLo: Math.min(yLo, yHi), yHi: Math.max(yLo, yHi) });
}
const levelauditLines = (d: Drawing, ctx: DrawCtx): string[] => { const { lo, hi } = laBand(d); return levelauditCardLines(levelauditFresh(d), lo, hi, ctx); };   // render + hitTest share ONE card-text derivation
const levelaudit: RegistryEntry = {
  infinite: true,                                            // full-width band + floating card + bar-anchored markers → cull by price only (hline parity)
  barExtent: () => ({ b0: 0, b1: 0 }),
  priceExtent: (d) => { const { lo, hi } = laBand(d); return { p0: lo, p1: hi }; },   // y-cull by the band (a band off the visible price range is culled)
  screenSize: () => Infinity,                                // full-width: never length-culled (price-cull only)
  render(d, ctx) {
    if (!(Number.isFinite(d.p1.price) && Number.isFinite(d.p2.price))) return [];
    const { lo, hi } = laBand(d);
    const yLo = priceToYf(ctx, lo), yHi = priceToYf(ctx, hi);
    const parts = [];
    // (1) the band — a full-width fill + two edge lines (group 'fixed', like hline; never length-culled)
    parts.push({ key: 'fill', tag: 'rect', group: 'fixed', cls: 'levelaudit-fill' + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : '')), attrs: { x: f1(ctx.padX), y: yHi, width: f1(ctx.xR - ctx.padX), height: f1(Math.abs(yLo - yHi)) } });
    parts.push({ key: 'eHi', tag: 'line', group: 'fixed', cls: stateCls(d, ctx, 'levelaudit-edge'), attrs: { x1: f1(ctx.padX), y1: yHi, x2: f1(ctx.xR), y2: yHi } });
    parts.push({ key: 'eLo', tag: 'line', group: 'fixed', cls: stateCls(d, ctx, 'levelaudit-edge'), attrs: { x1: f1(ctx.padX), y1: yLo, x2: f1(ctx.xR), y2: yLo } });
    const v = levelauditFresh(d);
    // (2) per-touch markers — a stub off the NEAR edge into the band, length ∝ penetration (capped, screen-space),
    // colour by outcome (réaction vs cassure). Bar-anchored (group 'pan' — rides the horizontal pan).
    if (v && v.rows && v.status !== 'below-floor') {
      for (let i = 0; i < v.rows.length; i++) {
        const r = v.rows[i];
        const mx = barToXf(ctx, r.barStamp);
        if (mx < ctx.padX - 2 || mx > ctx.xR + 2) continue;   // off-pane markers skipped (the band stays full-width)
        const support = r.dir === 'above';
        const edgeY = support ? yHi : yLo;                    // near edge (top for a support test, bottom for resistance)
        const len = Math.min(LA_PEN_CAP_ATR, Math.max(0, r.penetrationAtr)) * LA_PEN_PX_PER_ATR;
        const tipY = f1(support ? edgeY + len : edgeY - len); // stub points INTO the band (down from hi / up from lo)
        const cls = 'levelaudit-touch ' + (r.outcome === 'close-break' ? 'break' : 'reaction') + (r.pivotGrade ? ' pivot' : '');
        parts.push({ key: 'tk' + i, tag: 'line', group: 'pan', cls, attrs: { x1: mx, y1: f1(edgeY), x2: mx, y2: tipY } });
        parts.push({ key: 'td' + i, tag: 'circle', group: 'pan', cls: cls + ' dot', attrs: { cx: mx, cy: f1(edgeY), r: r.pivotGrade ? 2.6 : 1.8 } });
      }
    }
    // (3) the card
    if (v) {
      const lines = levelauditCardLines(v, lo, hi, ctx), b = levelauditBox(d, ctx, lines);
      if (b.onScreen) {
        const cardProv = v.provisional || v.status === 'below-floor';
        parts.push({ key: 'box', tag: 'rect', group: 'pan', cls: 'levelaudit-card' + (cardProv ? ' provisional' : '') + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : '')), attrs: { x: f1(b.bx), y: f1(b.by), width: f1(b.w), height: f1(b.h), rx: 4 } });
        for (let i = 0; i < lines.length; i++) parts.push({ key: 'cx' + i, tag: 'text', group: 'pan', cls: 'levelaudit-card-text', attrs: { x: f1(b.bx + MEASURE_PAD), y: f1(b.by + 14 + i * MEASURE_LINE_H) }, text: lines[i] });
      }
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    if (!(Number.isFinite(d.p1.price) && Number.isFinite(d.p2.price))) return null;
    const { lo, hi } = laBand(d);
    const yHi = ctx.priceToY(hi), yLo = ctx.priceToY(lo);                 // hi price → smaller y
    const topAnchor = d.p1.price >= d.p2.price ? 'p1' : 'p2', botAnchor = topAnchor === 'p1' ? 'p2' : 'p1';
    if (Math.abs(py - yHi) <= 5) return topAnchor;                        // top edge → resize that anchor
    if (Math.abs(py - yLo) <= 5) return botAnchor;                        // bottom edge → resize the other
    const v = levelauditFresh(d);
    if (v) { const b = levelauditBox(d, ctx, levelauditLines(d, ctx)); if (b.onScreen && px >= b.bx && px <= b.bx + b.w && py >= b.by && py <= b.by + b.h) return 'line'; }
    if (py > yHi && py < yLo) return 'line';                              // band interior → move both edges
    return null;
  },
};

// ── channel / «canal» (two parallel edges + fill) — proves multi-element + polygon fill ──────────
// p1/p2 are the BASE edge's anchors; the parallel edge sits at price + d.width (a price offset). hitTest
// parts: 'p1'/'p2' grab the base anchors (re-aim), 'width' the far edge (change the offset), 'line' the
// base edge (translate the whole channel); the interior stays click-through. Edges resolve by NEAREST
// (not far-first), so the base edge stays grabbable for translate even when the band is < ~6px thin on
// screen (else the far edge would always win the ≤6px test). This vocabulary mirrors the app bridge
// (user-annotations/hit-test.js) so the live event layer and the standalone scene agree.
const channel: RegistryEntry = {
  barExtent: (d) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: Math.max(d.p1.bar, d.p2.bar) }),
  priceExtent: (d) => ({ p0: Math.min(d.p1.price, d.p2.price, d.p1.price + d.width, d.p2.price + d.width), p1: Math.max(d.p1.price, d.p2.price, d.p1.price + d.width, d.p2.price + d.width) }),
  // LOD size = spine length (no merge — parallel channels are distinct). The thin-band → single-edge
  // collapse (band width < ~1px) is a separate render-detail LOD, deferred (channel is engine-only today).
  screenSize: (d, ctx) => Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(d.p2.price) - ctx.priceToY(d.p1.price)),
  render(d, ctx) {
    const x1 = barToXf(ctx, d.p1.bar), x2 = barToXf(ctx, d.p2.bar);
    const yA1 = priceToYf(ctx, d.p1.price), yA2 = priceToYf(ctx, d.p2.price);
    const yB1 = priceToYf(ctx, d.p1.price + d.width), yB2 = priceToYf(ctx, d.p2.price + d.width);
    return [
      // Edges use 'channel-edge' (NOT 'user-line') so arcade getTrendlines/getHorizontalLines don't
      // silently treat a channel as two walls. Give them 'user-line' here only if that's intended.
      { key: 'fill', tag: 'polygon', group: 'pan', cls: 'channel-fill', attrs: { points: `${x1},${yA1} ${x2},${yA2} ${x2},${yB2} ${x1},${yB1}` } },
      { key: 'eA', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'channel-edge'), attrs: { x1, y1: yA1, x2, y2: yA2 } },
      { key: 'eB', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'channel-edge'), attrs: { x1, y1: yB1, x2, y2: yB2 } },
    ];
  },
  hitTest(d, px, py, ctx) {
    const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
    const yA1 = ctx.priceToY(d.p1.price), yA2 = ctx.priceToY(d.p2.price);
    if (Math.hypot(px - x1, py - yA1) <= 9) return 'p1';
    if (Math.hypot(px - x2, py - yA2) <= 9) return 'p2';
    const dBase = distToSeg(px, py, x1, yA1, x2, yA2);
    const dFar = distToSeg(px, py, x1, ctx.priceToY(d.p1.price + d.width), x2, ctx.priceToY(d.p2.price + d.width));
    if (!(Math.min(dBase, dFar) <= 6)) return null;   // NaN-safe (a non-finite coord → null, click-through — not grab-everywhere)
    return dFar < dBase ? 'width' : 'line';   // nearer edge wins → base ('line', translate) stays reachable on a thin band
  },
};

// ── rect / range box (two diagonal corners; the §P2 range-frame Wyckoff tools consume) ───────────
// p1/p2 are opposite corners; the box spans their min/max. hitTest grabs an anchor (resize) or any of the
// 4 EDGES (move) — the interior stays click-through so a box never blocks chart interaction underneath it.
// Class 'user-rect' (NOT 'user-line') so arcade getTrendlines/getHorizontalLines never read it as a wall.
// Box family (rect / ellipse are ONE kind sharing the 2-corner bbox; `shape` selects the SVG primitive —
// 'ellipse' inscribes the ellipse in the same box). Returns the base geometry part {tag, attrs}; the caller
// adds the class + cosmetics. The reconciler recreates the element on the tag flip (rect<->ellipse) when the
// shape is toggled live (reconcile.js keys by part key, re-acquires on a tag change). A `shape`-less drawing
// returns the rect part verbatim → byte-identical to the pre-fusion render.
export function boxGeomPart(d: Drawing, ctx: DrawCtx): { tag: string, attrs: Attrs } {
  const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar), y1 = ctx.priceToY(d.p1.price), y2 = ctx.priceToY(d.p2.price);
  const xl = Math.min(x1, x2), yt = Math.min(y1, y2), w = Math.abs(x2 - x1), h = Math.abs(y2 - y1);
  if (d.shape === 'ellipse') return { tag: 'ellipse', attrs: { cx: f1(xl + w / 2), cy: f1(yt + h / 2), rx: f1(w / 2), ry: f1(h / 2) } };
  return { tag: 'rect', attrs: { x: f1(xl), y: f1(yt), width: f1(w), height: f1(h) } };
}
const rect: RegistryEntry = {
  barExtent: (d) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: Math.max(d.p1.bar, d.p2.bar) }),
  priceExtent: (d) => ({ p0: Math.min(d.p1.price, d.p2.price), p1: Math.max(d.p1.price, d.p2.price) }),
  // LOD size = on-screen bbox diagonal (both endpoints projected). Sub-px in BOTH dims → fade/drop; a thin-but-
  // wide band keeps a large diagonal so it survives — same measure as trendline/channel. No merge (boxes are distinct).
  screenSize: (d, ctx) => Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(d.p2.price) - ctx.priceToY(d.p1.price)),
  render(d, ctx) {
    const g = boxGeomPart(d, ctx);   // rect or ellipse, same bbox
    if (d.color) g.attrs.style = `stroke:${d.color}`;
    addFire(g.attrs, d);
    const parts: Part[] = [{ key: 'rect', tag: g.tag, group: 'pan', cls: stateCls(d, ctx, 'user-rect'), attrs: g.attrs }];
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) {
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(ctx.barToX(d.p1.bar)), cy: f1(ctx.priceToY(d.p1.price)), r: 5 } });
      parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(ctx.barToX(d.p2.bar)), cy: f1(ctx.priceToY(d.p2.price)), r: 5 } });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const x1 = ctx.barToX(d.p1.bar), y1 = ctx.priceToY(d.p1.price);
    const x2 = ctx.barToX(d.p2.bar), y2 = ctx.priceToY(d.p2.price);
    if (Math.hypot(px - x1, py - y1) <= 9) return 'p1';
    if (Math.hypot(px - x2, py - y2) <= 9) return 'p2';
    const xl = Math.min(x1, x2), xr = Math.max(x1, x2), yt = Math.min(y1, y2), yb = Math.max(y1, y2);
    const inX = px >= xl - 6 && px <= xr + 6, inY = py >= yt - 6 && py <= yb + 6;
    if (inY && (Math.abs(px - xl) <= 6 || Math.abs(px - xr) <= 6)) return 'line';   // left / right edge
    if (inX && (Math.abs(py - yt) <= 6 || Math.abs(py - yb) <= 6)) return 'line';   // top / bottom edge
    return null;
  },
};

// ── measure / règle (2 anchors; direction-aware zone + arrow + readout) ──────────────────────────
// The daily-driver ruler. Readout = Δprice + Δ% (simple), bar count, log-space %/bar — NEVER an angle
// in degrees (scale-dependent: changes with zoom/pane/log axis — banned product-wide, 2026-06-11 review).
// Host-stamped d._stats = { b0, b1, durSec, volSum|null } adds the REAL elapsed duration (gapped-aware
// epochs) + cumulative volume — commit-time data outside the render ctx (same pattern as the loupe's
// _kids), span-keyed so a mid-drag render shows the pure metrics only and never stale stats.
const dec1 = (v: number): string => {
  const r = Math.round(v * 10) / 10;
  return (Number.isInteger(r) ? String(r) : String(r).replace('.', ','));
};
const grp = (v: number): string => String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');   // thin-space digit grouping (French)
/** Humanized French duration (deterministic buckets; minutes → years). */
export function fmtDur(sec: number): string {
  if (!(sec > 0)) return '';
  if (sec < 5400) return Math.max(1, Math.round(sec / 60)) + ' min';
  if (sec < 172800) {
    let h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
    if (m === 60) { h += 1; m = 0; }              // the last ~30s of an hour round UP — carry, never "1 h 60"
    return m >= 5 ? h + ' h ' + (m < 10 ? '0' : '') + m : h + ' h';
  }
  if (sec < 86400 * 60) return dec1(sec / 86400) + ' j';
  if (sec < 86400 * 730) return dec1(sec / (86400 * 30.44)) + ' mois';
  return dec1(sec / (86400 * 365.25)) + ' ans';
}
/** Compact volume (k/M/Md, French comma). */
export function fmtVolCompact(v: number): string {
  if (!Number.isFinite(v)) return '';
  const a = Math.abs(v);
  if (a >= 1e9) return dec1(v / 1e9) + ' Md';
  if (a >= 1e6) return dec1(v / 1e6) + ' M';
  if (a >= 1e3) return dec1(v / 1e3) + ' k';
  return dec1(v);
}
const MEASURE_LINE_H = 13, MEASURE_CHAR_PX = 6.1, MEASURE_PAD = 6;   // 6.1 ≈ JetBrains Mono 10px advance (0.6em) + a hair of safety — the measure/qfib/nullodds/volcone cards are monospace, so the box hugs the text (not the old 6.2 guess against proportional Inter)
// ONE floating-card geometry for ALL five readout cards (measure / position / qfib / nullodds / volcone): the box
// width from the longest line, the height from the line count, bx clamped into the pane (so a card near an edge stays
// readable), by clamped/flipped by clampBoxY, and `onScreen` — the drawing's x-extent [xLo,xHi] overlaps the pane, so
// the card SHOWS only while its drawing is in view and never stays « collé au bord » after the bars pan away. Callers
// pass the natural left (xLeft) or `center:true` (centre on the span); metrics default to MEASURE_* (position overrides).
export interface CardGeomOpts {
  xLo: number;  // drawing left x-extent (px)
  xHi: number;  // drawing right x-extent (px)
  yLo: number;  // level-band top y (px)
  yHi: number;  // level-band bottom y (px)
  center?: boolean;  // centre the box on [xLo,xHi] (else use xLeft)
  xLeft?: number;  // natural left edge (when not centred)
  charPx?: number;  // per-char advance px (default MEASURE_CHAR_PX)
  pad?: number;  // inner padding px (default MEASURE_PAD)
  lineH?: number;  // line height px (default MEASURE_LINE_H)
}

export type CardGeom = { bx: number, by: number, w: number, h: number, onScreen: boolean };
function cardGeom(ctx: DrawCtx, lines: string[], o: CardGeomOpts): CardGeom {
  let maxLen = 0; for (const l of lines) if (l.length > maxLen) maxLen = l.length;
  const charPx = o.charPx || MEASURE_CHAR_PX, pad = o.pad || MEASURE_PAD, lineH = o.lineH || MEASURE_LINE_H;
  const w = maxLen * charPx + pad * 2, h = lines.length * lineH + 7;
  // CardGeomOpts is a center-XOR-xLeft contract (every caller passes one): when not centred, xLeft is present.
  const left = o.center ? (o.xLo + o.xHi) / 2 - w / 2 : (o.xLeft as number);
  const bx = Math.max(ctx.padX + 4, Math.min(ctx.xR - 4 - w, left));
  const by = clampBoxY(o.yLo, o.yHi, h, ctx);
  return { bx, by, w, h, onScreen: cardOnScreen(o.xLo, o.xHi, ctx) };
}
// The readout text lines — ONE derivation shared by render and the hit-test's box geometry.
export function measureLines(d: Drawing, ctx: DrawCtx): string[] {
  const dp = d.p2.price - d.p1.price;
  const pct = d.p1.price !== 0 ? (dp / Math.abs(d.p1.price)) * 100 : NaN;
  const bars = Math.abs(Math.round(d.p2.bar) - Math.round(d.p1.bar));
  const sign = dp >= 0 ? '+' : '−';
  const signed = (str: string) => (parseFloat(str.replace(',', '.')) === 0 ? str : sign + str);   // a rounded-to-zero metric carries no sign
  const lines = [];
  const pctStr = Number.isFinite(pct) ? (Math.abs(pct) >= 10 ? dec1(Math.abs(pct)) : (Math.round(Math.abs(pct) * 100) / 100).toString().replace('.', ',')) : null;
  lines.push(sign + ctx.fmt(Math.abs(dp)) + (pctStr !== null ? ' (' + signed(pctStr) + ' %)' : ''));
  const s = d._stats && d._stats.b0 === Math.round(Math.min(d.p1.bar, d.p2.bar)) && d._stats.b1 === Math.round(Math.max(d.p1.bar, d.p2.bar)) ? d._stats : null;
  let l2 = bars + (bars > 1 ? ' barres' : ' barre');
  if (s && s.durSec > 0) l2 += ' · ' + fmtDur(s.durSec);
  if (bars >= 1 && d.p1.price > 0 && d.p2.price > 0) l2 += ' · ' + signed(dec1(Math.abs(Math.log(d.p2.price / d.p1.price) / bars) * 100)) + ' %/b';
  lines.push(l2);
  if (s && Number.isFinite(s.volSum)) lines.push('vol ' + fmtVolCompact(s.volSum));
  // #96 Règle percentile — the historical rank of the move, host-stamped on d._rank (computeMeasureRank),
  // validated against LIVE geometry (bars + prices) so a mid-drag never prints a stale rank. The « rang » is
  // a DESCRIPTIVE percentile, never a forecast; n + ≲effective-N + « 2 ans » + the « fenêtres chevauchantes »
  // caveat are on-screen (the honesty doctrine); « ? » = provisional grammar when the sample is too thin.
  const rk = d._rank;
  if (rk && rk.geom === measureRankGeom((d as { p1: Anchor, p2: Anchor }))) {
    const dirW = rk.dir === 'down' ? 'baisses' : 'hausses', pR = Math.round(rk.pct), span = fmtDur(rk.spanSec);
    const rankPhrase = pR >= 100 ? '≥p99' : (pR <= 0 ? '≤p1' : 'p' + pR);   // never a fabricated « p100 »/« p0 » at the edges
    // n + ≲effective-N is the SAME honest line for pending + ok (nEff is sync on the point now, never tail-inverting).
    const neffLine = 'n ' + grp(rk.n) + ' · ≲ ' + grp(rk.nEff) + ' indép.' + (span ? ' · ' + span : '');
    if (rk.status === 'saturated') {                         // beyond every observed move — never a confident p100 (p100–100)
      lines.push('plus forte que toutes les ' + dirW + ' de ' + rk.H + ' b observées');
      lines.push(neffLine);
    } else if (rk.status === 'pending') {                    // band computing off-thread — rank + n + (sync) effective-N now; « (…) » = band filling in
      const band = (pR > 0 && pR < 100) ? ' (…)' : '';
      lines.push('rang ' + rankPhrase + band + ' des ' + dirW + ' de ' + rk.H + ' b');
      lines.push(neffLine);
    } else if (rk.status === 'ok') {
      // 90 % bootstrap band ON THE RANK — interior only: at the edges « ≥p99 »/« ≤p1 » already carries the humility.
      // The band endpoints are CLAMPED to the interior [1,99]: 0 and 100 are reserved sentinels (≤p1/≥p99 + the
      // saturated « plus forte que toutes »), so a band must never fabricate « p100 »/« p0 ». Hidden when degenerate.
      let band = '';
      if (pR > 0 && pR < 100 && rk.ci) {
        const blo = Math.min(99, Math.max(1, Math.round(rk.ci.lo))), bhi = Math.min(99, Math.max(1, Math.round(rk.ci.hi)));
        if (blo !== bhi) band = ' (p' + blo + '–' + bhi + ')';
      }
      lines.push('rang ' + rankPhrase + band + ' des ' + dirW + ' de ' + rk.H + ' b');
      lines.push(neffLine);
    } else {                                                 // below floor — « ? » provisional grammar + an explicit caveat
      lines.push('rang ' + rankPhrase + ' ? · ' + dirW + ' de ' + rk.H + ' b');
      lines.push('indicatif — échantillon faible (n ' + grp(rk.n) + ')');
    }
  }
  return lines;
}
// Readout box geometry (px) — shared by render + hitTest so the box IS its own hit target.
function measureBox(d: Drawing, ctx: DrawCtx, lines: string[]): { x1: number, y1: number, x2: number, y2: number, up: boolean } & CardGeom {
  // the arrow/zone need x1/y1/x2/y2/up (the only card that reuses the box's anchor coords); the rest is shared cardGeom
  // (centred box, clampBoxY flip, the onScreen-when-the-span-is-in-view guard — #96's 4-5 line cartouche included).
  const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
  const y1 = ctx.priceToY(d.p1.price), y2 = ctx.priceToY(d.p2.price);
  return { x1, y1, x2, y2, up: d.p2.price >= d.p1.price, ...cardGeom(ctx, lines, { xLo: Math.min(x1, x2), xHi: Math.max(x1, x2), center: true, yLo: Math.min(y1, y2), yHi: Math.max(y1, y2) }) };
}
const measure: RegistryEntry = {
  // CULL EXEMPTION (loupe parity): the readout cartouche floats above/below the zone AND clamps
  // horizontally into the viewport — it can be on screen while the anchors' data-space bbox is not.
  // Measures are few per chart → always-render beats a wrong vanish (same ruling as the loupe).
  infinite: true,
  barExtent: (d) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: Math.max(d.p1.bar, d.p2.bar) }),
  priceExtent: () => ({ p0: -1e15, p1: 1e15 }),
  screenSize: (d, ctx) => Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(d.p2.price) - ctx.priceToY(d.p1.price)),
  render(d, ctx) {
    const lines = measureLines(d, ctx);
    const g = measureBox(d, ctx, lines);
    const dir = g.up ? ' up' : ' dn';
    const parts = [];
    parts.push({ key: 'zone', tag: 'rect', group: 'pan', cls: stateCls(d, ctx, 'user-measure-zone') + dir,
      attrs: { x: f1(Math.min(g.x1, g.x2)), y: f1(Math.min(g.y1, g.y2)), width: f1(Math.abs(g.x2 - g.x1)), height: f1(Math.abs(g.y2 - g.y1)) } });
    parts.push({ key: 'arrow', tag: 'line', group: 'pan', cls: 'user-measure-arrow' + dir, attrs: { x1: f1(g.x1), y1: f1(g.y1), x2: f1(g.x2), y2: f1(g.y2) } });
    // arrowhead at p2 (pure decoration in SCREEN space — not a measured angle)
    const a = Math.atan2(g.y2 - g.y1, g.x2 - g.x1), s = 7;
    parts.push({ key: 'head', tag: 'polygon', group: 'pan', cls: 'user-measure-head' + dir, attrs: {
      points: `${f1(g.x2)},${f1(g.y2)} ${f1(g.x2 - s * Math.cos(a - 0.45))},${f1(g.y2 - s * Math.sin(a - 0.45))} ${f1(g.x2 - s * Math.cos(a + 0.45))},${f1(g.y2 - s * Math.sin(a + 0.45))}` } });
    if (g.onScreen) {   // hide the readout card once the measured span pans off-screen (no « collé au bord »)
      parts.push({ key: 'box', tag: 'rect', group: 'pan', cls: 'user-measure-box' + dir + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : '')), attrs: { x: f1(g.bx), y: f1(g.by), width: f1(g.w), height: f1(g.h), rx: 4 } });
      for (let i = 0; i < lines.length; i++) {
        parts.push({ key: 'tx' + i, tag: 'text', group: 'pan', cls: 'user-measure-text', attrs: { x: f1(g.bx + MEASURE_PAD), y: f1(g.by + 14 + i * MEASURE_LINE_H) }, text: lines[i] });
      }
    }
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) {
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(g.x1), cy: f1(g.y1), r: 5 } });
      parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(g.x2), cy: f1(g.y2), r: 5 } });
    }
    return parts;
  },
  // anchors → resize; zone interior or readout box → whole-measure translate. (Unlike rect, the interior
  // grabs: a measure is an overlay you reposition, not a frame around content.)
  hitTest(d, px, py, ctx) {
    const g = measureBox(d, ctx, measureLines(d, ctx));
    if (Math.hypot(px - g.x1, py - g.y1) <= 9) return 'p1';
    if (Math.hypot(px - g.x2, py - g.y2) <= 9) return 'p2';
    if (g.onScreen && px >= g.bx && px <= g.bx + g.w && py >= g.by && py <= g.by + g.h) return 'line';
    const xl = Math.min(g.x1, g.x2) - 2, xr = Math.max(g.x1, g.x2) + 2;
    const yt = Math.min(g.y1, g.y2) - 2, yb = Math.max(g.y1, g.y2) + 2;
    if (px >= xl && px <= xr && py >= yt && py <= yb) return 'line';
    return null;
  },
};

// ── range3 / projection de plage (#49) — Price / Date / Date&Price range : ONE kind + `mode` ──────
// Three TradingView range projectors fused behind d.mode: 'price' = bande de prix (Δprix/Δ%), 'date' =
// bande de temps (barres + durée), 'both' = cadre avec les quatre mesures. Same direction tint (up/dn),
// floating card + real-duration stamp (_stats.durSec, host-stamped, gapped-aware) as the measure ruler —
// but the PLAIN projector: no %/bar, no volume, no #96 rank, NEVER an angle in degrees (banned 2026-06-11).
// All three modes share ONE bounding box; the mode selects which edges/arrow/readout render (DRY).
function range3Lines(d: Drawing, ctx: DrawCtx): string[] {
  const mode = d.mode || 'both';
  const lines = [];
  if (mode === 'price' || mode === 'both') {
    const dp = d.p2.price - d.p1.price;
    const pct = d.p1.price !== 0 ? (dp / Math.abs(d.p1.price)) * 100 : NaN;
    const sign = dp >= 0 ? '+' : '−';
    const signed = (str: string) => (parseFloat(str.replace(',', '.')) === 0 ? str : sign + str);   // a rounded-to-zero metric carries no sign
    const pctStr = Number.isFinite(pct) ? (Math.abs(pct) >= 10 ? dec1(Math.abs(pct)) : (Math.round(Math.abs(pct) * 100) / 100).toString().replace('.', ',')) : null;
    lines.push(sign + ctx.fmt(Math.abs(dp)) + (pctStr !== null ? ' (' + signed(pctStr) + ' %)' : ''));
  }
  if (mode === 'date' || mode === 'both') {
    const bars = Math.abs(Math.round(d.p2.bar) - Math.round(d.p1.bar));
    let l = bars + (bars > 1 ? ' barres' : ' barre');
    // real elapsed duration only once host-stamped AND the geometry still matches (a mid-drag never shows a stale span)
    const s = d._stats && d._stats.b0 === Math.round(Math.min(d.p1.bar, d.p2.bar)) && d._stats.b1 === Math.round(Math.max(d.p1.bar, d.p2.bar)) ? d._stats : null;
    if (s && s.durSec > 0) l += ' · ' + fmtDur(s.durSec);
    lines.push(l);
  }
  return lines;
}
// Box + floating-card geometry (px) — shared by render + hitTest so the card IS its own hit target (measure parity).
function range3Box(d: Drawing, ctx: DrawCtx, lines: string[]): { x1: number, y1: number, x2: number, y2: number, xLo: number, xHi: number, yLo: number, yHi: number, up: boolean } & CardGeom {
  const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
  const y1 = ctx.priceToY(d.p1.price), y2 = ctx.priceToY(d.p2.price);
  const xLo = Math.min(x1, x2), xHi = Math.max(x1, x2), yLo = Math.min(y1, y2), yHi = Math.max(y1, y2);
  return { x1, y1, x2, y2, xLo, xHi, yLo, yHi, up: d.p2.price >= d.p1.price,
    ...cardGeom(ctx, lines, { xLo, xHi, center: true, yLo, yHi }) };
}
const range3: RegistryEntry = {
  // CULL EXEMPTION (measure parity): the readout card floats + clamps into the viewport — it can be on
  // screen while the anchors' data bbox is not. Few per chart → always-render beats a wrong vanish.
  infinite: true,
  barExtent: (d) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: Math.max(d.p1.bar, d.p2.bar) }),
  priceExtent: () => ({ p0: -1e15, p1: 1e15 }),
  screenSize: (d, ctx) => Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(d.p2.price) - ctx.priceToY(d.p1.price)),
  render(d, ctx) {
    const mode = d.mode || 'both';
    const showPrice = mode === 'price' || mode === 'both', showDate = mode === 'date' || mode === 'both';
    const lines = range3Lines(d, ctx);
    const g = range3Box(d, ctx, lines);
    const dir = g.up ? ' up' : ' dn';
    const W = Math.abs(g.xHi - g.xLo), H = Math.abs(g.yHi - g.yLo);
    const xm = (g.xLo + g.xHi) / 2, ym = (g.yLo + g.yHi) / 2, HS = 6;   // arrowhead size (SCREEN px — pure decoration, not a measured angle)
    const parts = [];
    // translucent band (all modes share the bounding box; the edges/arrow below select the presentation)
    parts.push({ key: 'fill', tag: 'rect', group: 'pan', cls: stateCls(d, ctx, 'range3-fill') + dir,
      attrs: { x: f1(g.xLo), y: f1(g.yLo), width: f1(W), height: f1(H) } });
    if (showPrice) {   // top + bottom horizontal edges + a vertical double-arrow (Δprice)
      parts.push({ key: 'eT', tag: 'line', group: 'pan', cls: 'range3-edge' + dir, attrs: { x1: f1(g.xLo), y1: f1(g.yLo), x2: f1(g.xHi), y2: f1(g.yLo) } });
      parts.push({ key: 'eB', tag: 'line', group: 'pan', cls: 'range3-edge' + dir, attrs: { x1: f1(g.xLo), y1: f1(g.yHi), x2: f1(g.xHi), y2: f1(g.yHi) } });
      parts.push({ key: 'av', tag: 'line', group: 'pan', cls: 'range3-arrow' + dir, attrs: { x1: f1(xm), y1: f1(g.yLo), x2: f1(xm), y2: f1(g.yHi) } });
      parts.push({ key: 'avT', tag: 'polygon', group: 'pan', cls: 'range3-head' + dir, attrs: { points: `${f1(xm)},${f1(g.yLo)} ${f1(xm - HS * 0.7)},${f1(g.yLo + HS)} ${f1(xm + HS * 0.7)},${f1(g.yLo + HS)}` } });
      parts.push({ key: 'avB', tag: 'polygon', group: 'pan', cls: 'range3-head' + dir, attrs: { points: `${f1(xm)},${f1(g.yHi)} ${f1(xm - HS * 0.7)},${f1(g.yHi - HS)} ${f1(xm + HS * 0.7)},${f1(g.yHi - HS)}` } });
    }
    if (showDate) {   // left + right vertical edges + a horizontal double-arrow (barres / durée)
      parts.push({ key: 'eL', tag: 'line', group: 'pan', cls: 'range3-edge' + dir, attrs: { x1: f1(g.xLo), y1: f1(g.yLo), x2: f1(g.xLo), y2: f1(g.yHi) } });
      parts.push({ key: 'eR', tag: 'line', group: 'pan', cls: 'range3-edge' + dir, attrs: { x1: f1(g.xHi), y1: f1(g.yLo), x2: f1(g.xHi), y2: f1(g.yHi) } });
      parts.push({ key: 'ah', tag: 'line', group: 'pan', cls: 'range3-arrow' + dir, attrs: { x1: f1(g.xLo), y1: f1(ym), x2: f1(g.xHi), y2: f1(ym) } });
      parts.push({ key: 'ahL', tag: 'polygon', group: 'pan', cls: 'range3-head' + dir, attrs: { points: `${f1(g.xLo)},${f1(ym)} ${f1(g.xLo + HS)},${f1(ym - HS * 0.7)} ${f1(g.xLo + HS)},${f1(ym + HS * 0.7)}` } });
      parts.push({ key: 'ahR', tag: 'polygon', group: 'pan', cls: 'range3-head' + dir, attrs: { points: `${f1(g.xHi)},${f1(ym)} ${f1(g.xHi - HS)},${f1(ym - HS * 0.7)} ${f1(g.xHi - HS)},${f1(ym + HS * 0.7)}` } });
    }
    if (g.onScreen) {   // hide the readout card once the projected span pans off-screen (no « collé au bord »)
      parts.push({ key: 'box', tag: 'rect', group: 'pan', cls: 'range3-box' + dir + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : '')), attrs: { x: f1(g.bx), y: f1(g.by), width: f1(g.w), height: f1(g.h), rx: 4 } });
      for (let i = 0; i < lines.length; i++) parts.push({ key: 'tx' + i, tag: 'text', group: 'pan', cls: 'range3-text', attrs: { x: f1(g.bx + MEASURE_PAD), y: f1(g.by + 14 + i * MEASURE_LINE_H) }, text: lines[i] });
    }
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) {
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(g.x1), cy: f1(g.y1), r: 5 } });
      parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(g.x2), cy: f1(g.y2), r: 5 } });
    }
    return parts;
  },
  // anchors → resize; band interior or readout card → whole-projection translate (measure parity).
  hitTest(d, px, py, ctx) {
    const g = range3Box(d, ctx, range3Lines(d, ctx));
    if (Math.hypot(px - g.x1, py - g.y1) <= 9) return 'p1';
    if (Math.hypot(px - g.x2, py - g.y2) <= 9) return 'p2';
    if (g.onScreen && px >= g.bx && px <= g.bx + g.w && py >= g.by && py <= g.by + g.h) return 'line';
    if (px >= g.xLo - 2 && px <= g.xHi + 2 && py >= g.yLo - 2 && py <= g.yHi + 2) return 'line';
    return null;
  },
};

// ── pen / freehand (polyline with per-drawing LOD) ───────────────────────────────────────────────
// A pen stroke can carry thousands of points. The render simplifies to ~screen resolution: consecutive
// points closer than PEN_MIN_PX on screen collapse. (A future upgrade caches a Ramer–Douglas–Peucker
// result keyed by pixel tolerance — the per-drawing analog of the candle LOD bucket cache.)
const PEN_MIN_PX = 0.75;
const pen: RegistryEntry = {
  barExtent(d) { let b0 = Infinity, b1 = -Infinity; for (const p of d.points) { if (p.bar < b0) b0 = p.bar; if (p.bar > b1) b1 = p.bar; } return { b0, b1 }; },
  priceExtent(d) { let p0 = Infinity, p1 = -Infinity; for (const p of d.points) { if (p.price < p0) p0 = p.price; if (p.price > p1) p1 = p.price; } return { p0, p1 }; },
  // LOD size = the stroke's on-screen bbox diagonal (one pass over the points). Composes with the existing
  // per-point simplification (sub-0.75px points collapse): point-level detail + whole-stroke removal at zoom-out.
  screenSize(d, ctx) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of d.points) { const x = ctx.barToX(p.bar), y = ctx.priceToY(p.price); if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    return Math.hypot(x1 - x0, y1 - y0);
  },
  render(d, ctx) {
    const pts = d.points; let dpath = '', lastX = -1e9, lastY = 0, n = 0;
    for (let i = 0; i < pts.length; i++) {
      const x = ctx.barToX(pts[i].bar), y = ctx.priceToY(pts[i].price);
      if (i === pts.length - 1 || i === 0 || Math.abs(x - lastX) >= PEN_MIN_PX || Math.abs(y - lastY) >= PEN_MIN_PX) {
        dpath += (n++ === 0 ? 'M' : 'L') + f1(x) + ' ' + f1(y); lastX = x; lastY = y;
      }
    }
    // pen family: style 'highlighter' = thick translucent (a CSS modifier class — the geometry is identical,
    // so the engine path build is shared). Default 'pen' (thin opaque) is byte-identical to the pre-fusion class.
    const base = d.style === 'highlighter' ? 'user-pen user-pen--hl' : 'user-pen';
    return [{ key: 'path', tag: 'path', group: 'pan', cls: stateCls(d, ctx, base), attrs: { d: dpath, fill: 'none' } }];
  },
  hitTest(d, px, py, ctx) {
    const pts = d.points;
    if (!pts || pts.length === 0) return null;   // mirrors the bridge's guard (corrupt/half-built line)
    // 1-point stroke (decoded/corrupt edge case): point proximity, so it stays hoverable/erasable — a
    // segment-only test would return null forever and leave an undeletable ghost. Mirrored in the app
    // bridge (user-annotations/hit-test.js penHit).
    if (pts.length === 1) return Math.hypot(px - ctx.barToX(pts[0].bar), py - ctx.priceToY(pts[0].price)) <= 6 ? 'path' : null;
    for (let i = 1; i < pts.length; i++) { if (distToSeg(px, py, ctx.barToX(pts[i - 1].bar), ctx.priceToY(pts[i - 1].price), ctx.barToX(pts[i].bar), ctx.priceToY(pts[i].price)) <= 6) return 'path'; }
    return null;
  },
};

// ── text (anchored at a bar/price; data-space sizing → scales with zoom, or px-locked) ───────────
// Size model: fontPx is the size in px AT anchorPitch (the candle pitch px/bar when it was last set).
// scaleLock pins the label to px; otherwise font-size scales with the LIVE candle pitch so the label
// grows/shrinks WITH the chart and stays crisp (explicit per-render font-size — not a blurry group
// transform). Phase-3 LOD drops sub-pixel labels; the clamp here only guards degenerate sizes.
// Multi-line: one <text> part per '\n' line (reconcile parts are flat — no nested tspans). bbox is
// ESTIMATED (maxLineLen × fontSize × TEXT_ADV) — no DOM measure, so render/hit-test stay pure + headless.
// Shared text-sizing helpers (parameter-based, no ctx) so the app registry (scene-types.js) and the
// bridge hit-test (user-annotations/hit-test.js) reuse ONE implementation — no duplicated math.
export const TEXT_LINE_H = 1.25;
const TEXT_DEFAULT_PX = 14, TEXT_MIN_PX = 4, TEXT_MAX_PX = 240, TEXT_ADV = 0.6;
const clampN = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
// Font size px: scales with candle pitch (px/bar) relative to anchorPitch (the pitch when fontPx was
// set) so the label grows/shrinks WITH the chart, unless scaleLock pins it. Degenerate pitch/anchorPitch
// /fontPx → fixed fontPx. Clamp guards degenerate sizes (Phase-3 LOD does the real <3px DROP).
// Raw (UNCLAMPED) rendered font px — scales with candle pitch unless scaleLock/degenerate pins it to fontPx.
// LOD size-cull reads the RAW value (text.screenSize) so a scale-with-zoom label that shrinks below the
// [4,240] render clamp still fades/drops; the clamp would otherwise floor it at 4px → never sub-3px → never culled.
/** d the drawing; pitch px/bar */
export function textFontPxRaw(d: Drawing, pitch: number): number {
  const base = Number.isFinite(d.fontPx) ? d.fontPx : TEXT_DEFAULT_PX;
  return (d.scaleLock || !(d.anchorPitch > 0) || !(pitch > 0)) ? base : base * pitch / d.anchorPitch;
}
// Rendered font size px, clamped to the drawable range (degenerate-size guard; LOD does the real <3px drop).
/** d the drawing; pitch px/bar */
export function textFontPx(d: Drawing, pitch: number): number { return clampN(textFontPxRaw(d, pitch), TEXT_MIN_PX, TEXT_MAX_PX); }
export function textLines(d: Drawing): string[] { return String(d.text == null ? '' : d.text).split('\n'); }
export function textAnchor(d: Drawing): string { return d.align === 'center' ? 'middle' : d.align === 'right' ? 'end' : 'start'; }
// Estimated screen bbox at anchor (x,y) for font size fs — no DOM measure (pure/headless). The first
// line's baseline sits at y, so the box starts ~fs above it; anchor middle/end shift x0 left.
/** fs font px */
export function textBox(d: Drawing, x: number, y: number, fs: number): { x0: number, top: number, w: number, h: number } {
  const lines = textLines(d);
  let maxLen = 0; for (let i = 0; i < lines.length; i++) if (lines[i].length > maxLen) maxLen = lines[i].length;
  const w = Math.max(fs, maxLen * fs * TEXT_ADV), h = lines.length * fs * TEXT_LINE_H;
  const a = textAnchor(d), x0 = a === 'middle' ? x - w / 2 : a === 'end' ? x - w : x;
  return { x0, top: y - fs, w, h };
}
const pitchOf = (ctx: DrawCtx): number => ctx.barToX(1) - ctx.barToX(0);   // px per bar (barToX is linear in bar)
// Full width of the label box, in BARS, for the spatial index — fixes the cull dropping a wide label whose
// ANCHOR scrolls just off-screen while its BODY is still visible. The box's SCREEN width is
// fs*max(1, maxLen*TEXT_ADV) (== textBox.w); dividing by pitch gives bars. For a scale-with-zoom label
// fs = fontPx*pitch/anchorPitch, so PITCH CANCELS → the bar width is exactly fontPx/anchorPitch*max(1,
// maxLen*TEXT_ADV), independent of zoom (a data-space label owns a fixed data span) — so this is exact at
// every zoom with no ctx. For a scaleLock (fixed-px) label the true bar width is pitch-dependent (a fixed
// box spans more bars zoomed out); anchorPitch is used as the reference → exact at the creation zoom, a
// sane bound elsewhere (Phase-3's per-zoom pass refines scaleLock + the vertical/price box exactly). A
// degenerate anchorPitch (≤0 / missing) or non-positive fontPx → 0 span (the prior point extent) so a
// half-made label can't poison the cull. The clamp on rendered fs is ignored here: where it would bind
// (extreme zoom) the label will be LOD-dropped (a later Phase-3 substep), so the unclamped span only ever
// over-keeps a sliver — never wrongly culls.
export function textBarSpan(d: Drawing): number {
  const anchorPitch = d.anchorPitch;
  if (!(anchorPitch > 0)) return 0;
  const base = (Number.isFinite(d.fontPx) && d.fontPx > 0) ? d.fontPx : TEXT_DEFAULT_PX;
  const lines = textLines(d);
  let maxLen = 0; for (let i = 0; i < lines.length; i++) if (lines[i].length > maxLen) maxLen = lines[i].length;
  return (base / anchorPitch) * Math.max(1, maxLen * TEXT_ADV);
}
const text: RegistryEntry = {
  // Box-covering bar extent (see textBarSpan), align-shifted to match textBox's x0 (start→right of anchor,
  // middle→centered, end→left of anchor). priceExtent stays the anchor point for now: the box's vertical
  // span in PRICE is band-dependent (log y) so it needs the render-time scale — folded into Phase-3's pass.
  barExtent(d) {
    const w = textBarSpan(d);
    return d.align === 'center' ? { b0: d.bar - w / 2, b1: d.bar + w / 2 }
      : d.align === 'right' ? { b0: d.bar - w, b1: d.bar }
        : { b0: d.bar, b1: d.bar + w };
  },
  priceExtent: (d) => ({ p0: d.price, p1: d.price }),
  // LOD size = the RAW (unclamped) rendered font px, so a scale-with-zoom label fades/drops below ~3px
  // (a scaleLock label keeps its fixed px → never size-culled, by design).
  screenSize: (d, ctx) => textFontPxRaw(d, pitchOf(ctx)),
  // 2-D de-overlap merge: the collision cell is the label's BOX, centred and with half-extents (mx,my) →
  // labels merge when their boxes overlap (AABB), not merely when anchors coincide. PAN-INVARIANT: the
  // centre x is bar*slot (absolute, no pan offset; ctx.slot is the bit-stable px/bar, fallback to the pitch
  // for headless ctx), y is priceToY, and the box (mx,my) depends only on font size + text. Reuses textBox
  // (one box-geometry source, shared with render/hit-test). Filled into the caller's out (zero alloc).
  lodCell(d, ctx, out) {
    const slot = ctx.slot > 0 ? ctx.slot : pitchOf(ctx);
    const b = textBox(d, d.bar * slot, ctx.priceToY(d.price), textFontPx(d, slot));
    out.x = b.x0 + b.w / 2; out.y = b.top + b.h / 2; out.mx = b.w / 2; out.my = b.h / 2;
    return out;
  },
  // "+N" badge for a merged-label keeper — a 'pan' part just past the box's right edge, on the first-line
  // baseline (rides the label under pan); class lod-badge (not user-text/user-line) so the arcade ignores it.
  lodBadge(d, ctx, n) {
    const fs = textFontPx(d, pitchOf(ctx)), b = textBox(d, ctx.barToX(d.bar), ctx.priceToY(d.price), fs);
    return { key: 'lodN', tag: 'text', group: 'pan', cls: 'lod-badge', attrs: { x: f1(b.x0 + b.w + 4), y: f1(b.top + fs), 'text-anchor': 'start' }, text: '+' + n };
  },
  render(d, ctx) {
    const fs = textFontPx(d, pitchOf(ctx)), xr = ctx.barToX(d.bar), yr = ctx.priceToY(d.price), cls = stateCls(d, ctx, 'user-text');
    const parts = [];
    if (d.bg) { const b = textBox(d, xr, yr, fs); parts.push({ key: 'bg', tag: 'rect', group: 'pan', cls: 'user-text-bg',
      attrs: { x: f1(b.x0 - 3), y: f1(b.top - 2), width: f1(b.w + 6), height: f1(b.h + 4), rx: 2, fill: d.bg } }); }
    const base: Attrs = { 'font-size': f1(fs), 'text-anchor': textAnchor(d) };
    if (d.color) base.style = 'fill:' + d.color;   // inline style (consistent with the app registry; survives a consumer's CSS .user-text fill)
    if (d.bold) base['font-weight'] = '700';
    if (d.italic) base['font-style'] = 'italic';
    const lines = textLines(d), x = f1(xr);
    for (let i = 0; i < lines.length; i++) {
      parts.push({ key: 'txt' + i, tag: 'text', group: 'pan', cls, attrs: Object.assign({ x, y: f1(yr + i * fs * TEXT_LINE_H) }, base), text: lines[i] });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const b = textBox(d, ctx.barToX(d.bar), ctx.priceToY(d.price), textFontPx(d, pitchOf(ctx)));
    return (px >= b.x0 - 2 && px <= b.x0 + b.w + 2 && py >= b.top - 2 && py <= b.top + b.h + 2) ? 'txt' : null;
  },
};

// ── position / «position» (#13 long, #14 short) — entry + stop + target, R:R + risk-% sizing ─────────
// A TradingView-style Long/Short Position: a box spanning [entryBar, endBar] with THREE price levels —
// entry (p1.price), target (p2.price), stop (d.stop) — a green REWARD zone (entry↔target) over a red RISK
// zone (entry↔stop), plus a readout (R:R, %-moves, position size). ONE kind, `d.side` = 'long'|'short'
// (the two toolbar buttons differ only by side + which level sits above). p1 = entry anchor {bar,price};
// p2 = {endBar, targetPrice}; d.stop = stop price; d.acct/d.riskPct drive the risk-% sizing (defaults
// applied in `positionStats`). Math lives HERE (exported `positionStats`) — one source for render +
// settings + tests, exactly like `measureLines`. HONESTY: pure geometry/arithmetic off the drawn levels;
// the « size » is `account·risk% / (entry−stop)` — a sizing aid, never a claim about a real account.
const POS_ACCT_DEFAULT = 10000, POS_RISK_DEFAULT = 1;   // editable per-position in the settings popup
/** R:R + %-moves + risk-% sizing from the three levels. Pure; NaN-safe (degenerate levels → NaN fields). */
/** returns R:R + %-moves + risk-% sizing (NaN-safe) */
export function positionStats(d: Drawing): any {
  const entry = d.p1.price, target = d.p2.price, stop = d.stop;
  const risk = Math.abs(entry - stop), reward = Math.abs(target - entry);
  const acct = (Number.isFinite(d.acct) && d.acct > 0) ? d.acct : POS_ACCT_DEFAULT;
  const riskPct = (Number.isFinite(d.riskPct) && d.riskPct > 0) ? d.riskPct : POS_RISK_DEFAULT;
  const riskAmt = acct * riskPct / 100;
  const qty = risk > 0 ? riskAmt / risk : NaN;   // units sized so a stop-out loses exactly riskAmt (risk>0 already implies finite entry/stop)
  // upside-down setup: target & stop on the SAME side of entry (e.g. a long whose stop sits ABOVE entry) →
  // the abs-based R:R is positive-but-meaningless. Exposed so the readout flags it in TEXT, not just the .warn box.
  const degen = Number.isFinite(entry) && Number.isFinite(target) && Number.isFinite(stop) && (target - entry) * (stop - entry) > 0;
  return {
    entry, target, stop, side: d.side === 'short' ? 'short' : 'long', risk, reward, degen,
    rr: risk > 0 ? reward / risk : NaN,
    pctStop: (Number.isFinite(entry) && entry !== 0) ? ((stop - entry) / Math.abs(entry)) * 100 : NaN,
    pctTarget: (Number.isFinite(entry) && entry !== 0) ? ((target - entry) / Math.abs(entry)) * 100 : NaN,
    acct, riskPct, riskAmt, qty, rewardAmt: Number.isFinite(qty) ? qty * reward : NaN,   // rewardAmt = forward-API (test-pinned, not yet shown — a future « +$X » reward-currency line)
  };
}
const POS_LINE_H = 13, POS_CHAR_PX = 6.2, POS_PAD = 6;
const spct = (v: number): string => (Number.isFinite(v) ? (v >= 0 ? '+' : '−') + dec1(Math.abs(v)) + ' %' : '—');
/** Readout lines — shared by render + the hit-test box (the box IS a grab target). */
export function positionLines(d: Drawing, ctx: DrawCtx): string[] {
  const s = positionStats(d);
  // §5: on a degenerate (upside-down) setup, SUPPRESS the misleading positive R:R and say WHY in text.
  const lines = [(s.side === 'short' ? 'Vente' : 'Achat') + ' · R:R ' + (s.degen ? '— · stop du mauvais côté' : (Number.isFinite(s.rr) ? dec1(s.rr) : '—'))];
  lines.push('cible ' + spct(s.pctTarget) + ' · stop ' + spct(s.pctStop));
  // risk-% sizing — the ASSUMED account+risk are shown (honest: not a hidden number). Editable per-position
  // is the follow-up; until then these are the transparent defaults.
  if (Number.isFinite(s.qty)) lines.push(dec1(s.riskPct) + ' % de ' + fmtVolCompact(s.acct) + ' → ' + fmtQty(s.qty) + ' u');   // fmtQty (not fmtVolCompact): a sub-1 qty on a high-priced asset must NOT round to « 0 u »
  return lines;
}
function positionBox(d: Drawing, ctx: DrawCtx, lines: string[]): CardGeom {
  const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar), xLo = Math.min(x1, x2), xHi = Math.max(x1, x2);
  const ys = [ctx.priceToY(d.p1.price), ctx.priceToY(d.p2.price), ctx.priceToY(d.stop)];
  return cardGeom(ctx, lines, { xLo, xHi, xLeft: xLo, yLo: Math.min(...ys), yHi: Math.max(...ys), charPx: POS_CHAR_PX, pad: POS_PAD, lineH: POS_LINE_H });
}
const position: RegistryEntry = {
  infinite: true,   // never-culled (measure/loupe parity): the readout box floats above the levels' bbox + positions are few — always-render beats a wrong vanish
  barExtent: (d) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: Math.max(d.p1.bar, d.p2.bar) }),
  priceExtent: () => ({ p0: -1e15, p1: 1e15 }),   // finite cull-exempt sentinel (the floating readout)
  // cull-exempt (infinite), so this is only a coherent "footprint" proxy: entry→end bar × entry→stop price (the risk leg), both anchored at entry — not a mixed diagonal.
  screenSize: (d, ctx) => Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(d.p1.price) - ctx.priceToY(d.stop)),
  render(d, ctx) {
    if (!(Number.isFinite(d.p1.price) && Number.isFinite(d.p2.price) && Number.isFinite(d.stop))) return [];   // corrupt level → render nothing, never NaN attrs in the DOM (3 independent price inputs incl. the separate `stop` scalar)
    const x1 = barToXf(ctx, d.p1.bar), x2 = barToXf(ctx, d.p2.bar);
    const xl = f1(Math.min(x1, x2)), w = f1(Math.abs(x2 - x1));
    const eY = priceToYf(ctx, d.p1.price), tY = priceToYf(ctx, d.p2.price), sY = priceToYf(ctx, d.stop);
    const sel = ctx.selectedId === d.id || ctx.hoverId === d.id;
    const degen = positionStats(d).degen;   // single source (also drives the readout text) — target & stop on the SAME side of entry → upside-down setup: the .warn box + the « stop du mauvais côté » readout both fire
    const parts: Part[] = [
      { key: 'rew', tag: 'rect', group: 'pan', cls: 'user-pos-reward', attrs: { x: xl, y: f1(Math.min(eY, tY)), width: w, height: f1(Math.abs(tY - eY)) } },
      { key: 'rsk', tag: 'rect', group: 'pan', cls: 'user-pos-risk', attrs: { x: xl, y: f1(Math.min(eY, sY)), width: w, height: f1(Math.abs(sY - eY)) } },
      { key: 'entry', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'user-pos-entry'), attrs: { x1, y1: eY, x2, y2: eY } },
      { key: 'tgt', tag: 'line', group: 'pan', cls: 'user-pos-tgt', attrs: { x1, y1: tY, x2, y2: tY } },
      { key: 'stop', tag: 'line', group: 'pan', cls: 'user-pos-stop', attrs: { x1, y1: sY, x2, y2: sY } },
    ];
    {
      const lines = positionLines(d, ctx), b = positionBox(d, ctx, lines);
      if (b.onScreen) {   // hide the R:R readout card once the position's bars pan off-screen (no « collé au bord »)
        parts.push({ key: 'box', tag: 'rect', group: 'pan', cls: 'user-pos-box' + (sel ? ' sel' : '') + (degen ? ' warn' : ''), attrs: { x: f1(b.bx), y: f1(b.by), width: f1(b.w), height: f1(b.h), rx: 4 } });
        for (let i = 0; i < lines.length; i++) parts.push({ key: 'tx' + i, tag: 'text', group: 'pan', cls: 'user-pos-text', attrs: { x: f1(b.bx + POS_PAD), y: f1(b.by + 14 + i * POS_LINE_H) }, text: lines[i] });
      }
    }
    if (sel) {
      parts.push({ key: 'aE', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x1, cy: eY, r: 5 } });   // entry = the LEFT corner (p1.bar) — drag moves the entry bar+price together
      parts.push({ key: 'aT', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x2, cy: tY, r: 5 } });   // target = the RIGHT corner (p2)
      parts.push({ key: 'aS', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x2, cy: sY, r: 5 } });   // stop = a right-side price handle (bar ignored on drag)
    }
    return parts;
  },
  // anchors (at the right edge) resize a level; the readout box or any level line → translate the whole box.
  hitTest(d, px, py, ctx) {
    const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
    const eY = ctx.priceToY(d.p1.price), tY = ctx.priceToY(d.p2.price), sY = ctx.priceToY(d.stop);
    if (Math.hypot(px - x2, py - tY) <= 9) return 'p2';      // target corner (right edge)
    if (Math.hypot(px - x2, py - sY) <= 9) return 'stop';    // stop handle (right edge, price-only)
    if (Math.hypot(px - x1, py - eY) <= 9) return 'p1';      // entry corner (LEFT edge — matches the render + the drag)
    const b = positionBox(d, ctx, positionLines(d, ctx));
    if (b.onScreen && px >= b.bx && px <= b.bx + b.w && py >= b.by && py <= b.by + b.h) return 'line';
    const xl = Math.min(x1, x2) - 4, xr = Math.max(x1, x2) + 4;
    if (px >= xl && px <= xr) { for (const y of [eY, tY, sY]) if (Math.abs(py - y) <= 5) return 'line'; }
    return null;
  },
};

// ── poly / polyligne + triangle (N vertices; open <polyline> or closed <polygon>) ────────────────────────
// ONE kind for the polyline (open, N-click) AND the triangle / closed N-gon, selected by `closed` — which
// flips the part TAG polyline<->polygon (the same reconciler tag-flip idiom the box family uses + tests).
// points = [{bar,price}…]. Class 'user-poly' (NOT 'user-line' → the arcade wall-readers ignore it). hitTest:
// a vertex handle ('v<i>', move that vertex) or any edge ('line', translate the whole poly); interior stays
// click-through (a polygon you reposition, never a fill that blocks the candles). The render SIMPLIFIES to
// screen resolution like pen (sub-0.75px steps collapse); hitTest uses the RAW vertices (exact).
const POLY_MIN_PX = 0.75;
function polyPointsStr(d: Drawing, ctx: DrawCtx): string {
  const pts = d.points; let s = '', lastX = -1e9, lastY = 0, n = 0;
  for (let i = 0; i < pts.length; i++) {
    const x = ctx.barToX(pts[i].bar), y = ctx.priceToY(pts[i].price);
    if (i === pts.length - 1 || i === 0 || Math.abs(x - lastX) >= POLY_MIN_PX || Math.abs(y - lastY) >= POLY_MIN_PX) { s += (n++ ? ' ' : '') + f1(x) + ',' + f1(y); lastX = x; lastY = y; }
  }
  return s;
}
const poly: RegistryEntry = {
  barExtent(d) { let b0 = Infinity, b1 = -Infinity; for (const p of d.points) { if (p.bar < b0) b0 = p.bar; if (p.bar > b1) b1 = p.bar; } return { b0, b1 }; },
  priceExtent(d) { let p0 = Infinity, p1 = -Infinity; for (const p of d.points) { if (p.price < p0) p0 = p.price; if (p.price > p1) p1 = p.price; } return { p0, p1 }; },
  // LOD size = the on-screen bbox diagonal (one pass over the vertices) — a tiny poly fades/drops (pen parity).
  screenSize(d, ctx) { let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity; for (const p of d.points) { const x = ctx.barToX(p.bar), y = ctx.priceToY(p.price); if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; } return Math.hypot(x1 - x0, y1 - y0); },
  render(d, ctx) {
    const attrs: Attrs = { points: polyPointsStr(d, ctx) };
    if (d.color) attrs.style = `stroke:${d.color}`;
    addFire(attrs, d);
    const parts: Part[] = [{ key: 'poly', tag: d.closed ? 'polygon' : 'polyline', group: 'pan', cls: stateCls(d, ctx, 'user-poly'), attrs }];
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) {
      for (let i = 0; i < d.points.length; i++) parts.push({ key: 'v' + i, tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(ctx.barToX(d.points[i].bar)), cy: f1(ctx.priceToY(d.points[i].price)), r: 5 } });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const pts = d.points;
    if (!pts || pts.length === 0) return null;
    for (let i = 0; i < pts.length; i++) if (Math.hypot(px - ctx.barToX(pts[i].bar), py - ctx.priceToY(pts[i].price)) <= 9) return 'v' + i;   // vertex handle
    if (pts.length < 2) return null;
    for (let i = 1; i < pts.length; i++) if (distToSeg(px, py, ctx.barToX(pts[i - 1].bar), ctx.priceToY(pts[i - 1].price), ctx.barToX(pts[i].bar), ctx.priceToY(pts[i].price)) <= 6) return 'line';
    if (d.closed && pts.length >= 3 && distToSeg(px, py, ctx.barToX(pts[pts.length - 1].bar), ctx.priceToY(pts[pts.length - 1].price), ctx.barToX(pts[0].bar), ctx.priceToY(pts[0].price)) <= 6) return 'line';   // the closing edge
    return null;
  },
};

// ── marker / marqueur + drapeau + étiquette de prix + note (single anchor; `variant` selects the glyph) ──
// ONE kind for arrowUp / arrowDown (marqueur ↑/↓) / flag (drapeau) / plabel (étiquette de prix) / note (pin
// with hover text). A fixed-px glyph at one {bar,price} anchor → screenSize Infinity (never length-culled);
// markers STACK, so lodCell/lodBadge merge a dense pile to one keeper + a « +N » badge (hline/text idiom).
// Class 'user-marker' (NOT 'user-line' → arcade-safe). hitTest = the glyph bbox → 'line' (whole-marker drag).
export const MARKER_VARIANTS = ['arrowUp', 'arrowDown', 'flag', 'plabel', 'note'];
const MARKER_HALF = 6, MARKER_LEN = 12, MARKER_CHAR_PX = 6.1;
const markerLabel = (d: Drawing, ctx: DrawCtx): string => (ctx && ctx.fmt ? ctx.fmt(d.price) : String(d.price));   // plabel text = the formatted price
// the glyph's screen bbox around the anchor (x,y) — hitTest target + the +N badge x. Per variant: the arrow
// body sits below/above the anchor, the flag rises above, the plabel box extends right, the note is centred.
function markerBox(d: Drawing, x: number, y: number, ctx: DrawCtx): { x0: number, y0: number, x1: number, y1: number } {
  if (d.variant === 'plabel') { const w = markerLabel(d, ctx).length * MARKER_CHAR_PX + 8; return { x0: x - w / 2 - 2, y0: y - 8, x1: x + w / 2 + 2, y1: y + 8 }; }
  if (d.variant === 'arrowDown') return { x0: x - MARKER_HALF, y0: y - MARKER_LEN, x1: x + MARKER_HALF, y1: y + 3 };
  if (d.variant === 'flag') return { x0: x - 1, y0: y - 16, x1: x + 13, y1: y + 1 };
  if (d.variant === 'note') return { x0: x - 6, y0: y - 6, x1: x + 6, y1: y + 6 };
  return { x0: x - MARKER_HALF, y0: y - 3, x1: x + MARKER_HALF, y1: y + MARKER_LEN };   // arrowUp (default)
}
const markerColor = (attrs: Attrs, d: Drawing): Attrs => { if (d.color) attrs.style = `fill:${d.color};stroke:${d.color}`; return attrs; };
const marker: RegistryEntry = {
  barExtent: (d) => ({ b0: d.bar, b1: d.bar }),
  priceExtent: (d) => ({ p0: d.price, p1: d.price }),
  screenSize: () => Infinity,   // fixed-px glyph: never size-culled; density handled by the stacking merge below
  lodCell: (d, ctx, out) => { const slot = ctx.slot > 0 ? ctx.slot : (ctx.barToX(1) - ctx.barToX(0)); out.x = d.bar * slot; out.y = ctx.priceToY(d.price); if (d.variant === 'plabel') { const w = markerLabel(d, ctx).length * MARKER_CHAR_PX + 8; out.mx = w / 2; } return out; },   // a wide price label declutters by its box half-width (px, like out.x = bar*slot px); fixed glyphs use the default cell
  lodBadge: (d, ctx, n) => { const x = ctx.barToX(d.bar), y = ctx.priceToY(d.price); const b = markerBox(d, x, y, ctx); return { key: 'lodN', tag: 'text', group: 'pan', cls: 'lod-badge', attrs: { x: f1(b.x1 + 3), y: f1(y + 3), 'text-anchor': 'start' }, text: '+' + n }; },
  render(d, ctx) {
    const x = barToXf(ctx, d.bar), y = priceToYf(ctx, d.price);
    const cls = stateCls(d, ctx, 'user-marker user-marker--' + (d.variant || 'arrowUp'));
    const parts: Part[] = [];
    if (d.variant === 'arrowDown') {
      parts.push({ key: 'g', tag: 'polygon', group: 'pan', cls, attrs: markerColor({ points: `${x},${y} ${f1(x - MARKER_HALF)},${f1(y - MARKER_LEN)} ${f1(x + MARKER_HALF)},${f1(y - MARKER_LEN)}` }, d) });
    } else if (d.variant === 'flag') {
      parts.push({ key: 'pole', tag: 'line', group: 'pan', cls, attrs: markerColor({ x1: x, y1: y, x2: x, y2: f1(y - 16) }, d) });
      parts.push({ key: 'flag', tag: 'polygon', group: 'pan', cls, attrs: markerColor({ points: `${x},${f1(y - 16)} ${f1(x + 12)},${f1(y - 13)} ${x},${f1(y - 10)}` }, d) });
    } else if (d.variant === 'plabel') {
      const txt = markerLabel(d, ctx), w = txt.length * MARKER_CHAR_PX + 8;
      parts.push({ key: 'box', tag: 'rect', group: 'pan', cls, attrs: markerColor({ x: f1(x - w / 2), y: f1(y - 7), width: f1(w), height: 14, rx: 2 }, d) });
      parts.push({ key: 'tx', tag: 'text', group: 'pan', cls: 'user-marker-text', attrs: { x, y: f1(y + 3), 'text-anchor': 'middle' }, text: txt });
    } else if (d.variant === 'note') {
      const dot: Part = { key: 'dot', tag: 'circle', group: 'pan', cls, attrs: markerColor({ cx: x, cy: y, r: 5 }, d) };
      if (d.text) dot.titleText = d.text;   // the note's text → a native <title> hover tooltip (never a permanent label)
      parts.push(dot);
      parts.push({ key: 'i', tag: 'text', group: 'pan', cls: 'user-marker-i', attrs: { x, y: f1(y + 3), 'text-anchor': 'middle' }, text: 'i' });
    } else {   // arrowUp (default)
      parts.push({ key: 'g', tag: 'polygon', group: 'pan', cls, attrs: markerColor({ points: `${x},${y} ${f1(x - MARKER_HALF)},${f1(y + MARKER_LEN)} ${f1(x + MARKER_HALF)},${f1(y + MARKER_LEN)}` }, d) });
    }
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) parts.push({ key: 'a', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x, cy: y, r: 4 } });
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const b = markerBox(d, ctx.barToX(d.bar), ctx.priceToY(d.price), ctx);
    return (px >= b.x0 - 2 && px <= b.x1 + 2 && py >= b.y0 - 2 && py <= b.y1 + 2) ? 'line' : null;
  },
};

// ── callout / légende (2 anchors: p1 = cible/pointe, p2 = bulle; + text) ─────────────────────────────────
// A speech-bubble annotation: a rounded box at p2 holds the text, a leader runs from the bubble's NEAREST
// corner to the target p1, and a small tip marks the target. 2-click (cible → bulle); the text rides the
// TextSettings popup (reused). infinite:true (the bubble can be on-screen while the anchors' bbox is not —
// measure/position parity). screenSize:Infinity — the bubble is a FIXED-px box (text-sized), always readable
// regardless of zoom or leader length, so it is NEVER size-culled (marker / scale-locked-text parity, NOT the
// measure/position hypot: a leader-length screenSize would POP the whole readable bubble out when the bubble
// sits near its target). Class 'callout-*' (NOT user-line → arcade-safe). hitTest: p1/p2 handles, the box or
// the leader → 'line' (translate both anchors).
const CALLOUT_CHAR_PX = 6.2, CALLOUT_LINE_H = 14, CALLOUT_PAD = 6;
function calloutBox(d: Drawing, ctx: DrawCtx): { bx: number, by: number, w: number, h: number, lines: string[] } {
  const bx = ctx.barToX(d.p2.bar), by = ctx.priceToY(d.p2.price);
  const lines = textLines(d);   // shared with the text kind (reads d.text, splits on \n)
  let maxLen = 1; for (let i = 0; i < lines.length; i++) if (lines[i].length > maxLen) maxLen = lines[i].length;
  return { bx, by, w: maxLen * CALLOUT_CHAR_PX + CALLOUT_PAD * 2, h: lines.length * CALLOUT_LINE_H + CALLOUT_PAD * 2, lines };
}
// the bubble corner nearest the target (tx,ty) — where the leader attaches (outside the box interior).
/** returns the nearest [x,y] corner */
function calloutAttach(g: { bx: number, by: number, w: number, h: number }, tx: number, ty: number): number[] {
  let best = [g.bx, g.by], bd = Infinity;
  for (const c of [[g.bx, g.by], [g.bx + g.w, g.by], [g.bx, g.by + g.h], [g.bx + g.w, g.by + g.h]]) { const dd = (c[0] - tx) * (c[0] - tx) + (c[1] - ty) * (c[1] - ty); if (dd < bd) { bd = dd; best = c; } }
  return best;
}
const callout: RegistryEntry = {
  infinite: true,
  barExtent: (d) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: Math.max(d.p1.bar, d.p2.bar) }),
  priceExtent: () => ({ p0: -1e15, p1: 1e15 }),   // finite cull-exempt sentinel (the floating bubble — nullodds/position parity)
  screenSize: () => Infinity,   // fixed-px bubble: never size-culled (see header — pop-free, leader-length-independent)
  render(d, ctx) {
    const tx = barToXf(ctx, d.p1.bar), ty = priceToYf(ctx, d.p1.price);
    const g = calloutBox(d, ctx), bx = f1(g.bx), by = f1(g.by);
    const att = calloutAttach(g, tx, ty);
    const parts: Part[] = [
      { key: 'lead', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'callout-leader'), attrs: { x1: tx, y1: ty, x2: f1(att[0]), y2: f1(att[1]) } },
      { key: 'box', tag: 'rect', group: 'pan', cls: stateCls(d, ctx, 'callout-box'), attrs: { x: bx, y: by, width: f1(g.w), height: f1(g.h), rx: 4 } },
    ];
    for (let i = 0; i < g.lines.length; i++) parts.push({ key: 'tx' + i, tag: 'text', group: 'pan', cls: 'callout-text', attrs: { x: f1(g.bx + CALLOUT_PAD), y: f1(g.by + CALLOUT_PAD + 11 + i * CALLOUT_LINE_H) }, text: g.lines[i] });
    parts.push({ key: 'tip', tag: 'circle', group: 'pan', cls: stateCls(d, ctx, 'callout-tip'), attrs: { cx: tx, cy: ty, r: 3 } });
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) {
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: tx, cy: ty, r: 5 } });
      parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: bx, cy: by, r: 5 } });
    }
    return parts;
  },
  hitTest(d, px, py, ctx) {
    const tx = ctx.barToX(d.p1.bar), ty = ctx.priceToY(d.p1.price), g = calloutBox(d, ctx);
    if (Math.hypot(px - tx, py - ty) <= 9) return 'p1';                                  // target handle
    if (Math.hypot(px - g.bx, py - g.by) <= 9) return 'p2';                              // bubble corner handle
    if (px >= g.bx && px <= g.bx + g.w && py >= g.by && py <= g.by + g.h) return 'line'; // the bubble → translate both
    const att = calloutAttach(g, tx, ty);
    if (distToSeg(px, py, tx, ty, att[0], att[1]) <= 6) return 'line';                   // the leader → translate both
    return null;
  },
};

function barToXf(ctx: DrawCtx, bar: number): number { return f1(ctx.barToX(bar)); }
function priceToYf(ctx: DrawCtx, price: number): number { return f1(ctx.priceToY(price)); }

export const REGISTRY = { trendline, hline, fib, channel, pen, text, rect, loupe, measure, range3, vline, position, posladder, qfib, nullodds, volcone, timeruler, levelaudit, poly, marker, callout, pfcount: PF_COUNT_ENGINE.pfcount, pftrend: PF_COUNT_ENGINE.pftrend };   // DP-3 P5: the Wyckoff P&F count/45° kinds (their entries live in pfcounts.ts — ordinal-anchored, pf-slot-only)
