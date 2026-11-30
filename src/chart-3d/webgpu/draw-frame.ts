// src/chart-3d/webgpu/draw-frame.ts — the GPU "frame consumer" + the shared GPU-data shapes (drop-SVG PHASE A2/A3).
//
// WORKER-CLEAN: no DOM, no closure state. A `GpuFrame` is the PLAIN DATA the main-thread PRODUCER (mode3d's
// renderFull/redrawCamera) hands to a renderer; `drawFrame(renderer, frame)` issues the EXACT renderFull/redrawCamera
// draw sequence onto it. On the main thread the renderer is the chart's own; under OffscreenCanvas (A3) the SAME
// drawFrame runs in the WORKER against the worker's per-canvas renderer, fed the posted frame. This module lives in
// webgpu/ (NOT mode3d.ts) precisely so the worker can import it WITHOUT dragging in mode3d's DOM reads (getCoords/
// getSeries/the CSS probes/the hide <style> nodes). It also owns the pure pack shapes + `packBatches` + `vpArr` the
// producer shares — these are GPU-data concerns, not DOM concerns, so they belong here next to the consumer.
//
// The DOM-reading producer + the DOM WRITES (applyOverlayHide/applyPaneHide/relabelTimeAxis) STAY on the main thread;
// only this consumer relocates. byte-identical: the draw calls/args/order match the inline blocks mode3d used.

import { makeCamera, type Camera, type CameraConfig } from '../camera.ts';
import { DEFAULT_LINE_W, DEFAULT_DOT_RADIUS } from '../overlay-geometry.ts';
import type { CanvasRenderer } from './renderer.ts';
import type { TextLabel } from './text/text-emitter.ts';

/**
 * Concatenate per-record overlay geometry into ONE Float32Array + a {first,count} (in VERTICES) ranges table +
 * a parallel per-batch uniform array — the persistent-VBO pack the renderer uploads ONCE (dirty:true) then reuses
 * across tilt-only redraws (no per-frame re-upload — deferred item #6). Sub-min records are DROPPED (the same
 * guard the renderer's old per-batch loops applied) so the ranges table never holds an undersized batch.
 * `sortCenters`/`sortScratch` are the A2a painter-sort caches (per-range ring centroids + the permutation/key
 * scratch) — initialised null, lazily built + reused by the renderer's drawTube on the pack's own dirty
 * lifecycle (a worker-cloned pack arrives null and rebuilds; grown once, zero steady-state allocation).
 * @param {Array<*>} items @param {number} floatsPerVert @param {number} minFloats
 * @param {(it:*)=>Float32Array} getBuf @param {(it:*)=>object} mkU
 * @returns {{buf:Float32Array, ranges:{first:number,count:number}[], batchU:object[], dirty:boolean, sortCenters:Float32Array|null, sortScratch:{keys:Float64Array,order:Int32Array}|null}}
 */
export function packBatches(items: any[], floatsPerVert: number, minFloats: number, getBuf: (it: any) => Float32Array, mkU: (it: any) => any) {
  const kept = [];
  let total = 0;
  for (const it of items) { const b = getBuf(it); if (b && b.length >= minFloats) { kept.push({ b, u: mkU(it) }); total += b.length; } }
  const buf = new Float32Array(total);
  const ranges = new Array(kept.length), batchU = new Array(kept.length);
  let off = 0, vfirst = 0;
  for (let i = 0; i < kept.length; i++) {
    const b = kept[i].b;
    buf.set(b, off); off += b.length;
    const count = (b.length / floatsPerVert) | 0;
    ranges[i] = { first: vfirst, count }; vfirst += count;
    batchU[i] = kept[i].u;
  }
  return { buf, ranges, batchU, dirty: true, sortCenters: null as Float32Array | null, sortScratch: null as { keys: Float64Array; order: Int32Array } | null };
}

/** one persistent-VBO pack (the packBatches output the renderer uploads + reuses). */
export type Pack = ReturnType<typeof packBatches>;
/** étape 5 S3b-2: one sub-pane LINE/histogram/ribbon's WebGPU draw record — a packed line-slab + the pane's data-space
 *  Viewport (absent for the pixel-baked ribbon) + the framebuffer-px scissor rect (the pane's inset rect) + the screen-px
 *  half-width. `key`/`band` are S5-caching metadata (the pane instance key to re-match getPaneInfo on a fast-path reuse +
 *  the collection-time value band for the per-pane drift gate; band absent for the ribbon = categorical, no value Y). */
export type PaneDraw = { pack: Pack; vp?: { sxX: number; txX: number; syY: number; tyY: number; packOrigin: number; vOrigin: number }; rect: { x: number; y: number; w: number; h: number }; halfW: number; key: string; band?: { vMin: number; vMax: number }; aa: boolean; kind?: 'slab' | 'column'; depth?: number };
/** W3-3 — one DASHED reference-level group: N pre-baked ribbon instances (6 floats each: x0,y0,x1,y1,0,0)
 *  + their arc stream (4 floats each: 0,0,|Δx|,0 — a single-segment polyline's plain x-distance) drawn in
 *  ONE drawMainRibbonArc call (same class ⇒ same colour/dash; one call also keeps the per-streamKey VBO
 *  from being clobbered between draws). Pixel-space (viewport omitted), like the flat LINE program it
 *  replaces for these lines. Plain data — structuredClone carries it to the render worker for free.
 *  `dirty` (DP-4, the pack.dirty idiom): absent/true ⇒ the STEADY frame uploads the two tiny streams and
 *  consumes the flag; false ⇒ upload:'skip' (the resident buffers already hold these bytes). Producers
 *  re-set it on mutation (updateLastPriceLine); transient passes (morph/xfade) never touch it — their
 *  s/t-prefixed stream keys re-upload regardless, and consuming here would starve the steady lane's seed. */
export interface DashLevelGroup { data: Float32Array<ArrayBuffer>; arc: Float32Array<ArrayBuffer>; count: number; color: number[]; alpha: number; dash: { periodPx: number; duty: number }; dirty?: boolean }
/** the per-frame overlay PACKS (one Pack per family) + the W3-3 dashed reference-level groups. */
export type FamilyPacks = { tubes: Pack; slabs: Pack; bandEdges: Pack; dots: Pack; tris: Pack; footprints: Pack; boxes: Pack; dashLevels: DashLevelGroup[] };

// The candle uniform's viewport vec4 [sxX, txX, syY, tyY] from a Viewport (or undefined → the renderer's identity
// affine, for the legacy PIXEL producers: a data-space-fallback frame + the asset-switch morph).
export const vpArr = (vp: { sxX: number; txX: number; syY: number; tyY: number } | null | undefined) =>
  (vp ? [vp.sxX, vp.txX, vp.syY, vp.tyY] : undefined);

// ── the MAIN-SERIES draw record — the KIND-TAGGED pack view the producer narrowed from the representation
// registry's PrimitivePack (DP-3: `pack.kind` survives to the draw). One variant per shipped pack kind;
// 'prism' = the candle instance stream (the DP-2 baseline, byte-identical fields). P4.2 grows a 'ribbon'
// variant (line/area segment stream). The upload directive is per-kind: a prism partial is the forming
// bar's INSTANCE_FLOATS; a ribbon partial will be its trailing segment's floats.
export type MainDraw =
  | { kind: 'prism'; data: Float32Array<ArrayBuffer>; count: number; viewport: number[] | undefined; bodyFrac: number; widthMode: boolean;
      // DP-3 candle-node draw STYLE: 0/absent candle (byte-identical) · 1 hollow · 2 ohlc-bar · 3 hi-low. Rides the
      // per-draw uniform (renderer.draw block[42]), NOT the pack — so the candle prism pack stays byte-identical.
      style?: number;
      // DP-3 T2.4 silhouetteMorph: while a type-switch animates, blend ∈ (0,1] lerps the FROM→TO candle-node silhouette
      // (renderer.draw block[44..46] → the WGSL morph). Absent/blend 0 ⇒ the single-style draw (byte-identical). The
      // SAME prism pack the whole time (all candle-node types share it) — the morph is a pure per-draw uniform, no re-pack.
      morph?: { from: number; to: number; blend: number };
      upload?: 'skip' | { first: number; len: number } }
  | { kind: 'ribbon'; data: Float32Array<ArrayBuffer>; count: number; viewport: number[] | undefined; halfW: number; color: number[]; lineAlpha: number; upload?: 'skip' | { first: number; len: number };
      // P4.3 AREA: the optional BAND FILL — footprintStrip-style quads (18 floats each) between the
      // close-polyline and the band-lo baseline, drawn through the EXISTING 'triList' kernel row BEFORE
      // the stroke (painter D8). Its own persistent 'main-area-fill' stream; its own live partial
      // (the trailing quad's 18 floats). Absent on the LINE type — the arm is shared.
      // gradTop/gradBase (P5.2): the value-space Y extent [peak, baseline] for the AREA vertical gradient (tri-list.wgsl
      // fades α from full at gradTop to 0 at gradBase). Absent ⇒ flat fill (byte-identical to the pre-P5.2 area).
      // DP-3 baseline two-colour: color2 = the below-reference (down) colour, split = the above-quad count (the
      // two-draw boundary). Absent ⇒ single colour (area / HLC band), byte-identical to the shipped area fill.
      fill?: { data: Float32Array<ArrayBuffer>; count: number; color: number[]; alpha: number; gradTop?: number; gradBase?: number; color2?: number[]; split?: number; upload?: 'skip' | { first: number; len: number } };
      // DP-3 line-with-markers — fixed-px round dot billboards at each close point (drawMainMarkers via the shipped
      // DOTS kernel), drawn AFTER the stroke. Its own persistent 'main-markers' stream. Absent on the other ribbons.
      markers?: { data: Float32Array<ArrayBuffer>; count: number; color: number[]; radiusPx: number; sized?: boolean; upload?: 'skip' | { first: number; len: number } };   // sized = DP-5 bubble (5-float per-vertex-radius stream → drawMainMarkersSized)
      // DP-5 heatmap (P5) — the lattice draw spec (renderer.drawHeatmap: value texture + LUT +
      // one data-space quad). Drawn INSTEAD of a stroke (the heatmap pack has instances 0).
      heat?: Record<string, unknown>;
      // DP-5 surface (P9) — the SAME lattice as a relief mesh: tilted frames draw this,
      // FLAT frames degrade to `heat` (the heightfield projects injectively at β=0).
      surface?: Record<string, unknown>;
      // DP-5 P9 relief dots (scatter-3D dots / line-3D round joins) — the dots3d 5-float stream
      // (centre + corner + normalized depth t) lifted to t·zSpanPx·depthFactor (the surface's
      // relief axis). flatDraw: true = the dots ARE the series (scatter-3D — drawn at β=0 too,
      // z-collapsed = the flat scatter degrade); false = tilt-only décor (line-3D joins — a flat
      // frame stays the flat LINE's exact draw sequence).
      markers3d?: { data: Float32Array<ArrayBuffer>; count: number; color: number[]; radiusPx: number; zSpanPx: number; flatDraw: boolean; colorByZ?: boolean; lut?: Uint8Array<ArrayBuffer>; lutId?: number; upload?: 'skip' | { first: number; len: number } };
      // DP-5 line-3D — a per-draw slab-depth override (the surface's zSpanPx, so ds = t rides the
      // SAME relief axis as the surface/candles). Absent ⇒ the frame's lineDepth (byte-identical).
      lineDepth?: number;
      // V2-1 — the STEADY line style: the dash descriptor + the euclidean px arc stream (ribbonArcAttributes
      // at the pack's viewport scale — mode3d's gate 2c re-packs any scale change; a pure pan reuses both).
      // Absent ⇒ solid ⇒ the plain drawMainRibbon path, byte-identical.
      dash?: { periodPx: number; duty: number };
      arc?: { data: Float32Array<ArrayBuffer>; total: number } }
  // DP-3 T2.2 columns/histogram — TWO raw columnInstances streams (UP value≥baseline / DOWN below), the P2 column
  // kernel. halfW = the bar half-width (px); depth = the β>0 extrude (·depthFactor). upColor/downColor two-colour via
  // TWO drawMainColumn draws on their OWN 'main-column-up'/'-down' streams; `upload` skips both on a camera redraw.
  | { kind: 'quad'; up: { data: Float32Array<ArrayBuffer>; count: number }; down: { data: Float32Array<ArrayBuffer>; count: number };
      viewport: number[] | undefined; halfW: number; upColor: number[]; downColor: number[]; depth: number; upload?: 'skip' | { first: number; len: number };
      /** D15 box: the body fill alpha (capAlpha — 0.45 = the semi-opaque box body; absent = 1, columns unchanged). */
      bodyAlpha?: number;
      /** D15 box: the chrome as lineExpand PAIR-instance streams (median/stems/caps, data-space
       *  endpoints + per-draw px half-widths — constant-px strokes at any zoom, the ribbon
       *  kernel). Two persistent streams ('box-whiskers'/'box-medians') drawn by drawMainRibbon
       *  through the SAME viewport affine as the bodies; identity-stable subarray views (the
       *  vData re-bind reuses them across camera redraws with upload 'skip'). */
      boxChrome?: { whiskers: Float32Array<ArrayBuffer>; whiskerCount: number; medians: Float32Array<ArrayBuffer>; medianCount: number } }
  // DP-3 T4-P3 Point & Figure glyphs — TWO per-CELL instance streams ([xCenter, yLo, yHi] — the columnInstance
  // 3-float layout verbatim) through the pfglyph SDF kernel: the X run and the O run, each ONE draw with its
  // per-draw colour + mode (drawPfGlyphs ×2 — the quad two-stream idiom). FLAT marks (z=0 at any tilt, no
  // depth); strokePx 0 = the shader's auto width. Per-draw glyphAlpha makes the crossfade free (drawMainFaded).
  | { kind: 'pfglyph'; x: { data: Float32Array<ArrayBuffer>; count: number }; o: { data: Float32Array<ArrayBuffer>; count: number };
      viewport: number[] | undefined; halfW: number; strokePx: number; upColor: number[]; downColor: number[]; upload?: 'skip' | { first: number; len: number } }
  // DP-3 Kagi — TWO slab segment streams (thin/yin + thick/yang) on the SHIPPED line-expand kernel: the whole
  // point of Kagi is the weight step, so thin/thick is TWO drawMainRibbon draws at distinct half-widths on
  // their OWN 'main-kagi-thin'/'-thick' streams (the columns two-stream idiom, per-DRAW width). Flat (ds=0);
  // the ribbon kernel's per-draw lineAlpha makes the crossfade free (drawMainFaded).
  | { kind: 'kagi'; thin: { data: Float32Array<ArrayBuffer>; count: number }; thick: { data: Float32Array<ArrayBuffer>; count: number };
      viewport: number[] | undefined; thinHalfW: number; thickHalfW: number; thinColor: number[]; thickColor: number[]; lineDepth: number; upload?: 'skip' | { first: number; len: number } };

