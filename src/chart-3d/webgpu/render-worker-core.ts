// src/chart-3d/webgpu/render-worker-core.ts — the per-page render worker's LOGIC, dependency-injected so it is pure +
// node-testable (no real GPU, no `self`). `render-worker.ts` is the thin entry that wires the REAL deps + `self.
// onmessage`; the test drives `createRenderWorker(mockDeps).handle(msg)`. (Same split as live-worker.ts entry vs its
// scripts/lib/live/*.mjs logic.)
//
// Owns ONE GPUDevice + ONE GpuShared (pipelines compiled ONCE) + a Map<id, {surface, renderer}> — N charts share the
// ONE device + ONE pipeline set (the multi-chart prerequisite, DESIGN-display §7.6); each chart keeps only its own
// canvas surface + per-canvas streams/arenas. Device acquisition is ASYNC, so messages that arrive before it resolves
// QUEUE (in order) and drain once ready; a HARD failure posts 'unavailable' (WebGPU is mandatory → an error state).
// Device LOSS drops every chart + the shared pipelines and posts 'devicelost' (the main thread re-registers).

import type { GpuShared, CanvasRenderer } from './renderer.ts';
import type { Surface } from './surface.ts';
import { assertNeverMain, type GpuFrame, type MorphFrame, type XfadeFrame, type Pack, type PaneDraw, type CompareDraw, type SpatialDraw } from './draw-frame.ts';
import type { ToWorker, FromWorker, ChartId, RedrawCore } from './worker-protocol.ts';
import { makeMsaaPolicy, type MsaaPolicy, type MsaaSchedule, type MsaaCancel } from './msaa-policy.ts';

/** The injected GPU/host seams (real in `render-worker.ts`, mocked in the test). `makeShared`/`makeRenderer` bake in
 *  the surface format constants (SAMPLE_COUNT/DEPTH_FORMAT) so the core stays format-agnostic. */
export type WorkerDeps = {
  createDevice: () => Promise<{ device: GPUDevice; format: GPUTextureFormat } | null>;
  createSurface: (canvas: OffscreenCanvas, device: GPUDevice, format: GPUTextureFormat) => Surface | null;
  makeShared: (device: GPUDevice, format: GPUTextureFormat) => GpuShared;
  makeRenderer: (shared: GpuShared, surface: Surface) => CanvasRenderer;
  drawFrame: (renderer: CanvasRenderer, frame: GpuFrame) => void;
  drawMorphFrame: (renderer: CanvasRenderer, frame: MorphFrame) => void;   // the asset-switch transient cross-fade pass (A3c-3 c)
  drawXfadeFrame: (renderer: CanvasRenderer, frame: XfadeFrame) => void;   // the type-switch crossfade transient pass (DP-3 T3-B)
  drawCells: (renderer: CanvasRenderer, cells: readonly { cellId: string; frame: GpuFrame }[], spatial?: readonly (SpatialDraw & { hostCellId: string })[]) => void;   // P6 S3 §3.5 — the multi-cell scene paint (ONE pass: setRegion per cell + drawCellBody + reset)
  post: (msg: FromWorker) => void;
  schedule?: MsaaSchedule;   // F-c3: the msaa-policy hysteresis timer (default setTimeout; the node test injects a fake — zero-flaky)
  cancel?: MsaaCancel;
  /** TEXT-UNIFY S-B.2 — loads the chrome webfont into the WORKER FontFaceSet (the S-A
   * named contract: bake-before-load would cache fallback glyphs permanently). Resolves
   * true when at least the latin subset is live. OPTIONAL: absent (node tests) ⇒ the
   * text lane stays not-ready and drawTextLabels no-ops cleanly. Armed LAZILY at the
   * first frame that carries a text lane — zero cost while the 'svg' default rules. */
  loadChromeFonts?: () => Promise<boolean>;
};

/** The HEAVY parts of the last 'frame' kept WORKER-RESIDENT so a 'redraw' re-streams 0 main-pack/overlay bytes across
 *  the thread: the renderer's GrowBuffers already hold the GPU copy; this holds the CPU main-pack data (for the
 *  live-tick partial) + the overlay packs (now dirty=false ⇒ the renderer's vPack skips the re-upload). `main` is
 *  KIND-TAGGED in lockstep with GpuFrame['main'] — a 'redraw' whose main.kind ≠ the seeded kind is dropped (a type
 *  swap always re-seeds through a full 'frame'; a mismatch is a stale message — same stance as the epoch guard). */