/** Exhaustiveness backstop for the per-kind switches — call it on the DISCRIMINANT (`assertNeverMain(m.kind)`):
 *  a new MainDraw variant fails tsc at every switch. (The discriminant, not the object: TS only narrows the parent
 *  object to `never` through a discriminated union of ≥2 members; the literal kind narrows in every arity.) */
export function assertNeverMain(kind: never): never { throw new Error(`unhandled main pack kind: ${String(kind)}`); }

// ── L3a — one COMPARE lane's per-frame draw record (DESIGN-compare-series §4/§5). A compare draws as a
// close-LINE (ribbon) in RATIO space (y = p/a₀_cmp) through drawMainRibbon on its OWN per-draw viewport that
// aligns it to the MAIN chart's % axis via the shared union display %-range — so a mixed-magnitude compare
// (ETH 3000 over BTC 60000) overlays correctly with ratios ~1.0 (the f32 firewall). `key` is the compare's
// stable id (mode3d mints monotonic cmp#N) → the persistent 'cmp:'+key renderer stream: a camera-only redraw
// re-streams 0 bytes (upload:'skip' — the streamKey residency the main-ribbon uses, verified frame-persistent).
// `vp` is PLAIN scalars (the PaneDraw.vp precedent — a makeViewport object's closures aren't structured-cloneable
// across the worker boundary; the draw reads only vpArr's four, the worker recompose passes it straight through).
// `color`/`alpha` are static per full frame (they ride the worker's seeded cache; only `vp` travels on a redraw).
export interface CompareDraw {
  key: string;
  data: Float32Array<ArrayBuffer>;   // the ratio-space segment-pair stream (6 floats/pair — LINE_SEGMENT_FLOATS)
  count: number;                     // segment-pair count (verts = ×6)
  vp: { sxX: number; txX: number; syY: number; tyY: number; packOrigin: number; vOrigin: number };
  color: number[];
  alpha: number;
  upload?: 'skip';                   // DP-4: 'skip' on a camera redraw (the resident 'cmp:'+key stream is reused, 0 bytes); undefined on a seed frame (full write). Compares have NO live-tick partial (a new bar re-packs via renderFull).
}

// ── P5 SPATIAL — one lifted pane's per-frame draw record (DESIGN-p5-spatial §3/§4). PLAIN
// data (structured-clones to the worker); the TEXTURE never rides the frame — the renderer
// resolves `paneId` through the entry-injected `spatialTexOf` (the chartBackdrop mirror).
// The PRODUCER resolves every camera-dependent datum at frame build (bar/price → world px
// through the frame's viewport affine; zR sort key from the camera scalars) so the lane and
// the camera are coherent BY CONSTRUCTION (same message). Re-posted WHOLE on every frame AND
// redraw (the lastPrice discipline — ≤ 8 quads ≈ 200 floats; caching would buy nothing).
export type SpatialDraw = {
  paneId: string;                        // resident-texture key (spatialTexOf)
  anchorMode: 'viewport' | 'chart';
  anchorX: number; anchorY: number;      // viewport: SCREEN css px · chart: WORLD css px
  halfW: number; halfH: number;          // css px at THIS frame (LOD/data scaling producer-resolved)
  depth: number;                         // viewport: zR · chart: WORLD z (the VS path's native datum)
  zR: number;                            // camera-space SORT key (≡ depth for viewport; CPU-derived for chart)
  billboard: boolean;                    // chart-anchored only (viewport is billboard by construction)
  flat: boolean;                         // LOD point rung — accent fill, no sampling
  mipBias: number;                       // DOF whisper ≤ +1 (the shader re-clamps — doctrine)
  opacity: number;                       // premultiplied multiplier (far atten × lift anim); 1 = identity
  radiusPx: number;
  bandPx: number;
  accent: number[];                      // straight rgba 0..1
};

// ── the GPU "frame" — the PLAIN DATA the steady-state producers (renderFull / redrawCamera) hand to the renderer:
// the camera PARAMS (not the Camera object — rebuilt by makeCamera, deterministic ⇒ byte-identical), the MAIN-series
// pack, the overlay packs, the sub-pane draws, and the per-pass scalars (clip / depthFactor / colours / viewport affines).
export type FrameClip = { x: number; y: number; w: number; h: number } | null;
export type GpuFrame = {
  camParams: CameraConfig;                                                   // → makeCamera (rebuilt in the consumer / worker)
  clip: FrameClip;                                                           // plotClipX(coords): the committed plot x-range (β=0) or null (β>0)
  main: MainDraw;                                                            // the kind-tagged main-series pack (prism = candles; DP-3 seam)
  drawColors: { upColor: number[]; downColor: number[]; depthFactor: number };   // depthFactor = the main β-ramp AND the overlay/pane β-ramp (ONE source per frame — drawFrame derives the overlay dfac from it)
  overlays: FamilyPacks | null;                                             // null ⇒ skip the on-chart overlay draws (an invalidated redrawCamera never reaches here; null is the no-overlay frame)
  ovVp: number[] | undefined;                                              // the DATA-space overlay affine (vpArr of the main/redraw viewport)
  lineDepth: number;                                                        // config.lineDepth (the slab depth-extrude factor)
  panes: { flat: boolean; clip: FrameClip; lineDepth: number; draws: PaneDraw[] };   // β=0-scissored WebGPU sub-panes (folds the old drawPaneSlabs); dfac shared with the overlays
  // W3-3 — the LAST-PRICE dashed line (TV convention): ONE horizontal DATA-space ribbon instance at the raw
  // last close, drawn with the MAIN pack's viewport affine so a camera-only redraw (pan / autoscale-Y fast
  // path) re-maps it for free — no re-bake. Absent on pixel-fallback frames (no viewport) and during
  // transition frames (xfade/morph draw without it; it reappears with the settle's plain frame).
  lastPrice?: DashLevelGroup | null;
  // DP-5 P5 "pictures" — image marks anchored in (time × price), pack-space quads on the MAIN
  // affine. version-keyed uploads (the worker transport clones bitmaps); pruned per frame.
  imageMarks?: Array<Record<string, unknown>> | null;
  // L3a — the COMPARE lanes (ratio-space close-lines aligned to the main's % axis). Absent/[] ⇒ no compares
  // (a no-compare frame is byte-identical to before — the L2/L3a-stub invariant that keeps gpu-oracle 82/82).
  // Drawn UNDER the main; each rides its own persistent 'cmp:'+key stream (a redraw reuses it, upload:'skip').
  compares?: CompareDraw[];
  // P5 SPATIAL — the lifted panes (§4 painter insertion). Absent/[] ⇒ byte-identical frame
  // (the compares invariant). FLAT: behind set (zR<0) FIRST (before the plot clip), front
  // set (zR≥0) LAST; RELIEF: all LAST back-to-front (depth 'less' rejects per pixel).
  spatial?: readonly SpatialDraw[];
  // TEXT-UNIFY S-B.2 — the GPU chrome-text lane (textBackend:'gpu'): plain-object
  // TextLabel[] (text/x/y/anchor/sizePx/weight/color u32/opacity — structuredClone
  // rides the worker post for free), drawn LAST above every GPU layer. Absent/[] ⇒
  // byte-identical frame (the compares/spatial invariant; the 'svg' default never
  // sets it).
  text?: readonly TextLabel[] | null;
  // ② AXIS-BANDS — under-data shading quads (12 floats each: 4 px corners + rgba), baked
  // main-side per frame AND redraw (the lastPrice discipline — a handful of quads,
  // re-posted whole; caching would buy nothing). Absent ⇒ zero draws, byte-identical.
  annotationBands?: { data: Float32Array; count: number } | null;
};

// DP-4 resident-lane marking (P6 S3: moved here from mode3d so the SINK owns it — trap #11: producer
// lanes are cleaned only after the message ACTUALLY posts. worker-client cleans right after its
// postMessage; the palier-6 cell hub cleans at its coalesced flush; the LOCAL path never calls it —
// drawFrame consumes the flags naturally). Marks the frame's producer-side resident lanes (dash groups +
// lastPrice + pane packs) CLEAN so the next steady redraw ships them geometry-only / upload:'skip'.
export function markDashLanesClean(f: GpuFrame) {
  if (f.overlays && f.overlays.dashLevels) for (const g of f.overlays.dashLevels) g.dirty = false;
  if (f.lastPrice) f.lastPrice.dirty = false;
  for (const pd of f.panes.draws) pd.pack.dirty = false;
}

// Issue one frame's draws onto `renderer`. PURE consumer: makeCamera(camParams) + the renderer.* sequence, nothing
// else. The family order + the per-draw args MIRROR renderFull/redrawCamera exactly (candles first so depth occludes;
// the panes last, scissored per-pane at β=0). The worker imports this unchanged and runs it against its canvas renderer.
// DP-4 — one renderer stream slot per pane DRAW, not per pane: a multi-series pane (Stochastic %K+%D,
// MACD lines + histogram shades) emits SEVERAL draws under ONE instance key, so 'pane:'+key alone would
// alias them (the 2nd+ draw rerouting to the arena every frame — the OPT-A win lost for exactly those
// panes). Suffix by the key's OCCURRENCE index within the frame ('pane:stoch#1@0', '@1', …): emission
// order is stable frame-to-frame (registry series order; any structural change re-collects ⇒ full
// re-seed), and the shadow pass indexes the SAME array so shadow/draw pairs agree by construction.
function paneStreamKeys(draws: readonly PaneDraw[]): string[] {
  const occ = new Map<string, number>();
  return draws.map((pd) => {
    const i = occ.get(pd.key) ?? 0;
    occ.set(pd.key, i + 1);
    return 'pane:' + pd.key + '@' + i;
  });
}

/** P5 §4 — split by the z=0 plane + back-to-front order (ascending zR; insertion sort,
 *  N ≤ 8). zR = 0 belongs to the FRONT set: a pane touching the glass sits ABOVE the chart
 *  (its « remonter » exit lands in the DOM overlay). Pure; exported for the node goldens. */
export function splitSpatial(quads: readonly SpatialDraw[]): { behind: SpatialDraw[]; front: SpatialDraw[] } {
  const behind: SpatialDraw[] = [], front: SpatialDraw[] = [];
  for (const q of quads) (q.zR < 0 ? behind : front).push(q);
  const asc = (arr: SpatialDraw[]): SpatialDraw[] => {
    for (let i = 1; i < arr.length; i++) {
      const v = arr[i];
      let j = i - 1;
      while (j >= 0 && arr[j].zR > v.zR) { arr[j + 1] = arr[j]; j--; }
      arr[j + 1] = v;
    }
    return arr;
  };
  return { behind: asc(behind), front: asc(front) };
}

export function drawFrame(renderer: CanvasRenderer, f: GpuFrame) {
  renderer.beginFrame();
  drawCellBody(renderer, f);
  renderer.endFrame();
}