type CachedMain =
  // DP-3 T1: `style` (the candle-node draw style — 0 candle/1 hollow/2 bar/3 hi-low) is STATIC per full frame (the
  // type doesn't change on a camera move), so it rides the cache like bodyFrac — else a worker redraw rebuilds the
  // prism WITHOUT it and every ohlc/hollow/hi-low reverts to candle on any tilt/autoscale (the seed→redraw gap).
  | { kind: 'prism'; data: Extract<GpuFrame['main'], { kind: 'prism' }>['data']; count: number; bodyFrac: number; style?: number }
  | { kind: 'ribbon'; data: Extract<GpuFrame['main'], { kind: 'ribbon' }>['data']; count: number; halfW: number; color: number[]; lineAlpha: number;
      fill?: { data: Extract<GpuFrame['main'], { kind: 'ribbon' }>['data']; count: number; color: number[]; alpha: number; gradTop?: number; gradBase?: number; color2?: number[]; split?: number };   // P4.3 AREA band fill (absent on LINE); gradTop/gradBase = the P5.2 vertical-gradient extent; DP-3 T2.1 baseline color2/split (all static per full frame → ride the cache)
      // DP-3 T2.1: line-with-markers dot billboards — static per full frame (full-render type), so they ride the cache
      // like fill; a worker redraw omitting them drops every marker on tilt/autoscale (the seed→redraw gap).
      markers?: { data: Extract<GpuFrame['main'], { kind: 'ribbon' }>['data']; count: number; color: number[]; radiusPx: number; sized?: boolean };
      // DP-5 P9: the relief-dot stream + the line-3D slab-depth override + the P5/P9 lattice specs —
      // all static per full frame (full-render types), so they ride the cache like fill/markers; a
      // redraw omitting them drops the dots/mesh on every tilt/autoscale (the seed→redraw gap).
      markers3d?: Extract<GpuFrame['main'], { kind: 'ribbon' }>['markers3d'];
      lineDepth?: number;
      heat?: Extract<GpuFrame['main'], { kind: 'ribbon' }>['heat'];
      surface?: Extract<GpuFrame['main'], { kind: 'ribbon' }>['surface'];
      // V2-1: the STEADY dashed style + its arc stream — static per full frame (gate 2c re-seeds any scale
      // change through a full 'frame'), so both ride the cache; omitting them would revert the stroke to
      // solid on every tilt/autoscale redraw (the seed→redraw gap, the markers precedent).
      dash?: Extract<GpuFrame['main'], { kind: 'ribbon' }>['dash'];
      arc?: Extract<GpuFrame['main'], { kind: 'ribbon' }>['arc'] }
  // DP-3 T2.2 columns: the UP/DOWN streams + colours + depth are STATIC per full frame → ride the cache (halfW is
  // zoom-dependent ⇒ the redraw message carries it). Omitting them would drop the histogram on every worker redraw.
  | { kind: 'quad'; up: { data: Extract<GpuFrame['main'], { kind: 'quad' }>['up']['data']; count: number }; down: { data: Extract<GpuFrame['main'], { kind: 'quad' }>['down']['data']; count: number }; upColor: number[]; downColor: number[]; depth: number; bodyAlpha?: number; boxChrome?: Extract<GpuFrame['main'], { kind: 'quad' }>['boxChrome'] }
  | { kind: 'pfglyph'; x: Extract<GpuFrame['main'], { kind: 'pfglyph' }>['x']; o: Extract<GpuFrame['main'], { kind: 'pfglyph' }>['o']; upColor: number[]; downColor: number[]; strokePx: number }   // DP-3 T4-P3: the X/O cell streams + colours + strokePx ride the cache (halfW rides the redraw)
  | { kind: 'kagi'; thin: Extract<GpuFrame['main'], { kind: 'kagi' }>['thin']; thick: Extract<GpuFrame['main'], { kind: 'kagi' }>['thick']; thinColor: number[]; thickColor: number[]; lineDepth: number };   // DP-3 Kagi: the thin/thick streams + colours + lineDepth ride the cache (the half-widths ride the redraw)
/** L3a — one COMPARE lane's RESIDENT bytes: the ratio-space pack (data/count) + the static-per-full-frame
 *  style (color/alpha). A 'redraw' posts only the fresh vp; the worker recomposes {data,count,color,alpha}
 *  from here + the vp (upload:'skip' ⇒ the resident 'cmp:'+key stream is reused, 0 bytes). SINGLE pack per
 *  key (a compare is ONE draw — NOT the pane occurrence-map). */
type CachedCompare = { data: CompareDraw['data']; count: number; color: number[]; alpha: number };
type FrameCache = { main: CachedMain; overlays: GpuFrame['overlays']; panePacks: Map<string, Pack[]>; comparePacks: Map<string, CachedCompare>; lastPrice?: GpuFrame['lastPrice']; imageMarks?: GpuFrame['imageMarks']; epoch: number };   // epoch = the main-thread cache GENERATION this seed belongs to; a 'redraw' from a newer generation (main invalidated since) is dropped. lastPrice: W3-3 resident line (every redraw re-posts it — live ticks move it). panePacks (DP-4): the sub-pane packs keyed by the pane's stable instance key — a 'redraw' posts GEOMETRY only and recomposes against these (dirty consumed by the seed frame ⇒ every steady redraw skips their re-upload). comparePacks (L3a): the compare lanes' resident packs, same discipline (geom-only redraw). imageMarks (DP-5 P5, review F1): the marks ride the cache EXACTLY as seeded (array | null | undefined preserved — the prune contract keys on field OWNERSHIP) so a camera redraw recomposes them (bitmaps + versions ride ⇒ the renderer re-draws its resident textures, zero re-upload); without this the recomposed frame's absent field let the per-frame prune destroy every mark texture on any tilt/autoscale

/** P6 S3 — one region CELL's residency: the recompose cache + the last fully-COMPOSED frame (drawn as-is
 *  when the cell is absent from a 'cells' message — "absent cells draw from residency") + the per-cell
 *  first-paint flag (§3.3: 'ready' fires per cell). The composed frame SHARES its heavy arrays with the
 *  cache (recompose rebuilds from residents), so this holds no second copy.
 *  `needsFull` (seal p4 HIGH): true from a seed until that seed's bytes actually PAINTED — a delta
 *  recomposed while it is set must promote its uploads to FULL (the [seed,delta] same-message pair
 *  overwrites the seed's composed BEFORE any paint; drawing the delta's 'skip' would bind a stream the
 *  seed never wrote → a blank first cell / stale bytes on a re-seed). Cleared by the post-paint demote. */
type CellCache = { cache: FrameCache; composed: GpuFrame; painted: boolean; needsFull: boolean };

type ChartCtx = { canvas: OffscreenCanvas; surface: Surface; renderer: CanvasRenderer; painted: boolean; cache: FrameCache | null; cellCaches: Map<string, CellCache>; regionOrder: string[] | null; policy: MsaaPolicy };   // canvas kept so a device-loss recovery can rebuild surface+renderer (it can't be re-transferred from the main thread); policy = the per-chart F-c3 lazy-MSAA lifecycle (intent/hysteresis). cellCaches/regionOrder (P6 S3): the per-cell residencies + the ORDERED region ids (solver fold order — the draw order, trap #4; the base no-region path never touches either)

/** DP-4 — index a seed frame's pane packs by instance key × OCCURRENCE (the redraw recomposition's
 *  lookup). A pane is NOT one draw (seal pass-1c HIGH): a multi-series pane (Stochastic %K+%D, MACD
 *  lines + histogram shades) emits SEVERAL draws under ONE instance key, in a stable order (registry
 *  series order; any structural change re-collects ⇒ a full re-seed). A flat last-wins map collapsed
 *  them all onto the final pack on the first redraw. */