// P6 S3 (tentacle 1) — the frame BODY between the pass brackets, extracted VERBATIM from drawFrame so the
// palier-6 cell loop (draw-cells.ts) can draw N cells inside ONE beginFrame/endFrame pass: setRegion(cell) +
// drawCellBody(cellFrame) per cell, setRegion(null), endFrame (the renderer F4 contract, renderer.ts:435).
// The legacy drawFrame above is EXACTLY bracket + body — byte-identical at the trace level (the P6 S3
// goldens pin the complete relief+flat call sequences verbatim, bracket included).
export function drawCellBody(renderer: CanvasRenderer, f: GpuFrame, cellOpts?: { deferMarkPrune?: boolean }) {
  const cam = makeCamera(f.camParams);
  const dfac = f.drawColors.depthFactor;   // the overlay/pane β-ramp — the SAME depthFactor the main series reads (ONE source per frame, no two-fields-must-agree footgun)
  // P5 SPATIAL §4 — FLAT: the behind set (zR<0) paints FIRST, before the plot clip (quads
  // honor the CELL — the fresh pass default scissor IS the full attachment); the whole
  // existing sequence then paints over it (painter occlusion — chart plane z=0 in front).
  // Absent lane ⇒ the call sequence below is byte-identical (isFlatFrame is a pure read).
  const spatialSets = f.spatial !== undefined && f.spatial.length > 0 ? splitSpatial(f.spatial) : null;
  if (spatialSets !== null && renderer.isFlatFrame() && spatialSets.behind.length > 0) {
    renderer.drawPaneQuads(cam, spatialSets.behind);
  }
  renderer.setClip(f.clip);
  // ② AXIS-BANDS — px-baked quadAA instances, drawn AFTER the backdrop/behind-spatial and
  // the plot clip, BEFORE every series family (painter's order: the data reads over the
  // shading; the plot scissor clips the bands to the plot rect).
  if (f.annotationBands && f.annotationBands.count > 0) {
    renderer.drawQuads(cam, f.annotationBands.data as Float32Array<ArrayBuffer>, f.annotationBands.count, { streamKey: 'annot-bands' });
  }
  const m = f.main;
  const o = f.overlays;
  const ovVp = f.ovVp, ld = f.lineDepth;
  // PAINTER'S ORDER (F-c2, §3.2): with NO depth buffer at flat, β=0 occlusion IS draw order. The `depthCompare:less`
  // families (footprint · tube) are candle-OCCLUDED — at flat they paint BEFORE the candle (which then paints over
  // them); at relief the depth buffer resolves occlusion AND the tube's translucent blend, so the candle draws first
  // (the current order). The `less-equal` families (slab/box/bandEdges/line/tri/dots) win the coplanar tie → paint OVER
  // the candle → stay AFTER in both. Branched on `renderer.isFlatFrame()` (read AFTER beginFrame set it).
  const flat = renderer.isFlatFrame();
  if (flat && o) {                          // FLAT: the less-families first (the opaque candle occludes them by over-painting)
    renderer.drawFootprint(cam, o.footprints, dfac, 1, ovVp);   // Ichimoku cloud depth-shadow (→0 at β=0)
    renderer.drawTube(cam, o.tubes, dfac, 1, ovVp);             // bands as glass tubes (the faint flat glass IS candle-occluded)
  }
  // L3a — the COMPARE lanes: ratio-space close-lines aligned to the main's % axis (compare-lane.ts). Drawn
  // UNDER the main (painter's order — the compares are reference lines behind the focus asset) at every β;
  // flat ds=0 strokes on their OWN persistent 'cmp:'+key streams (a camera redraw reuses each, upload:'skip' —
  // DP-4 residency, the main-ribbon idiom). Keys are UNIQUE per frame (mode3d mints monotonic cmp#N) ⇒ no
  // occurrence-suffixing (unlike a multi-series pane's shared key). Absent/[] ⇒ zero draws (byte-identical).
  for (const c of f.compares || []) {
    renderer.drawMainRibbon(cam, c.data, c.count, {
      viewport: vpArr(c.vp), halfW: DEFAULT_LINE_W / 2, color: c.color, lineAlpha: c.alpha,
      upload: c.upload, depthFactor: dfac, lineDepth: ld, streamKey: 'cmp:' + c.key,
    });
  }
  // THE MAIN-SERIES SLOT — kind-dispatched (DP-3: "one polymorphic draw loop", no new draw site). The prism arm
  // is the DP-2 candle sequence verbatim; its A2a-2 §2.4 SHADOW STAGE (candle-specific: the shadow re-binds the
  // candle stream) rides inside the arm, still right after the candle draw and before every translucent family.
  switch (m.kind) {
    case 'prism': {
      const cu = { upColor: f.drawColors.upColor, downColor: f.drawColors.downColor, depthFactor: f.drawColors.depthFactor, viewport: m.viewport, bodyFrac: m.bodyFrac, widthMode: m.widthMode, style: m.style, morph: m.morph, upload: m.upload };
      renderer.draw(cam, m.data, m.count, cu);
      // A2a-2 §2.4 — the SHADOW STAGE: right AFTER the candle (its stream is uploaded — the shadow re-binds it
      // through the §2.6 seam — and its written depth rejects shadow fragments under opaque bodies) and BEFORE
      // every translucent family (shadowMax only ever meets the CLEAR or another shadow). Both methods bail at
      // df ≤ 0, so the msaa-hysteresis window (relief attachment, df=0) keeps a byte-identical command stream.
      if (!flat) renderer.drawCandleShadow(cam, m.data, m.count, cu);
      break;
    }
    case 'ribbon': {
      // the LINE/AREA main series (P4.2) — the line-expand kernel over the 6-float pair-instance
      // stream, on its OWN persistent 'main-ribbon' stream (skip/partial upload like the prism's —
      // the overlay 'slab' vPack path full-re-uploads on dirty and cannot do a live-tick partial).
      // Flat ds=0 collapses the depth walls, so painter order is unaffected; a stroke casts no
      // candle shadow (the A2a-2 stage is prism-specific).
      if (m.fill) {
        // AREA (P4.3): the band fill draws FIRST (painter's order = draw order, D8) — premult over
        // premult in the same pass; adjacent quads share edges exactly (no intra-fill double-blend).
        renderer.drawAreaFill(cam, m.fill.data, m.fill.count, {
          viewport: m.viewport, color: m.fill.color, alpha: m.fill.alpha,
          gradTop: m.fill.gradTop, gradBase: m.fill.gradBase,
          color2: m.fill.color2, split: m.fill.split,   // DP-3 baseline two-colour split (absent ⇒ single colour)
          upload: m.fill.upload, depthFactor: f.drawColors.depthFactor,
        });
      }
      const rld = m.lineDepth != null ? m.lineDepth : f.lineDepth;   // DP-5 line-3D: the per-draw slab depth (the surface's zSpanPx); absent ⇒ byte-identical
      if (m.dash && m.arc) {
        // V2-1 — the dashed/dotted STEADY stroke: the arc kernel with the dash gate (no reveal). Its own
        // persistent streams ('main-ribbon-dashed' + '-arc'); upload mirrors the plain stroke's directive.
        renderer.drawMainRibbonArc(cam, m.data, m.arc.data, m.count, {
          viewport: m.viewport, halfW: m.halfW, color: m.color, lineAlpha: m.lineAlpha, dash: m.dash,
          upload: m.upload, depthFactor: f.drawColors.depthFactor, lineDepth: rld, streamKey: 'main-ribbon-dashed',
        });
      } else {
      renderer.drawMainRibbon(cam, m.data, m.count, {
        viewport: m.viewport, halfW: m.halfW, color: m.color, lineAlpha: m.lineAlpha,
        upload: m.upload, depthFactor: f.drawColors.depthFactor, lineDepth: rld,
      });
      }
      if (m.markers) {   // DP-3 line-with-markers — the dots draw AFTER the stroke (on top)
        if (m.markers.sized) {
          renderer.drawMainMarkersSized(cam, m.markers.data, m.markers.count, {
            viewport: m.viewport, color: m.markers.color, upload: m.markers.upload,
          });
        } else {
        renderer.drawMainMarkers(cam, m.markers.data, m.markers.count, {
          viewport: m.viewport, color: m.markers.color, radiusPx: m.markers.radiusPx, upload: m.markers.upload,
        });
        }
      }
      if (m.markers3d && ((f.drawColors.depthFactor > 0 && !flat) || m.markers3d.flatDraw)) {
        // DP-5 P9 relief dots — scatter-3D dots at EVERY frame shape (flatDraw: the β=0 flat frame
        // binds the dots3d flat1x twin, z collapses ×df=0 → the flat scatter degrade); line-3D round
        // joins are TILT décor gated on df > 0 AND !flat — the same key pair as the surface below
        // (pass-2 review: `!flat` alone is a β-proxy that draws z-collapsed joins through the whole
        // MSAA release-hysteresis window after a tilt-to-flat, then pops them off at the release,
        // violating the "flat frame is the flat LINE's exact sequence" invariant; df>0 alone would
        // regress the tilt-before-4×-armed frame). Optional-call: the structural test mocks omit
        // new renderer methods (the seal rule).
        renderer.drawMainMarkers3d?.(cam, m.markers3d.data, m.markers3d.count, {
          viewport: m.viewport, color: m.markers3d.color, radiusPx: m.markers3d.radiusPx,
          zSpanPx: m.markers3d.zSpanPx, depthFactor: f.drawColors.depthFactor, upload: m.markers3d.upload,
          colorByZ: m.markers3d.colorByZ, lut: m.markers3d.lut, lutId: m.markers3d.lutId,   // §3.4 color-by-z (per-draw: joins stay series-coloured)
        });
      }
      // DP-5 P9 — the relief mesh under tilt (depth-written, self-occluding). The gate is
      // depthFactor > 0 — the TRUE β=0 degrade signal, the same key the xfade path uses at
      // drawMainFaded — AND !flat (crash-safety: the surface pipeline has no msaa:1 twin,
      // while heat/heatFlat exist at both shapes). `!flat` alone was the P5+P9 review's MED:
      // under lazy MSAA the 4× stays HELD through the whole release-hysteresis window after a
      // tilt-to-flat, so a β=0 frame drew the df=0 mesh (flat z, ~11% dimmer Lambert,
      // half-cell-inset extent) and POPPED to the heat quad when the 4× finally released.
      if (m.surface && f.drawColors.depthFactor > 0 && !flat) {
        renderer.drawSurface(cam, { ...m.surface, viewport: m.viewport, depthFactor: f.drawColors.depthFactor });
      } else if (m.heat) {        // DP-5 P5 — the lattice quad (heatmap, and the surface's β=0 degrade)
        renderer.drawHeatmap(cam, { ...m.heat, viewport: m.viewport });
      }
      break;
    }
    case 'quad': {
      // DP-3 T2.2 — the two-colour histogram: UP columns in the up token, DOWN in the down token (own persistent
      // streams so a camera redraw reuses each). No candle shadow (flat-primary; a β>0 column shadow is a later seam).
      // D15 box rides the same arm: bodies in the UP stream at bodyAlpha (semi-opaque fill), DOWN empty, then the
      // chrome lines pack (whiskers dim / median full — the one-hue tonal hierarchy) through the SAME data-space
      // viewport, so the five-number geometry pans/zooms/tilts glued to its body.
      const cu = { viewport: m.viewport, halfW: m.halfW, depth: m.depth, depthFactor: f.drawColors.depthFactor, aa: true, upload: m.upload, capAlpha: m.bodyAlpha };
      renderer.drawMainColumn(cam, m.up.data, m.up.count, { ...cu, color: m.upColor, streamKey: 'main-column-up' });
      renderer.drawMainColumn(cam, m.down.data, m.down.count, { ...cu, color: m.downColor, streamKey: 'main-column-down' });
      if (m.boxChrome) {
        const bc = m.boxChrome;
        const ru = { viewport: m.viewport, depthFactor: f.drawColors.depthFactor, lineDepth: 0, upload: m.upload };
        if (bc.whiskerCount > 0) renderer.drawMainRibbon(cam, bc.whiskers, bc.whiskerCount, { ...ru, halfW: 0.5, color: m.upColor, lineAlpha: 0.9, streamKey: 'box-whiskers' });   // 1px stems/caps, dim
        if (bc.medianCount > 0) renderer.drawMainRibbon(cam, bc.medians, bc.medianCount, { ...ru, halfW: 0.9, color: m.upColor, lineAlpha: 1, streamKey: 'box-medians' });        // ~2px median, full — the tonal+weight hierarchy
      }
      break;
    }
    case 'pfglyph': {
      // DP-3 T4-P3 — P&F marks: the X run then the O run, own persistent streams (camera-redraw reuse). FLAT
      // marks never cast (no shadow stage — a mark is not a solid).
      const cu = { viewport: m.viewport, halfW: m.halfW, strokePx: m.strokePx, upload: m.upload };
      renderer.drawPfGlyphs(cam, m.x.data, m.x.count, { ...cu, mode: 0, color: m.upColor, streamKey: 'main-pfglyph-x' });
      renderer.drawPfGlyphs(cam, m.o.data, m.o.count, { ...cu, mode: 1, color: m.downColor, streamKey: 'main-pfglyph-o' });
      break;
    }
    case 'kagi': {
      // DP-3 Kagi — the thin (yin) run then the thick (yang) run, own persistent streams, distinct half-widths.
      const cu = { viewport: m.viewport, depthFactor: f.drawColors.depthFactor, lineDepth: m.lineDepth, upload: m.upload };
      renderer.drawMainRibbon(cam, m.thin.data, m.thin.count, { ...cu, halfW: m.thinHalfW, color: m.thinColor, lineAlpha: 1, streamKey: 'main-kagi-thin' });
      renderer.drawMainRibbon(cam, m.thick.data, m.thick.count, { ...cu, halfW: m.thickHalfW, color: m.thickColor, lineAlpha: 1, streamKey: 'main-kagi-thick' });
      break;
    }
    default: assertNeverMain((m as { kind: never }).kind);
  }
  if (!flat) {
    // Columns cast iff they EXTRUDE — the EFFECTIVE depth `pd.depth ?? lineDepth`, the exact expression the
    // pane loop below hands drawColumn. The raw field is a TRAP: the production histogram OMITS `depth`
    // (undefined ⇒ the live lineDepth extrudes it at β>0) while the tilting-flat ribbon carries depth:0.
    // The shadow shares the pane draw's OWN stream key (DP-4 upload-path): its vPack is the frame's FIRST
    // bind of the pack, the later pane drawColumn re-binds through the §2.6 same-source seam — one upload
    // total, and a steady frame's dirty=false skip serves BOTH. Keys are per-DRAW (occurrence-suffixed) so
    // multi-series panes don't alias — the shadow indexes the SAME array as the pane loop below.
    const shadowKeys = paneStreamKeys(f.panes.draws);
    for (let i = 0; i < f.panes.draws.length; i++) {
      const pd = f.panes.draws[i];
      const dp = pd.depth != null ? pd.depth : f.panes.lineDepth;
      if (pd.kind === 'column' && dp > 0) renderer.drawColumnShadow(cam, pd.pack, dfac, dp, pd.halfW, vpArr(pd.vp), shadowKeys[i]);
    }
  }
  // DP-5 P5 pictures — image marks draw ABOVE the main series, UNDER the chrome tail (a logo
  // never covers the last-price line/overlt chrome). Prune releases marks dropped since the
  // previous frame (worker-safe: the release rides the frame, no side channel).
  if (f.imageMarks && f.imageMarks.length) {
    for (const im of f.imageMarks) renderer.drawImageMark(cam, { ...im, viewport: f.main.viewport });
  }
  // The prune rides ONLY frames that OWN the field (P5 review F1): a frame with `imageMarks`
  // present — an array OR the explicit null (mode3d's "no marks" ⇒ prune-to-empty) — is the
  // authoritative mark set; a frame that never set the field (undefined — a producer that
  // doesn't know about marks) must NEVER destroy resident textures. Belt under the worker
  // recompose fix (the cache carries imageMarks), so an absent field can't nuke every mark.
  // P6 S3 seal p1 (MED): the mark-texture store is renderer-GLOBAL (setRegion swaps streams, not
  // marks) — a PER-CELL prune would destroy the OTHER cells' resident textures every message
  // (one no-marks cell nukes every logo in the scene → per-frame re-mint thrash). The cells
  // loop passes deferMarkPrune and prunes ONCE over the UNION of the drawn cells' keep-sets
  // (draw-cells.ts); the legacy arg-less call keeps the inline prune, byte-identical.
  if (f.imageMarks !== undefined && !(cellOpts && cellOpts.deferMarkPrune)) renderer.pruneImageMarks?.((f.imageMarks || []).map((im) => String((im as any).id)));   // optional-call: structural test mocks omit it
  drawChromeTail(renderer, cam, o, ovVp, dfac, ld, flat, f.panes, f.lastPrice, f.main.viewport, true);   // steady=true: the ONE consumer allowed to honour/consume the dash-lane dirty flags (DP-4)
  // P5 SPATIAL §4 — FLAT: the front set (zR ≥ 0) paints LAST over everything (painter);
  // RELIEF: ALL quads paint last back-to-front (behind++front is ascending by construction —
  // both halves sorted, split at 0) under depth 'less'/no-write: the candles' written depth
  // rejects per pixel, quad-vs-quad stays painter. drawPaneQuads sets its own
  // full-attachment scissor (the pane loop may have left a per-pane clip).
  if (spatialSets !== null) {
    const tail = flat ? spatialSets.front : spatialSets.behind.concat(spatialSets.front);
    if (tail.length > 0) renderer.drawPaneQuads(cam, tail);
  }
  // TEXT-UNIFY S-B.2 — the GPU chrome text draws LAST (the z-order win over every GPU
  // layer: the D14 SVG-rings-over-heat class dies here). Absent lane ⇒ the sequence
  // above is byte-identical (the compares/spatial invariant). The renderer owns the
  // atlas/packer + the fonts gate (a not-ready worker no-ops cleanly).
  if (f.text !== undefined && f.text !== null && f.text.length > 0) {
    renderer.drawTextLabels(cam, f.text);
  }
}

// W3-3 — draw the dashed reference-level groups (VAH/VAL) through the item-C arc kernel. One call per
// group (a group = one class's N pre-baked instances); the streamKey is prefixed per LANE + indexed per
// group so no two draws in a frame share a VBO (drawMainRibbonArc's vData is keyed storage — a shared key
// would clobber the earlier draw's vertices before submit).
// `steady` (DP-4): the STEADY lane ('ov-dash-N' — drawFrame only) honours + consumes g.dirty (false ⇒
// upload:'skip' on both tiny streams — resident groups re-upload nothing frame-to-frame); the transient
// lanes (morph 'ov-dash-s/t') pass false, never read nor consume the flag (their keys re-upload via the
// arena anyway, and consuming here would leave the steady key without its seed write).
function drawDashLevels(renderer: CanvasRenderer, cam: Camera, groups: DashLevelGroup[], keyPrefix: string, dfac: number, ld: number, fade: number, steady = false) {
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    const upload = steady && g.dirty === false ? 'skip' : undefined;
    renderer.drawMainRibbonArc(cam, g.data, g.arc, g.count, {
      streamKey: keyPrefix + i, color: g.color, halfW: DEFAULT_LINE_W / 2,
      lineAlpha: g.alpha * fade, depthFactor: dfac, lineDepth: ld, dash: g.dash, upload,
    });
    if (steady) g.dirty = false;
  }
}

// The POST-MAIN chrome sequence, shared by drawFrame and drawXfadeFrame (extracted VERBATIM — the 34
// byte-goldens gate the extraction): on-chart overlays (relief less-families first) then the sub-panes.
// `steady` (DP-4): true only from drawFrame — the dash lanes honour/consume their dirty flags there; the
// xfade's transient pass re-uploads regardless and must never consume a steady flag.
function drawChromeTail(renderer: CanvasRenderer, cam: Camera, o: FamilyPacks | null, ovVp: number[] | undefined, dfac: number, ld: number, flat: boolean, p: GpuFrame['panes'], lastPrice?: DashLevelGroup | null, mainVp?: number[] | undefined, steady = false) {
  if (o) {                                  // the on-chart overlays (reused/cached geometry; the ×df fade is draw-time)
    if (!flat) {                            // RELIEF: the less-families draw AFTER the candle (depth resolves occlusion + the tube blend order) — the current sequence, byte-identical
      renderer.drawFootprint(cam, o.footprints, dfac, 1, ovVp);   // Ichimoku cloud depth-shadow
      renderer.drawTube(cam, o.tubes, dfac, 1, ovVp);             // bands as glass tubes
    }
    renderer.drawSlab(cam, o.slabs, dfac, ld, DEFAULT_LINE_W / 2, 1, ovVp);       // lines as GPU-expanded slabs; vp maps the DATA-space endpoints
    renderer.drawBox(cam, o.boxes, dfac);                       // Volume-Profile bars → P2 box (screen-anchored PIXEL → identity vp; aa=false abutting price levels)
    renderer.drawSlab(cam, o.bandEdges, dfac, ld, DEFAULT_LINE_W / 2, 1, ovVp, true, 'band-edge');   // band upper/lower/mid edge strokes — OWN cache slot (DP-4: the 2nd-'slab' arena reroute killed; a steady frame re-uploads 0 bytes)
    drawDashLevels(renderer, cam, o.dashLevels || [], 'ov-dash-', dfac, ld, 1, steady);   // W3-3: ALL THREE VP reference lines (VAH/VAL then POC on top) as GPU-dashed levels — the item-C arc kernel with the 2D CSS-parity dashes; the dash rides the relief plane at β>0. `|| []`: packs snapshotted before the field existed (morph stashes, fixtures) stay drawable. steady ⇒ resident groups skip their re-upload (DP-4)
    renderer.drawTri(cam, o.tris, 0, 1, ovVp);                  // flat Williams-Fractal triangle markers
    renderer.drawDots(cam, o.dots, DEFAULT_DOT_RADIUS, 1, ovVp);   // SAR dots as camera-facing billboards
  }
  if (lastPrice) {                          // W3-3: the last-price dashed line — DATA-space on the MAIN affine (mainVp), above the overlays, clipped by the plot
    const lpUpload = steady && lastPrice.dirty === false ? 'skip' : undefined;   // DP-4: a resident, unmoved line skips its ~80 B re-upload; a live tick re-dirties it (updateLastPriceLine)
    renderer.drawMainRibbonArc(cam, lastPrice.data, lastPrice.arc, lastPrice.count, {
      streamKey: 'last-price', color: lastPrice.color, halfW: 1, lineAlpha: lastPrice.alpha,
      depthFactor: dfac, lineDepth: ld, dash: lastPrice.dash, viewport: mainVp, upload: lpUpload,
    });
    if (steady) lastPrice.dirty = false;
  }
  if (p.draws.length) {                     // étape 5 S3b-2/S4: WebGPU sub-pane lines + histogram bars + ribbon (slabs, scissored per pane; drawn last)
    // Each pane DRAW gets its OWN stream key (DP-4 upload-path): 'pane:<instanceKey>@<occurrence>'. Before
    // OPT-A, the 2nd+ pane of a family collided on the shared 'slab'/'column' key and full-re-uploaded
    // through the vertex arena EVERY frame (a measured ~40 KiB+/frame steady leak); per-draw keys give
    // every pane draw — including the 2nd+ series of a multi-series pane — its pack.dirty skip.
    const paneKeys = paneStreamKeys(p.draws);
    for (let i = 0; i < p.draws.length; i++) {
      const pd = p.draws[i];
      if (p.flat) renderer.setClip(pd.rect);   // β=0: clip each pane to its inset rect; β>0: leave the full viewport (the tilt isn't AABB-clippable)
      if (pd.kind === 'column')                // P2 COLUMN/BOX (histogram bar / ribbon column) — the flat-at-β=0 quad; extrudes at β>0 (depth · dfac)
        renderer.drawColumn(cam, pd.pack, dfac, pd.depth != null ? pd.depth : p.lineDepth, pd.halfW, 1, vpArr(pd.vp), pd.aa, paneKeys[i]);
      else                                     // line/stroke SLAB (pane line, EMA, band edge)
        renderer.drawSlab(cam, pd.pack, dfac, p.lineDepth, pd.halfW, 1, vpArr(pd.vp), pd.aa, paneKeys[i]);   // GATE 1 aa per-draw (line=ON); dfac == the overlay β-ramp
    }
    if (p.flat) renderer.setClip(p.clip);    // β=0: restore the committed plot clip; β>0: p.clip is null anyway
  }
}

// ── DP-3 T3-B — the TYPE-SWITCH CROSSFADE frame (runCrossfade's transient pass) ─────────────────────────
// The catch-all transition for the pairs the typeMorph axes can't serve (a KIND change — candle↔renko,
// candle↔line —, path↔path, a B-param regrid): draw BOTH main packs, the outgoing at alpha (1−t) and the
// committed at alpha t, EACH UNDER ITS OWN viewport affine (a crossfade needs no common-space bake — only
// a lerp does). Every kernel already exposes a per-draw alpha (prism drawFading block[26] · ribbon
// lineAlpha · area-fill/markers u.alpha · column capAlpha/wallAlpha) — ZERO shader changes. The overlays +
// panes SNAP to the target and draw opaque each tick (derived data — the typeMorph data-axis precedent).
// TRANSIENT pass: every vData bump-allocates, so the two mains can never write-alias a persistent stream.
export type XfadeFrame = {
  camParams: CameraConfig;
  clip: FrameClip;
  src: MainDraw;                             // the OUTGOING main (a right-sized snapshot copy) @ alpha 1−t
  tgt: MainDraw;                             // the COMMITTED main (built fresh each tick — follows live/camera) @ alpha t
  t: number;                                 // the one eased blend clock (0 → the pre-switch frame, 1 → the commit)
  drawColors: { upColor: number[]; downColor: number[]; depthFactor: number };
  overlays: FamilyPacks | null;              // the TARGET's overlay packs (snap — drawn opaque)
  ovVp: number[] | undefined;
  lineDepth: number;
  panes: GpuFrame['panes'];
  // ITEM C — the Kagi PEN DRAW-ON: the incoming polyline's pen-order arc prefix sums (per weight, the
  // kagiStreamsOf lift) + the whole-polyline totals. Present iff tgt.kind === 'kagi' — drawXfadeFrame then
  // traces the line on by arc-length (revealArcPx = t · the viewport-combined total) instead of fading it.
  // Absent → the standard two-pass alpha blend (the shipped baseline, and the graceful degrade).
  tgtArc?: { thin: Float32Array<ArrayBuffer>; thick: Float32Array<ArrayBuffer>; totalX: number; totalY: number };
  // P5 SPATIAL — the lane rides transitions too (a type switch must not blink 8 parked panes).
  spatial?: readonly SpatialDraw[];
};

// The per-kind stream STRIDES, MIRRORED from the representation modules (chart-render is DOM-tainted via
// geometry.ts — this worker-clean module cannot import it; the columns-representation precedent, reversed).
// Byte-parity with the sources is pinned by draw-frame.test.mjs (which CAN import both sides in node).
export const XFADE_PRISM_FLOATS = 11;        // == chart-render/instance-buffer INSTANCE_FLOATS
export const XFADE_SEGMENT_FLOATS = 6;       // == chart-render/line-representation LINE_SEGMENT_FLOATS
export const XFADE_FILL_QUAD_FLOATS = 18;    // == chart-render/area-representation AREA_FILL_QUAD_FLOATS
export const XFADE_MARKER_FLOATS = 24;       // == 6 verts · line-family MARKER_DOT_FLOATS (4)
export const XFADE_MARKER_SIZED_FLOATS = 30; // == 6 verts · bubble BUBBLE_DOT_FLOATS (5) — the sized (per-vertex-radius) stream
export const XFADE_MARKER3D_FLOATS = 30;     // == 6 verts · relief3d DOT3D_FLOATS (5)

/**
 * RIGHT-SIZED deep copy of a MainDraw — the crossfade's SRC snapshot (DP-3 T3-B). The producer's stream
 * arrays are REUSED oversized scratches (fullOut/fillOut grow and are rewritten every full frame), so the
 * snapshot must copy exactly the live floats: prism = count·INSTANCE_FLOATS · ribbon = count·LINE_SEGMENT
 * (+ fill count·AREA_FILL_QUAD + markers count·6·MARKER_DOT) · quad = count·3 per stream. Pure; node-tested.
 */