const panePacksOf = (p: GpuFrame['panes']): Map<string, Pack[]> => {
  const map = new Map<string, Pack[]>();
  for (const pd of p.draws) {
    const list = map.get(pd.key);
    if (list) list.push(pd.pack); else map.set(pd.key, [pd.pack]);
  }
  return map;
};

/** L3a — index a seed frame's compare packs by key (SINGLE pack per key — a compare is ONE draw, so no
 *  occurrence-map). The redraw recomposition looks each up + remaps it with the fresh vp; color/alpha are
 *  static per full frame ⇒ they ride here (only the vp travels on a redraw — the ribbon-style precedent). */
const comparePacksOf = (compares: GpuFrame['compares']): Map<string, CachedCompare> => {
  const map = new Map<string, CachedCompare>();
  for (const c of compares || []) map.set(c.key, { data: c.data, count: c.count, color: c.color, alpha: c.alpha });
  return map;
};

/** P6 S3 — SEED a residency cache from a full frame (factored VERBATIM from route('frame')'s per-kind
 *  switch so the legacy base cache AND the per-cell caches share ONE seeding; CachedMain in lockstep):
 *  DP-3 T1 style · T2.1 markers · V2-1 dash+arc · DP-5 P9 markers3d/lineDepth/heat/surface · T2.2/T4-P3/
 *  Kagi streams+colours — all static per full frame, so they ride the cache (the seed→redraw gap). */
function seedCacheOf(frame: GpuFrame, epoch: number): FrameCache {
  const md = frame.main;
  const rest = { overlays: frame.overlays, panePacks: panePacksOf(frame.panes), comparePacks: comparePacksOf(frame.compares), lastPrice: frame.lastPrice ?? null, imageMarks: frame.imageMarks, epoch };
  switch (md.kind) {
    case 'prism': return { main: { kind: 'prism', data: md.data, count: md.count, bodyFrac: md.bodyFrac, style: md.style }, ...rest };
    case 'ribbon': return { main: { kind: 'ribbon', data: md.data, count: md.count, halfW: md.halfW, color: md.color, lineAlpha: md.lineAlpha, fill: md.fill, markers: md.markers, markers3d: md.markers3d, lineDepth: md.lineDepth, heat: md.heat, surface: md.surface, dash: md.dash, arc: md.arc }, ...rest };
    case 'quad': return { main: { kind: 'quad', up: md.up, down: md.down, upColor: md.upColor, downColor: md.downColor, depth: md.depth, bodyAlpha: md.bodyAlpha, boxChrome: md.boxChrome }, ...rest };   // D15: the box chrome/body-alpha are RESIDENT (the recompose must not strip them)
    case 'pfglyph': return { main: { kind: 'pfglyph', x: md.x, o: md.o, upColor: md.upColor, downColor: md.downColor, strokePx: md.strokePx }, ...rest };
    case 'kagi': return { main: { kind: 'kagi', thin: md.thin, thick: md.thick, thinColor: md.thinColor, thickColor: md.thickColor, lineDepth: md.lineDepth }, ...rest };
    default: return assertNeverMain((md as { kind: never }).kind);
  }
}

/** P6 S3 — recompose a full GpuFrame from a residency cache + a RedrawCore delta (factored VERBATIM from
 *  route('redraw') so the legacy path AND the 'cells' deltas share ONE recompose). Returns null to DROP
 *  (stale generation · stale kind · a pane/compare key absent from the seed — a re-seeding frame is
 *  coming; reusing the stale cache would draw the WRONG bytes). MUTATES the cache exactly as before:
 *  a live-tick partial lands in the resident main/fill data; a carried fresh pane pack refreshes its
 *  resident slot; a lastPrice rider updates the resident line. `spatial` is the ENVELOPE's concern —
 *  the returned frame carries none (the legacy route spreads the message's; drawCells injects per cell). */