export function copyMainDraw(m: MainDraw): MainDraw {
  switch (m.kind) {
    case 'prism':
      return { kind: 'prism', data: m.data.slice(0, m.count * XFADE_PRISM_FLOATS), count: m.count, viewport: m.viewport ? [...m.viewport] : undefined, bodyFrac: m.bodyFrac, widthMode: m.widthMode, style: m.style };
    case 'ribbon':
      return {
        kind: 'ribbon', data: m.data.slice(0, m.count * XFADE_SEGMENT_FLOATS), count: m.count,
        viewport: m.viewport ? [...m.viewport] : undefined, halfW: m.halfW, color: [...m.color], lineAlpha: m.lineAlpha,
        fill: m.fill ? { data: m.fill.data.slice(0, m.fill.count * XFADE_FILL_QUAD_FLOATS), count: m.fill.count, color: [...m.fill.color], alpha: m.fill.alpha, gradTop: m.fill.gradTop, gradBase: m.fill.gradBase, color2: m.fill.color2 ? [...m.fill.color2] : undefined, split: m.fill.split } : undefined,
        // P5 review F3 — the bubble's SIZED stream is 5 floats/vert (per-vertex radius), not the
        // 4-float dot: the budget follows the flag and the flag itself rides the snapshot (else the
        // faded draw routes the 5-float stream through the 4-float kernel — garbage geometry).
        markers: m.markers ? { data: m.markers.data.slice(0, m.markers.count * (m.markers.sized ? XFADE_MARKER_SIZED_FLOATS : XFADE_MARKER_FLOATS)), count: m.markers.count, color: [...m.markers.color], radiusPx: m.markers.radiusPx, sized: m.markers.sized } : undefined,
        markers3d: m.markers3d ? { data: m.markers3d.data.slice(0, m.markers3d.count * XFADE_MARKER3D_FLOATS), count: m.markers3d.count, color: [...m.markers3d.color], radiusPx: m.markers3d.radiusPx, zSpanPx: m.markers3d.zSpanPx, flatDraw: m.markers3d.flatDraw, colorByZ: m.markers3d.colorByZ, lut: m.markers3d.lut, lutId: m.markers3d.lutId } : undefined,
        lineDepth: m.lineDepth,
        // P5 review F2 — the lattice specs ride the snapshot (an outgoing heatmap/surface must keep
        // drawing while it fades). SHALLOW spec copies: `values`/`lut` are the per-aux-identity
        // memoized arrays (heatGridCache/heatLutFor — minted once, never mutated), so by-reference
        // is exact and skips duplicating a potentially multi-MB grid; the spec OBJECT is fresh per
        // renderFull, so the snapshot's copy can never be mutated under it.
        heat: m.heat ? { ...m.heat } : undefined,
        surface: m.surface ? { ...m.surface } : undefined,
        dash: m.dash ? { ...m.dash } : undefined,
        arc: m.arc ? { data: m.arc.data.slice(0, m.count * 4), total: m.arc.total } : undefined,
      };
    case 'quad':
      return { kind: 'quad', up: { data: m.up.data.slice(0, m.up.count * 3), count: m.up.count }, down: { data: m.down.data.slice(0, m.down.count * 3), count: m.down.count }, viewport: m.viewport ? [...m.viewport] : undefined, halfW: m.halfW, upColor: [...m.upColor], downColor: [...m.downColor], depth: m.depth, bodyAlpha: m.bodyAlpha,
        boxChrome: m.boxChrome ? { whiskers: m.boxChrome.whiskers.slice(), whiskerCount: m.boxChrome.whiskerCount, medians: m.boxChrome.medians.slice(), medianCount: m.boxChrome.medianCount } : undefined };
    case 'pfglyph':
      return { kind: 'pfglyph', x: { data: m.x.data.slice(0, m.x.count * 3), count: m.x.count }, o: { data: m.o.data.slice(0, m.o.count * 3), count: m.o.count }, viewport: m.viewport ? [...m.viewport] : undefined, halfW: m.halfW, strokePx: m.strokePx, upColor: [...m.upColor], downColor: [...m.downColor] };
    case 'kagi':
      return { kind: 'kagi', thin: { data: m.thin.data.slice(0, m.thin.count * XFADE_SEGMENT_FLOATS), count: m.thin.count }, thick: { data: m.thick.data.slice(0, m.thick.count * XFADE_SEGMENT_FLOATS), count: m.thick.count }, viewport: m.viewport ? [...m.viewport] : undefined, thinHalfW: m.thinHalfW, thickHalfW: m.thickHalfW, thinColor: [...m.thinColor], thickColor: [...m.thickColor], lineDepth: m.lineDepth };
    default: return assertNeverMain((m as { kind: never }).kind);
  }
}

/** One main pack at a global alpha — the per-kind faded dispatch (the xfade's two calls). */
function drawMainFaded(renderer: CanvasRenderer, cam: Camera, dc: XfadeFrame['drawColors'], ld: number, m: MainDraw, alpha: number) {
  if (!(alpha > 0)) return;                  // an endpoint side draws nothing (t=0/1 ⇒ the other side is the whole frame)
  switch (m.kind) {
    case 'prism':
      // drawFading == the candle draw through the SAME candleUniform (viewport/bodyFrac/widthMode/style all
      // ride) with block[26]=alpha; no shadow stage (a translucent transient never casts — the morph precedent).
      renderer.drawFading(cam, m.data, m.count, { upColor: dc.upColor, downColor: dc.downColor, depthFactor: dc.depthFactor, viewport: m.viewport, bodyFrac: m.bodyFrac, widthMode: m.widthMode, style: m.style }, alpha);
      break;
    case 'ribbon': {
      if (m.fill) renderer.drawAreaFill(cam, m.fill.data, m.fill.count, {
        viewport: m.viewport, color: m.fill.color, alpha: m.fill.alpha * alpha,
        gradTop: m.fill.gradTop, gradBase: m.fill.gradBase, color2: m.fill.color2, split: m.fill.split,
        depthFactor: dc.depthFactor,
      });
      const rld = m.lineDepth != null ? m.lineDepth : ld;   // DP-5 line-3D: keep the per-draw z-span through the fade (no mid-transition depth pop)
      if (m.dash && m.arc) {
        renderer.drawMainRibbonArc(cam, m.data, m.arc.data, m.count, {
          viewport: m.viewport, halfW: m.halfW, color: m.color, lineAlpha: (m.lineAlpha != null ? m.lineAlpha : 1) * alpha,
          dash: m.dash, depthFactor: dc.depthFactor, lineDepth: rld, streamKey: 'xfade-ribbon-dashed',
        });
      } else {
      renderer.drawMainRibbon(cam, m.data, m.count, {
        viewport: m.viewport, halfW: m.halfW, color: m.color, lineAlpha: (m.lineAlpha != null ? m.lineAlpha : 1) * alpha,
        depthFactor: dc.depthFactor, lineDepth: rld,
      });
      }
      if (m.markers) {
        // P5 review F3 — the sized (bubble) stream fades through ITS kernel (5-float stride);
        // routing it through the 4-float dots kernel mis-reads every vertex past the first.
        if (m.markers.sized) {
          renderer.drawMainMarkersSized(cam, m.markers.data, m.markers.count, {
            viewport: m.viewport, color: m.markers.color, alpha,
          });
        } else {
          renderer.drawMainMarkers(cam, m.markers.data, m.markers.count, {
            viewport: m.viewport, color: m.markers.color, radiusPx: m.markers.radiusPx, alpha,
          });
        }
      }
      // DP-5 P9 relief dots at a transient alpha — the flatDraw rule mirrors drawFrame's on the
      // df signal (a transient pass is always MSAA-4; flat ≈ df=0 there): series dots always,
      // line-3D joins only under tilt.
      if (m.markers3d && (dc.depthFactor > 0 || m.markers3d.flatDraw)) {
        renderer.drawMainMarkers3d?.(cam, m.markers3d.data, m.markers3d.count, {
          viewport: m.viewport, color: m.markers3d.color, radiusPx: m.markers3d.radiusPx,
          zSpanPx: m.markers3d.zSpanPx, depthFactor: dc.depthFactor, alpha,
          // §3.4 color-by-z RIDES the fade (color-by-z p1 MED: dropping these drew series-flat
          // dots through the whole morph, then POPPED to the ramp at settle; copyMainDraw's
          // snapshot fields were dead until this forward). Safe only because the renderer's LUT
          // residents are ID-KEYED — a faded pass mixes -1 joins with a ramped tgt (p1 F2).
          colorByZ: m.markers3d.colorByZ, lut: m.markers3d.lut, lutId: m.markers3d.lutId,
        });
      }
      // P5 review F2 — the lattice fades with its side of the crossfade: both kernels expose a
      // per-draw alpha in the SAME uniform slot (heatU[34]/surfU[34] = dom.z — the fragment
      // multiplies premult rgb·a), so the fade is a pure spec-alpha scale, zero shader surface.
      // The tilt/flat pick mirrors drawFrame's on the df signal (the markers3d rule above): a
      // transient pass has no isFlatFrame read, and df>0 ⇔ the relief attachment set.
      // KNOWN BOUNDED CORNER: heat draws through ONE dedicated ubuf (renderer's write-before-
      // draw contract) — the only pair that heat-draws TWICE in one pass is heatmap↔surface at
      // df=0 (the tgt degrades to heat too), where both sides are the SAME lattice; the second
      // write's alpha wins both draws, a sub-tick fade asymmetry on identical pixels (settle
      // exact). Any cross-DATA lattice pair re-seeds through setTable → no transient at all.
      if (m.surface && dc.depthFactor > 0) {
        renderer.drawSurface(cam, { ...m.surface, viewport: m.viewport, depthFactor: dc.depthFactor, alpha: ((m.surface as { alpha?: number }).alpha ?? 1) * alpha });
      } else if (m.heat) {
        renderer.drawHeatmap(cam, { ...m.heat, viewport: m.viewport, alpha: ((m.heat as { alpha?: number }).alpha ?? 1) * alpha });
      }
      break;
    }
    case 'quad': {
      // D15 review p1 MED: the box quad carries bodyAlpha + boxChrome — the fade must SCALE
      // them, never strip them (drawFrame's steady quad arm is the mirror; dropping the
      // ribbons here rendered a morphing box as opaque bare bodies for the whole ~620 ms).
      const cu = { viewport: m.viewport, halfW: m.halfW, depth: m.depth, depthFactor: dc.depthFactor, aa: true, capAlpha: (m.bodyAlpha != null ? m.bodyAlpha : 1) * alpha, wallAlpha: 0.6 * alpha };
      renderer.drawMainColumn(cam, m.up.data, m.up.count, { ...cu, color: m.upColor });
      renderer.drawMainColumn(cam, m.down.data, m.down.count, { ...cu, color: m.downColor });
      if (m.boxChrome) {
        const bc = m.boxChrome;
        const ru = { viewport: m.viewport, depthFactor: dc.depthFactor, lineDepth: 0 };
        if (bc.whiskerCount > 0) renderer.drawMainRibbon(cam, bc.whiskers, bc.whiskerCount, { ...ru, halfW: 0.5, color: m.upColor, lineAlpha: 0.9 * alpha, streamKey: 'xfade-box-whiskers' });
        if (bc.medianCount > 0) renderer.drawMainRibbon(cam, bc.medians, bc.medianCount, { ...ru, halfW: 0.9, color: m.upColor, lineAlpha: 1 * alpha, streamKey: 'xfade-box-medians' });
      }
      break;
    }
    case 'pfglyph': {
      // the per-draw glyphAlpha IS the fade hook (u.p0.w) — zero extra pipeline, the design's day-one contract
      const cu = { viewport: m.viewport, halfW: m.halfW, strokePx: m.strokePx, alpha };
      renderer.drawPfGlyphs(cam, m.x.data, m.x.count, { ...cu, mode: 0, color: m.upColor });
      renderer.drawPfGlyphs(cam, m.o.data, m.o.count, { ...cu, mode: 1, color: m.downColor });
      break;
    }
    case 'kagi': {
      // the ribbon kernel's per-draw lineAlpha fades both weights — zero extra pipeline
      const cu = { viewport: m.viewport, depthFactor: dc.depthFactor, lineDepth: m.lineDepth, lineAlpha: alpha };
      renderer.drawMainRibbon(cam, m.thin.data, m.thin.count, { ...cu, halfW: m.thinHalfW, color: m.thinColor });
      renderer.drawMainRibbon(cam, m.thick.data, m.thick.count, { ...cu, halfW: m.thickHalfW, color: m.thickColor });
      break;
    }
    default: assertNeverMain((m as { kind: never }).kind);
  }
}

// ── T4-P6 "CRYSTALLIZATION" (§6, the flagship candle→P&F moment): an INCOMING pfglyph target sweeps in
// column-by-column instead of fading uniformly — contiguous instance BANDS (cells are emitted left→right
// by column) each at a staggered phase of the one blend clock. Pure draw-splitting (the drawRibbonReveal
// idiom: one upload, several firstInstance draws) — zero shader surface. The MID frames change pixels;
// the t=1 settle takes the plain drawMainFaded path (structurally the steady draw — the oracle's settle
// byte-identity tooth is untouched by construction).
const XFADE_PF_BANDS = 10;                   // sweep granularity (bands of contiguous cells ≈ column groups)
const XFADE_PF_SPREAD = 0.55;                // fraction of the clock spent sweeping (every band still completes by t=1)
function pfStaggerBands(count: number, t: number): Array<{ first: number; count: number; alpha: number }> {
  const K = Math.min(XFADE_PF_BANDS, Math.max(1, count));
  const out: Array<{ first: number; count: number; alpha: number }> = [];
  for (let b = 0; b < K; b++) {
    const first = Math.floor((b * count) / K);
    const n = Math.floor(((b + 1) * count) / K) - first;
    if (!(n > 0)) continue;
    const lag = K > 1 ? (b / (K - 1)) * XFADE_PF_SPREAD : 0;   // band b starts at lag·clock
    const alpha = Math.min(1, Math.max(0, (t - lag) / (1 - XFADE_PF_SPREAD)));
    out.push({ first, count: n, alpha });
  }
  return out;
}

// ── V2-2 — the GENERALIZED PEN DRAW-ON: EUCLIDEAN arc attributes for a ribbon segment stream, computed
// at DRAW TIME (the xfade is a transient pass that re-uploads every tick anyway — no pack change, no
// protocol change). General polylines have DIAGONAL segments, so the kagi per-axis decomposition is
// inexact; instead the prefix sums are combined to SCREEN px here (√((sx·dx)² + (sy·dy)²)) and
// NORMALIZED BY |sx| so the UNCHANGED arc shader (arcPx = |vp.x|·cum.x + |vp.z|·cum.y) reconstructs the
// exact px value with cum.y = 0 — zero new WGSL. Returns the loc-3 attribute stream + per-segment px
// ends (the fill/marker prefix cursor) + the total px (the reveal scale). Pure; node-tested.
export function ribbonArcAttributes(data: Float32Array, count: number, viewport: number[] | null | undefined): { attr: Float32Array<ArrayBuffer>; ends: Float64Array; total: number } {
  const sxRaw = viewport ? Math.abs(viewport[0]) : 1;
  const sy = viewport ? Math.abs(viewport[2]) : 1;
  const sx = sxRaw > 1e-12 ? sxRaw : 1;               // a degenerate x-scale falls back to the identity (honest px)
  const attr = new Float32Array(count * 4);
  const ends = new Float64Array(count);
  let cum = 0;
  for (let i = 0; i < count; i++) {
    const o = i * 6;
    const dx = data[o + 2] - data[o], dy = data[o + 3] - data[o + 1];
    const d = Math.hypot(sx * dx, sy * dy);
    attr[i * 4] = cum / sx; attr[i * 4 + 1] = 0;
    cum += d;
    attr[i * 4 + 2] = cum / sx; attr[i * 4 + 3] = 0;
    ends[i] = cum;
  }
  return { attr, ends, total: cum };
}

// V2-2 — the pen front's X coordinate at a given revealed arc (the polyline is x-monotone: a series is
// one point per bar left→right, so the arc front maps to ONE x). reveal ≥ total ⇒ +∞ (everything behind).
export function penFrontX(data: Float32Array, ends: Float64Array, reveal: number, count: number): number {
  if (!(count > 0)) return -Infinity;
  if (reveal >= ends[count - 1]) return Infinity;
  let s = 0;
  while (s < count && ends[s] < reveal) s++;             // ends is ascending (a cumulative arc)
  const prevEnd = s > 0 ? ends[s - 1] : 0;
  const span = ends[s] - prevEnd;
  const frac = span > 0 ? (reveal - prevEnd) / span : 1;
  const o = s * 6;
  return data[o] + frac * (data[o + 2] - data[o]);
}

// V2-2 — the per-GROUP fill prefix for a [above…|below…] two-colour stream: each group is x-ascending
// (emitted in segment order), so count the leading quads whose RIGHT edge (bx — float 6 of the 18-float
// footprintStrip quad) sits at/behind the pen front, early-breaking on the first one past it.
export function fillGroupPrefix(fillData: Float32Array, from: number, to: number, frontX: number): number {
  let k = 0;
  for (let q = from; q < to; q++) {
    if (fillData[q * 18 + 6] <= frontX + 1e-9) k++;
    else break;
  }
  return k;
}

// V2-2 — the INCOMING-RIBBON pen draw-on (the kagi lane's general sibling): the stroke traces itself on
// by euclidean arc-length; the FILL sweeps under it in whole-quad prefixes (the intro drawAreaFillReveal
// idiom — quads are per-segment, left→right); the MARKERS pop per revealed point (prefix k+1). Full
// alpha (the reveal replaces the fade); the t=1 settle takes the plain drawMainFaded path (structurally
// the steady draw — the byte-identity tooth), exactly the kagi/pfglyph precedent.
function drawRibbonDrawOn(renderer: CanvasRenderer, cam: Camera, dc: XfadeFrame['drawColors'], ld: number, m: Extract<MainDraw, { kind: 'ribbon' }>, t: number) {
  const { attr, ends, total } = ribbonArcAttributes(m.data, m.count, m.viewport);
  const reveal = t * total;
  if (m.fill) {
    if (m.fill.color2 != null && m.fill.split != null) {
      // BASELINE (V2-2 seal finding): the two-colour fill is grouped [above… | below…] — NOT segment
      // order, and straddle pairs SPLIT into two pinch quads, so a global first-k prefix draws the
      // wrong quads (right-side/wrong-colour bands detached from the pen, a settle pop). Each GROUP is
      // x-ascending (emitted in segment order), so reveal each by the PEN FRONT'S X instead: a quad is
      // behind the pen iff its right edge (bx — float 6 of the 18) sits at/behind frontX.
      const frontX = penFrontX(m.data, ends, reveal, m.count);
      const kA = fillGroupPrefix(m.fill.data, 0, m.fill.split, frontX);
      const kB = fillGroupPrefix(m.fill.data, m.fill.split, m.fill.count, frontX);
      renderer.drawAreaFillReveal(cam, m.fill.data, m.fill.count, kA + kB, {
        viewport: m.viewport, color: m.fill.color, alpha: m.fill.alpha,
        gradTop: m.fill.gradTop, gradBase: m.fill.gradBase,
        color2: m.fill.color2, split: m.fill.split, revealSplit: { above: kA, below: kB },
        depthFactor: dc.depthFactor, streamKey: 'xfade-area-fill',
      });
    } else {
      let k = 0;
      while (k < m.fill.count && ends[k] <= reveal) k++;   // whole quads fully behind the pen front (1:1 segment order)
      renderer.drawAreaFillReveal(cam, m.fill.data, m.fill.count, k, {
        viewport: m.viewport, color: m.fill.color, alpha: m.fill.alpha,
        gradTop: m.fill.gradTop, gradBase: m.fill.gradBase,
        depthFactor: dc.depthFactor, streamKey: 'xfade-area-fill',   // its own key (hygiene — transient passes bump-allocate either way)
      });
    }
  }
  renderer.drawMainRibbonArc(cam, m.data, attr, m.count, {
    viewport: m.viewport, halfW: m.halfW, color: m.color, lineAlpha: 1, reveal, dash: m.dash,
    depthFactor: dc.depthFactor, lineDepth: ld, streamKey: 'xfade-ribbon',
  });
  if (m.markers) {
    let k = 0;
    while (k < m.count && ends[k] <= reveal) k++;
    const kDots = Math.min(k + 1, m.markers.count);      // the point at the pen's origin shows from t=0⁺
    // P5 review F3 — a SIZED stream pops through its own 5-float kernel (a prefix draw indexes
    // the same per-point 6-vert blocks, so kDots works stride-agnostically).
    if (m.markers.sized) {
      renderer.drawMainMarkersSized(cam, m.markers.data, kDots, {
        viewport: m.viewport, color: m.markers.color,
      });
    } else {
      renderer.drawMainMarkers(cam, m.markers.data, kDots, {
        viewport: m.viewport, color: m.markers.color, radiusPx: m.markers.radiusPx,
      });
    }
  }
}

// ── ITEM C — the KAGI PEN DRAW-ON (§6, the "pen-draws-the-line" reveal): the INCOMING kagi target traces
// itself on from the pen's start instead of fading uniformly — the arc-length reveal on the lineExpandArc
// kernel (drawMainRibbonArc). ONE revealArcPx drives BOTH weight draws (thin + thick carry pen-order arcs
// on ONE global scale), so the pen crosses thin↔thick joints continuously. The reveal threshold is in
// WORLD px: the per-axis data-space totals combine through the SAME viewport affine the shader applies
// per fragment (|sxX|·cumX + |syY|·cumY — exact for the axis-aligned kagi). The MID frames change pixels;
// the t=1 settle takes the plain drawMainFaded path (structurally the steady draw — the oracle's settle
// byte-identity tooth is untouched by construction, the pfglyph crystallization precedent).
function drawKagiDrawOn(renderer: CanvasRenderer, cam: Camera, dc: XfadeFrame['drawColors'], m: Extract<MainDraw, { kind: 'kagi' }>, arc: NonNullable<XfadeFrame['tgtArc']>, t: number) {
  const vp = m.viewport;
  const sx = vp ? Math.abs(vp[0]) : 1, sy = vp ? Math.abs(vp[2]) : 1;   // |sxX|, |syY| (identity for the pixel fallback)
  const reveal = t * (sx * arc.totalX + sy * arc.totalY);
  const cu = { viewport: m.viewport, depthFactor: dc.depthFactor, lineDepth: m.lineDepth, lineAlpha: 1, reveal };
  renderer.drawMainRibbonArc(cam, m.thin.data, arc.thin, m.thin.count, { ...cu, halfW: m.thinHalfW, color: m.thinColor, streamKey: 'xfade-kagi-thin' });
  renderer.drawMainRibbonArc(cam, m.thick.data, arc.thick, m.thick.count, { ...cu, halfW: m.thickHalfW, color: m.thickColor, streamKey: 'xfade-kagi-thick' });
}