function recomposeFromCache(cache: FrameCache, epoch: number, r: RedrawCore): GpuFrame | null {
  if (cache.epoch !== epoch) return null;              // a STALE-generation delta: the producer invalidated since this seed — a re-seed is coming
  if (cache.main.kind !== r.main.kind) return null;    // a STALE-kind delta: a type swap always re-seeds through a full frame first
  // P4.3 AREA: apply a fill live-tick partial to the RESIDENT fill copy, forward the directive
  // without the floats (the stroke's exact discipline below, at the fill's 18-float stride).
  function applyFillUpload(fill: { data: Float32Array }, fu?: 'skip' | { first: number; len: number; floats?: Float32Array }): 'skip' | { first: number; len: number } | undefined {
    if (fu && typeof fu === 'object') {
      if (fu.floats) fill.data.set(fu.floats, fu.first);
      return { first: fu.first, len: fu.len };
    }
    return fu;
  }
  let upload: 'skip' | { first: number; len: number } | undefined;
  const cu = r.main.upload;
  if (cu && typeof cu === 'object' && 'data' in cache.main) {   // a live-tick PARTIAL: apply the mutated trailing-unit floats to the RESIDENT main data (prism/ribbon only — the quad cache has no single `.data`, and columns full-render so cu is always 'skip')
    if (cu.floats) cache.main.data.set(cu.floats, cu.first);
    upload = { first: cu.first, len: cu.len };
  } else { upload = cu; }                            // 'skip' (reuse) or undefined
  // rebuild the GpuFrame from the RESIDENT cache per its kind (the kind guard above proved r.main matches)
  const rebuilt: GpuFrame['main'] = cache.main.kind === 'prism' && r.main.kind === 'prism'
    ? { kind: 'prism', data: cache.main.data, count: cache.main.count, viewport: r.main.viewport, bodyFrac: cache.main.bodyFrac, widthMode: r.main.widthMode, style: cache.main.style, upload }   // DP-3 T1: style from the resident cache (a camera move never changes the type's draw style)
    : cache.main.kind === 'ribbon' && r.main.kind === 'ribbon'
      ? { kind: 'ribbon', data: cache.main.data, count: cache.main.count, viewport: r.main.viewport, halfW: cache.main.halfW, color: cache.main.color, lineAlpha: cache.main.lineAlpha, upload,
          dash: cache.main.dash, arc: cache.main.arc,   // V2-1: the resident dashed style survives a camera redraw
          fill: cache.main.fill ? { ...cache.main.fill, upload: applyFillUpload(cache.main.fill, r.main.kind === 'ribbon' ? r.main.fillUpload : undefined) } : undefined,
          markers: cache.main.markers ? { ...cache.main.markers, upload } : undefined,   // DP-3 T2.1: markers from the resident cache; upload = the stroke's (always 'skip' — markers full-render, never a live partial → the resident 'main-markers' stream is reused)
          markers3d: cache.main.markers3d ? { ...cache.main.markers3d, upload } : undefined,   // DP-5 P9: relief dots from the resident cache (the 'main-markers-3d' stream is reused)
          lineDepth: cache.main.lineDepth, heat: cache.main.heat, surface: cache.main.surface }   // DP-5: the line-3D z-span + the lattice specs survive the redraw (version-gated uploads = free re-bind)
      : cache.main.kind === 'quad' && r.main.kind === 'quad'
        ? { kind: 'quad', up: cache.main.up, down: cache.main.down, viewport: r.main.viewport, halfW: r.main.halfW, upColor: cache.main.upColor, downColor: cache.main.downColor, depth: cache.main.depth, upload, bodyAlpha: cache.main.bodyAlpha, boxChrome: cache.main.boxChrome }   // DP-3 T2.2: up/down streams + colours + depth from the resident cache; halfW from the redraw (zoom); upload 'skip' (columns full-render); D15: the box chrome/body-alpha survive the recompose
        : cache.main.kind === 'pfglyph' && r.main.kind === 'pfglyph'
          ? { kind: 'pfglyph', x: cache.main.x, o: cache.main.o, viewport: r.main.viewport, halfW: r.main.halfW, strokePx: cache.main.strokePx, upColor: cache.main.upColor, downColor: cache.main.downColor, upload }   // DP-3 T4-P3: X/O streams + colours + strokePx from the resident cache; halfW from the redraw (zoom); upload 'skip' (marks full-render)
          : cache.main.kind === 'kagi' && r.main.kind === 'kagi'
            ? { kind: 'kagi', thin: cache.main.thin, thick: cache.main.thick, viewport: r.main.viewport, thinHalfW: r.main.thinHalfW, thickHalfW: r.main.thickHalfW, thinColor: cache.main.thinColor, thickColor: cache.main.thickColor, lineDepth: cache.main.lineDepth, upload }   // DP-3 Kagi: streams + colours + lineDepth from the resident cache; half-widths from the redraw (zoom); upload 'skip' (full-render)
            : (() => { throw new Error('unreachable: the kind guard proved cache.main.kind === r.main.kind'); })();
  if (r.lastPrice !== undefined) cache.lastPrice = r.lastPrice;   // W3-3: the delta's copy is authoritative (a live tick moved the line)
  // DP-4: recompose the panes — GEOMETRY from the message (rect/halfW/vp are zoom/autoscale-fresh),
  // PACKS from the residency cache (dirty consumed by the seed frame ⇒ zero re-upload on every steady
  // redraw). A PIXEL-BAKED pane (no vp — the chopZone ribbon) CARRIES its fresh pack instead — draw the
  // carried pack AND refresh the resident slot so a later still-view geometry-only redraw reuses the
  // newest bytes. A geometry-only geom whose key is absent from the seed is structurally unreachable
  // (a pane add/remove re-collects ⇒ renderFull re-seeds first) — treat it like the epoch mismatch:
  // DROP, a re-seed is coming.
  const paneDraws: PaneDraw[] = [];
  const occ = new Map<string, number>();              // per-key occurrence cursor — mirrors the producer's stable emission order
  for (const g of r.panes.draws) {
    const i = occ.get(g.key) ?? 0;
    occ.set(g.key, i + 1);
    if (g.pack) {
      // a FRESH (re-collected) pack rides the wire — draw it and refresh ITS occurrence's resident slot
      let list = cache.panePacks.get(g.key);
      if (!list) { list = []; cache.panePacks.set(g.key, list); }
      list[i] = g.pack;
      paneDraws.push(g as PaneDraw);
      continue;
    }
    const pack = cache.panePacks.get(g.key)?.[i];
    if (!pack) return null;
    paneDraws.push({ ...g, pack });
  }
  // L3a: recompose the compare lanes — GEOMETRY (the fresh vp) from the message, the ratio-space PACK
  // (data/count) + the static style (color/alpha) from the residency cache (seeded by the last 'frame').
  // upload:'skip' ⇒ the resident 'cmp:'+key stream is reused (0 bytes, the DP-4 camera redraw). A geom
  // whose key is absent from the seed ⇒ DROP (the inner defensive re-seed stance, the pane precedent).
  const compareDraws: CompareDraw[] = [];
  for (const g of r.compares || []) {
    const rp = cache.comparePacks.get(g.key);
    if (!rp) return null;
    compareDraws.push({ key: g.key, data: rp.data, count: rp.count, vp: g.vp, color: rp.color, alpha: rp.alpha, upload: 'skip' });
  }
  return {
    camParams: r.camParams, clip: r.clip,
    main: rebuilt,
    drawColors: r.drawColors, ovVp: r.ovVp, lineDepth: r.lineDepth,
    overlays: cache.overlays, panes: { flat: r.panes.flat, clip: r.panes.clip, lineDepth: r.panes.lineDepth, draws: paneDraws },
    lastPrice: cache.lastPrice,
    imageMarks: cache.imageMarks,   // DP-5 P5 (review F1): the resident marks recompose onto the fresh affine — camera moves re-draw them (any marks CHANGE goes through setImageMarks → renderFull → a re-seeding 'frame')
    compares: compareDraws,
    // S-D.1: chrome text rides the CORE (never the residency cache) — the legacy redraw and
    // the cells delta recompose it from this ONE site; an absent lane stays absent.
    ...(r.text !== undefined && r.text !== null ? { text: r.text } : {}),
    // ② AXIS-BANDS — same one-site recompose (re-posted whole; absent stays absent).
    ...(r.annotationBands !== undefined && r.annotationBands !== null ? { annotationBands: r.annotationBands } : {}),
  };
}

/** P6 S3 seal p3 — after a composed frame PAINTED, its upload directives demote to 'skip' so a later
 *  residency redraw (the cell absent from the message) re-binds the resident per-cell streams for
 *  0 bytes instead of re-running the seed's full write / a delta's stale partial. Safe by the vData
 *  skip contract: the stream was written at THIS count by the paint that just ran. Overlay/pane packs
 *  need nothing (their dirty flags were consumed by that same paint); imageMarks are version-keyed
 *  (free re-bind); spatial is overridden per message. Mutates the worker-owned composed frame. */
function demoteComposedUploads(f: GpuFrame): void {
  const m = f.main;
  switch (m.kind) {
    case 'prism': m.upload = 'skip'; break;
    case 'ribbon':
      m.upload = 'skip';
      if (m.fill) m.fill.upload = 'skip';
      if (m.markers) m.markers.upload = 'skip';
      if (m.markers3d) m.markers3d.upload = 'skip';
      break;
    case 'quad': m.upload = 'skip'; break;
    case 'pfglyph': m.upload = 'skip'; break;
    case 'kagi': m.upload = 'skip'; break;
    default: assertNeverMain((m as { kind: never }).kind);
  }
  if (f.compares) for (const cd of f.compares) cd.upload = 'skip';   // a seed's compares full-write once, then ride their resident 'cmp:'+key streams
}

/** P6 S3 seal p4 — the inverse of the demote: PROMOTE a recomposed frame's upload directives to FULL
 *  (undefined) for the paint that must write a never-painted seed's bytes (the [seed,delta] pair —
 *  see the needsFull doc on CellCache). The resident cache data already folds any live-tick partial,
 *  so the full write carries the correct final bytes; overlay/pane packs need nothing (the paired
 *  seed's dirty=true packs ride the recomposed frame via cache.overlays and upload on this paint). */
function promoteComposedUploads(f: GpuFrame): void {
  const m = f.main;
  switch (m.kind) {
    case 'prism': m.upload = undefined; break;
    case 'ribbon':
      m.upload = undefined;
      if (m.fill) m.fill.upload = undefined;
      if (m.markers) m.markers.upload = undefined;
      if (m.markers3d) m.markers3d.upload = undefined;
      break;
    case 'quad': m.upload = undefined; break;
    case 'pfglyph': m.upload = undefined; break;
    case 'kagi': m.upload = undefined; break;
    default: assertNeverMain((m as { kind: never }).kind);
  }
  if (f.compares) for (const cd of f.compares) cd.upload = undefined;
}