// Issue one crossfade tick's draws (the THIRD GPU consumer, after drawFrame/drawMorphFrame). Sequence mirrors
// drawFrame: flat less-families under the mains, src then tgt (later wins the blend where both ink), the
// TARGET chrome tail opaque. The worker imports this unchanged (route 'xfade' — transient, no cache touch).
export function drawXfadeFrame(renderer: CanvasRenderer, f: XfadeFrame) {
  const cam = makeCamera(f.camParams);
  const dfac = f.drawColors.depthFactor;
  renderer.beginFrame({ transient: true });
  renderer.setClip(f.clip);
  const flat = renderer.isFlatFrame();
  const o = f.overlays;
  if (o) markPacksDirty(o);                  // transient pass re-uploads regardless — flag-consistency (the morph discipline)
  if (flat && o) {                           // FLAT: the candle-occluded families first (the drawFrame order)
    renderer.drawFootprint(cam, o.footprints, dfac, 1, f.ovVp);
    renderer.drawTube(cam, o.tubes, dfac, 1, f.ovVp);
  }
  drawMainFaded(renderer, cam, f.drawColors, f.lineDepth, f.src, 1 - f.t);
  if (f.tgt.kind === 'pfglyph' && f.t < 1) {
    // the crystallization sweep: X then O runs, each banded on the SAME clock (an X and an O band at the
    // same column position share their phase because both streams are column-ordered)
    const m = f.tgt;
    const cu = { viewport: m.viewport, halfW: m.halfW, strokePx: m.strokePx };
    renderer.drawPfGlyphs(cam, m.x.data, m.x.count, { ...cu, mode: 0, color: m.upColor, bands: pfStaggerBands(m.x.count, f.t) });
    renderer.drawPfGlyphs(cam, m.o.data, m.o.count, { ...cu, mode: 1, color: m.downColor, bands: pfStaggerBands(m.o.count, f.t) });
  } else if (f.tgt.kind === 'kagi' && f.t > 0 && f.t < 1 && f.tgtArc) {
    // the pen draw-on (item C) — absent tgtArc degrades to the standard blend below. t=0 falls through
    // to the faded path's alpha-0 bail (the endpoint contract: the zero side draws NOTHING — V2-2
    // tightened both pen lanes; a reveal-0 draw would still ink the ~half-alpha pen-origin fragment).
    drawKagiDrawOn(renderer, cam, f.drawColors, f.tgt, f.tgtArc, f.t);
  } else if (f.tgt.kind === 'ribbon' && f.t > 0 && f.t < 1 && f.tgt.count > 0) {
    // V2-2 — the generalized pen draw-on: EVERY incoming ribbon type WITH A STROKE (line/step/
    // area/hlc/baseline/markers) traces on by euclidean arc (self-derived at draw time — no
    // pack/protocol change). A STROKE-LESS ribbon (count 0) has no arc to trace, so it takes
    // the faded path below instead of an empty draw-on (P5 review F2/F3, generalizing the P9
    // dots-only precedent): scatter-3D relief dots, scatter/bubble marker clouds — all dots at
    // alpha t — and the P5 lattice (heatmap/surface), which FADES IN through its per-draw alpha.
    drawRibbonDrawOn(renderer, cam, f.drawColors, f.tgt.lineDepth != null ? f.tgt.lineDepth : f.lineDepth, f.tgt, f.t);
  } else {
    drawMainFaded(renderer, cam, f.drawColors, f.lineDepth, f.tgt, f.t);
  }
  // No lastPrice lane AND no imageMarks lane on a transition frame (P5 review F11 — DELIBERATE,
  // the lastPrice transition contract): a mark blinks out for the xfade/morph ticks and reappears
  // with the settle's plain frame. The textures stay resident (a transient pass never prunes —
  // the prune rides only frames that OWN the field), so the reappearance re-uploads nothing.
  drawChromeTail(renderer, cam, o, f.ovVp, dfac, f.lineDepth, flat, f.panes);
  // P5 SPATIAL §4 — the lane rides the crossfade (parked panes never blink). The xfade pass
  // is FORCED MSAA-4 (relief attachment) ⇒ never flat ⇒ the single all-last slot suffices;
  // the generic two-slot form is kept for structural parity with drawFrame.
  if (f.spatial !== undefined && f.spatial.length > 0) {
    const sp = splitSpatial(f.spatial);
    const tail = flat ? sp.front : sp.behind.concat(sp.front);
    if (flat && sp.behind.length > 0) renderer.drawPaneQuads(cam, sp.behind);
    if (tail.length > 0) renderer.drawPaneQuads(cam, tail);
  }
  renderer.endFrame();
}

// ── the asset-switch MORPH frame (T1, A3c-3 c) — the SECOND GPU consumer, the transient cross-fade pass ──
// Re-mark every family pack dirty. NB the TRANSIENT pass (beginFrame{transient:true}) re-uploads every pack to its
// per-frame arena REGARDLESS of `dirty` (the persistent-VBO reuse-skip doesn't apply mid-morph), so this is really
// belt-and-suspenders / flag-consistency — mirroring the original inline renderMorph. (Local: mutates the real cached
// src/tgt packs; worker: mutates this tick's clone — either way the transient draw re-uploads.)
const markPacksDirty = (p: FamilyPacks) => { for (const k in p) { if (k === 'dashLevels') continue; (p[k as Exclude<keyof FamilyPacks, 'dashLevels'>]).dirty = true; } };   // dashLevels carries no VBO dirty-lifecycle (uploaded per draw via vData)

// The PLAIN DATA the producer (mode3d.renderMorph) hands the renderer for ONE morph tick: the morphed candle stream,
// the src/tgt overlay packs (cross-faded src@1−ip / tgt@ip per family), the morphed line-slab pack, and the optional
// surplus collapse/grow column(s). All the staggered-progress / lerp / surplus MATH + the morph STATE (ovDraws, pBuf)
// stay in mode3d (the injected progress fn can't cross the worker); only this draw sequence relocates. Pixel-space
// (the morph bakes both assets to a COMMON pixel frame, identity Viewport), so NO vp here. Mirrors renderMorph exactly.
export type MorphFrame = {
  camParams: CameraConfig;
  candle: { data: Float32Array<ArrayBuffer>; count: number };
  drawColors: { upColor: number[]; downColor: number[]; depthFactor: number };
  srcPacks: FamilyPacks | null;                                              // the OUTGOING asset's overlay packs (faded out at 1−ip); null ⇒ overlays fade in from nothing
  tgtPacks: FamilyPacks | null;                                              // the INCOMING asset's overlay packs (faded in at ip)
  slabPack: Pack;                                                            // the per-tick morphed line slabs (vertex-lerp where matched; else cross-fade) — drawn at fade 1
  surplus: { data: Float32Array<ArrayBuffer>; count: number; alpha: number } | null;   // K>1 ±1-bucket mismatch: the oldest column(s) collapse+fade
  ip: number;                                                                // smoothstep cross-fade param (src@1−ip, tgt@ip; endpoint-exact)
  dfac: number;                                                              // the candle/overlay depth β-ramp (depthFactor)
  lineDepth: number;                                                         // config.lineDepth (the slab depth-extrude factor)
  // P5 SPATIAL — the lane rides the asset-switch morph too (parked panes never blink).
  spatial?: readonly SpatialDraw[];
};

// Issue one morph tick's draws onto `renderer` (the SAME function the main thread used; the worker imports it). The
// family order MIRRORS renderFull/renderMorph exactly (candles first so depth occludes; the morphed slabs at fade 1;
// the rest cross-faded). A TRANSIENT pass (one vertex arena), so the packs are re-dirtied to force the re-upload.
export function drawMorphFrame(renderer: CanvasRenderer, f: MorphFrame) {
  const cam = makeCamera(f.camParams);
  const dc = f.drawColors;
  const { ip, dfac } = f, ld = f.lineDepth;
  const sp = f.srcPacks, tp = f.tgtPacks;
  if (sp) markPacksDirty(sp);
  if (tp) markPacksDirty(tp);
  const xfade = (drawFn: (cam: any, pack: any, extra: number, fade: number) => unknown, fam: Exclude<keyof FamilyPacks, 'dashLevels'>, extra: number) => {   // src (1−ip) then tgt (ip) per Pack family (dashLevels has its own lane below — not a Pack)
    if (sp && sp[fam].ranges.length) drawFn(cam, sp[fam], extra, 1 - ip);
    if (tp && tp[fam].ranges.length) drawFn(cam, tp[fam], extra, ip);
  };
  renderer.beginFrame({ transient: true });
  renderer.draw(cam, f.candle.data, f.candle.count, dc);
  // A2a-2 §2.7 (user-decided): the morph SHADOWS its MAIN candle stream — continuity through a tilt
  // asset-switch (no pop at either edge of the cross-fade). The CALL SITE is df-gated (doubling the
  // method's own bail) so the morph sequence pin's "absent at df=0" is literal at the TRACE level; the
  // re-bind rides the §2.6 seam in the transient frame too (the recorded arena slice — zero extra copy).
  // The SURPLUS (drawFading's collapsing ghosts) never casts, and the morph has no pane draws.
  if (dfac > 0) renderer.drawCandleShadow(cam, f.candle.data, f.candle.count, dc);
  xfade(renderer.drawFootprint, 'footprints', dfac);
  xfade(renderer.drawTube, 'tubes', dfac);
  renderer.drawSlab(cam, f.slabPack, dfac, ld, DEFAULT_LINE_W / 2);          // the morphed slabs at fade 1 (default)
  xfade(renderer.drawBox, 'boxes', dfac);
  const drawBandEdge = (c: any, pack: any, _e: number, fade: number) => renderer.drawSlab(c, pack, dfac, ld, DEFAULT_LINE_W / 2, fade);   // band edges CROSS-FADE (ds=0 flat caps), lockstep with the tube
  xfade(drawBandEdge, 'bandEdges', 0);
  // W3-3: the dashed levels cross-fade like every overlay family — distinct s/t key prefixes (a shared
  // prefix would let the tgt group's upload clobber the src group's VBO before the pass submits)
  if (sp && sp.dashLevels && sp.dashLevels.length) drawDashLevels(renderer, cam, sp.dashLevels, 'ov-dash-s', dfac, ld, 1 - ip);
  if (tp && tp.dashLevels && tp.dashLevels.length) drawDashLevels(renderer, cam, tp.dashLevels, 'ov-dash-t', dfac, ld, ip);
  xfade(renderer.drawTri, 'tris', 0);
  xfade(renderer.drawDots, 'dots', DEFAULT_DOT_RADIUS);
  if (f.surplus) renderer.drawFading(cam, f.surplus.data, f.surplus.count, dc, f.surplus.alpha);
  // P5 SPATIAL §4 — all-last back-to-front (the morph pass is forced MSAA-4 ⇒ never flat).
  if (f.spatial !== undefined && f.spatial.length > 0) {
    const sp = splitSpatial(f.spatial);
    const tail = sp.behind.concat(sp.front);
    if (tail.length > 0) renderer.drawPaneQuads(cam, tail);
  }
  renderer.endFrame();
}