export function createRenderWorker(deps: WorkerDeps) {
  let device: GPUDevice | null = null;
  let shared: GpuShared | null = null;
  let format: GPUTextureFormat = 'bgra8unorm';
  const charts = new Map<ChartId, ChartCtx>();
  // TEXT-UNIFY S-B.2 — the worker-fonts contract (the S-A named deferral): armed LAZILY
  // at the FIRST frame carrying a text lane (zero cost under the 'svg' default). Until
  // the chrome webfont resolves into self.fonts, every renderer's text verb no-ops
  // (bake-before-load would cache FALLBACK glyphs permanently). Ready flips every LIVE
  // renderer + every future one (register / device-loss rebuild).
  let chromeFonts: 'idle' | 'loading' | 'ready' | 'failed' = 'idle';
  let fontRetries = 0;
  const FONT_RETRY_CAP = 3;   // p1 LOW-6: a permanently-broken font deploy must not re-fetch at gesture rate — after N failures the lane stands down for the session (the SVG voice is the default anyway)
  function armChromeFonts() {
    if (chromeFonts !== 'idle' || !deps.loadChromeFonts) return;
    chromeFonts = 'loading';
    const failed = () => {
      chromeFonts = ++fontRetries >= FONT_RETRY_CAP ? 'failed' : 'idle';
      // S-C LOW-2 — terminal: tell the main thread ONCE so every gpu-voiced chart re-enables its
      // SVG axis voice (the lane would otherwise run permanently blank axes). Posted exactly once
      // by construction: after 'failed', armChromeFonts never re-enters (state is not 'idle').
      if (chromeFonts === 'failed') deps.post({ type: 'fontsfailed' });
    };
    deps.loadChromeFonts().then(
      (ok) => {
        if (!ok) { failed(); return; }   // load failed — re-armable up to the cap (a later text frame retries; the SVG voice is unaffected)
        chromeFonts = 'ready';
        for (const c of charts.values()) c.renderer.setTextFontsReady(true);
        deps.post({ type: 'fontsready' });   // S-B.3b: a static chart re-renders once — its pre-ready text frames no-opped the lane
      },
      failed,
    );
  }
  const maybeArmFonts = (text: GpuFrame['text']): void => { if (text !== undefined && text !== null && text.length > 0) armChromeFonts(); };
  const retained = new Map<ChartId, OffscreenCanvas>();   // device-loss: each chart's OffscreenCanvas (it SURVIVES the loss) kept for the re-acquire rebuild — the canvas can't be re-transferred, so the WORKER owns the recovery
  const queue: ToWorker[] = [];                          // messages received BEFORE the (async) device resolves — drained in order on ready
  let state: 'idle' | 'initializing' | 'ready' | 'failed' = 'idle';

  async function ensureDevice() {
    if (state !== 'idle') return;                        // already initializing / ready / failed
    state = 'initializing';
    try {
      const res = await deps.createDevice();
      if (!res) { state = 'failed'; queue.length = 0; deps.post({ type: 'unavailable' }); return; }   // WebGPU mandatory → an error state (no 2D fallback)
      device = res.device; format = res.format;
      shared = deps.makeShared(device, format);          // can THROW (OOM on the pipeline/buffer allocs) — caught below, mirroring mode3d's createRenderer try/catch
      device.lost.then(onDeviceLost, () => {});          // driver reset / TDR / eviction → drop + re-acquire (the no-op reject handler keeps an unhandled rejection from leaking)
      // device-loss RECOVERY: rebuild every RETAINED chart's surface+renderer from its kept canvas BEFORE the drain (so
      // the queued frames find a live chart). The first acquire finds `retained` empty → a no-op. The canvas survived
      // the loss; only the device-bound resources (textures/buffers/pipelines) were disposed. A rebuild throw → the catch.
      for (const [cid, canvas] of retained) {
        const surf = deps.createSurface(canvas, device, format);
        if (surf) {
          const renderer = deps.makeRenderer(shared, surf);
          if (chromeFonts === 'ready') renderer.setTextFontsReady(true);   // S-B.2: fonts survive a device loss (FontFaceSet is not device-bound) — the rebuilt renderer starts ready
          charts.set(cid, { canvas, surface: surf, renderer, painted: false, cache: null, cellCaches: new Map(), regionOrder: null, policy: makeMsaaPolicy(surf, deps.schedule, deps.cancel) });   // regionOrder resets WITH the renderer (its region state died with the device) — the controller re-posts region() after 'devicelost'
        }
      }
      retained.clear();
      state = 'ready';
    } catch (_e) {
      for (const c of charts.values()) { c.policy.dispose(); try { c.renderer.dispose(); } catch { /* */ } try { c.surface.dispose(); } catch { /* */ } }   // a rebuild that threw mid-loop → dispose the partially-rebuilt charts (+ cancel any pending release timer)
      charts.clear(); retained.clear();                  // terminal 'failed' → no recovery; drop everything (no dead resources/canvases held)
      try { device?.destroy(); } catch { /* */ }         // a device acquired before makeShared threw → release it (mirrors mode3d surf.dispose()+dev.destroy())
      device = null; shared = null; state = 'failed'; queue.length = 0;
      deps.post({ type: 'unavailable' });                // surface the error to the host (else it waits forever for ready/unavailable) + settle this async fn (no unhandled rejection)
      return;
    }
    const drain = queue.splice(0);                       // drain in arrival order (register precedes its frames — postMessage is ordered)
    for (const m of drain) { try { route(m); } catch { /* drop ONE bad message, keep draining the rest (a throwing register/frame must not strand its siblings — matches steady-state per-message isolation) */ } }
  }

  function onDeviceLost(_info: GPUDeviceLostInfo) {
    if (state === 'failed') return;                      // a device that never came up can't be "lost"
    for (const [cid, c] of charts) { c.policy.dispose(); try { c.renderer.dispose(); } catch { /* */ } try { c.surface.dispose(); } catch { /* */ } retained.set(cid, c.canvas); }   // dispose the device-bound resources (+ cancel the pending release timer — the loss already freed the textures) but KEEP the canvas (it survives the loss) for the re-acquire rebuild
    charts.clear();
    try { shared?.dispose(); } catch { /* */ }
    shared = null; device = null; state = 'idle';        // back to idle: the next message (the main thread re-posts a frame) re-acquires + rebuilds the retained charts, then draws
    deps.post({ type: 'devicelost' });                   // the main thread drops its frame caches + re-posts a frame (which triggers the re-acquire); it does NOT re-register (the canvas is already worker-owned)
  }

  function onRegister(m: Extract<ToWorker, { type: 'register' }>) {
    if (!shared || !device) return;                      // unreachable (queued until ready), but the narrowing guard keeps it honest
    if (charts.has(m.id)) return;                         // already registered (a duplicate register) — ignore
    const surface = deps.createSurface(m.canvas, device, format);
    if (!surface) return;                                 // the OffscreenCanvas had no 'webgpu' context (unreachable once the device acquired) — drop
    surface.resize(m.cw, m.ch, m.dpr);
    const renderer = deps.makeRenderer(shared, surface);
    if (chromeFonts === 'ready') renderer.setTextFontsReady(true);   // S-B.2: a late-registered chart joins the already-loaded fonts
    // S-C p1 MED-1 — the failure twin of the line above: the fontsfailed broadcast is
    // fire-once with no replay, so a chart REGISTERING AFTER the cap would otherwise run
    // gpu-voiced-but-blank forever (its renderer never turns ready, its SVG voice stays
    // muted). Re-post per late registrant: the main-side latch is idempotent, so charts
    // that already fell back no-op and the newcomer re-enables its SVG voice.
    if (chromeFonts === 'failed') deps.post({ type: 'fontsfailed' });
    charts.set(m.id, { canvas: m.canvas, surface, renderer, painted: false, cache: null, cellCaches: new Map(), regionOrder: null, policy: makeMsaaPolicy(surface, deps.schedule, deps.cancel) });
  }

  /** Dispatch ONE message against the READY device (register creates; the rest target an existing chart). */
  function route(m: ToWorker) {
    if (m.type === 'register') { onRegister(m); return; }
    if (m.type === 'unregister') {
      const c = charts.get(m.id);
      if (c) { c.policy.dispose(); try { c.renderer.dispose(); } catch { /* */ } try { c.surface.dispose(); } catch { /* */ } charts.delete(m.id); }   // cancel the pending release timer FIRST (a late fire on a disposed surface is a harmless no-op, but never leave a live timer behind)
      return;
    }
    const c = charts.get(m.id);
    if (!c) return;                                       // a resize/frame/clear for an unregistered (or post-device-loss) chart → drop; the main thread re-registers
    if (m.type === 'resize') { c.surface.resize(m.cw, m.ch, m.dpr); return; }
    if (m.type === 'region') {   // F4 layout-cell assignment — between messages ⇒ never mid-pass (the renderer.region contract)
      c.renderer.region(m.list);
      // P6 S3 — capture the ORDERED cell ids (the draw order = the solver's fold order, trap #4) and
      // prune the residencies of ids that left the region (the renderer just destroyed their streams —
      // a leaked CellCache would resurrect a dead cell on the next 'cells' paint).
      c.regionOrder = m.list ? m.list.map((x) => x.id) : null;
      if (c.regionOrder === null) { c.cellCaches.clear(); return; }
      for (const id of c.cellCaches.keys()) if (!c.regionOrder.includes(id)) c.cellCaches.delete(id);
      return;
    }
    if (m.type === 'msaaIntent') { c.policy.intent(); return; }   // F-c3 tilt-intent: prepay the 4× pair NOW (an earlier task than the first relief frame) + defuse a pending hysteresis release
    if (m.type === 'deactivate') { c.policy.rest(); c.renderer.evict(); c.painted = false; c.cache = null; c.cellCaches.clear(); return; }   // P6 S3: deep rest drops the per-cell residencies too — a re-activation re-seeds every cell (and re-fires each cell's 'ready')   // 3D toggled OFF: KEEP the chart + its renderer/device (the canvas is hidden), but RE-ARM — a re-activation's first 'frame' re-posts 'ready' + re-seeds the cache. rest() drops the 4× pair immediately; evict() (DP-4 option S) frees the per-canvas streams + FX textures too — DEEP REST is now ~arena-only bytes; the nulled cache structurally forces the full re-seed that re-writes every lazily re-minted stream
    if (m.type === 'clear') { c.cache = null; c.cellCaches.clear(); c.surface.resize(m.cw, m.ch, m.dpr); c.policy.frame(0); c.renderer.beginFrame(); c.renderer.endFrame(); return; }   // P6 S3: a chart-level clear wipes the per-cell residencies too (full reset — per-cell clears ride 'cells' payloads)   // a clear (degenerate/no-data) INVALIDATES the residency cache → the next render must be a full 'frame'. F-c3 LAZY: the clear renders with whatever the surface holds (released ⇒ msaa:1, held ⇒ msaa:4; both emit the same transparent pixels — the old forced ensure allocated ~106 MB just to clear a pre-data flat chart at boot). policy.frame(0) = a clear counts as a FLAT frame: a held pair arms the hysteresis release (a clear-only sequence must still reach 0-bytes rest; a transiently-tilted clear's window is cancelled by the next relief frame).
    if (m.type === 'morph') { c.surface.resize(m.cw, m.ch, m.dpr); c.policy.forced(); deps.drawMorphFrame(c.renderer, m.frame); return; }
    if (m.type === 'xfade') { c.surface.resize(m.cw, m.ch, m.dpr); c.policy.forced(); deps.drawXfadeFrame(c.renderer, m.frame); return; }   // XFADE carve-out (DP-3 T3-B): same MSAA-4 force as 'morph' — drawFading binds candleFadingFlat DIRECTLY; transient (no residency-cache touch, the settle 'frame' re-seeds)   // MORPH carve-out (site 2 of 2): ALWAYS MSAA-4 — drawFading binds candleFadingFlat DIRECTLY (never via pick) → a 1-sample pass would validation-crash. forced() also DEFUSES a pending hysteresis release (a fire between morph ticks would free/realloc the pair). A TRANSIENT cross-fade tick: no residency-cache touch (the post-settle 'frame' re-seeds it), no 'ready' re-post.
    if (m.type === 'frame') {
      c.surface.resize(m.cw, m.ch, m.dpr);
      c.policy.frame(m.frame.drawColors.depthFactor);   // F-c3 policy: df>0 ⇒ hold the 4× (in-frame fallback when no intent preceded); df=0 ⇒ ARM the hysteresis release (never inline — the msaa:1 flip lands when the window fires)
      maybeArmFonts(m.frame.text);                      // S-B.2: the first text-carrying frame arms the font load (its own text no-ops until ready)
      deps.drawFrame(c.renderer, m.frame);
      c.cache = seedCacheOf(m.frame, m.epoch);          // SEED the residency cache (factored — P6 S3: the per-cell caches share the same seeding; the heavy main data + the overlay packs, now dirty=false, at this generation for the next 'redraw')
      if (!c.painted) { c.painted = true; deps.post({ type: 'ready', id: m.id }); }   // first paint → the host hides the 2D candles (seamless, β=0 pixel-identical)
      return;
    }
    if (m.type === 'redraw') {
      if (!c.cache) return;                              // a redraw before any 'frame' seeded the cache → drop (the main thread posts a full 'frame' first after register/device-loss)
      if (c.cache.epoch !== m.epoch) return;             // a STALE-generation redraw: the main thread invalidated its cache (bumped the epoch) since the 'frame' the worker holds — a re-seeding 'frame' is coming; reusing this out-of-date cache would draw the WRONG main pack/overlays (the B cull's structural safety: a redraw posted after a dropped/culled frame)
      if (c.cache.main.kind !== m.main.kind) return;     // a STALE-kind redraw: the delta targets a different pack kind than the seeded cache (a setType swap re-seeds through a full 'frame' — same structural stance as the epoch guard)
      c.surface.resize(m.cw, m.ch, m.dpr);
      c.policy.frame(m.drawColors.depthFactor);   // F-c3 policy off m.drawColors.depthFactor (the redraw message has NO frame field — df is top-level)
      // P6 S3: the recompose is FACTORED (recomposeFromCache — shared with the 'cells' deltas). Its
      // epoch/kind re-checks are redundant belts here: the guards ABOVE preserve the exact legacy drop
      // order (no resize/policy on a stale message; resize+policy DO run before an absent-key drop).
      const g = recomposeFromCache(c.cache, m.epoch, m);
      if (!g) return;                                    // a pane/compare key absent from the seed → drop (a re-seed is coming — the structural stance graved on recomposeFromCache)
      maybeArmFonts(m.text);                             // S-B.2: a text-carrying redraw arms too (a gesture can be the first text frame after a cold register)
      deps.drawFrame(c.renderer, {
        ...g,   // S-D.1: the text lane recomposes INSIDE recomposeFromCache now (r.text — one site for legacy + cells)
        // P5: the spatial lane rides the MESSAGE, never the cache (re-posted whole — the
        // lastPrice discipline; textures are worker-resident by paneId, zero bytes here).
        ...(m.spatial !== undefined ? { spatial: m.spatial } : {}),
      });
      // no ready-post here: a 'redraw' requires a cache, which only a 'frame' seeds — and that 'frame' already posted ready (cache != null ⟹ painted)
      return;
    }
    if (m.type === 'cells') {
      // P6 S3 §3.4 — the MULTI-CELL scene paint: process the payload entries IN ORDER (one cellId may
      // legally appear as seed-then-delta — the hub's same-rAF pair), then draw EVERY region cell that
      // has residency, in REGION ORDER (the solver's fold order, trap #4). A stale/unseeded delta holes
      // its CELL for this paint (transparent — never a stale draw, the P5 null=not-ready law); the canvas
      // always repaints (an all-holed message still clears — stale pixels never survive).
      c.surface.resize(m.cw, m.ch, m.dpr);
      const order = c.regionOrder;
      if (!order || order.length === 0) return;          // no region assigned → not drawable (the controller posts region() before its first 'cells' by construction — silent not-ready)
      const holed = new Set<string>();
      for (const ce of m.cells) {
        if (!order.includes(ce.cellId)) continue;        // a payload for a cell outside the region (a region change in flight) — drop it, the next layout commit re-seeds
        if (ce.payload.kind === 'seed') {
          const prev = c.cellCaches.get(ce.cellId);
          c.cellCaches.set(ce.cellId, { cache: seedCacheOf(ce.payload.frame, ce.epoch), composed: ce.payload.frame, painted: prev !== undefined && prev.painted, needsFull: true });
          maybeArmFonts(ce.payload.frame.text);          // S-D.1: a text-carrying CELL seed arms the font load (parity with the legacy 'frame' arm)
          holed.delete(ce.cellId);                       // a seed un-holes (later entries win)
        } else if (ce.payload.kind === 'delta') {
          const cc = c.cellCaches.get(ce.cellId);
          if (!cc) { holed.add(ce.cellId); continue; }   // unseeded delta → hole (seed-before-skip, worker-side belt — the controller refuses these producer-side)
          const g = recomposeFromCache(cc.cache, ce.epoch, ce.payload.redraw);
          if (!g) { holed.add(ce.cellId); continue; }    // stale epoch/kind/absent-key → hole; the residency stays for the re-seed
          maybeArmFonts(ce.payload.redraw.text);         // S-D.1: a text-carrying CELL delta arms the font load too (a cell gesture can be the first text frame)
          cc.composed = g;
          // Seal p4 (HIGH) — the [seed,delta] same-message pair: this recompose just OVERWROTE a
          // composed whose seed bytes were never painted (needsFull). Drawing the delta's 'skip'/
          // partial would bind a stream the seed never GPU-wrote (blank first paint) or reuse stale
          // bytes (invisible re-seed). PROMOTE every upload directive to FULL for this paint; the
          // resident cache data already folds the delta's live-tick partial in, so the full write
          // carries the correct final bytes.
          if (cc.needsFull) promoteComposedUploads(g);
          holed.delete(ce.cellId);
        } else {                                         // 'clear' — the cell went degenerate/pre-data or suspended
          c.cellCaches.delete(ce.cellId);                // residency dropped → a hole until re-seeded (painted resets with it: the re-seed re-fires the cell's 'ready')
        }
      }
      const list: { cellId: string; frame: GpuFrame }[] = [];
      let maxDf = 0;
      for (const id of order) {
        const cc = c.cellCaches.get(id);
        if (!cc || holed.has(id)) continue;
        list.push({ cellId: id, frame: cc.composed });
        const df = cc.composed.drawColors.depthFactor;
        if (df > maxDf) maxDf = df;
      }
      c.policy.frame(maxDf);                             // tier = MAX over the drawn cells (§10.2 — ONE tilted cell arms the whole canvas; flat cells then draw df=0 inside the relief frame, the shipped flat-in-relief path)
      deps.drawCells(c.renderer, list, m.spatial);
      for (const e of list) {                            // 'ready' PER CELL at the first scene paint that included it (§3.3 — the host swaps that cell's 2D candles seamlessly)
        const cc = c.cellCaches.get(e.cellId);
        if (cc && !cc.painted) { cc.painted = true; deps.post({ type: 'ready', id: m.id, cellId: e.cellId }); }
        // Seal p3 (MED) — DEMOTE the drawn frame's upload directives to 'skip' AFTER its paint: a seed
        // frame carries upload:undefined (its first paint MUST full-write; seedFrame dropped the field)
        // and a delta may carry a live-tick partial (applied once by that paint). Left as-is, an
        // ABSENT cell redrawn from residency would re-run those directives EVERY scene paint — a full
        // ~320 KB candle re-upload per static cell per message (§6 "0 bytes for clean cells" broken;
        // 2×2 with one live cell ⇒ ~60 MB/s at rest). The per-cell stream retains its seeded bytes
        // across frames (beginFrame clears the write-guard, never the buffer), so 'skip' re-binds them
        // for 0 bytes — the exact redraw-path discipline, now inherited by residency redraws.
        // needsFull clears HERE (p4): the paint that just ran GPU-wrote the seed's (or promoted) bytes.
        if (cc) { demoteComposedUploads(cc.composed); cc.needsFull = false; }
      }
      return;
    }
  }

  /** The ONLY entry: queue-until-ready, then dispatch. (render-worker.ts forwards `self.onmessage`'s data here.) */
  function handle(m: ToWorker) {
    if (state === 'failed') return;                       // WebGPU unavailable → drop (the host shows the GPU-unavailable boundary)
    if (state !== 'ready') { queue.push(m); ensureDevice(); return; }
    try { route(m); } catch { /* a steady-state message that throws (a malformed live-tick partial, a draw error) must NOT crash the worker — same per-message isolation as the drain loop */ }
  }

  return {
    handle,
    /** test/debug introspection — the lifecycle state + the live chart count + the queued-message count + the count of
     *  charts RETAINED across a device loss (awaiting the re-acquire rebuild). */
    debug: () => ({ state, charts: charts.size, queued: queue.length, retained: retained.size }),
    /** P4-depth S3 rider — read a registered chart's renderer through the per-chart map this core
     *  already owns (introspection ONLY, like debug(): zero routing/logic change). The ENTRY consumes
     *  it for the §5.3 redirect message + the compositor's chartBackdrop seam; null = not registered
     *  (or queued / lost) — the caller treats it as not-ready (§5.4). */
    rendererOf: (id: ChartId): CanvasRenderer | null => charts.get(id)?.renderer ?? null,
  };
}
