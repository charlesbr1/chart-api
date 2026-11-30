// src/chart-3d/mode3d.ts — the 3D-mode controller: thin browser glue around the pure core. Mounts a
// TRANSPARENT <canvas> over the chart that draws ONLY the candle boxes in relief; the 2D SVG stays
// fully visible underneath (grid, axes, indicators, sub-panes all unchanged) and createChart hides only
// the 2D candle group + fades the drawings. Owns the WebGPU device + surface + the candle renderer + camera +
// prefs, and drives:
//   • render()      — the FULL pipeline (pull Z → normalize → pack → draw candles), called SYNCHRONOUSLY
//                     from createChart.renderNow (already in the chart's rAF).
//   • renderLive()  — O(1) live-tick path: rewrite ONLY the last candle (no re-pack), redraw.
//   • a self-owned rAF — coalesced redraws for changes outside the chart loop: rotation (camera-only,
//                     reuses the cached instances) and config (full); plus the (vestigial) entry tilt anim.
//
// All risky logic (Z resolution, the H1 window alignment, normalization windowing, instance packing)
// lives in mode3d-core.js and is node-tested; this file is the glue, verified live. The DEPTH RAMP
// (u_depthFactor = smoothstep of |β|) collapses the boxes to z=0 at β=0, so a flat wheel is pixel-
// identical to the 2D candles and the relief grows as the wheel rolls.

import { createDevice } from './webgpu/device.ts';
import { createSurface } from './webgpu/surface.ts';
import { createRenderer } from './webgpu/renderer.ts';
import { getSettingsPopup } from '../chart-ui/settings-popup-registry.ts';   // the tier-safe seam (was window.SettingsPopup) — colour-var helper probe, null off a popup-bearing page
import { makeMsaaPolicy, type MsaaPolicy } from './webgpu/msaa-policy.ts';
import { packBatches, vpArr, drawFrame, drawMorphFrame, type PaneDraw, type FamilyPacks, type GpuFrame, type MorphFrame, drawXfadeFrame, copyMainDraw, type XfadeFrame, type MainDraw, type DashLevelGroup, type CompareDraw, type SpatialDraw } from './webgpu/draw-frame.ts';   // the worker-clean GPU frame + morph consumers + the shared pack shapes (A2/A3)
import type { TextLabel } from './webgpu/text/text-emitter.ts';   // TEXT-UNIFY S-B.3b — the GPU axis-label lane
import { buildComparePack, buildCompareViewport, compareBase, compareUnionDisplayRange, compareWidenedBand } from './compare-lane.ts';   // L3a: the COMPARE lane's pure pack/viewport/union core (option A — main linear, compares ratio-vps aligned to the shared % axis)
import { percentToPrice } from '../chart-render/percent-scale.ts';   // L3a: the union display %-range → the widened MAIN band (so every series aligns to one % axis)
import { registerChart, canUseRenderWorker, debugKillWorker, type ChartHandle } from './webgpu/worker-client.ts';   // drop-SVG §7.6: the per-page render WORKER (off-thread, one shared GPUDevice + OffscreenCanvas)
import type { PostSize } from './webgpu/post-frame.ts';
import type { FromWorker } from './webgpu/worker-protocol.ts';
import { makeCamera, clampBetaDeg, clampYawDeg } from './camera.ts';
import { computeExtrema, normalizeValue, buildDepths } from './z-source.ts';
import { morphInstances, morphSurplus, morphSrcSlice, progressSpan, viewportBake, INSTANCE_FLOATS, DEFAULT_BODY_FRAC, LOD_BODY_FRAC, MAX_INSTANCES } from '../chart-render/instance-buffer.ts';
import { pickRepresentation } from '../chart-render/representations.ts';   // B3-e: the live tail rewrite dispatches through the registry (renderPrimitive already does — buildFrameInstances)
import { candlePackStream } from '../chart-render/candle-representation.ts';   // P4.1: the prism narrowing of the kind-tagged pack (renderFull/captureMorphTgt) — throws on any other kind
import { ribbonPackStream } from '../chart-render/line-representation.ts';     // P4.2: the ribbon twin (line/area main series)
import { areaFillOf, AREA_FILL_QUAD_FLOATS } from '../chart-render/area-representation.ts';   // P4.3: the AREA band fill (null on LINE packs — the arm is shared)
import { markerDotsOf, AUX_FILL, AUX_MARKERS, AUX_TWO_COLOUR, AUX_MARKERS_SIZED, AUX_HEAT, AUX_MARKERS_3D, AUX_LINE_3D } from '../chart-render/line-family-representations.ts';   // DP-3 T2.1: line-family secondary geometry — dot markers + auxKind dispatch
import { dots3dOf } from '../chart-render/relief3d-representations.ts';   // DP-5 P9 leftovers: the relief-3D dot stream reader (scatter-3D dots / line-3D joins)
import { bubbleDotsOf } from '../chart-render/bubble-representation.ts';   // DP-5 bubble: the sized-dot stream reader (5-float billboards)
import { heatGridOf } from '../chart-render/heatmap-representation.ts';   // DP-5 heatmap: the P5 lattice reader
import { SURFACE_PIPELINE_KEY } from '../chart-render/surface-representation.ts';   // DP-5 P9: the relief twin of the lattice
import { colormapLUT, SEQUENTIAL_STOPS, DIVERGING_STOPS } from '../chart-render/chart-theme.ts';   // DP-5 heatmap: the theme LUTs (256-entry, memoized below)
import { columnStreamsOf } from '../chart-render/columns-representation.ts';   // DP-3 T2.2: the columns UP/DOWN quad streams
import { BOX_PIPELINE_KEY } from '../chart-render/box-representation.ts';     // D15: the quad-arm box sub-dispatch (bodies + chrome)
import { segmentsOf } from '../chart-render/line-family-representations.ts';   // D15: the AUX_SEGMENTS chrome view (median/stems/caps)
import { pfGlyphCellsOf } from '../chart-render/pf-representation.ts';         // DP-3 T4-P3: the P&F X/O cell streams
import { kagiStreamsOf } from '../chart-render/kagi-representation.ts';       // DP-3 Kagi: the thin/thick slab streams
import { dashOf } from '../chart-render/line-style.ts';                       // V2-1: the solid/dashed/dotted style resolver (typeParams → dash descriptor)
import { ribbonArcAttributes } from './webgpu/draw-frame.ts';                 // V2-1: the euclidean px arc stream for the STEADY dashed ribbon
import { candleNodeStyleOf } from '../chart-render/ohlc-representations.ts';   // DP-3 T1: prism pipelineKey → the per-draw candle-node STYLE (0 candle/1 hollow/2 ohlc-bar/3 hi-low)
import { priceToValue, valueToPrice, MARGIN_MAIN } from '../chart-render/price-scale.ts';
import { buildDashLevelGroups, annotationLineItems, annotationBandQuads, type AnnotationLine, type AnnotationBand } from './overlay-geometry.ts';   // W3-3: the VP reference lines → dashed-level groups (CSS-parity dashes; pure, matrix-tested). DP-5: + the public constant/freeform annotation bake
import { computeLastPriceLine, updateLastPriceLine, lastPriceDir } from './last-price.ts';   // W3-3: the last-price line maths (pure, matrix-tested)
import { driftExceeds } from '../chart-render/y-transform.ts';
import {
  listZSources, autoModeFor, paneRangeFor, resolveExtrema, windowValues, buildFrameInstances, buildViewport, samePackX, overscanRange, revealPriceRange,
  buildPaneViewport, buildPaneLineSegments, buildPaneHistogramColumns, paneHistogramBarWidth, buildPaneRibbonColumns, paneColumnX, PANE_INSET,
  VOLUME_SOURCE, DEPTH_KEY, defOffsetOf, paneSourceWindow, lerpOhlcSeries, type OhlcLerpScratch,
} from './mode3d-core.ts';
import { collectOverlays } from './overlay-source.ts';
import { morphSlabBatches } from './overlay-morph.ts';
import { buildTimeAxis3D } from './time-axis-3d.ts';
import { buildPriceAxis3D, type PriceAxisPane3D } from './price-axis-3d.ts';
import { extendedDrawRange } from './draw-range.ts';
import { bandEdgeSegments, tubeMesh, slabInstances, dotVertices, triVertices, boxInstances, footprintStrip, columnInstances, DEFAULT_LINE_W, AREA_FILL_ALPHA, DEFAULT_DOT_RADIUS, DOT_FLOATS, TUBE_FLOATS, SLAB_INSTANCE_FLOATS, BOX_INSTANCE_FLOATS, TRI_FLOATS, COLUMN_INSTANCE_FLOATS } from './overlay-geometry.ts';   // lineVertices dropped: the vp lines (its last mode3d client) ride the arc kernel now (W3-3)
import { parseRgb, cssColorToRgba } from './color-util.ts';

const STORE_KEY = 'chart3d.v1';
// DP-5 heatmap — the two theme LUTs, built once (256 RGBA8 entries). The GPU LUT texture is
// keyed by the STABLE heatSpec.lutId (0 = sequential, 1 = diverging — review F9), never by this
// array's identity: a worker 'frame' structured-clones the bytes into a fresh identity every
// full render, so an identity key churned the texture per frame. The memo still saves the
// rebuild CPU-side; the id keeps the texture stable across frames AND across the clone.
const HEAT_LUTS: { sequential?: Uint8Array; diverging?: Uint8Array } = {};
function heatLutFor(kind: 'sequential' | 'diverging'): Uint8Array {
  return (HEAT_LUTS[kind] ??= colormapLUT(kind === 'diverging' ? DIVERGING_STOPS : SEQUENTIAL_STOPS, 256));
}
const FALLBACK_UP = [0.13, 0.65, 0.55], FALLBACK_DOWN = [0.93, 0.33, 0.32];
// drop-SVG §7.6 — render off the per-page WORKER (one shared GPUDevice, OffscreenCanvas) when capable, else the local
// main-thread renderer. DEFAULT ON (THE FLIP): the worker is the render path for every chart on a capable device — one
// device per page (the multi-chart prerequisite), the DOM frame-producer + the SVG hit-test stay main-thread. Proven
// headless: the full 3D spec suite (50 tests) + a 2-chart-one-worker smoke all paint through the worker. A page can force
// either path via `window.__CHART3D_FORCE_WORKER` (true → worker if capable; false → LOCAL — the safety valve + the
// ONLY path that still exercises the main-thread renderer, so a forced-local spec keeps it from rotting). The 31 SVG
// goldens separately gate the 2D-series reference the worker's β=0 output must match. canUseRenderWorker() gates capability.
const RENDER_WORKER_DEFAULT = true;

// ── internal scratch shapes (TS-only) ── coords/series/extrema cross the createChart boundary (host-provided
// BarStore + chartCoords) and are honestly `any`; the structurally-known fields are typed precisely.
type RGBA = number[];
type Colors = { up: RGBA; down: RGBA };
type DrawRange = { drawStart: number; drawEnd: number };
/** S5 caching — the cached sub-pane draws + the metadata redrawCamera's fast path checks before reusing them: `slot`
 *  (a zoom-X changes the histogram/ribbon bar width → re-collect) and `paneCount` (a pane add/remove → re-collect). */
type PaneCache = { draws: PaneDraw[]; hideKeys: Array<{ key: string; cls: string }>; slot: number; paneCount: number };
/** the RAW per-frame overlay families (geometry records; positions/center + per-batch uniforms). */
type RawFamilies = { tubes: any[]; slabs: any[]; bandEdges: any[]; dots: any[]; tris: any[]; footprints: any[]; boxes: any[]; dashLevels: DashLevelGroup[] };   // dashLevels: W3-3 pre-baked px groups (bakeOverlaysToPixel spreads them through untouched)
type SurfaceObj = NonNullable<ReturnType<typeof createSurface>>;
type RendererObj = ReturnType<typeof createRenderer>;
/** the candle margin packed beyond the committed view on each side ON A PAN-ESCAPE re-pack (β=0, lodK=1), so the
 *  subsequent pans WITHIN it reuse the cached buffer. NOT packed on a normal renderFull (β=0 stays the committed
 *  view → the seamless-flat handoff is byte-identical). Budget-clamped by overscanRange; the scissor hides the margin. */
const OVERSCAN_BARS = 120;
/** re-center the overscan pack when a pan brings the view within this many bars of an EXTENDABLE pack edge (not a
 *  data edge), so continuous panning re-packs BEFORE the margin runs out — never stalling AT the edge. < OVERSCAN_BARS. */
const RECENTER_BARS = 40;
/** B (drop-SVG finish) — the IntersectionObserver cull's rootMargin: a chart within this band of the viewport still
 *  renders (pre-render just-off-screen charts so a scroll-in doesn't flash blank); beyond it → culled (0 worker work).
 *  Critical once C default-activates WebGPU on EVERY chart of a multi-chart page (codex/compare) — only the on-screen
 *  ones should drive the ONE worker. */
const CULL_ROOT_MARGIN = '256px';
/** B (drop-SVG finish) — the coalesced-rAF FPS cap: min ms between two schedule()-driven renders. 9ms → a STRICT NO-OP
 *  up to ~110Hz (every common display's frame interval — 60Hz 16.7ms, 75Hz 13.3, 90Hz 11.1, 100Hz 10 — clears it, so
 *  CI/goldens/pack-stats counts are unchanged AND no common display's rotation/config drag is throttled), and it trims
 *  ONLY a 120Hz+ (8.3ms) display's redundant schedule() renders to ≥60fps. Deliberately NOT 15ms — that would floor
 *  75/90/144Hz down to 37.5–50fps (a jank regression the B3 review caught). Only schedule()-driven renders throttle here
 *  (rotation drags / config sliders); the main pan/zoom/live render paths bypass schedule() so they stay at the chart's
 *  own rAF rate — so the cap trims discretionary over-rendering, never the committed render or the entry anim. */
const MIN_FRAME_MS = 9;

/** the camera-only-redraw cache: the packed instances + the geometry they were built for. */
interface LastFrame {
  coords: any; data: Float32Array; count: number; step: number; ext: DrawRange;
  kind: 'prism' | 'ribbon' | 'quad' | 'pfglyph' | 'kagi';   // P4.2/DP-3 T2.2/T4-P3/Kagi: the cached pack's kind — redrawCamera/renderLive dispatch on it (prism = candles, ribbon = line/area, quad = columns/silhouette, pfglyph = P&F marks, kagi = yin/yang line)
  pfQuad?: boolean;   // T4 pass-4: kind 'quad' AND the pack is the PF DEGRADE silhouette (pipelineKey 'quad:pf') — gate 2b re-packs its band moves (threshold-bearing), while the real columns type keeps the autoscale-Y fast path
  dash?: { periodPx: number; duty: number };   // V2-1: the STEADY line style's dash descriptor (undefined = solid — every path byte-identical)
  arc?: { data: Float32Array<ArrayBuffer>; total: number };   // V2-1: the euclidean px arc stream the dash draws with (scale-valid per gate 2c)
  fill?: { data: Float32Array; count: number; auxKind?: number; split?: number };   // P4.3 AREA / DP-3 T2.1: the cached band-fill quads (18 floats each; absent on LINE/prism). auxKind (0 area / 2 baseline two-colour / 3 HLC band) + split (baseline's above|below two-draw boundary) drive redrawCamera's ribbonFillSpec; renderLive full-renders the fill types (T2.1 v1)
  markers?: { data: Float32Array; count: number; sized?: boolean };   // DP-3 T2.1 line-with-markers: the cached dot billboard stream (drawMainMarkers); absent on the other ribbons/prism. sized = DP-5 bubble (the 5-float dotsSized stream — the redraw rebuild must keep routing it to drawMainMarkersSized)
  m3d?: { data: Float32Array; count: number; radiusPx: number; zSpanPx: number; flatDraw: boolean; colorByZ?: boolean; lut?: Uint8Array<ArrayBuffer>; lutId?: number };   // DP-5 P9 relief dots (scatter-3D series dots / line-3D round joins) — the built spec sans colour (re-read per redraw), re-posted with upload 'skip'
  zLineDepth?: number;   // DP-5 line-3D: the per-draw slab-depth override (the surface's zSpanPx) — rides every redraw rebuild
  heat?: Record<string, unknown>;      // DP-5 P5/P9: the BUILT lattice draw spec — re-posted per redraw (version-gated uploads make the re-bind free; quad/scale factors are pack-fixed, a mode/resize change re-enters renderFull)
  surface?: Record<string, unknown>;   // DP-5 P9: the built relief-mesh spec (the heat spec + node-centre quad + zSpanPx)
  up?: { data: Float32Array; count: number };         // DP-3 T2.2 columns: the cached UP quad stream (value≥baseline); redrawCamera re-posts it
  down?: { data: Float32Array; count: number };       // DP-3 T2.2 columns: the cached DOWN quad stream (value<baseline)
  colK?: number;                                       // DP-3 T2.2 columns: the baked LOD bucket width (K bars) — redrawCamera re-derives halfW = bodyFrac·colK·pxPerBar/2
  typeStamp: string | undefined;   // the TYPE STAMP (representation id + params fingerprint) the pack was built under (pass-B f1 / pass-C s1): every `last` consumer — render/redrawCamera/renderLive/beginMorph — bails to a full re-pack on a mismatch, so no path can serve a pack built under another type
  band: { priceMin: number; priceMax: number };
  widenedBand?: { priceMin: number; priceMax: number };   // widen p1 MED-2: the compare-union band the scene was packed at (undefined = natural)
  viewport: { sxX: number; txX: number; syY: number; tyY: number; packOrigin: number; vOrigin: number } | null;   // the data-space pack's per-pane Viewport (null = legacy PIXEL fallback)
  bodyFrac: number;   // the candle body-width fraction the pack used (shader widthMode 1 + the morph bake recompute the px width with it; inert under ribbon)
  style?: number;     // DP-3 T1: the candle-node draw STYLE (candleNodeStyleOf(pipelineKey); 0/absent candle) — redrawCamera reuses it; rides the DRAW, not the pack

  buildSpan: number;  // the price-band SPAN at pack time (priceMax−priceMin) — the step-3 autoscale-Y drift gate's span-ratio reference (driftExceeds), never updated by the fast path
  packRange: { renderStart: number; renderEnd: number };   // the BAR range the buffer covers (wide after a pan-escape, else the committed/reveal range) — samePackX checks the view sits inside it
  lastPrice?: DashLevelGroup | null;   // W3-3: the last-price dashed line (DATA-space on the pack's own origins); renderLive moves it in place, redrawCamera re-posts it
  imageMarks?: Array<Record<string, unknown>> | null;   // DP-5 P5 pictures — pack-space quads (re-posted per redraw, re-baked per full frame)
  boxChrome?: { whiskers: Float32Array<ArrayBuffer>; whiskerCount: number; medians: Float32Array<ArrayBuffer>; medianCount: number };   // D15 box — the chrome pair-instance streams survive the redraw reassembly
  bodyAlpha?: number;                                    // D15 box — the semi-opaque body (capAlpha) survives too
}
/** the anchored-normalization cache. */
interface AnchorCache { token: string; bars: any; extrema: any }
/** the asset-switch reflow state (T1) — driven tick-by-tick by chart/candle-reflow.ts. */
interface MorphState {
  srcBuf: Float32Array; srcCount: number;
  tgtBuf: Float32Array | null; tgtCount: number;
  frame: any; out: Float32Array | null; plan: any; progressFn: any;
  pBuf: ArrayLike<number> | null; wpBuf: ArrayLike<number> | null; surplusBuf: Float32Array | null;
  srcOverlays: RawFamilies | null; tgtOverlays: RawFamilies | null;
  srcPacks: FamilyPacks | null; tgtPacks: FamilyPacks | null; ovDraws: number;
  _lastSurplus?: { count: number; alpha: number; kind: string } | null;
}
const DEFAULT_DEPTH = 0.5;   // depth budget = 0.5·chartH (boxes extrude from the plane → obviously deep)
const DEFAULT_TUBE_DEPTH = 1.0;   // band-tube z-radius = ry·tubeDepth (circular default; live-tunable via the panel slider)
const DEFAULT_LINE_DEPTH = 24;    // line-slab constant z-extrusion (px) — deep enough that the translucent Z-relief reads (live-tunable)
/** The depth-config DEFAULTS as one value — the same base the controller seeds its live config
 *  from below. index.ts's lean get3DConfig() (gpuDisplay:'none' — no controller exists) returns THIS,
 *  so the public `get3DConfig(): Chart3DConfig` contract holds on every instance (it used to
 *  return `{}`, whose required numeric fields were undefined at runtime — public-surface p1 MED). */
export function defaultChart3DConfig(): { depthScale: number; tubeDepth: number; lineDepth: number; lineDepthMode: 'flat' | 'source'; normMode: 'signed' | 'bounded' | 'unsigned' | 'auto'; normWindow: 'anchored' | 'visible'; scatterColorByZ: boolean; areaGradient: boolean } {
  return { depthScale: DEFAULT_DEPTH, tubeDepth: DEFAULT_TUBE_DEPTH, lineDepth: DEFAULT_LINE_DEPTH, lineDepthMode: 'flat', normMode: 'auto', normWindow: 'anchored', scatterColorByZ: true, areaGradient: false };   // areaGradient mirrored for full/lean SHAPE SYMMETRY (p2 LOW — the live config carries it)
}
const COMPARE_LANE_ALPHA = 0.95;  // L3a: the compare close-line stroke alpha (near-opaque — a reference series, slightly under the main)
const SLAB_DEPTH_ALPHA = 0.6;     // line-slab DEPTH-face opacity ("la profondeur Z" you see through) — user spec: 60%
const FOOTPRINT_ALPHA = 0.16;     // Ichimoku-cloud depth-shadow opacity at FULL tilt (faded ×depthFactor → 0 at β=0)
const RAMP_DEG = 32;         // rotation magnitude hypot(|pitch|,|yaw|) at which the relief reaches FULL depth (smoothstep from 0 at flat; see depthFactor)
const REVEAL_PRICE_MARGIN = 0.5;   // bounded vertical auto-zoom: the reveal may expand the price band by up to this fraction of the committed span PER SIDE, so revealed bars at other price levels show without crushing the in-view candles (tunable)
const ENTRY_MS = 520;        // (vestigial) eased entry — only the wheel's animate:false path is used now
const TYPE_MORPH_MS = 620;  // DP-3 T2.4 typeMorph duration — matches candle-reflow's MORPH_DURATION_MS (the asset-switch morph), so a candle-node TYPE switch feels like an asset switch (local const: chart-3d must not import chart/)

/** True iff two stamped-geometry records describe the SAME packed instances (a pure tilt differs only
 * in β, which lives outside coords). Any geometry change ⇒ the cached instances are stale. */
function sameGeom(a: any, b: any) {
  return !!a && !!b
    && a.viewStart === b.viewStart && a.viewEnd === b.viewEnd
    && a.padX === b.padX && a.padR === b.padR && a.padT === b.padT && a.chartH === b.chartH
    && a.slot === b.slot && a.cw === b.cw && a.ch === b.ch
    && a.priceMin === b.priceMin && a.priceMax === b.priceMax
    && a.lodK === b.lodK;   // a zoom that changes the LOD bucket factor must force a full re-pack (not camera-only)
}

// The candle body-width fraction the pack used (LOD buckets are wider) — the shader (widthMode 1) + the morph bake
// recompute the px body width from sxX with it, so it MUST match packInstances/packBuckets (lodK>1 ⇒ packBuckets).
const bodyFracFor = (coords: any) => (coords && coords.lodK > 1 ? LOD_BODY_FRAC : DEFAULT_BODY_FRAC);

// A PaneDraw.vp must be PLAIN DATA: the GpuFrame crosses the worker postMessage boundary, and a makeViewport object's
// toPixel*/matrix CLOSURES aren't structured-cloneable (DataCloneError). buildPaneViewport returns the full Viewport
// (its closures serve the node test + the candle path); a pane only ever reads the scalars (drawFrame → vpArr; the
// reuse path → packOrigin/vOrigin), so store JUST those six. (Local-path byte-identical — same scalar values drawn.)
type PlainVp = { sxX: number; txX: number; syY: number; tyY: number; packOrigin: number; vOrigin: number };
const plainVp = (v: PlainVp): PlainVp => ({ sxX: v.sxX, txX: v.txX, syY: v.syY, tyY: v.tyY, packOrigin: v.packOrigin, vOrigin: v.vOrigin });

// the families the morph CROSS-FADES (src@1−ip / tgt@ip), in renderMorph's draw order — NOT `slabs` (those are the
// per-tick morphed slabPack, drawn separately at fade 1). Used to compute morph.ovDraws (debug) main-side (the worker
// draws the morph off-thread + can't return the count), mirroring drawMorphFrame's xfade.
const MORPH_XFADE_FAMILIES: Exclude<keyof FamilyPacks, 'dashLevels'>[] = ['footprints', 'tubes', 'boxes', 'bandEdges', 'tris', 'dots'];   // Pack families only — the W3-3 dashLevels lane xfades separately inside drawMorphFrame (not a Pack, no ranges)

// Bake the DATA-space overlay families → PIXEL via a Viewport, for the asset-switch morph: the reflow lerps/cross-fades
// src↔tgt in a COMMON pixel space (the two assets' price bands differ, so their data-space coords aren't comparable),
// then draws the IDENTITY viewport — exactly what the candle srcBuf viewportBake does. Maps each stride-group's in-plane
// (x,y) anchor at floats [0,1]; `radii` ALSO scales floats 4,5 by |syY| (the tube's ry/rzFull, a VALUE half-height);
// `p1` ALSO maps a SECOND endpoint at floats [2,3] (the slab/band-edge instance's p1). Returns NEW buffers (the live
// frame's raw families stay data-space — still drawn by redrawCamera/renderLive). lines (VP-ref, px) + boxes (VPVR, px)
// pass through untouched; NO-OP when vp null. tri's px OFFSET at [2,3] is NOT mapped (it's a post-vp px quantity).
function bakeOverlaysToPixel(raw: RawFamilies, vp: { sxX: number; txX: number; syY: number; tyY: number } | null | undefined): RawFamilies {
  if (!vp) return raw;
  const syMag = Math.abs(vp.syY);
  const mapBuf = (src: Float32Array, stride: number, opts: { radii?: boolean; p1?: boolean }): Float32Array => {
    const out = new Float32Array(src);   // copy, then overwrite the mapped lanes
    for (let i = 0; i + stride <= out.length; i += stride) {
      out[i] = vp.sxX * src[i] + vp.txX;
      out[i + 1] = vp.syY * src[i + 1] + vp.tyY;
      if (opts.p1) { out[i + 2] = vp.sxX * src[i + 2] + vp.txX; out[i + 3] = vp.syY * src[i + 3] + vp.tyY; }   // slab/band-edge instance's p1 (ds at [4,5] stays — a depth scale, not a coord)
      if (opts.radii) { out[i + 4] = src[i + 4] * syMag; out[i + 5] = src[i + 5] * syMag; }
    }
    return out;
  };
  const mapItems = (items: any[], stride: number, key: 'positions' | 'center', opts: { radii?: boolean; p1?: boolean } = {}) =>
    items.map((it) => ({ ...it, [key]: mapBuf(it[key], stride, opts) }));
  return {
    ...raw,
    footprints: mapItems(raw.footprints, 3, 'positions'),
    tubes: mapItems(raw.tubes, TUBE_FLOATS, 'positions', { radii: true }),
    dots: mapItems(raw.dots, DOT_FLOATS, 'center'),
    tris: mapItems(raw.tris, TRI_FLOATS, 'positions'),
    slabs: mapItems(raw.slabs, SLAB_INSTANCE_FLOATS, 'positions', { p1: true }),
    bandEdges: mapItems(raw.bandEdges, SLAB_INSTANCE_FLOATS, 'positions', { p1: true }),
  };
}

/**
 * @param {{ el:HTMLElement, getCoords:()=>*, getSeries:()=>*, getRawSeries?:()=>*, zSeries:Function,
 *           getInstances:()=>Array, registryOf:(t:string)=>*, instSeriesKey:(k:string,n:string)=>string,
 *           labelOf?:(i:*)=>string, getScaleMode:()=>string, makePriceToY:Function,
 *           getRegistryIds?:()=>string[], setDepthZSource?:(type:string|null,key?:string,cfg?:*)=>void,
 *           onReady?:()=>void, onUnavailable?:()=>void, onTextVoiceLost?:()=>void }} opts
 *   onReady fires after the FIRST 3D frame paints (the host hides the 2D candles then — seamless, β=0 is
 *   pixel-identical); onUnavailable fires if WebGPU init hard-fails after an optimistic setActive (host reverts).
 *   onTextVoiceLost (S-C LOW-2, generalized at S-D.1) fires when the GPU text lane can NEVER speak again this
 *   session — the worker capped its chrome-font retries, or a cell sink minted null (C6: a dead sink never
 *   falls through). The host re-enables the SVG axis voice (the lane would otherwise run permanently blank).
 */
// P5.2 — the AREA fill spec. Default = the flat mint fill (byte-identical to pre-P5.2). With `gradient` on
// (config.areaGradient, the mini-HTF parity path) it becomes a per-TREND vertical gradient: the fill's value-space Y
// extent [baseline, peak] rides params.z/w (tri-list.wgsl fades α full→0 from peak→baseline), and the colour/alpha pick
// green/red from the window trend (last close vs first close). 18 floats/quad; the close-line verts are A=(x@0,y@1)
// and B=(x@6,y@7); the shared baseline is at y@4. The trend reads the close verts at the extreme x (draw-order-robust).
const AREA_GRAD_ALPHA_UP = 0.35, AREA_GRAD_ALPHA_DN = 0.30;   // the mini-HTF colorStop alphas (up / down)
function areaFillSpec(
  fill: { data: Float32Array; count: number }, colors: { up: number[]; down: number[] }, gradient: boolean, upload?: 'skip' | { first: number; len: number },
): { data: Float32Array<ArrayBuffer>; count: number; color: number[]; alpha: number; gradTop?: number; gradBase?: number; upload?: 'skip' | { first: number; len: number } } {
  const data = fill.data as Float32Array<ArrayBuffer>, count = fill.count;
  const withUpload = <T extends object>(o: T) => (upload !== undefined ? { ...o, upload } : o);
  if (!gradient || count < 1) return withUpload({ data, count, color: colors.up, alpha: AREA_FILL_ALPHA });
  // The baseline is the shared fill floor (vert offset 4, identical across quads) = value(priceMin), the window LOW.
  // Everything else is anchored to it, which makes both the gradient and the trend ORIENTATION-ROBUST — correct in
  // value-space (Y-up, baseline = min) AND pixel-space (Y-down, baseline = max), so the oracle's pixel-fallback scene
  // renders the same visual gradient the production data-space instance does.
  const gradBase = data[4];
  let maxTop = -Infinity, minTop = Infinity, xMin = Infinity, xMax = -Infinity, yAtXMin = 0, yAtXMax = 0;
  for (let q = 0; q < count; q++) {
    const b = q * 18;
    for (const [ox, oy] of [[0, 1], [6, 7]] as const) {   // the two close-line (top) verts of the quad
      const x = data[b + ox], y = data[b + oy];
      if (x < xMin) { xMin = x; yAtXMin = y; }
      if (x > xMax) { xMax = x; yAtXMax = y; }
      if (y > maxTop) maxTop = y;
      if (y < minTop) minTop = y;
    }
  }
  void xMin; void xMax;
  // gradTop = the close extreme FARTHEST from the baseline (the peak). t=(y−gradBase)/(gradTop−gradBase) is then 0 at
  // the baseline → 1 at the peak in both frames (tri-list.wgsl: opaque peak → transparent baseline).
  const gradTop = Math.abs(maxTop - gradBase) >= Math.abs(minTop - gradBase) ? maxTop : minTop;
  // trend = the LAST close vs the FIRST (extreme-x verts). Distance-from-baseline is monotonic in price (baseline =
  // the window low), so "last farther from baseline than first" = "last price ≥ first price" = uptrend, orientation-free.
  const trendUp = Math.abs(yAtXMax - gradBase) >= Math.abs(yAtXMin - gradBase);
  return withUpload({
    data, count,
    color: trendUp ? colors.up : colors.down,
    alpha: trendUp ? AREA_GRAD_ALPHA_UP : AREA_GRAD_ALPHA_DN,
    gradTop, gradBase,
  });
}

// DP-3 T2.1 — the line-family fill spec: the shipped areaFillSpec, GATED + extended by uniforms.auxKind. The per-trend
// gradient is AREA-only (auxKind 0/absent): the HLC band's floor VARIES per bar (auxKind AUX_BAND) and baseline is
// two-colour, so both force the flat fill. Baseline (auxKind AUX_TWO_COLOUR) adds color2 = the down token + split =
// the above|below two-draw boundary (in quads). Area (auxKind absent/AUX_FILL) is byte-identical to areaFillSpec.
function ribbonFillSpec(
  fill: { data: Float32Array; count: number; auxKind?: number; split?: number },
  colors: { up: number[]; down: number[] }, cfgGradient: boolean, upload?: 'skip' | { first: number; len: number },
): ReturnType<typeof areaFillSpec> & { color2?: number[]; split?: number } {
  const auxKind = fill.auxKind != null ? fill.auxKind : AUX_FILL;
  const spec = areaFillSpec(fill, colors, cfgGradient && auxKind === AUX_FILL, upload);
  if (auxKind === AUX_TWO_COLOUR) return { ...spec, color2: colors.down, split: fill.split != null ? fill.split : 0 };
  return spec;
}

export function createMode3D(opts: any) {
  const { el, getCoords, getSeries, getRawSeries, zSeries, getInstances, registryOf, instSeriesKey, labelOf,
    getScaleMode, makePriceToY, getRegistryIds, setDepthZSource, getPaneInfo, getSeriesType, getTypeStamp, getTypeParams, barColorsOf, getAxisChrome,
    // L3a — the COMPARE seam (L3b fills it): getCompares() ⇒ { list: resolved compares (each aligned to the
    // main index + its close@anchorT + color + visible), aMain: main close@anchorT } | null. null ⇒ NO compare
    // mode (the stub default) ⇒ every compare-lane path below is skipped ⇒ L2 byte-identical (gpu-oracle 82/82).
    getCompares = () => null } = opts;
  // DP-3: the CURRENT series type id (state.type) — threads into buildFrameInstances' o.seriesType and the
  // live-tail's pickRepresentation. Optional dep: absent (older embedders/tests) ⇒ undefined ⇒ the candle default.
  const seriesTypeOf = (): string | undefined => (getSeriesType ? getSeriesType() : undefined);
  // The type-coherence STAMP — id + params fingerprint when the host provides it (a params-only
  // setType must invalidate the pack cache STRUCTURALLY once a params-bearing type ships, pass-C
  // suspicion 1); falls back to the bare id for older embedders (params-less types ⇒ equivalent).
  const typeStampOf = (): string | undefined => (getTypeStamp ? getTypeStamp() : seriesTypeOf());

  const prefs = loadPrefs();
  let betaDeg = 0;        // committed tilt (pitch) target. ALWAYS starts at 0 (flat = 2D): the rotation control
  let betaShown = 0;     // drives entry, and we never auto-re-enter 3D on load (orientation is session-only).
  let yawDeg = 0;        // committed yaw (2nd axis, the trackball/roulette). Session-only, starts at 0.
  let yawShown = 0;
  let zSourceId = prefs.zSource || 'volume';
  const config = {
    depthScale: prefs.depthScale != null ? prefs.depthScale : DEFAULT_DEPTH,
    scatterColorByZ: true as boolean,   // §3.4 color-by-z (scatter-3D dots ramp height; API knob, not persisted)
    tubeDepth: prefs.tubeDepth != null ? prefs.tubeDepth : DEFAULT_TUBE_DEPTH,
    lineDepth: prefs.lineDepth != null ? prefs.lineDepth : DEFAULT_LINE_DEPTH,   // line-slab z-extrusion (px)
    lineDepthMode: prefs.lineDepthMode === 'source' ? 'source' : 'flat',         // 'flat' = constant depth ; 'source' = relief from the candle Z-source (uniform with the candles)
    normMode: prefs.normMode || 'auto',
    normWindow: prefs.normWindow || 'anchored',
    areaGradient: !!opts.areaGradient,   // P5.2: the AREA fill = a per-trend vertical gradient (mini-HTF parity) instead of the flat mint fill
  };

  let active = false, disposed = false, gpuFailed = false, initInFlight = false, readyNotified = false;
  let device: GPUDevice | null = null, surface: SurfaceObj | null = null, renderer: RendererObj | null = null;   // WebGPU LOCAL sink: device + canvas surface + the renderer (all null until the async init resolves, OR when the worker sink is used)
  let msaaPolicy: MsaaPolicy | null = null;   // F-c3 lazy-MSAA policy for the LOCAL surface (created/nulled in lockstep with `surface`; the worker config runs its own per-chart policy inside render-worker-core)
  let workerHandle: ChartHandle | null = null;   // WebGPU WORKER sink (drop-SVG §7.6): set by ensureGPU when the per-page worker path is taken; null ⇒ the local renderer above. The two are mutually exclusive (transferControlToOffscreen is permanent).
  let pendingActivateOpts: any = null, pendingEntry = false;   // setActive opts + a one-shot "run the eased entry when the device is ready" flag (a device-LOSS recovery just repaints at the current tilt, no re-entry — matches the old WebGL onRestored)
  let raf = 0, animRaf = 0, animT0 = 0, pendingFull = false;
  let anchor: AnchorCache | null = null;     // { token, bars, extrema } — the anchored normalization cache
  const _packStats = { full: 0, fast: 0 };  // step-3 perf observability (debugPackStats): full re-packs vs fast-path (cached-buffer reuse) frames
  const _paneStats = { collect: 0, reuse: 0, lastDraws: 0 };  // S5/S6 observability (debugPaneStats): sub-pane re-collections (collectPaneDraws) vs fast-path reuses (reusePaneDraws) + lastDraws = the pane-slab draw count the LAST frame produced (>0 at β>0 proves S6 draws the panes tilted, not 2D)
  let _lastVpClasses: string[] = [];   // P5-B observability (debugVpBinClasses): the VP bin-group classes of the LAST collectOverlayItems — pins the getRawSeries→rawBars direction threading e2e (a morph capture overwrites it transiently; tests read it at steady state)
  let _lastDashLevels: number[] = [];   // W3-3 observability (debugDashLevels): per-GROUP instance counts of the LAST collect ([2,1] = VA pair + POC) — the e2e pins the routing AND the group order without a pixel read
  let _packWide = false;   // step-3 overscan: set by render() when a PAN escapes the cached pack → the NEXT renderFull packs the overscan margin (so subsequent pans reuse). Consumed (cleared) by renderFull. Default false ⇒ a normal renderFull packs the committed view (β=0 pristine).
  let mainUpload: 'skip' | { first: number; len: number } = 'skip';   // S5 caching — the MAIN-series stream upload directive (kind-generic: prism stride 11 / ribbon stride 6) the NEXT redrawCamera passes to the renderer: 'skip' (a camera-only redraw reuses last.data UNCHANGED — tilt/pan/zoom/autoscale — so 0 main bytes re-stream) or a { first, len } PARTIAL range (a live tick mutated only the last unit → O(1) sub-range writeBuffer). renderFull always uploads fresh (no directive → the renderer's full write). Consumed + reset to 'skip' by redrawCamera; SUPERSEDED (reset) at renderFull's commit — a directive never crosses a pack era (DP4-1: it can outlive its tick's rAF now that renderLive schedules).
  let fillUpload: 'skip' | { first: number; len: number } = 'skip';   // P4.3 AREA: the band fill's own directive (the trailing quad's 18 floats) — same consume-then-reset discipline, alongside mainUpload
  // B (drop-SVG finish) — the WORKER cache GENERATION. Every 'frame'/'redraw' posted to the render worker carries it; the
  // worker stamps a seeding 'frame''s epoch on its resident cache and DROPS any 'redraw' whose epoch differs (a re-seed is
  // coming). This is the structural safety for the IntersectionObserver cull: a 'frame' that a cull DROPS never re-seeds the
  // worker, so a later 'redraw' (should one slip past the main-side _inView gate) is caught here. INERT on the local sink
  // (it draws each post synchronously — no cross-message cache); only the worker path reads it. Per-controller (per chart).
  // ⚠️ CONTRACT (bumpRenderGeneration): bump WHENEVER the main thread leaves the worker's cache STALE-BUT-PRESENT — i.e. it
  // invalidates its OWN cache while the worker keeps drawing a resident copy: `lastOverlays = null` outside renderFull (the
  // 4 data/config/device-loss sites) AND the endMorph asset swap (`last = null` after a morph, which never nulls lastOverlays
  // yet leaves the worker holding the OUTGOING asset). Do NOT bump where the main thread instead nulls the WORKER'S cache
  // directly — deactivate/clear/unregister post their own cache-clear ('deactivate'/'clear' → c.cache=null; the !c.cache
  // guard covers a stray redraw), so a bump there is redundant. renderFull/redrawCamera never bump (they re-seed/reuse AT the
  // current generation). A miss reopens the exact wrong-asset hole two reviews caught in endMorph — route every bump here.
  let _renderEpoch = 1;
  function bumpRenderGeneration() { _renderEpoch++; }
  // B (drop-SVG finish) — the IntersectionObserver CULL. A scrolled/tabbed-off-screen chart does 0 render work: render()/
  // renderLive()/the coalesced rAF + the two draw fns (renderFull/redrawCamera) bail on !_inView, so NOTHING is packed
  // and NOTHING is posted to the worker. On re-entry the epoch-guarded renderFull re-seeds (a fresh 'frame', new bytes).
  let _inView = true;          // false ⇒ off-screen: skip all render work. Defaults TRUE (render) until the observer says otherwise — and stays true when IntersectionObserver is absent (SSR / stripped runtime).
  let _missedRender = false;   // a render was SKIPPED while culled ⇒ the next in-view render MUST be a full re-seed (renderFull), never a redrawCamera reuse (the worker cache is fine, but this side never advanced `last`, so force the honest re-pack). Set by every cull skip; cleared by renderFull.
  let _postCount = 0;          // total sink posts (frame/redraw/clear/morph) this controller has sent — a culled chart FREEZES it (the cull's e2e proof: 0 worker work off-screen). Reset never; a monotonic counter.
  let io: IntersectionObserver | null = null;   // observes `el`; disconnected in dispose
  let _lastRenderTs = 0;       // B FPS cap: the rAF timestamp of the last schedule()-driven render (0 = none yet → the first is never deferred)
  function setInView(v: boolean) {
    if (v === _inView) return;
    _inView = v;
    if (v && active && !disposed && _missedRender) scheduleFull();   // re-entry with a render owed → kick a full re-seed (renderFull consumes _missedRender). No-op if nothing was missed (a chart that scrolled off + back with no state change keeps its last painted frame).
  }
  function setupCull() {
    if (typeof IntersectionObserver === 'undefined') return;   // SSR / stripped runtime → no cull (render always). el may be 0-size pre-layout → the observer corrects _inView on the first real layout.
    try {
      io = new IntersectionObserver((entries) => { for (const e of entries) setInView(e.isIntersecting); }, { rootMargin: CULL_ROOT_MARGIN });
      io.observe(el);
    } catch (_e) { io = null; }   // never let the cull break construction (a hostile/partial IntersectionObserver) → _inView stays true (render always)
  }
  let last: LastFrame | null = null;       // { coords, data, count, step, ext } — for the camera-only (rotation) redraw; ext = the
                         // Phase-2 widened draw range {drawStart,drawEnd} the cached pack was built for (redrawCamera
                         // re-packs when a tilt changes it; renderLive bails on a range-extended pack)
  let fullOut: Float32Array | null = null;    // REUSED candle-pack scratch for renderFull (threaded through the descriptor's scope.out seam
                         // into packInstances, which grows it on demand) —
                         // a rotation drag re-packs MOST frames (the reveal count shifts), and the Phase-2 fill makes
                         // the pack large (up to the MAX_INSTANCES headroom), so reusing one buffer kills the per-frame
                         // typed-array churn. Safe: it becomes last.data, which only the cheap redraw reads in-frame and
                         // beginMorph COPIES (.slice); renderFull bails during a morph so it is never clobbered mid-flight.
  let fillOut: Float32Array | null = null;    // the AREA band-fill's twin of fullOut (§7.1): renderFull threads it through
                         // scope.fillOut → areaFillStream, then re-anchors to the (possibly grown) fill stream — a pan/zoom
                         // re-pack under the AREA type reuses ONE fill buffer instead of a fresh 18-floats-per-pair alloc
                         // per frame. Same safety doctrine as fullOut: the buffer lands in last.fill, which the cheap
                         // redraw/live paths read in-frame; renderFull bails during a morph (never clobbered mid-flight).
  let lastOverlays: FamilyPacks | null = null;   // cached overlay PACKS (geometry is camera-independent → reuse on tilt)
  let lastOverlaysRaw: RawFamilies | null = null;   // the RAW families behind lastOverlays — the asset-switch morph captures these as the source frame
  let colors: Colors | null = null;
  let priceAxisMemoKey = '', priceAxisMemoG: Element | null = null;   // relabelPriceAxis memo (same discipline as the time axis below)
  let axisMemoKey = '', axisMemoG: Element | null = null;   // relabelTimeAxis memo: the last-emitted (key, .time-axis node). The
                         // camera-only redraw (live tick at a STILL orientation) skips the rebuild when both match.
  let morph: MorphState | null = null;      // asset-switch reflow (T1): { srcBuf, srcCount, tgtBuf, tgtCount, frame, out } — the
                         // controller (candle-reflow.js) drives renderMorph(gt) each tick; renderFull/redrawCamera bail to it.
  // DP-3 T2.4 typeMorph — the CANDLE-NODE type-switch morph, ONE self-driven rAF blend clock over TWO orthogonal axes:
  //   STYLE (fromStyle→toStyle — renderFull draws the OUTGOING style with a per-draw morph uniform; Phase A) and
  //   DATA  (fromSeries→the committed display store — renderFull packs a per-tick OHLC lerp + eases the price band
  //          fromBand→the committed band; Phase B — candle↔heikin is data-only, ohlc↔heikin composes both).
  // Distinct from `morph` (the heavier asset-switch reflow): each tick re-seeds a full 'frame' so the worker draws it
  // as sent (route('frame') draws the sent main directly — no CachedMain morph field needed; redrawCamera/renderLive
  // defer while it's active). fromSeries null ⇒ style-only (the Phase A behaviour, zero data work). fromBand is the
  // pre-switch COMMITTED band: blend 0 reproduces the pre-switch frame's bytes (values AND band ⇒ no start flash) and
  // blend→1 converges on the committed frame (no settle snap); the 2D price axis snaps to the target at its own
  // dispatch re-render while the candles glide to meet it — the asset-reflow precedent.
  let typeMorph: { fromStyle: number; toStyle: number; fromSeries: any | null; fromBand: { priceMin: number; priceMax: number } | null; fromMain: MainDraw | null; blend: number } | null = null;
  let typeMorphRaf = 0, typeMorphT0 = 0;
  let lastMainDraw: MainDraw | null = null;   // the last STEADY posted main (references the reused scratches — crossfadeTo COPIES right-sized via copyMainDraw). The CROSSFADE (T3-B) is the typeMorph's THIRD axis: fromMain set ⇒ renderFull posts a transient dual-alpha 'xfade' (src @ 1−blend under ITS OWN affine, the fresh tgt @ blend) instead of a 'frame' — no common-space bake (only a lerp needs one), overlays/panes SNAP to the target (the data-axis precedent).
  let lerpScratch: OhlcLerpScratch | null = null;   // the reused DATA-axis lerp columns (grown, never per-tick alloc'd)
  let lerpScratchOwner: object | null = null;       // the typeMorph the scratch was last RENDERED for (identity) — a mid-morph
  let lerpScratchBlend = 0;                         // re-switch snapshots the on-screen values ONLY from its own morph's scratch,
                                                    // at the blend that scratch was rendered with (the tick clock runs a frame
                                                    // ahead of the last paint — snapshotting tm.blend would skew the band seam).
  let _lastMorphOvDraws = 0;   // PEAK overlay-draw count of the MOST RECENT morph (reset at beginMorph, max'd each renderMorph tick,
                               // PERSISTS after endMorph). A race-free "did overlays glide?" signal: under rAF starvation a morph can
                               // collapse to its single gt=1 tick and null itself in the settle microtask before a poller's next frame —
                               // so a test polling per-tick morph.ovDraws intermittently misses it. renderMorph runs ≥1 time (the reflow
                               // tick() calls onFrame(gt) BEFORE the gt<1 check), so this peak is always set for a morph that ran.
                               // Semantics: "the last morph that RAN" — the reset is AFTER beginMorph's early-return guard, so a
                               // no-op beginMorph (no `last`, off, …) leaves the prior morph's peak; it is NOT "the last switch triggered".
  let _lastMorphSrcCount = 0;  // srcCount (committed-slice column count) of the last morph — CONSTANT per morph (set at beginMorph),
                               // persists after settle. Same race-free purpose as _lastMorphOvDraws: a poller reading the transient
                               // get3DMorphInfo().srcCount can miss a starvation-collapsed morph that nulls in the settle microtask.
  let _lastMorphPlan: { pat: string, ease: string, spread: number, wick: boolean } | null = null;
                               // the deck plan of the MOST RECENT morph (copied at setMorphPlan, persists after settle) —
                               // race-free vs the transient morph.plan, same stance as _lastMorphOvDraws. null until a plan lands.
  const MORPH_PROG_LOG_CAP = 64;   // ≥ the tick count of a full-length morph at 60 fps; a starved morph logs fewer
  let _lastMorphProg: { n: number, ticks: Array<{ gt: number, spread: number }> } = { n: 0, ticks: [] };
                               // per-tick (gt, progress-span) log of the MOST RECENT morph (reset at beginMorph, bounded,
                               // persists after settle). Each entry records the stagger span the instance stream ACTUALLY
                               // fed the GPU at that gt — a settle-time reader can verify every entry against the analytic
                               // morphProgress3D span at the SAME (gt, n), exact under ANY rAF timing (famine included),
                               // where sampling the transient get3DMorphInfo().pSpread misses the peak by construction.
  let _morphSeq = 0;           // count of STARTED morphs (bumped after beginMorph's early-return guard) — a settle-time
                               // "did this switch actually morph?" signal (the persisted plan/log are 'most recent morph',
                               // so a reader must know whether the LAST switch started one or is seeing an older morph's).
  const ovColorCache = new Map<string, RGBA>();   // (cfgColor | class) → [r,g,b,a] in [0,1]; resolved once via a transient probe
  let hideStyle: HTMLStyleElement | null = null, hideKey = '';   // the auto-syncing 3D overlay-hide <style> + its current selector
  let lastPaneDraws: PaneCache | null = null;   // S5 caching — the cached sub-pane draws (the data-space slab packs), reused on the redrawCamera fast path by rebuilding each pane's vp (pan/zoom-abort/autoscale/live-tick) instead of re-collecting. The pane per-bar VALUES are held exactly like the overlays' (applyLiveBar never re-runs the indicator engine — chart/index.ts: indicators hold their last full-render values on a forming tick; they refresh on bar close / any full render). So the cache is value-stale ONLY when lastOverlays is — and redrawCamera bails to renderFull on !lastOverlays BEFORE the pane logic. Dropped wherever lastOverlays is (invalidate/device-loss/dispose) to keep the two in lockstep.
  // L3a — the resident COMPARE-lane ratio packs, keyed by compare key: renderFull packs + caches them; a
  // redraw REUSES the pack (data/count) + rebuilds ONLY the vp (buildCompareViewport) — the DP-4 0-byte camera
  // redraw for the compare lanes (the resident 'cmp:'+key GPU stream carries the bytes). `base` = the internal
  // pack a₀ (§8 metamorphic: the display is a₀-invariant; a STABLE base keeps the ratio pack fixed across
  // redraws). renderFull is authoritative — it prunes keys no longer present (a removed compare). Empty while
  // getCompares() is the stub (⇒ no compares ⇒ never touched ⇒ L2 byte-identical).
  const lastCompares = new Map<string, { data: Float32Array; count: number; base: number }>();
  let paneHideStyle: HTMLStyleElement | null = null, paneHideKey = '';   // étape 5 S3b-2: the SEPARATE, β-GATED sub-pane hide. The candle-overlay hide above is β-independent (overlays redraw in 3D at every β); a pane twin is drawn at ANY β since S6 (flat scissored at β=0, riding the camera at β>0), so its hide applies at any β → re-applied EVERY frame (renderFull + redrawCamera) with the current β gate, hence its own style node.

  // P6 S5 C6 — SINK MODE: an injected renderSink routes every frame to the SHARED scene canvas;
  // this instance's own canvas below is then NEVER a render target and must never be shown
  // (setActive's display flip gates on this — the C6 witness caught an unshown-untransferred
  // 300×150 element stretched over the island). Captured ONCE: the seam is a construction opt.
  const sinkMode = typeof opts.renderSink === 'function';
  const canvas = document.createElement('canvas');
  canvas.className = 'chart-3d-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  // TRANSPARENT, fills the host, BELOW the floating chrome (legend/toolbar z 5–8) but above the SVG;
  // pointer-events off so the existing pan/zoom/touch listeners on `el` keep receiving gestures. Only the
  // candle boxes are drawn (opaque); everywhere else is clear → the 2D SVG shows through unchanged.
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:none;z-index:4;pointer-events:none';
  el.appendChild(canvas);
  setupCull();   // B: observe `el` for on/off-screen → gate render work (0 worker posts when scrolled off)

  // ── S-C (bake-off catch) — DEVICE-GRID the canvas box ──
  // At fractional dpr an integer CSS layout can land the canvas at a fractional device
  // offset (top 770 css × 1.25 = 962.5) and the compositor bilinear-resamples the WHOLE
  // canvas — candles AND GPU text (the −40% vertical-edge energy the S-C bake-off
  // measured at dpr 1.25). Likewise a css box whose device size is fractional (330 css
  // × 1.25 = 412.5) stretches onto the rounded backing (413). Fix both: force the css
  // box to backing/d exactly, and cancel the PAGE-space position phase with a sub-css
  // translate (the compositor places the layer at layout-position × dpr; scrolls move
  // it by whole device px). Runs at HEAVY-frame rate only (postFrame), memoized on the
  // layout tuple — zero reads on the gesture paths. The rect INCLUDES any previously
  // applied translate, so the raw layout position is recovered before re-phasing.
  let snapKey = '';
  let snapAppliedX = 0, snapAppliedY = 0;
  function snapCanvasBox(cw: number, ch: number, d: number) {
    if (sinkMode || typeof window === 'undefined') return;
    const r = canvas.getBoundingClientRect();
    const layX = r.left + window.scrollX - snapAppliedX;
    const layY = r.top + window.scrollY - snapAppliedY;
    const key = `${cw}|${ch}|${d}|${layX}|${layY}`;
    if (key === snapKey) return;
    snapKey = key;
    const W = Math.max(1, Math.round(cw * d)), H = Math.max(1, Math.round(ch * d));   // = surface.resize's backing
    // p1 L2: store the SAME quantized value the style carries (toFixed(4)) — the recovery
    // above subtracts snapApplied*, so a full-precision store would drift the memo key by
    // the quantization residue each heavy frame (redundant style rewrites, never visible).
    snapAppliedX = +(Math.round(layX * d) / d - layX).toFixed(4);
    snapAppliedY = +(Math.round(layY * d) / d - layY).toFixed(4);
    canvas.style.width = `${W / d}px`;
    canvas.style.height = `${H / d}px`;
    canvas.style.transform = (snapAppliedX !== 0 || snapAppliedY !== 0) ? `translate(${snapAppliedX}px,${snapAppliedY}px)` : '';
  }

  function loadPrefs() { try { return JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null') || {}; } catch (_e) { return {}; } }   // missing key → JSON `null` → {} (the prior unguarded JSON.parse(null) coerced "null" identically)
  function savePrefs() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify({ zSource: zSourceId, depthScale: config.depthScale, tubeDepth: config.tubeDepth, lineDepth: config.lineDepth, lineDepthMode: config.lineDepthMode, normMode: config.normMode, normWindow: config.normWindow })); } catch (_e) { /* private mode / quota — tilt is intentionally NOT persisted (always start flat) */ }
  }
  function readColors() {
    let cs; try { cs = getComputedStyle(el); } catch (_e) { cs = null; }
    return {
      up: parseRgb(cs && cs.getPropertyValue('--mint-rgb'), FALLBACK_UP),
      down: parseRgb(cs && cs.getPropertyValue('--ruby-rgb'), FALLBACK_DOWN),
    };
  }
  function dpr() { return (typeof window !== 'undefined' && window.devicePixelRatio) || 1; }
  function prefersReduced() { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_e) { return false; } }
  // smoothstep depth ramp: 0 at flat (→ candles z=0 → identical to 2D) … 1 by RAMP_DEG (full relief).
  // relief grows with the TOTAL rotation magnitude (pitch and/or yaw) — yawing a flat plane also reveals the
  // candle depth from the side, so it must lift the relief too. 0 at flat → full by RAMP_DEG.
  function depthFactor() { const t = Math.min(1, Math.hypot(betaShown, yawShown) / RAMP_DEG); return t * t * (3 - 2 * t); }
  function drawColors() { return { upColor: (colors || {}).up || FALLBACK_UP, downColor: (colors || {}).down || FALLBACK_DOWN, depthFactor: depthFactor() }; }

  // ── P5 SPATIAL — the lifted-pane lane (DESIGN-p5-spatial §1/§4) ──────────────────────────────
  // The layout glue PUSHES the quad list (plain data — tier law: chart-3d never imports layout)
  // and the lane rides EVERY produced pass (frame/redraw/morph/xfade — parked panes never
  // blink). Rest-zero is structural: a parked quad repaints only because the chart repaints.
  let spatialQuads: readonly SpatialDraw[] | null = null;
  const spatialLane = () => (spatialQuads !== null ? { spatial: spatialQuads } : {});
  // ONE camParams builder for every post site + the event-time introspection (no drift —
  // the P5 unproject consumes EXACTLY what the frames rode; betaShown/yawShown read live).
  function camParamsOf(g: { cw: number; ch: number; padX: number; padR: number; padT: number; chartH: number }) {
    return { cw: g.cw, ch: g.ch, padX: g.padX, padR: g.padR, padT: g.padT, chartH: g.chartH, betaDeg: betaShown, yawDeg: yawShown };
  }

  // ── W3-3 — the LAST-PRICE dashed line (maths in chart-3d/last-price.ts, pure + matrix-tested; this is
  // the impure shell). RAW closes ONLY: a Class-B display close is a lattice value, not the price — and
  // getRawSeries returns null mid-transition, so the line simply skips that frame (the settle's full
  // frame re-bakes) rather than ever lying with a display close. ──
  function rawCloses(): { close: number; prevClose: number } | null {
    const rawS = getRawSeries ? getRawSeries() : null;
    const bars = rawS && rawS.bars; const n = rawS ? rawS.length : 0;
    if (!bars || !bars.c || !(n > 0)) return null;
    const close = bars.c[n - 1];
    return { close, prevClose: n > 1 ? bars.c[n - 2] : close };
  }
  // ── DP-5 P5 "pictures" — image marks anchored in (time × price), baked to pack-space quads
  //    per full frame (the marks survive redraws/pans on the affine like every data-space pack).
  //    Marks are DATA (t0/t1 epoch s → nearest bar via the series time map; pLo/pHi through the
  //    scale seam) — the facade owns bitmap loading + version bumps. ──
  let imageMarksIn: Array<{ id: string; version: number; bitmap: ImageBitmap; t0: number; t1: number; pLo: number; pHi: number; opacity?: number }> = [];
  let annotationLinesIn: AnnotationLine[] = [];   // DP-5 §0 constant/freeform annotation lines (baked per full frame into the dashed-level lane)
  let annotationBandsIn: AnnotationBand[] = [];   // ② axis-bands — under-data range shading (px-baked per frame AND redraw, the lastPrice discipline)
  let overlayMarkersIn: Array<{ bar: number; y: number }> = [];   // D15 marker overlay (resolved {bar,y} dots — the outlier composition lane)
  let chromeTextIn: readonly TextLabel[] | null = null;   // TEXT-UNIFY S-B.3b — the axis-label GPU lane (textBackend:'gpu'): set by the 2D pass, mounted on every frame/redraw (null ⇒ the key stays absent — byte-identical frames)
  function bakeImageMarks(vp: LastFrame['viewport']): Array<Record<string, unknown>> | null {
    if (!vp || !imageMarksIn.length) return null;
    const s = getSeries();
    if (!s || !s.length || !s.idxAt) return null;
    const mode = getScaleMode();
    const out: Array<Record<string, unknown>> = [];
    for (const m of imageMarksIn) {
      const b0 = s.idxAt(Math.min(m.t0, m.t1)), b1 = s.idxAt(Math.max(m.t0, m.t1));
      const lo = Math.min(m.pLo, m.pHi), hi = Math.max(m.pLo, m.pHi);
      if (mode === 'log' && !(lo > 0)) continue;           // a non-positive price has no log position
      out.push({
        id: m.id, version: m.version, bitmap: m.bitmap, opacity: m.opacity,
        quad: [b0 - vp.packOrigin, priceToValue(lo, mode) - vp.vOrigin, b1 - vp.packOrigin, priceToValue(hi, mode) - vp.vOrigin],
      });
    }
    return out.length ? out : null;
  }
  function bakeLastPriceLine(vp: LastFrame['viewport'], coords: any, ext: DrawRange): DashLevelGroup | null {
    if (!vp) return null;                                  // pixel-fallback frames carry no data-space affine
    if (pickRepresentation(seriesTypeOf()).capabilities.chromeVoice === 'none') return null;   // DP-5: a lattice's close is a packing artifact — no last-price line
    const rc = rawCloses();
    if (!rc) return null;
    const cc = drawColors();
    return computeLastPriceLine({
      close: rc.close, prevClose: rc.prevClose, mode: getScaleMode(),
      vOrigin: vp.vOrigin, packOrigin: vp.packOrigin,
      viewStart: coords.viewStart, viewEnd: coords.viewEnd, drawStart: ext.drawStart,
      upColor: cc.upColor, downColor: cc.downColor,
    });
  }
  // Step-3 overscan scissor (framebuffer px): at β=yaw=0 clip the candle/overlay draws to the committed plot's
  // x-range, so off-view (pan/zoom margin) candles packed beyond it can't bleed into the pads/axis. Returns null at
  // β/yaw>0 (the perspective + reveal legitimately fill beyond the plot → no clip = byte-identical to today there).
  // Horizontal-only (full height): the overscan is in X; a candle's high/low at the band edge must stay unclipped.
  function plotClipX(c: any) {
    if (betaShown !== 0 || yawShown !== 0) return null;
    const d = dpr();
    const w = Math.round((c.cw - c.padX - c.padR) * d), h = Math.round(c.ch * d);
    return (w > 0 && h > 0) ? { x: Math.round(c.padX * d), y: 0, w, h } : null;
  }

  // ── overlay colour resolution (T7a) ── the GL line program can't read CSS classes, so resolve each
  // overlay's RGBA ONCE via a transient probe in the real 2D SVG (cfg.color → that colour; else the
  // canonical `.ema .<cls>` stroke incl. its alpha) and cache it. The probe is added+removed synchronously
  // (never painted) so it can't churn the 2D goldens (3D-only path). Alpha is carried so a dimmed 2D stroke
  // (e.g. a band mid at 0.40) keeps its opacity in 3D.
  function probeColor(o: { cfgColor?: string; cls?: string; fillClass?: string; styleVars?: string }) {
    let svg = null; try { svg = el.querySelector && el.querySelector('.chart-svg'); } catch (_e) { /* */ }
    if (!svg || typeof getComputedStyle !== 'function') return null;
    let probe = null;
    try {
      probe = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      probe.setAttribute('d', 'M0 0');
      let readFill = false;
      if (o.cfgColor) probe.setAttribute('style', 'stroke:' + o.cfgColor);
      else if (o.cls) probe.setAttribute('class', 'ema ' + o.cls);
      else if (o.fillClass) { probe.setAttribute('class', o.fillClass); if (o.styleVars) probe.setAttribute('style', o.styleVars); readFill = true; }   // tube fill rgba (faint α) / étape 5 S4: a pane histogram shade or ribbon zone — styleVars carries the instance's colour vars so `var(--macd-hist-*, fallback)` resolves to the instance colour
      else return null;
      svg.appendChild(probe);
      const cs = getComputedStyle(probe);
      return cssColorToRgba(readFill ? cs.fill : cs.stroke) || cssColorToRgba(readFill ? cs.stroke : cs.fill);
    } catch (_e) { return null; } finally { if (probe && probe.remove) probe.remove(); }
  }
  function resolveOverlayColor(o: { cfgColor?: string; cls?: string; fillClass?: string }): RGBA {
    const key = o.cfgColor || ('c:' + (o.cls || '') + '|f:' + (o.fillClass || ''));
    let c = ovColorCache.get(key);
    if (!c) { const u = (colors && colors.up) || FALLBACK_UP; c = probeColor(o) || [u[0], u[1], u[2], 1]; ovColorCache.set(key, c); }
    return c;
  }
  // étape 5 S3b-2: the SCREEN-px stroke HALF-width for a pane line class, probed from the real 2D CSS like the colour.
  // The pane lines are NOT 1px: `.rsi-line`/`.stoch-k`/… are 1.4 CSS px and the %D signals 1.2 (chart.css) — unlike the
  // 1.0px `.ema`. The line-expand cap is a screen-perpendicular half-width, so it MUST be strokeWidth/2 to reproduce
  // the 2D line at β=0 (the EMA's DEFAULT_LINE_W/2 would draw the pane line too thin). Same probe class set as the
  // colour (`ema <cls>`): the `.chart-svg .<cls>` width rule wins over `.ema` (later in the cascade, equal specificity).
  const ovHalfWCache = new Map<string, number>();
  function probeStrokeHalfW(cls: string): number {
    let svg = null; try { svg = el.querySelector && el.querySelector('.chart-svg'); } catch (_e) { /* */ }
    if (!svg || typeof getComputedStyle !== 'function') return DEFAULT_LINE_W / 2;
    let probe = null;
    try {
      probe = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      probe.setAttribute('d', 'M0 0');
      probe.setAttribute('class', 'ema ' + cls);
      svg.appendChild(probe);
      const w = parseFloat(getComputedStyle(probe).strokeWidth);   // "1.4px" → 1.4
      return (Number.isFinite(w) && w > 0) ? w / 2 : DEFAULT_LINE_W / 2;
    } catch (_e) { return DEFAULT_LINE_W / 2; } finally { if (probe && probe.remove) probe.remove(); }
  }
  function resolveOverlayHalfW(cls: string): number {
    let hw = ovHalfWCache.get(cls);
    if (hw == null) { hw = probeStrokeHalfW(cls); ovHalfWCache.set(cls, hw); }
    return hw;
  }
  // étape 5 S4: the per-instance colour-var inline style the host stamps on each pane <path> — `def.colorVars(cfg,
  // buildRgba)` → `--macd-hist-pos-bright:rgba(...);…` (indicators-host :877/:951). The pane FILL probe sets this on
  // the probe so `var(--macd-hist-*, fallback)` resolves to the INSTANCE's colour (a recoloured MACD), not just the
  // CSS mint/ruby fallback. `buildRgba` = the SAME source the host uses (SettingsPopup.helpers; identity outside the
  // browser). No colorVars (AO / chopZone use hardcoded class fills) → '' → the CSS rule's own colour is the result.
  function instColorVarsStyle(def: any, cfg: any): string {
    if (!def || typeof def.colorVars !== 'function') return '';
    const sp = getSettingsPopup();
    const buildRgba = (sp && sp.helpers && sp.helpers.buildRgba) || ((hex: string) => hex);
    let vars; try { vars = def.colorVars(cfg, buildRgba); } catch (_e) { return ''; }
    if (!vars) return '';
    return Object.keys(vars).map((k) => k + ':' + vars[k]).join(';');
  }
  // étape 5 S4: resolve a pane FILL colour (a histogram shade or ribbon zone) from the real 2D CSS — probe a <path>
  // carrying the twin classes (`<cssClass> <shade>`) + the instance's colour vars, read its computed FILL. Cached per
  // (class set + vars) so two same-class panes / recolours don't collide; mirrors resolveOverlayColor for strokes.
  const ovFillCache = new Map<string, RGBA>();
  function resolveFillColor(fillClass: string, styleVars: string): RGBA {
    const key = 'F:' + fillClass + '|s:' + styleVars;
    let c = ovFillCache.get(key);
    if (!c) { const u = (colors && colors.up) || FALLBACK_UP; c = probeColor({ fillClass, styleVars }) || [u[0], u[1], u[2], 1]; ovFillCache.set(key, c); }
    return c;
  }

  // (markPacksDirty moved into draw-frame.ts next to drawMorphFrame, its only consumer — the morph's transient re-upload.)

  // The auto-syncing 3D overlay HIDE: a <style> that hides EXACTLY the 2D overlay paths we redraw (collectOverlays'
  // hideKeys), INSTANCE-SCOPED via `[data-inst-key="<key>"].<cls>` — so two instances sharing a class (an Auto EMA +
  // an MTF-locked EMA, both `.ema-line`; the locked one is excluded from the 3D redraw and must stay 2D) don't
  // collaterally hide each other. Hidden set ≡ redrawn set, so a not-redrawn overlay (step/zigzag/x-shifted/locked)
  // is never hidden and can't vanish. Scoped to .chart-3d-on so it's inert when 3D is off.
  // Build the instance-scoped hide selector for a set of {key, cls} twins: `[data-inst-key="<key>"].<cls>`, scoped
  // to .chart-3d-on (inert when 3D is off). Empty set → '' (no rule). Shared by the overlay hide + the pane hide.
  function hideSelector(hideKeys: Array<{ key: string; cls: string }>): string {
    if (!hideKeys || !hideKeys.length) return '';
    // Belt-and-suspenders `#svg.id` scoping (the P4-seal follow-up, user GO — the intro fold-hide precedent at
    // index.ts applyIntroFoldHide): instance keys repeat across chart instances on a multi-chart page (compare
    // panes), so beyond the ancestor `.chart-3d-on` gate the rule is pinned to THIS chart's svg. The svg id is
    // resolved lazily per build (the node can be re-created); absent (blank frame) → the historical unscoped
    // selector, so a transient DOM state never breaks the hide.
    let svgId = '';
    try { const svg = el.querySelector && el.querySelector('.chart-svg'); if (svg && (svg as any).id) svgId = '#' + (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape((svg as any).id) : (svg as any).id) + ' '; } catch (_e) { /* unscoped fallback */ }
    return '.chart-3d-on ' + svgId + ':is(' + hideKeys.map((h) => '[data-inst-key="' + String(h.key).replace(/["\\]/g, '\\$&') + '"].' + h.cls).join(',') + '){visibility:hidden}';
  }
  function applyOverlayHide(hideKeys: Array<{ key: string; cls: string }>) {
    const sel = hideSelector(hideKeys);
    if (sel === hideKey) return;
    hideKey = sel;
    if (!hideStyle) { hideStyle = document.createElement('style'); el.appendChild(hideStyle); }
    hideStyle.textContent = sel;
  }
  // étape 5 S3b-2 / S6: the 2D-pane-SERIES hide (own <style>). We draw the WebGPU pane twins at BOTH β=0 (flat) AND β>0
  // (tilted, S6) → hide the matching 2D pane series paths ([data-inst-key].rsi-line/.macd-hist/.chop-ribbon) at any β.
  // The DESIGNED un-hide ('') is the asset-switch MORPH (a fallible collectPaneDraws degrade yields the same '' — window (ii) of the handoff's (d)-facet-a scoping) (renderMorph passes []), which defers the panes to the gliding 2D
  // paths. The pane CHROME (refLines/value labels) stays 2D-flat at β>0 — same as the candle plot's grid/price axis,
  // which also stay flat under the tilted candles. Called EVERY frame (both render paths) so the toggle tracks the state.
  // ph.4 §8: `chromeTilt` adds the pane-CHROME hide (reflines/value labels/pane ladder — the
  // classes the ph.4 2D pane axis emits, which have no data-inst-key) while the TILT 3D pane
  // axis is the voice (relabelPriceAxis emits tracked twins under !flat). Gated OFF at flat
  // (the 2D chrome IS the flat voice — hiding it there would blank the pane axes) and during
  // the morph (the [] call — panes defer to 2D there, chrome included). This REPLACES the
  // pre-ph.4 stance "the pane chrome stays 2D-flat at β>0".
  function applyPaneHide(hideKeys: Array<{ key: string; cls: string }>, chromeTilt = false) {
    let sel = hideSelector(hideKeys);
    if (chromeTilt) {
      let svgId = '';
      try { const svg = el.querySelector && el.querySelector('.chart-svg'); if (svg && (svg as any).id) svgId = '#' + (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape((svg as any).id) : (svg as any).id) + ' '; } catch (_e) { /* unscoped fallback */ }
      // :not(.grid *) exempts the 3D axis emit — its pane twins REUSE the 2D classes for voice
      // parity (.pane-ref-label, the refs' own .macd-zero/.pane-band) and live in the .grid group
      sel += '.chart-3d-on ' + svgId + ':is(.macd-zero,.pane-zero,.pane-band,.pane-ref-label,.pane-grid):not(.grid *){visibility:hidden}';
    }
    if (sel === paneHideKey) return;
    paneHideKey = sel;
    if (!paneHideStyle) { paneHideStyle = document.createElement('style'); el.appendChild(paneHideStyle); }
    paneHideStyle.textContent = sel;
  }

  // Build the RAW overlay batch families for one frame (pure geometry → per-batch records). Bands render as a
  // GLASS TUBE (T7b) for the fill, PLUS crisp z=0 upper/lower edge + basis lines over the glass (β=0 parity with
  // the 2D band's strokes). Camera-independent (world geom; z scaled in the shader). Returns the raw families
  // { tubes, slabs, bandEdges, dots, tris, footprints, boxes } (bandEdges = band edge
  // strokes; dots = SAR billboards; tris = fractal triangles; footprints = Ichimoku cloud shadows;
  // boxes = VP extruded bars) + hideKeys — the caller applies the hide + packs (or, for the asset-switch morph,
  // interpolates the raw geometry src→tgt). `seriesOverride` lets the morph capture the TARGET overlays during the
  // target seed render (when getSeries() is still the COMMITTED series, not the target — see captureMorphTgt).
  // `lineScale` (per-bar Z-source norm, or null) drives the data-driven line relief; null = constant depth.
  function collectOverlayItems(coords: any, lineScale: any, seriesOverride?: any, profileCoords?: any, viewport?: { sxX: number; txX: number; syY: number; tyY: number; packOrigin: number; vOrigin: number } | null) {
    const series = seriesOverride || getSeries();
    // boundsOf: exact pivot block boundaries (def.bounds re-computed from this frame's series timeAt — the SAME
    // function + inputs as the compute → identical bounds, no engine-contract change) so 3D step rails break at
    // the true session edge. Uses the local `series` (= the morph's tgtSeries during capture, else getSeries()).
    const boundsOf = (k: string) => {
      const inst = (getInstances() || []).find((i: any) => i && i.key === k);
      if (!inst) return null;
      const d = registryOf(inst.type);
      return (d && typeof d.bounds === 'function' && series) ? d.bounds(series.length, series.timeAt || null, inst.cfg || d.defaults) : null;
    };
    // D3/pass-H — the RAW (instrument) series for DIRECTION reads (the VP up/down split): under line/area the
    // displayed `series` is the derived o=h=l=c close-store. During a morph capture (seriesOverride = the target
    // series) the morph is CANDLE-ONLY (P4.2 gate) → the override IS the raw store. Length-guarded so a stale/
    // mismatched raw accessor can never mis-index an absolute read; falls back to the displayed bars (candle ≡).
    const rawS = seriesOverride ? seriesOverride : (getRawSeries ? getRawSeries() : null);
    const rawBars = (rawS && rawS.bars && series && rawS.length === series.length) ? rawS.bars : null;
    const ov = collectOverlays({ coords, profileCoords: profileCoords || coords, getInstances, registryOf, instSeriesKey, zSeries, makePriceToY, scaleMode: getScaleMode(), seriesLen: series ? series.length : undefined, lineScale: lineScale || null, bars: series ? series.bars : null, rawBars, vol: series ? series.vol : null, boundsOf, viewport });
    _lastVpClasses = (ov.vp || []).filter((v: any) => v.kind === 'bins').map((v: any) => v.cls);   // P5-B observability — see debugVpBinClasses
    // DATA-SPACE overlays (step 4): collectOverlays emits the geometry in DATA space when a Viewport is supplied (the
    // step-4D fold — y=value−vOrigin, x=bar−packOrigin), so the packed buffers are VIEW-INDEPENDENT (a future pan reuses
    // them + a new vp, the step-3 0-re-pack); the per-pane vp maps them → px in the shader. The geometry builders below
    // are coordinate-agnostic — they consume whatever space ov.* carries (DATA when `viewport`, else PIXEL: the morph
    // capture / a degenerate pack). VPVR (P2 box + VP-ref) stays PIXEL (collectOverlays keeps its own pixel yOf).
    const tubes = [], slabs = [], bandEdges: any[] = [], dots = [], tris = [], footprints = [], boxes = [];   // S5: the dead `lines` slot DIED (no producer since W3-3 — the vp lines ride dashLevels; treemap/intro soups call drawTriList directly); bandEdges: pushed only inside the pushEdge closure
    const vpLineItems: Array<{ cls: string; seg: number[] }> = [];   // W3-3: ALL VP reference lines (VAH/VAL/POC) — grouped per class into arc-kernel dispatches below (2D-parity dashes)
    // a band-edge polyline (2 floats/pt [x,y,…]) → the slab instance format (3 floats/pt [x,y,ds]) with ds=0 (FLAT —
    // no depth, the line-expand walls collapse so only the thin cap draws). Lets the band edges ride the same GPU-
    // expanded, screen-px, data-space-capable program as the EMA slabs.
    const seg2to3 = (s: number[]): number[] => { const out: number[] = []; for (let i = 0; i + 1 < s.length; i += 2) out.push(s[i], s[i + 1], 0); return out; };
    // on-chart LINES become constant-depth SLABS (user request): the thin line lifted toward the viewer stays an
    // OPAQUE border (NOT widened, like 2D) + a translucent DEPTH skirt (60%, "la profondeur Z" you see through),
    // collapsing flat at β=0. Colour = the user-selected cfg.color (else the canonical class colour). A per-
    // instance "transparent in 3D" cfg (flat3d) makes the line border translucent too.
    for (const ln of ov.lines) {
      const positions = slabInstances(ln);   // per-segment (p0,p1,ds0,ds1) instances (DATA-space from collectOverlays when a viewport is present); the cap width is a draw-time uniform (GPU-expanded screen-px)
      if (!positions.length) continue;
      const rgb = resolveOverlayColor({ cfgColor: ln.cfgColor, cls: ln.cls });
      const capA = rgb.length > 3 ? rgb[3] : 1;                 // keep the 2D stroke's opacity (β=0 parity); flat3d → translucent border
      // `id` = instance+series identity — the asset-switch morph matches src↔tgt slabs by it (an EMA's btc curve
      // vertex-lerps to its eth curve when the vertex counts match; else cross-fades). Stable across the switch.
      slabs.push({ positions, color: rgb, lineAlpha: ln.flat3d ? SLAB_DEPTH_ALPHA : capA, depthAlpha: SLAB_DEPTH_ALPHA, id: ln.key + '|' + (ln.name || ln.cls || '') });
    }
    for (const bd of ov.bands) {
      const positions = tubeMesh(bd, config.tubeDepth);   // bd.bars are DATA-space when a viewport is present (collectOverlays fold); the shader scales the value-radii by |syY|
      if (positions.length) {
        // hue + flat α = the faint 2D band FILL. Bands IGNORE cfg.color — the 2D bands use hardcoded class
        // colours, so 3D matches (no latent 3D/2D hue divergence). glassBase + rim give the tube its presence
        // as it tilts (the shader ramps flat→glassBase by depthFactor).
        const fillC = resolveOverlayColor({ fillClass: bd.cssClass });
        const flatA = fillC[3];
        tubes.push({
          positions, color: [fillC[0], fillC[1], fillC[2], flatA],
          glassBase: Math.min(0.18, Math.max(0.11, flatA * 2.4)),
          rim: Math.min(0.34, Math.max(0.18, flatA * 4)),
        });
      }
      // Crisp z=0 EDGE + basis lines over the glass — the β=0 parity strokes the tube alone omits. z=0 means
      // u_depthFactor leaves them flat → pixel-identical to the 2D band's upper/lower/mid strokes at β=0, and they
      // ride the tilt with the plane (exactly like the mid already did). bandEdgeSegments is called ONCE per band.
      // overlay-source ALREADY hides upperCls+lowerCls (they're "replaced" by the tube) — so WITHOUT these edge
      // lines the 2D edge strokes vanished with no 3D counterpart; drawing them here closes that gap. Each edge
      // uses its own per-edge class (Bollinger shares one `boll-band` for both → same cached colour, still TWO
      // batches — don't dedupe the geometry). A cloud run (upperCls=midCls=lowerCls=null) gets none: its edges
      // ARE the tube, so the `if (cls)` guards skip it (no double-draw). 2-series band (midCls null) → no basis.
      // band EDGE strokes → GPU-expanded FLAT lines (ds=0) in their OWN family — the screen-px, DATA-space successor to
      // the baked lineRibbon. Their own family (not `slabs`) so the morph CROSS-FADES them in lockstep with the band
      // tube fill (the slab family vertex-lerps; a band edge that bent while its fill cross-faded would desync). Uses
      // the SAME bars the tube/footprint use (DATA-space from collectOverlays when a viewport is present; px otherwise).
      const edges = bandEdgeSegments(bd);
      const pushEdge = (segs: number[][], cls: string | null) => {
        if (!cls) return;
        const inst = slabInstances({ segments: segs.map(seg2to3) });
        if (!inst.length) return;
        const c = resolveOverlayColor({ cls });
        bandEdges.push({ positions: inst, color: c, lineAlpha: c.length > 3 ? c[3] : 1, depthAlpha: 0, id: bd.key + '|edge|' + cls });   // ds=0 ⇒ cap only; lineAlpha = the 2D edge stroke α
      };
      pushEdge(edges.upper, bd.upperCls);
      pushEdge(edges.lower, bd.lowerCls);
      pushEdge(edges.mid, bd.midCls);
      // Ichimoku CLOUD → a depth-shadow FOOTPRINT on the plane (z=0) so the floating tube reads as elevated. Colour
      // = the cloud fill rgb mixed 50% toward grey (a SHADOW, not a 2nd cloud), base α = FOOTPRINT_ALPHA; drawFootprint
      // fades it ×depthFactor (0 at β=0) + draws it depthFunc-LESS (occluded by the flat candles) → ZERO at flat.
      if (bd.isCloud) {
        const fp = footprintStrip(bd);
        if (fp.length) {
          const c = resolveOverlayColor({ fillClass: bd.cssClass });   // the cloud up/down fill rgba
          footprints.push({ positions: fp, color: [c[0] * 0.5 + 0.25, c[1] * 0.5 + 0.25, c[2] * 0.5 + 0.25, FOOTPRINT_ALPHA] });
        }
      }
    }
    // MARKERS → colour BY CLASS only (the 2D markers use hardcoded CSS, ignore cfg.color → 3D matches). SAR dots
    // become camera-facing BILLBOARDS (dotVertices → drawDots): fixed pixel size at any tilt, no foreshorten.
    // Williams-Fractal TRIANGLES stay flat-on-plane (triVertices → drawTri, the dedicated tri pipeline): directional
    // markers that ride the plane pointing at the bar (billboarding a directional triangle would be wrong). β=0-identical both.
    for (const d of ov.dots || []) {
      // d.points are DATA-space marker centres when a viewport is present (collectOverlays fold); the px offset/billboard radius stays post-vp
      if (d.shape === 'triangle-up' || d.shape === 'triangle-down') {
        const positions = triVertices(d.points, d.shape);
        if (positions.length) tris.push({ positions, color: resolveOverlayColor({ cls: d.cls }) });   // own family/pipeline (centre data + px offset)
      } else {
        const center = dotVertices(d.points);
        if (center.length) dots.push({ center, color: resolveOverlayColor({ cls: d.cls }) });
      }
    }
    // VOLUME PROFILE → bins become P2 BOXES (boxInstances → drawBox: cull:'none' FLAT at β=0 = the 2D rect — the
    // candle-recipe rect the binbox couldn't draw flat — → cull:'back' single-coverage extrude at β>0). The VAH/VAL/POC
    // reference lines stay FLAT (z=0) via the LINE program. Bins IGNORE cfg.color (like the 2D vp, which uses class
    // colours), so resolve by class only. The front cap = the 2D fill α (β=0 parity); the depth walls are damped to
    // 0.55× so the box sides read as shaded depth, not a re-saturated bar.
    for (const v of ov.vp || []) {
      const rgb = resolveOverlayColor({ cls: v.cls });
      if (v.kind === 'bins') {
        const positions = boxInstances(v.bins);
        if (positions.length) { const capA = rgb.length > 3 ? rgb[3] : 0.16; boxes.push({ positions, color: rgb, capAlpha: capA, wallAlpha: capA * 0.55 }); }
      } else {
        vpLineItems.push({ cls: v.cls, seg: v.seg });              // W3-3: VAH/VAL/POC → GPU-dashed level groups (chart.css draws all three DASHED; the flat LINE program never could — this closes a 2D→3D infidelity).
      }
    }
    const dashLevels = buildDashLevelGroups(vpLineItems, (cls) => resolveOverlayColor({ cls }));   // per-class groups, 2D emit order (VA then POC ⇒ POC on top, like the DOM)
    _lastDashLevels = dashLevels.map((g) => g.count);              // W3-3 observability — see debugDashLevels
    return { families: { tubes, slabs, bandEdges, dots, tris, footprints, boxes, dashLevels }, hideKeys: ov.hideKeys };
  }

  // Pack the raw families into persistent-VBO-ready { buf, ranges, batchU, dirty:true } packs. The renderer uploads
  // ONCE (dirty) then reuses on tilt-only redraws. minFloats = the same ≥1-triangle guard the per-batch loops used.
  function packFamilies(f: RawFamilies) {
    return {
      tubes: packBatches(f.tubes, TUBE_FLOATS, TUBE_FLOATS * 3, (it) => it.positions, (it) => ({ color: it.color, glassBase: it.glassBase, rim: it.rim })),
      slabs: packBatches(f.slabs, SLAB_INSTANCE_FLOATS, SLAB_INSTANCE_FLOATS, (it) => it.positions, (it) => ({ color: it.color, lineAlpha: it.lineAlpha, depthAlpha: it.depthAlpha })),   // INSTANCES (p0,p1,ds0,ds1); min = 1 segment
      bandEdges: packBatches(f.bandEdges, SLAB_INSTANCE_FLOATS, SLAB_INSTANCE_FLOATS, (it) => it.positions, (it) => ({ color: it.color, lineAlpha: it.lineAlpha, depthAlpha: it.depthAlpha })),   // flat (ds=0) line-expand instances
      dots: packBatches(f.dots, DOT_FLOATS, DOT_FLOATS * 3, (it) => it.center, (it) => ({ color: it.color })),
      tris: packBatches(f.tris, TRI_FLOATS, TRI_FLOATS * 3, (it) => it.positions, (it) => ({ color: it.color })),
      footprints: packBatches(f.footprints, 3, 9, (it) => it.positions, (it) => ({ color: it.color })),
      boxes: packBatches(f.boxes, BOX_INSTANCE_FLOATS, BOX_INSTANCE_FLOATS, (it) => it.positions, (it) => ({ color: it.color, capAlpha: it.capAlpha, wallAlpha: it.wallAlpha })),   // P2 box: per-instance (x0,x1,yT,yB,z), min 1 instance
      dashLevels: f.dashLevels,                                   // W3-3: already draw-ready (pre-baked px instances + arc) — no VBO batching stage
    };
  }

  // étape 5 S3b-2: collect the WebGPU draw records for the visible LINE/histogram/ribbon sub-panes, at β=yaw=0 ONLY.
  // Each series → one record { pack(line-slab), vp(pane data-space affine), rect(scissor), halfW, key, band } + a
  // {key,cls} 2D-hide twin. The band+top/h come from getPaneInfo() (the host's per-window scan = the SAME values the 2D
  // yOf used → byte-parity by construction). `coords` (geomCoords) drives the X (buildPaneViewport packOrigin = its
  // viewStart) + the draw range — renderFull passes the EXTENDED/overscan axisCoords so the data-space slab buffers
  // cover a pan (the candle's overscan), and `rectCoords` (the COMMITTED coords; default = coords) drives the scissor
  // rect's x-range so the off-view margin is clipped to the committed plot (the c3 overscan pattern, now for panes).
  // The value is the RAW representative read (the 2D mip, NOT a normalized depth). S6: the panes are built at ANY β — at
  // β>0 the SAME data-space slabs ride the camera MVP (drawFrame's pane loop draws them tilted, unscissored), so the 2D pane
  // series stay hidden (the hideKeys are returned at β>0 too). FALLIBLE (DOM probes + engine pulls) → must run BEFORE
  // beginFrame; a failure degrades to no draws (→ 2D panes shown), never breaking the candle render. S5 caching: the
  // fast path (reusePaneDraws) reuses the returned packs across a pan/zoom-abort/autoscale/live-tick/TILT by rebuilding
  // each pane's vp; this re-collect runs on a candle re-pack (renderFull) or a fallback.
  function collectPaneDraws(coords: any, rectCoords: any = coords): { draws: PaneDraw[]; hideKeys: Array<{ key: string; cls: string }>; paneCount: number } {
    _paneStats.collect++;   // S5 caching observability: a sub-pane re-collection (vs a reusePaneDraws fast-path reuse)
    const empty = { draws: [] as PaneDraw[], hideKeys: [] as Array<{ key: string; cls: string }>, paneCount: 0 };
    if (typeof getPaneInfo !== 'function' || !coords) return empty;
    // S5-LOD: the sub-panes twin at lodK>1 too (the S4 `lodK>1 → empty` gate is gone). The line is width-invariant; the
    // histogram bar / ribbon column widths become the LOD BUCKET width per span (paneHistogramBarWidth / span·slot), the
    // representative-read HINGE already covers K>1 (arr[round(bucketCentre)] = the 2D mip). S6: the panes draw at ANY β (tilted, unscissored) — see the header above.
    let panes; try { panes = getPaneInfo(); } catch (_e) { return empty; }
    if (!panes || !panes.length) return empty;
    const series = getSeries();
    if (!series || !series.bars || !(series.length > 0)) return empty;
    const n = series.length;
    // S5-LOD: extend the draw range by a FULL BUCKET (lodK), not one bar. At K>1 (viewStart not bucket-aligned) a 1-bar
    // margin leaves cStart = floor((viewStart−1)/K) = the FIRST VISIBLE bucket, which then (a) mis-seeds the histogram
    // rising-walk's FIRST visible bucket (its prev would be a RAW bar, not the previous BUCKET's rep value — wrong
    // bright/dark shade) and (b) leaves the LINE with no off-screen left anchor (it stops short of the plot edge at K≥4).
    // A K-wide margin makes cStart the OFF-SCREEN previous bucket (clipped) → the first visible bucket is correctly
    // primed + the line's edge segment is drawn. At K=1 this is exactly viewStart−1 (unchanged). The off-screen primer's
    // own shade is wrong (raw seed) but it's scissor-clipped, so visible pixels byte-match the 2D's wide-overscan walk.
    const Kdraw = (coords.lodK || 1) > 1 ? Math.floor(coords.lodK) : 1;
    const drawStart = Math.max(0, coords.viewStart - Kdraw), drawEnd = Math.min(n - 1, coords.viewEnd + Kdraw);
    if (!(drawEnd >= drawStart)) return empty;
    const d = dpr();
    const draws: PaneDraw[] = [], hideKeys: Array<{ key: string; cls: string }> = [];
    try {
      for (const p of panes) {
        if (!p) continue;
        const inst = (getInstances() || []).find((i: any) => i && i.key === p.key);
        const def = inst && registryOf(inst.type);
        if (!def || !def.series) continue;
        const rect = {                                                               // the scissor = the COMMITTED plot's x-range (rectCoords) × the pane's y-band (clips the overscan margin to the visible plot)
          x: Math.round(rectCoords.padX * d), y: Math.round(p.top * d),
          w: Math.round((rectCoords.cw - rectCoords.padX - rectCoords.padR) * d), h: Math.round(p.h * d),
        };
        if (!(rect.w > 0 && rect.h > 0)) continue;
        // étape 5 S4b → P2 (M2): the RIBBON (chopZone) — categorical, NO value band (vMin/vMax null in getPaneInfo). Full-
        // pane-height P2 COLUMNS coloured by zone index (z|0), full SLOT wide. PIXEL-space with an IDENTITY viewport (the
        // ribbon Y is the fixed pane rect, not value-mapped → no buildPaneViewport vp). depth 0 ⇒ FLAT (cull:'none') at
        // ALL β — the ribbon tilts with the plane, never extrudes (unlike the histogram). Re-collected each frame like the
        // line/histogram. The zone colour is the hardcoded `.chop-ribbon.z<zi>` CSS fill (no instance vars).
        if (p.vMin == null || p.vMax == null) {
          if (def.paneScale !== 'ribbon') continue;                                  // only the ribbon legitimately publishes a null band
          const sd = def.series[0];
          if (!sd || sd.type !== 'ribbon') continue;
          const wv = windowValues({ kind: 'instance', id: instSeriesKey(p.key, sd.name) }, series, drawStart, drawEnd, zSeries);
          if (!wv.ok || !wv.values) continue;
          const zoneCols = buildPaneRibbonColumns({
            drawStart, drawEnd, lodK: coords.lodK || 1, seriesLen: n,
            values: wv.values, valuesStart: drawStart, xOf: (b: number) => paneColumnX(coords, b), top: p.top, h: p.h,
          });
          if (!zoneCols.length) continue;
          let any = false;
          for (const zs of zoneCols) {
            const positions = columnInstances(zs.columns);
            if (!positions.length) continue;
            const color = resolveFillColor(sd.cssClass + ' z' + zs.zone, '');        // hardcoded `.chop-ribbon.z<zi>` fill (no instance colorVars → styleVars '')
            const capAlpha = color.length > 3 ? color[3] : 1;
            const pack = packBatches([{ positions }], COLUMN_INSTANCE_FLOATS, COLUMN_INSTANCE_FLOATS, (it: any) => it.positions, () => ({ color, capAlpha, wallAlpha: capAlpha }));   // depth 0 ⇒ walls are zero-area (never render) ⇒ wallAlpha inert; only the flat cap = the full-bucket column rasterizes
            draws.push({ pack, rect, halfW: (zs.span * coords.slot) / 2, key: p.key, aa: false, kind: 'column', depth: 0 });   // P2 COLUMN, FULL bucket wide (span·slot); NO vp ⇒ identity pixel-space; depth 0 ⇒ FLAT/cull:'none' at all β (no extrude — the ribbon tilts with the plane). aa=false: abutting full-slot columns keep their hard seam (GATE 1). pixel-baked X ⇒ a view move re-collects it (carve-out, like VPVR)
            any = true;
          }
          if (any) hideKeys.push({ key: p.key, cls: sd.cssClass });                  // `[data-inst-key].chop-ribbon` hides all the 2D `.z<zi>` paths
          continue;
        }
        // BANDED pane (line / histogram) — a value band → a per-pane data-space vp.
        const vpFull = buildPaneViewport(coords, { vMin: p.vMin, vMax: p.vMax, top: p.top, h: p.h }, null);
        if (!vpFull) continue;                                                        // degenerate geometry → leave the 2D pane
        const vp = plainVp(vpFull);                                                   // PLAIN (no closures) so the GpuFrame stays structured-cloneable across the worker boundary
        // S6 — the OUT-OF-BAND clamp (replicates the 2D pane yOf clamp [top−2h, top+3h]): at β>0 the panes draw the REVEAL
        // bars (axisCoords) UNSCISSORED, but the band is the COMMITTED window's (getPaneInfo) — so a reveal bar beyond it
        // would poke outside the pane rect into the candle plot / a neighbour pane. Clamp the value to the 2D bbox guard.
        // INERT in-band (β=0's committed window + every fixed-range pane) → β=0 byte-identical; the off-view β=0 overscan
        // margin is scissor-clipped regardless. cM = the [top−2h, top+3h] half-extent in VALUE units (= 2·h+INSET px → value).
        const cSpan = p.vMax - p.vMin;
        const cM = (cSpan > 0 && p.h > 2 * PANE_INSET) ? (2 * p.h + PANE_INSET) * cSpan / (p.h - 2 * PANE_INSET) : Infinity;
        const cLo = p.vMin - cM, cHi = p.vMax + cM;
        const clampWindow = (vals: ArrayLike<number>): Float32Array => {   // copy + clamp (never mutate the engine's array); NaN passes through (both compares false) → the builder's gap-break still fires
          const out = new Float32Array(vals.length);
          for (let i = 0; i < vals.length; i++) { const v = vals[i]; out[i] = v < cLo ? cLo : (v > cHi ? cHi : v); }
          return out;
        };
        // #14a — def.offset (flux causal, §3.2.6 rule 6) on the pane line/histogram twins: the 2D pane consumes it
        // via drawSamples (indicators-host :996) — SOURCE bar i draws at column i+off, and under LOD the 2D
        // decimates on the SOURCE-aligned bucket grid then shifts the emit. Mirror = run the UNCHANGED builders on
        // the SOURCE axis with the pane vp's packOrigin REBASED by −off: the emitted x becomes (sourceCentre + off)
        // − packOrigin — the 2D emitXOf(i+off) in data-space, exact at EVERY lodK (revue A round-3: a display-axis
        // re-index drew the offset series on a bucket grid displaced by off mod K from the 2D's). The source window
        // [pa..pb] is the RAW view ± the Kdraw margin, SHIFTED by −off, THEN clamped to the data — shift-then-clamp
        // (revue A round-4: clamping the display margin FIRST amputated the walk primer / the last bucket's true
        // representative at the data edges — sources the 2D walks). The seed/edge semantics fall out naturally (the
        // plain historical recipe on the shifted window). off=0 ⇒ pa/pb/packOrigin collapse to the historical
        // drawStart/drawEnd/packOrigin byte-for-byte (view±Kdraw then data-clamp IS line 643's formula). The ribbon
        // (categorical) branch above is UNTOUCHED — the 2D ribbon draws from the unshifted `samples` (:1299).
        const off = defOffsetOf(def);
        for (const sd of def.series) {
          if (sd.type === 'line') {
            const sw = paneSourceWindow(coords.viewStart, coords.viewEnd, Kdraw, off, n, coords.lodK || 1);   // #14a — the PURE, node-pinned window seam (revue A round-5 F2)
            if (!sw) continue;                                                        // the whole drawn range shifted off the data → nothing to draw
            const { pa, pb } = sw;
            const wv = windowValues({ kind: 'instance', id: instSeriesKey(p.key, sd.name) }, series, pa, pb, zSeries);
            if (!wv.ok || !wv.values) continue;
            const segs = buildPaneLineSegments(pa, pb, coords.lodK || 1, n, clampWindow(wv.values), pa, vp.packOrigin - off, vp.vOrigin);   // SOURCE-axis walk × rebased origin (#14a above); S6 clamp: a reveal-edge value can't escape the pane bbox at β>0 (unscissored); inert in-band → β=0 byte-identical
            const positions = slabInstances({ segments: segs });
            if (!positions.length) continue;
            const color = resolveOverlayColor({ cfgColor: (inst.cfg && inst.cfg.color) || undefined, cls: sd.cssClass });   // thread the per-instance colour (a recoloured pane sets `--ind-color` via instStyle in 2D — chart.css `.rsi-line` = var(--ind-color, default)); mirrors the on-chart EMA slab path. Also keys the colour cache per-instance, so two same-class panes don't collide on one cached colour. Undefined (default) → the class colour, byte-matching the 2D default.
            const lineAlpha = color.length > 3 ? color[3] : 1;
            const pack = packBatches([{ positions }], SLAB_INSTANCE_FLOATS, SLAB_INSTANCE_FLOATS, (it: any) => it.positions, () => ({ color, lineAlpha, depthAlpha: 0 }));   // ds=0 ⇒ flat cap, no depth walls (like bandEdges)
            draws.push({ pack, vp, rect, halfW: resolveOverlayHalfW(sd.cssClass), key: p.key, band: { vMin: p.vMin, vMax: p.vMax }, aa: true });   // GATE 1 aa=true: a thin continuous stroke → the analytic line AA (crisp diagonals)
            hideKeys.push({ key: p.key, cls: sd.cssClass });
          } else if (sd.type === 'histogram') {
            // étape 5 S4 → P2 (M1): the MACD-hist / AO histogram → per-shade P2 COLUMNS (a box baseline value-0 → value),
            // the flat β=0 cap = the 2D filled <rect>, EXTRUDING natively at β>0 (the P2 column REPLACES the S4 line-slab
            // workaround + its S6 ds=1 extrude hack — the binbox does NOT rasterize a flat z=0 box at β=0, but the
            // candle-recipe P2 column DOES, headed AND headless). Honour the per-instance showHistogram toggle (macd; 2D
            // :1282). Pull [drawStart−1, drawEnd] so the rising-walk SEED (the bar before drawStart) is in the window —
            // every VISIBLE column then byte-matches the 2D (which seeds from renderStart−1 and walks in; the seed only
            // sets drawStart's own rising flag = value[drawStart]>value[drawStart−1]).
            if (inst.cfg && inst.cfg.showHistogram === false) continue;
            // the value-0 baseline (DESIGN NOTE 3) == the 2D's geometric pane `mid` (indicators-host :1302) ONLY for
            // auto-absmax (vOrigin = bandCentre(−absMax,+absMax) = 0) — the only histograms today (macd/awesome/ac/netvol
            // are all auto-absmax). A non-symmetric histogram's 2D draws bars from mid ≠ yOf(0); leave it 2D until its
            // baseline is reconciled (the byte-parity gate, not just a convention).
            if (def.paneScale !== 'auto-absmax') continue;
            // #14a — SOURCE-axis walk (see the line branch): [pa..pb] = the raw view ± Kdraw margin, shifted by
            // −off, THEN data-clamped (shift-then-clamp, revue A round-4), the seed is the source bar BEFORE it
            // (the plain historical recipe on the shifted window — the 2D walk is over VALUES in source order,
            // drawSamples shifts only the emit x; the data-start seed case is covered naturally: pa>0 ⇔ the seed
            // source exists), and the vp's packOrigin is rebased by −off so the emit lands at sourceCentre+off.
            // The rising-walk then compares consecutive SOURCE buckets — the 2D shade sequence at every lodK
            // (revue A round-3). An off-plot PRIMER bucket regained by the shift-then-clamp margin walks with a
            // raw seed like line 628's documented off=0 primer (its own shade is scissored; the chain re-syncs
            // on its representative). off=0 ⇒ every argument collapses to the historical one byte-for-byte.
            const sw = paneSourceWindow(coords.viewStart, coords.viewEnd, Kdraw, off, n, coords.lodK || 1);   // #14a — the PURE, node-pinned window seam; seedStart snaps to the PRIMER bucket boundary under offset so its rep read is never window-clamped (revue A round-5 F1)
            if (!sw) continue;                                                        // #14a — the whole drawn range shifted off the data
            const { pa, pb, seedStart } = sw;
            const wv = windowValues({ kind: 'instance', id: instSeriesKey(p.key, sd.name) }, series, seedStart, pb, zSeries);
            if (!wv.ok || !wv.values) continue;
            const cv = clampWindow(wv.values);   // S6 clamp (same as the line): a reveal-edge bar can't grow past the pane bbox at β>0; inert in-band → β=0 byte-identical
            const seedValue = pa > 0 ? wv.values[pa - 1 - seedStart] : NaN;           // RAW v(pa−1) — the seed feeds the SHADE walk, which reads raw like the 2D (NaN at the data start, ≡ the 2D at() OOB read)
            const shadeCols = buildPaneHistogramColumns({
              drawStart: pa, drawEnd: pb, lodK: coords.lodK || 1, seriesLen: n,
              values: cv, valuesStart: seedStart, seedValue, histColorMode: sd.histColorMode,
              shadeValues: wv.values,   // residual (d) facet b: the bright/dark walk compares RAW values (the 2D's at() walk) — the S6 clamp guards GEOMETRY only
              packOrigin: vp.packOrigin - off, vOrigin: vp.vOrigin,   // DATA-space columns [xCenter, yA=baseline, yB=value]; the β>0 extrude is native (drawColumn depth·depthFactor), NOT a baked ds
            });
            if (!shadeCols.length) continue;
            const styleVars = instColorVarsStyle(def, inst.cfg);          // a recoloured MACD's --macd-hist-* vars (else '')
            const lodK = coords.lodK || 1;
            let any = false;
            for (const ss of shadeCols) {
              const positions = columnInstances(ss.columns);
              if (!positions.length) continue;
              const color = resolveFillColor(sd.cssClass + ' ' + ss.shade, styleVars);   // `.macd-hist.up-bright` FILL (incl. its α)
              const capAlpha = color.length > 3 ? color[3] : 1;
              // P2 column uniforms: capAlpha = the 2D fill α (the flat β=0 cap = the 2D rect); wallAlpha = a damped
              // fraction (β>0 depth-wall shading, proportional to the bar's own fill). Both are β>0-only luxuries — at
              // β=0 depthFactor=0 collapses the walls, so ONLY the cap rasterizes (single coverage) = byte-identical to
              // the 2D rect; wallAlpha never touches the β=0 pixels or the 2D goldens.
              const pack = packBatches([{ positions }], COLUMN_INSTANCE_FLOATS, COLUMN_INSTANCE_FLOATS, (it: any) => it.positions, () => ({ color, capAlpha, wallAlpha: capAlpha * 0.5 }));
              const barW = paneHistogramBarWidth(lodK, ss.span, coords.slot);
              // GATE 1 aa: ON only when the AA-widened bar (barW + 2·0.5px) FITS the column spacing (ss.span·slot) — i.e.
              // the bars are SEPARATED (normal zoom: the soft edges match the 2D's bar AA, paneMismatch 240→123). When the
              // bars ABUT (dense/LOD zoom: barW+1 > spacing), feathering would bleed the seams like the ribbon → aa=false.
              const histAa = barW + 1 <= ss.span * coords.slot;
              draws.push({ pack, vp, rect, halfW: barW / 2, key: p.key, band: { vMin: p.vMin, vMax: p.vMax }, aa: histAa, kind: 'column' });   // P2 COLUMN (kind → drawColumn). depth OMITTED ⇒ draw-frame uses the LIVE p.lineDepth (β>0 extrude), mirroring the slab's fresh lineDepth so the slider stays live without a pane-cache invalidation. halfW = the 2D bar/2 (emitBw at K=1, the per-span LOD bucket body at K>1); cap OVER the lines (pushed after them)
              any = true;
            }
            if (any) hideKeys.push({ key: p.key, cls: sd.cssClass });   // `[data-inst-key].macd-hist` hides ALL the 2D shade paths at once
          }
          // sd.type === 'ribbon' is handled by the null-band branch above (its pane has no value band) — never here
        }
      }
    } catch (_e) { return empty; }                                                   // additive: a pane failure never breaks the candle render
    return { draws, hideKeys, paneCount: panes.length };
  }

  // S5 caching — the redrawCamera fast path: REUSE the cached sub-pane packs (the data-space slab buffers) instead of
  // re-collecting them, by rebuilding only each pane's vp from the CURRENT view + the CURRENT per-pane band (re-scanned
  // free from getPaneInfo — the 2D render already published it). Returns the draw set, or null = CANNOT reuse → the
  // caller re-collects (the invariant: re-collect is always correct; reuse is a conservatively-gated optimization).
  // `viewMoved` = the committed bar window changed since last.coords (a pan). Conservative re-collect (→ null) when:
  //   • the cache is absent / a different zoom (slot) — the histogram/ribbon bar widths are slot-baked,
  //   • the pane SET changed (count), or a pane's key/band vanished,
  //   • a RIBBON pane on a VIEW move — its X is pixel-baked (paneColumnX), not data-space (the VPVR carve-out),
  //   • a RIBBON pane whose rect (top/h) moved — its column Y is baked into the pack (self-guard; unreachable today),
  //   • a pane band drifted past the cached vOrigin's f32 headroom (driftExceeds — re-base on a fresh pack).
  // A LIVE TICK reaches here too (renderLive → redrawCamera): the pane VALUES are HELD (applyLiveBar doesn't re-run the
  // indicators), the view is unchanged + the band is held, so the rebuilt vp ≡ the cached vp → reuse verbatim (the
  // overlay y-lag, for panes). A real pane-value change goes through invalidate()/renderFull (caller bails first).
  // S6: at β>0 the panes RIDE the camera (drawFrame's pane loop tilts them) — a pure TILT reuses (the vp is β-independent: data→
  // pane-rect; the camera does the tilt), and redrawCamera's reveal-staleness gate already re-packed if the foreshorten
  // range changed (so the cached pane buffer covers the current reveal). samePackX (checked by the redrawCamera caller)
  // proved the view ⊆ the candle's packed range; the panes ride the SAME axisCoords (renderFull) so their buffer is a
  // SUPERSET of that range. The rect re-derives from the current pane top/h (≡ the cache's under samePackX).
  function reusePaneDraws(coords: any, viewMoved: boolean): { draws: PaneDraw[]; hideKeys: Array<{ key: string; cls: string }> } | null {
    if (!lastPaneDraws) return null;                                                  // nothing cached → re-collect
    if (coords.slot !== lastPaneDraws.slot) return null;                              // zoom-X: histogram/ribbon bar widths are slot-baked → re-collect
    let panes; try { panes = getPaneInfo(); } catch (_e) { return null; }
    if (!panes || panes.length !== lastPaneDraws.paneCount) return null;              // a pane add/remove → re-collect
    const d = dpr();
    const out: PaneDraw[] = [];
    for (const pd of lastPaneDraws.draws) {
      const p = panes.find((x: any) => x && x.key === pd.key);
      if (!p) return null;                                                            // a pane re-keyed/vanished → re-collect
      const rect = { x: Math.round(coords.padX * d), y: Math.round(p.top * d), w: Math.round((coords.cw - coords.padX - coords.padR) * d), h: Math.round(p.h * d) };
      if (!(rect.w > 0 && rect.h > 0)) return null;
      if (!pd.vp) {                                                                   // RIBBON — pixel-baked X (paneColumnX); only reusable when the view did NOT move
        if (viewMoved || p.vMin != null) return null;                                // a pan → the columns are at stale x; a now-banded pane → re-collect
        if (rect.y !== pd.rect.y || rect.h !== pd.rect.h) return null;                // the ribbon bakes [top, top+h] into the PACK (pixel Y), reused verbatim → a layout move (top/h) makes it stale (self-guard; samePackX keeps it unreachable today)
        out.push({ ...pd, rect });                                                    // view fixed → pixel X + fixed-rect Y both unchanged → reuse verbatim (only the rect is re-derived, identical under samePackX)
        continue;
      }
      if (p.vMin == null || p.vMax == null || !pd.band) return null;                  // a banded pane went categorical (or no cached band) → re-collect
      if (driftExceeds(pd.vp.vOrigin, p.vMin, p.vMax, 4, pd.band.vMax - pd.band.vMin, 4)) return null;   // the band drifted past the held vOrigin's f32 headroom → re-base on a fresh pack
      const vpFull = buildPaneViewport(coords, { vMin: p.vMin, vMax: p.vMax, top: p.top, h: p.h }, { packOrigin: pd.vp.packOrigin, vOrigin: pd.vp.vOrigin });
      if (!vpFull) return null;                                                       // degenerate rebuild → re-collect
      out.push({ ...pd, vp: plainVp(vpFull), rect });                                 // reuse the cached pack/halfW/key/band; rebuild the vp PLAIN (X for a pan, Y for the band) + re-derive the rect
    }
    _paneStats.reuse++;   // S5 caching observability: served the cached pane packs (no re-collect)
    return { draws: out, hideKeys: lastPaneDraws.hideKeys };
  }

  // M0b — the P2 flat-β=0 PROOF (test-only, gated by window.__CHART3D_TEST_COLUMN): a single LARGE synthetic P2 column
  // at the plot centre, so an e2e can pixel-count that the column primitive RASTERIZES FLAT at β=0 (a HEADED count).
  // Also probed headless: the candle-recipe quad (cull:'none' + full-XY front cap) SHOULD render there too — unlike the
  // flat line-slab — giving a real CI oracle for the P2 primitive. PIXEL-space (identity vp, like the ribbon): the
  // camera maps world-px → screen-px at β=0. Distinctive opaque GREEN, hard edges (aa off) → an unambiguous count.
  function buildTestColumn(coords: any): PaneDraw {
    const d = dpr();
    const plotW = coords.cw - coords.padX - coords.padR;
    const xc = coords.padX + plotW / 2;                                                    // plot centre x (px)
    const halfW = Math.max(8, Math.min(60, plotW / 6));                                     // a wide, unambiguous column
    const yTop = coords.padT + coords.chartH * 0.2, yBot = coords.padT + coords.chartH * 0.8;   // spans most of the plot height
    // flag==='reversed' → feed yA>yB (box-bottom first, the REAL upward-histogram order under the y-inverting pane vp) to
    // prove the shader's canonical min/max winding keeps the extruded cap at β>0 (without it, cull:'back' would cull it).
    // flag==='translucent' (M1) → capAlpha=wallAlpha=0.5 (a UNIFORM 50% green veil) so the β>0 single-coverage proof can
    // read the accumulated ALPHA over the TRANSPARENT plot: columnExtrude cull:'back' = ONE face/pixel → un-premultiplies
    // to α≈0.5 (127); a cull:'none' over-blend STACKS the far WALLS over the near ones → those bands read α≈0.75 (191).
    // The opaque cap (default) can't observe over-blend (α saturates), which is why M0's proof deferred it to M1. It also
    // uses a DEEP box (depth 96, not 24) so the DEPTH WALLS dominate the tilted silhouette — the open box's front cap
    // single-covers even under cull:'none' (rays exit the omitted back), so the over-blend lives ONLY in the wall bands;
    // a deep box makes those bands a LARGE, robust fraction (the guard's margin), not a thin sliver the threshold misses.
    const mode = (window as any).__CHART3D_TEST_COLUMN;
    const rev = mode === 'reversed';
    const translucent = mode === 'translucent';
    const capAlpha = translucent ? 0.5 : 1;                                                  // <1 → the translucent single-coverage proof; 1 → the M0b opaque flat/extrude count
    const depth = translucent ? 96 : 24;                                                     // deep box → prominent depth walls → a large cull:'none' over-blend fraction (robust discriminator)
    const yA = rev ? yBot : yTop, yB = rev ? yTop : yBot;
    const pack = packBatches([{ positions: columnInstances([[xc, yA, yB]]) }], COLUMN_INSTANCE_FLOATS, COLUMN_INSTANCE_FLOATS, (it: any) => it.positions, () => ({ color: [0, 1, 0], capAlpha, wallAlpha: 0.5 }));
    const rect = { x: Math.round(coords.padX * d), y: Math.round(coords.padT * d), w: Math.round(plotW * d), h: Math.round(coords.chartH * d) };
    return { pack, rect, halfW, key: '__test-column', aa: false, kind: 'column', depth };   // no vp ⇒ identity (pixel-space); depth → EXTRUDES at β>0 (columnExtrude), stays flat at β=0 (df=0 ⇒ walls collapse; the β=0 green count is unchanged)
  }
  // M0b: append the flat-proof column to a frame's pane draws WHEN the test flag is set (production never sets it → the
  // frame is byte-identical). Applied at BOTH postFrame sites (renderFull + redrawCamera) so the e2e proof is render-path agnostic.
  function maybeTestColumn(draws: PaneDraw[], coords: any): PaneDraw[] {
    return (typeof window !== 'undefined' && (window as any).__CHART3D_TEST_COLUMN) ? [...draws, buildTestColumn(coords)] : draws;
  }

  // The P2 BOX flat-β=0 PROOF (test-only, gated by window.__CHART3D_TEST_BOX — the box sibling of buildTestColumn/
  // maybeTestColumn): push a single LARGE synthetic green box into the `boxes` overlay FAMILY (the exact VPVR path —
  // boxInstances → packFamilies → drawBox, PIXEL-space identity vp), so an e2e can pixel-count that the box primitive
  // rasterizes FLAT at β=0 (the binbox never could — the β=0-invisible-VPVR bug this replaces) and extrudes at β>0 via
  // its PER-INSTANCE z. Injected at collect time (renderFull) → the packed family persists through redrawCamera's
  // lastOverlays reuse, so the proof is render-path agnostic like maybeTestColumn. Modes (mirror __CHART3D_TEST_COLUMN):
  //   true          → an OPAQUE green box (x0<x1, yT<yB), z=24: the β=0 flat count/bbox + the β>0 extrude count.
  //   'reversed'    → the SAME box fed x0>x1 AND yT>yB — the L/R-anchored-VPVR / y-inverting orders. Proves the shader's
  //                   canonical min/max on BOTH axes keeps the extruded cap at β>0 (else boxExtrude cull:'back' culls it).
  //   'translucent' → capAlpha=wallAlpha=0.5 + a DEEP z (96): the β>0 single-coverage proof reads the accumulated ALPHA
  //                   over the transparent plot — cull:'back' = ONE face/pixel (α≈127); a cull:'none' regression stacks
  //                   the far WALLS (α≈191 bands). Deep box ⇒ the wall bands are a LARGE robust fraction (the M1 lesson:
  //                   measure the over-blend FRACTION of a DEEP box, never the median — the open box's cap single-covers
  //                   under BOTH culls, so the median is ≈128 regardless).
  function maybeTestBox(boxes: any[], coords: any): void {
    const mode = (typeof window !== 'undefined') ? (window as any).__CHART3D_TEST_BOX : undefined;
    if (!mode) return;
    const plotW = coords.cw - coords.padX - coords.padR;
    const xc = coords.padX + plotW / 2;                                                    // plot centre x (px)
    const halfW = Math.max(8, Math.min(60, plotW / 6));                                    // a wide, unambiguous box
    const yT = coords.padT + coords.chartH * 0.2, yB = coords.padT + coords.chartH * 0.8;  // spans most of the plot height
    const rev = mode === 'reversed';
    const translucent = mode === 'translucent';
    const bin = rev
      ? { x0: xc + halfW, x1: xc - halfW, yT: yB, yB: yT, z: 24 }                          // BOTH axes flipped (right-anchored x + inverted y)
      : { x0: xc - halfW, x1: xc + halfW, yT, yB, z: translucent ? 96 : 24 };              // natural order; deep when translucent
    boxes.push({ positions: boxInstances([bin]), color: [0, 1, 0], capAlpha: translucent ? 0.5 : 1, wallAlpha: 0.5 });
  }

  // Draw the collected sub-pane slabs. β=0 (FLAT): each is scissored to its inset pane rect (the candle/overlay draws
  // above used plotClipX; restore it after so a later draw can't inherit a pane scissor — setClip(null) does NOT reset)
  // and depthFactor()=0 → the slab is the flat cap = the 2D pane. β>0 (TILT, S6): the panes ride the camera MVP as part
  // of the one 3D scene (like the candles), so NO per-pane scissor — a tilted/rotated pane band isn't AABB-clippable
  // (an axis-aligned rect would clip the swing); the full-viewport state the candle's plotClipX(null) left stands.
  // depthFactor()>0 then extrudes any ds>0 slab (the histogram column) — the line/ribbon stay ds=0 (flat, tilting).
  // Lazily acquire the WebGPU device + build the surface & renderer on first activation. ASYNC (unlike the old
  // synchronous WebGL2 path): returns false until the device resolves; the render sites bail on `!renderer`, so
  // the transparent canvas shows the 2D SVG through during the brief init. On success applyActivation kicks the
  // first frame (and onReady fires once it paints). Latches gpuFailed only on HARD unavailability (no
  // navigator.gpu / no adapter+device / surface+renderer build fail) — NOT on a device loss (that re-acquires).
  function ensureGPU() {
    if (renderer || workerHandle) return true;   // a sink already exists (local renderer OR worker handle)
    if (gpuFailed || initInFlight) return false;
    // P6 S3 — CELL-SINK DI (§3.3, the T4 registry-seam pattern): a CELL VIEW's instance draws into the
    // shared SCENE canvas through an INJECTED handle (the split-controller's hub mints it) instead of
    // registering its own canvas. A null mint (worker dead/unavailable) → stay 2D; NEVER fall through to
    // registerChart/local — a cell owns no drawable canvas. Absent opt ⇒ the path below, byte-identical.
    if (typeof opts.renderSink === 'function') {
      const h = opts.renderSink(curSize(), onWorkerMessage);
      if (h) { workerHandle = h; colors = readColors(); return true; }
      // S-D.1 — a DEAD SINK is a LOST TEXT VOICE: this chart wanted the gpu lane but no
      // frame will ever paint (C6: a null mint never falls through to an own canvas). Same
      // latch as the fonts cap — the SVG voice returns for the session; a harmless no-op
      // on an svg-voiced chart (the host latch is idempotent and its stamp delete no-ops).
      chromeTextIn = null;
      if (typeof opts.onTextVoiceLost === 'function') { try { opts.onTextVoiceLost(); } catch (_e) {} }
      return false;
    }
    // WORKER sink (drop-SVG §7.6): transfer the canvas to the per-page worker + register (SYNCHRONOUS — the handle
    // returns immediately; the worker QUEUES the posted frames until its async device resolves, then posts 'ready'/
    // 'unavailable'). One device per page (the multi-chart goal). A spawn failure (no Worker / construction throw)
    // returns null → fall through to the LOCAL renderer below (best-effort). The capability gate is in useWorker().
    if (useWorker()) {
      const h = registerChart(canvas, curSize(), onWorkerMessage);
      if (h) { workerHandle = h; colors = readColors(); return true; }
    }
    if (typeof navigator === 'undefined' || !navigator.gpu) { gpuFailed = true; notifyUnavailable(); return false; }
    initInFlight = true;
    // Build into LOCALS, then COMMIT only if 3D is still wanted. If the controller was disposed OR toggled OFF
    // during the async build, tear the freshly-built device/surface/renderer down instead of retaining a live
    // device behind a 2D chart (leak-audit 2.5/3.3) — a later re-activation re-acquires cleanly.
    createDevice().then((res) => {
      initInFlight = false;
      // Async failures (no adapter / device-request error / surface or renderer build fail) revert THIS attempt
      // but do NOT latch gpuFailed — a transient GPU hiccup must stay retry-able on the next toggle. Only the SYNC
      // no-navigator.gpu gate (above) latches (a definite, unchanging "no WebGPU API").
      if (!res) { if (!disposed) notifyUnavailable(); return; }
      const dev = res.device;
      if (disposed) { try { dev.destroy(); } catch (_e) {} return; }
      const surf = createSurface(canvas, dev, res.format);
      if (!surf) { try { dev.destroy(); } catch (_e) {} notifyUnavailable(); return; }
      let rend = null;
      try { rend = createRenderer(dev, surf); } catch (e) {
        console.warn('[chart-3d] WebGPU renderer init failed — staying 2D', e);
        try { surf.dispose(); dev.destroy(); } catch (_e2) {} notifyUnavailable(); return;
      }
      if (disposed || !active) { try { rend.dispose(); surf.dispose(); dev.destroy(); } catch (_e) {} return; }   // no longer wanted → don't hold a live device while 2D
      device = dev; surface = surf; renderer = rend;   // COMMIT
      msaaPolicy = makeMsaaPolicy(surf);               // F-c3: the local surface's lazy-MSAA lifecycle (lockstep with `surface`)
      colors = readColors();
      watchDeviceLoss(device);
      if (pendingEntry) { pendingEntry = false; applyActivation(pendingActivateOpts); }   // first activation → the eased entry
      else scheduleFull();                                                                 // device-loss recovery → just repaint at the current tilt
    }).catch((e) => { initInFlight = false; if (!disposed) { console.warn('[chart-3d] WebGPU init error — staying 2D', e); notifyUnavailable(); } });
    return false;
  }

  // Watch for a DEVICE LOSS (the WebGPU analogue of webglcontextlost). On a real loss the GPU already freed every
  // resource → just null our handles and re-acquire. Ignored when WE destroyed the device (dispose) or a newer
  // device already replaced this one.
  function watchDeviceLoss(dev: GPUDevice) {
    if (!dev || !dev.lost) return;
    dev.lost.then(() => {
      if (disposed || device !== dev) return;   // intentional destroy, or already moved on to a newer device
      if (msaaPolicy) { msaaPolicy.dispose(); msaaPolicy = null; }   // cancel the pending release timer (the loss already freed the textures; a late fire would no-op on a dead surface — never leave a live timer)
      renderer = null; surface = null; device = null;   // the loss already freed the GPU side; drop our dead handles
      // Drop the cached frame + overlay packs: the re-acquire builds a FRESH, EMPTY candle/overlay GPU buffer, but `last`/
      // lastOverlays would still describe the lost buffer's contents. A camera-only redraw (S5 caching) reuses last.data
      // via upload:'skip' / a live-tick partial writeBuffer — which, against the new empty buffer, would draw garbage
      // (only the forming instance written, the rest zero). Nulling them forces the recovery through renderFull (a full
      // re-pack + full upload): redrawCamera bails on !last/!lastOverlays, renderLive bails on !last. (Closes the device-
      // loss-recovery window the candle dirty-flag/partial-upload opened — the buffer can be RE-CREATED, not just renderFull-rewritten.)
      last = null; lastOverlays = null; lastOverlaysRaw = null; lastPaneDraws = null; bumpRenderGeneration();   // lastPaneDraws too (its packs describe the lost slab buffer) — the !lastOverlays bail already forces redrawCamera → renderFull, this frees the memory + keeps the cache in lockstep. new generation (worker-path parity; a stray redraw can't reuse a lost-buffer cache)
      morph = null;               // a morph caught mid-loss can't paint (renderFull bails on `morph`) → drop it so the re-acquire repaints
      cancelAnim();
      gpuFailed = false;          // a loss is recoverable (unlike hard unavailability)
      if (active) ensureGPU();    // re-acquire; on success applyActivation/scheduleRedraw repaints
    }).catch(() => {});
  }

  // Apply the activation (deferred until the device is ready): land yaw, run the eased pitch entry (or snap when
  // the control supplied the angle / reduced-motion), register the hidden depth spec. Mirrors the old sync body.
  function applyActivation(o: any) {
    if (betaDeg > 0 || yawDeg !== 0) tiltIntent();   // F-c3: a relief-bound ACTIVATION prefetches the 4× before the entry ramp's first df>0 frame (unconditional on the TARGET — the shown values may be stale from a prior session)
    yawShown = yawDeg;
    if (o && o.animate === false) { betaShown = betaDeg; scheduleFull(); }
    else { betaShown = prefersReduced() ? betaDeg : 0; if (prefersReduced()) scheduleFull(); else animateBeta(betaDeg); }
    syncDepthSpec();
  }

  // Fire onReady ONCE per activation, after the first 3D frame actually paints — the host hides the 2D candles
  // THEN (β=0 is pixel-identical → seamless; never a blank-candle gap during the async device init).
  function notifyReadyOnce() {
    if (readyNotified || !active) return;
    readyNotified = true;
    if (typeof opts.onReady === 'function') { try { opts.onReady(); } catch (_e) {} }
  }
  // Hard unavailability AFTER an optimistic setActive(true): stand down to 2D + tell the host to revert (un-hide
  // candles, flip the toggle off). active→false so isActive() stays honest.
  function notifyUnavailable() {
    active = false;
    canvas.style.display = 'none';
    // ⑥ (review p1 MED-1) — DROP THE CHROME-TEXT STASH, exactly as the fonts cap and the dead sink
    // do before invoking the same host callback. The host's onUnavailable latches its text voice
    // back to SVG, and `gpuFailed` is deliberately NOT latched here (a transient hiccup stays
    // retry-able), so a later successful re-activation would renderFull with THIS stash and paint
    // the PRE-FAILURE labels underneath the fresh SVG ones — two voices, one of them stale. Not
    // hypothetical: the games auto-retry on 'introDone'. ONLY this funnel clears it — a device loss
    // that re-acquires SILENTLY (watchDeviceLoss → ensureGPU, no onUnavailable) never brought the
    // SVG voice back and its stash is CURRENT, not stale, so clearing there would blank the labels
    // until the next full render.
    chromeTextIn = null;
    if (typeof opts.onUnavailable === 'function') { try { opts.onUnavailable(); } catch (_e) {} }
  }

  // ── the render SINK (drop-SVG §7.6) ── the two drawFrame call sites (renderFull/redrawCamera) + clearCanvas route
  // through postFrame/postRedraw/postClear so the WORKER-vs-LOCAL choice is ONE switch, not N. LOCAL: resize the surface
  // + drawFrame on the main thread (byte-identical to the pre-worker path). WORKER: post the message (the worker owns
  // surface.resize + drawFrame off-thread). The size travels WITH every message (the worker owns the surface).
  function useWorker() {
    const forced = (typeof window !== 'undefined') ? (window as any).__CHART3D_FORCE_WORKER : undefined;
    if (forced === true) return canUseRenderWorker(canvas);   // test/debug: force the worker (if the device can do it)
    if (forced === false) return false;                       // test/debug/safety: force the local renderer
    return RENDER_WORKER_DEFAULT && canUseRenderWorker(canvas);
  }
  function sinkReady() { return workerHandle ? true : !!(renderer && surface); }   // can we draw? (a worker handle OR a built local renderer)
  function curSize(): PostSize { const c = getCoords(); return { cw: c && c.cw > 0 ? c.cw : 1, ch: c && c.ch > 0 ? c.ch : 1, dpr: dpr() }; }
  // The FIRST painted frame → the host hides the 2D candles (β=0 is pixel-identical → seamless). LOCAL: the draw is
  // SYNCHRONOUS, so fire now (same timing as the pre-worker inline call). WORKER: the worker posts 'ready' on its first
  // PAINT (NOT this POST) → onWorkerMessage → notifyReadyOnce, so the 2D candles never hide a frame too early (before
  // the worker's async device init + first paint). Hence a no-op here in worker mode.
  function onFirstPaint() { if (!workerHandle) notifyReadyOnce(); }
  // DP-4 resident-lane marking now lives IN the sink handle (P6 S3, trap #11): worker-client's
  // frame/redraw run markDashLanesClean(f) right AFTER their postMessage (the clone carried dirty=true,
  // seeding the worker's residents; the originals then go clean so later redraws ship geometry-only),
  // and the palier-6 cell hub cleans at its coalesced flush. LOCAL: drawFrame consumes the same flags
  // naturally — no call needed.
  function postFrame(f: GpuFrame, sz: PostSize) {   // heavy seed (= renderFull): seed the worker's residency cache (at _renderEpoch) + draw
    _postCount++;   // B cull observability: a sink post happened (frozen while culled — the two draw fns bail before reaching here)
    snapCanvasBox(sz.cw, sz.ch, sz.dpr);   // S-C: device-grid the css box before this frame composites (heavy-rate only; memoized)
    if (workerHandle) { workerHandle.frame(f, sz, _renderEpoch); return; }
    if (!renderer || !surface || !msaaPolicy) return;
    surface.resize(sz.cw, sz.ch, sz.dpr); msaaPolicy.frame(f.drawColors.depthFactor); drawFrame(renderer, f);   // F-c3 policy: df>0 ⇒ hold the 4× (fallback when no intent preceded); df=0 ⇒ ARM the hysteresis release (never inline — msaa-policy.ts §4)
  }
  function postRedraw(f: GpuFrame, sz: PostSize) {   // light delta (= redrawCamera): reuse the resident cache + draw (the worker drops it if _renderEpoch ≠ the cache's)
    _postCount++;
    if (workerHandle) { workerHandle.redraw(f, sz, _renderEpoch); return; }
    if (!renderer || !surface || !msaaPolicy) return;
    surface.resize(sz.cw, sz.ch, sz.dpr); msaaPolicy.frame(f.drawColors.depthFactor); drawFrame(renderer, f);   // F-c3 policy (same driver as postFrame)
  }
  function postClear(sz: PostSize) {   // clear-only frame (degenerate/pre-data): the transparent loadOp:clear, no draws
    _postCount++;
    if (workerHandle) { workerHandle.clear(sz); return; }
    if (!renderer || !surface || !msaaPolicy) return;
    // F-c3 LAZY CLEAR (user-decided opener): the clear renders with whatever the surface currently holds
    // (released ⇒ the msaa:1 swapchain-direct clear; 4×-held ⇒ the msaa:4 clear; both emit the SAME fully-
    // transparent pixels). The old forced ensureMsaa allocated ~106 MB just to clear a PRE-DATA flat chart at
    // boot, which the first real df=0 frame then freed. policy.frame(0) = a clear counts as a FLAT frame: a
    // held pair arms the hysteresis release (a clear-only sequence still reaches 0-bytes rest — review NIT-1).
    surface.resize(sz.cw, sz.ch, sz.dpr); msaaPolicy.frame(0); renderer.beginFrame(); renderer.endFrame();
  }
  function postMorph(f: MorphFrame, sz: PostSize) {   // one asset-switch morph tick (= renderMorph): a transient cross-fade pass
    _postCount++;
    if (workerHandle) { workerHandle.morph(f, sz); return; }
    if (!renderer || !surface || !msaaPolicy) return;
    surface.resize(sz.cw, sz.ch, sz.dpr); msaaPolicy.forced(); drawMorphFrame(renderer, f);   // MORPH carve-out (site 1 of 2): ALWAYS MSAA-4 — drawFading binds candleFadingFlat DIRECTLY (never via pick), so a 1-sample pass would validation-crash. forced() also DEFUSES a pending hysteresis release (a fire between ticks would free/realloc the pair). (Worker mirror: render-worker-core route('morph').)
  }
  function postXfade(f: XfadeFrame, sz: PostSize) {   // one type-switch crossfade tick (DP-3 T3-B): a transient dual-alpha pass
    _postCount++;
    if (workerHandle) { workerHandle.xfade(f, sz); return; }
    if (!renderer || !surface || !msaaPolicy) return;
    surface.resize(sz.cw, sz.ch, sz.dpr); msaaPolicy.forced(); drawXfadeFrame(renderer, f);   // same MSAA-4 carve-out as the morph — drawFading binds candleFadingFlat DIRECTLY (worker mirror: route('xfade'))
  }
  // ── F-c3 §4: the tilt-INTENT prefetch ── fired at the orientation RISING EDGE (flat → relief), BEFORE the first
  // relief frame is even scheduled, so the ~106 MB 4× pair allocates in an EARLIER task, off the frame's critical
  // path. The worker owns the trading surface by default → post the `msaaIntent` message; the local config drives
  // its policy directly. Idempotent + cheap — the per-frame df policy remains the correctness fallback (a missed
  // intent costs the F-c2-era in-frame alloc hitch, never a wrong render).
  let _msaaIntentCount = 0;   // observability (tests/debug): intents fired — the e2e proof the rising-edge wiring is live
  function tiltIntent() {
    _msaaIntentCount++;
    if (workerHandle) { workerHandle.msaaIntent(); return; }
    if (msaaPolicy) msaaPolicy.intent();
  }
  // The rising edge: the CURRENT orientation is flat (df=0 ⟺ β=0 ∧ yaw=0 — depthFactor() hypots BOTH axes) and the
  // REQUESTED one is not. Later moves of the same gesture (already tilted) do not re-fire; a sub-detent wiggle
  // (orientation pinned to 0 by the port) never fires. (A pointerdown-time hook was weighed and REJECTED: it fires
  // on taps, needs per-widget plumbing across wheel/ball/roulette/twist, and buys ~100 ms of headroom on a ~ms
  // alloc — the rising edge is one input event later and catches EVERY path: drag, wheel, twist, programmatic.)
  function noteOrient(nextBeta: number, nextYaw: number) {
    if (active && betaShown === 0 && yawShown === 0 && (nextBeta !== 0 || nextYaw !== 0)) tiltIntent();
  }
  // FromWorker (§7.6): 'ready' (this chart's first PAINT) → hide the 2D candles; 'unavailable' (worker-wide WebGPU init
  // failure — mandatory, no 2D-series fallback) → stand down TERMINALLY; 'devicelost' → drop the caches describing the
  // lost GPU buffers + re-post a frame. The worker RETAINS the chart's canvas across the loss + re-acquires the device on
  // that frame, rebuilding from the canvas (canvas-retention, NOT a re-register — the worker owns the recovery, the canvas
  // can't be re-transferred). The WORKER sink is the DEFAULT render path now (the flip); this runs for every capable chart.
  function onWorkerMessage(m: FromWorker) {
    if (m.type === 'ready') { notifyReadyOnce(); return; }
    // S-B.3b — the worker's chrome webfont just resolved: re-render once so a STATIC
    // chart shows its GPU labels now (its pre-ready frames no-opped the text lane).
    if (m.type === 'fontsready') { if (active && chromeTextIn) scheduleFull(); return; }
    // S-C LOW-2 — the worker capped its chrome-font retries (terminal 'failed'): drop the GPU text
    // stash FIRST (gpuVoice goes false ⇒ the relabels emit SVG again, nothing stale can mount), then
    // let the orchestrator re-render the SVG voice once. Broadcast like fontsready — every gpu chart
    // on the shared worker falls back together (the FontFaceSet is worker-wide).
    if (m.type === 'fontsfailed') { chromeTextIn = null; if (typeof opts.onTextVoiceLost === 'function') { try { opts.onTextVoiceLost(); } catch (_e) {} } return; }
    // worker-wide WebGPU failure is TERMINAL (the canvas is already transferred → can't fall back to local) → latch
    // gpuFailed so a 3D re-toggle REFUSES (setActive's gpuFailed gate) instead of posting frames to the dead worker
    // (which would never paint → blank canvas over 2D). Drop the dead handle so sinkReady() is honest.
    if (m.type === 'unavailable') { gpuFailed = true; workerHandle = null; notifyUnavailable(); return; }
    if (m.type === 'devicelost') {
      // the worker dropped this chart's GPU buffers but RETAINS the canvas + re-acquires the device on the next message.
      // Drop our caches describing the lost buffers (a reuse would draw garbage), then re-post a frame → the worker
      // re-acquires + rebuilds the chart from its retained canvas + draws (the same recovery the local watchDeviceLoss does).
      last = null; lastOverlays = null; lastOverlaysRaw = null; lastPaneDraws = null; morph = null; bumpRenderGeneration();   // the worker cleared its cache on the loss; end the generation so any redraw racing the re-seed frame is dropped
      cancelAnim();   // mirror the LOCAL watchDeviceLoss: a recovery repaints at the CURRENT tilt, no eased re-entry
      if (active) scheduleFull();
    }
  }

  // Resolve the chosen Z descriptor WITHOUT enumerating the whole registry every frame: a 'reg:type:name'
  // id is parsed straight into a registry descriptor; 'volume'/an instance key resolve from the cheap active
  // list (the instance may have been removed → fall back to Volume, never an orphan id).
  function currentDescriptor() {
    const id = zSourceId;
    if (!id || id === 'volume') return { ...VOLUME_SOURCE };
    if (id.indexOf('reg:') === 0) {
      const i1 = id.indexOf(':'), i2 = id.indexOf(':', i1 + 1);
      const type = id.slice(i1 + 1, i2), name = id.slice(i2 + 1);
      return { id, kind: 'registry', type, name, engineKey: instSeriesKey(DEPTH_KEY, name) };
    }
    const list = listZSources(getInstances(), registryOf, instSeriesKey, labelOf);   // active only (no catalog)
    return list.find((s) => s.id === id) || list[0];
  }
  function resolvedMode(desc: any) { return config.normMode === 'auto' ? autoModeFor(desc, registryOf) : config.normMode; }
  // Register (or clear) the HIDDEN engine spec for a catalog (non-displayed) Z source, so its series is
  // computed for the depth. Only while ACTIVE + a registry source is chosen; cleared otherwise.
  function syncDepthSpec() {
    if (typeof setDepthZSource !== 'function') return;
    const desc = (active && !disposed) ? currentDescriptor() : null;
    if (desc && desc.kind === 'registry') setDepthZSource(desc.type, DEPTH_KEY);
    else setDepthZSource(null);
  }

  function ensureAnchor(series: any, desc: any, mode: string, paneRange: any, n: number) {
    const token = desc.id + '|' + mode + '|' + (paneRange ? paneRange.join(',') : '');
    if (anchor && anchor.token === token && anchor.bars === series.bars) return anchor.extrema;
    const ex = resolveExtrema({ descriptor: desc, series, mode, paneRange, normWindow: 'anchored', a: 0, b: n - 1, n, zSeries });
    anchor = { token, bars: series.bars, extrema: ex };
    return ex;
  }

  function clearCanvas() {
    if (!sinkReady()) { last = null; return; }
    const c = getCoords();
    postClear({ cw: c ? c.cw : 1, ch: c ? c.ch : 1, dpr: dpr() });   // transparent loadOp:clear, no draws (the 2D SVG shows through). LOCAL: resize + begin/end; WORKER: posts 'clear' → INVALIDATES the resident cache (next render must be a full 'frame')
    last = null;
  }

  // L3a — build the COMPARE lanes for a frame + the WIDENED main viewport that aligns every series to one %
  // axis (DESIGN §4/§5, option A). Returns null (⇒ the main viewport is UNTOUCHED = L2 byte-identical) unless
  // we're in percent mode WITH ≥1 visible compare. `mainVp` = the main's natural viewport (its packOrigin/
  // vOrigin are reused so the widened band is band-ONLY — the candle pack stays valid; the compares share the
  // main's X packOrigin so their X ≡ the main's byte-for-byte). `rebuild` (redrawCamera): reuse the RESIDENT
  // ratio packs (lastCompares) + rebuild ONLY each vp; else (renderFull) pack fresh + (re)cache + prune removed.
  function buildCompareLane(
    coordsBand: any, mainVp: NonNullable<ReturnType<typeof buildViewport>>, ext: { drawStart: number; drawEnd: number }, rebuild: boolean,
  ): { draws: CompareDraw[]; mainViewport: NonNullable<ReturnType<typeof buildViewport>>; widenedBand: { priceMin: number; priceMax: number } } | null {
    if (getScaleMode() !== 'percent') return null;
    const cmp = getCompares() as { list: Array<{ key: string; aligned: ArrayLike<number>; anchorVal: number; color: number[]; visible: boolean }>; aMain: number } | null;
    if (!cmp || !(cmp.aMain > 0) || !cmp.list.some((c) => c.visible && c.anchorVal > 0)) return null;
    // The UNION display %-range over the VISIBLE bars ([viewStart, viewEnd]) — like-for-like with the main's
    // own visible [lo, hi] autoscale band (coordsBand.priceMin/priceMax = the band the main viewport was built at).
    const union = compareUnionDisplayRange(
      { lo: coordsBand.priceMin, hi: coordsBand.priceMax, aMain: cmp.aMain }, cmp.list, coordsBand.viewStart, coordsBand.viewEnd,
    );
    if (!union) return null;
    const { dMin, dMax } = union;
    // Widen the MAIN band → [percentToPrice(dMin,aMain), percentToPrice(dMax,aMain)] (⊇ [lo,hi]) so the main's
    // display range == the compares' == [dMin,dMax] (the alignment proof, compare-lane.test). SAME packOrigin/
    // vOrigin (band-only rebuild — only syY/tyY move; the baked candles + the vOrigin-based lastPrice/drift stay valid).
    const wMin = percentToPrice(dMin, cmp.aMain), wMax = percentToPrice(dMax, cmp.aMain);
    const mainViewport = buildViewport(
      { ...coordsBand, priceMin: wMin, priceMax: wMax },
      { packOrigin: mainVp.packOrigin, vOrigin: mainVp.vOrigin },
    ) || mainVp;
    const geom = { viewStart: coordsBand.viewStart, slot: coordsBand.slot, padX: coordsBand.padX, packOrigin: mainVp.packOrigin, padT: coordsBand.padT, chartH: coordsBand.chartH, renderStart: ext.drawStart, renderEnd: ext.drawEnd, lodK: coordsBand.lodK };
    const draws: CompareDraw[] = [];
    const live = new Set<string>();
    for (const c of cmp.list) {
      if (!c.visible || !(c.anchorVal > 0)) continue;
      if (rebuild) {
        const lc = lastCompares.get(c.key);
        if (!lc) continue;   // absent from the cache (a compare add/remove re-seeds via renderFull first) — skip; the redraw stays coherent
        const vp = buildCompareViewport(lc.base, c.anchorVal, dMin, dMax, geom);
        if (!vp) continue;
        draws.push({ key: c.key, data: lc.data as Float32Array<ArrayBuffer>, count: lc.count, vp: plainVp(vp), color: c.color, alpha: COMPARE_LANE_ALPHA, upload: 'skip' });
      } else {
        const base = compareBase(c.aligned);
        const built = buildComparePack(c.aligned, base, c.anchorVal, dMin, dMax, geom);
        if (!built) continue;
        lastCompares.set(c.key, { data: built.pack.data, count: built.pack.count, base });
        draws.push({ key: c.key, data: built.pack.data as Float32Array<ArrayBuffer>, count: built.pack.count, vp: plainVp(built.viewport), color: c.color, alpha: COMPARE_LANE_ALPHA });
      }
      live.add(c.key);
    }
    if (!rebuild) for (const k of [...lastCompares.keys()]) if (!live.has(k)) lastCompares.delete(k);   // renderFull is authoritative: drop removed compares (frees the cache; the GPU 'cmp:'+key stream prunes at endFrame)
    return { draws, mainViewport, widenedBand: { priceMin: wMin, priceMax: wMax } };   // widen p1 MED-2: the band the SCENE is packed at — debugRevealBand reports it so §8 chrome inverts where the pixels sit
  }

  // FULL render — the geometry/Z/instances pipeline → draw the candle boxes (transparent canvas, no chrome).
  function renderFull() {
    if (!active || disposed || !sinkReady() || morph) return;   // a reflow morph owns the canvas (renderMorph drives it); the sink is the local renderer (surface in lockstep) OR the worker handle
    if (!_inView) { _missedRender = true; return; }   // B cull: off-screen → 0 pack, 0 post; owe a re-seed on re-entry
    _missedRender = false;                            // renderFull IS the re-seed (posts a fresh 'frame' at _renderEpoch) → the debt is paid
    // Hérité-1 hardening (user GO): buildFrameInstances rewrites the REUSED scratches (fullOut/fillOut) in
    // place at the top of the frame — if anything below throws BEFORE `last = {...}` lands, the PREVIOUS
    // `last` still points at those (now half-overwritten) buffers and the cheap redraw paths would ship a
    // chimera frame (new geometry × old coords/vp). The catch drops every cross-frame cache so the next paint
    // takes the FULL route, then rethrows (observability unchanged — a state guard, never a swallow).
    let _tail: { cam: any; coords: any; axisCoords: any; wide: boolean } | null = null;   // set at the END of the try ⇔ the frame posted + caches coherent (the post-try tail runs only then)
    try {
    let coords = getCoords();
    const committed = getSeries();
    // bail on a degenerate/unsized container (pre-layout, 0-size host) — like the SVG path's early bail.
    if (!coords || !(coords.cw > 1) || !(coords.chartH > 1) || !committed || !committed.bars || !(committed.length > 0)) { clearCanvas(); return; }
    // DP-3 T2.4 Phase B — the DATA axis: while a data morph is active, the frame draws the LERPED display series
    // (fromSeries→committed at blend) under the LERPED price band (fromBand→the committed band) so blend 0 is
    // byte-equal to the pre-switch frame and blend 1 to the steady commit — values, band and depths all glide on
    // the one clock (the style uniform rides below, unchanged). No data morph (or the alignment safety net fired)
    // ⇒ `series === committed` and the pristine coords — this path is byte-identical to the pre-Phase-B steady one.
    const dataMorph = (typeMorph && typeMorph.fromSeries) ? typeMorph : null;
    let series = committed;
    if (dataMorph) {
      const lr = lerpOhlcSeries(dataMorph.fromSeries, committed, dataMorph.blend, lerpScratch);
      if (lr) {
        series = lr.series; lerpScratch = lr.scratch;
        lerpScratchOwner = dataMorph; lerpScratchBlend = dataMorph.blend;   // the mid-morph re-switch snapshot provenance (values AND band at THIS rendered blend)
        if (dataMorph.fromBand) {
          const b = dataMorph.blend, fb = dataMorph.fromBand;   // two-product: exact endpoints (the lerp kernel's discipline)
          const pMin = fb.priceMin * (1 - b) + coords.priceMin * b;
          const pMax = fb.priceMax * (1 - b) + coords.priceMax * b;
          // the lerped values live INSIDE the lerped band by construction (pointwise lerp ⊆ endpoint-lerped band) — no mid-morph clip
          if ((pMin !== coords.priceMin || pMax !== coords.priceMax) && pMax > pMin) coords = { ...coords, priceMin: pMin, priceMax: pMax };
        }
      }
    }
    const desc = currentDescriptor();
    const mode = resolvedMode(desc);
    const paneRange = paneRangeFor(desc, registryOf);
    const n = series.length;
    // barColors reads the COMMITTED store, never the lerped view (D3: the flux colour channels compute from the RAW
    // colour source regardless — the argument only shapes tf/length/lock-remap — and the colour provider memoises on
    // STORE IDENTITY: the fresh per-tick lerp wrapper would re-run the flux dag every frame for the same colours).
    const arg: any = { coords, series, descriptor: desc, extrema: null, depthScale: config.depthScale, zSeries, scaleMode: getScaleMode(), seriesType: seriesTypeOf(), out: fullOut, fillOut, barColors: barColorsOf ? barColorsOf(committed) : null };   // flux `color bars:` GPU override (null ⇒ default up/down ⇒ byte-identical)
    if (config.normWindow === 'visible') {
      const wv = windowValues(desc, series, coords.viewStart, coords.viewEnd, zSeries);  // one pull, reused below
      arg.values = wv.ok ? wv.values : null;
      arg.extrema = wv.ok ? computeExtrema(wv.values, mode, paneRange) : null;
    } else if (dataMorph) {
      // anchored extrema during a DATA morph: resolve FRESH over the lerped series (a/b are dead in anchored mode —
      // the window is [0, n−1]). ensureAnchor would MISS on the per-tick wrapper identity AND clobber the cached
      // anchor with a transient; fresh keeps the Z-relief normalization continuous at BOTH handoffs (blend 0 ≈ the
      // outgoing store's anchor, blend 1 = the committed one) and leaves the anchor cache for the settle frame.
      arg.extrema = resolveExtrema({ descriptor: desc, series, mode, paneRange, normWindow: 'anchored', a: 0, b: n - 1, n, zSeries });
      if (config.lineDepthMode === 'source') { const wv = windowValues(desc, series, coords.viewStart, coords.viewEnd, zSeries); arg.values = wv.ok ? wv.values : null; }
    } else {
      arg.extrema = ensureAnchor(series, desc, mode, paneRange, n);
      // source-mode line relief needs the visible Z window too — pull it ONCE here and let BOTH buildFrameInstances
      // (candle depths) and the lineScale below reuse it (the one-pull doctrine; anchored extrema stay from the anchor).
      if (config.lineDepthMode === 'source') { const wv = windowValues(desc, series, coords.viewStart, coords.viewEnd, zSeries); arg.values = wv.ok ? wv.values : null; }
    }
    if (!colors) colors = readColors();
    // (the surface resize now travels WITH the frame — postFrame resizes the LOCAL surface, or the worker resizes its own)
    const cam = makeCamera({ cw: coords.cw, ch: coords.ch, padX: coords.padX, padR: coords.padR, padT: coords.padT, chartH: coords.chartH, betaDeg: betaShown, yawDeg: yawShown });
    // Phase 2 — REVEAL MORE CANDLES at the foreshortened edge: pack a range WIDENED to fill the plot band the
    // rotation vacated (extendedDrawRange), at the SAME slot/lodK (no re-bucketing). extCoords shifts padX so the
    // in-view bars keep their EXACT x (committed view byte-unchanged); dropping the committed `values` re-pulls the
    // candle Z over the wider window (depths aligned to drawStart, normalized by the COMMITTED `arg.extrema` → no
    // in-view depth pop). At β=yaw=0 / pure pitch with NO LOD the range == the view → axisCoords === coords → a
    // pure no-op. Under LOD the range snaps OUT to bucket edges even at β=0, so axisCoords may differ → we re-pull
    // + re-pack, but to a PIXEL-IDENTICAL result (same buckets/x; the only delta is depth, ×depthFactor(0)=0).
    let ext = extendedDrawRange(cam, coords, n);
    // STEP 3 overscan (pan reuse): ONLY when render() flagged a PAN-ESCAPE (_packWide) — widen the pack by a margin so
    // the subsequent pans WITHIN it reuse the cached buffer (the c1 scissor hides the off-view margin). β=yaw=0 + lodK==1
    // only. A NORMAL renderFull (no pan-escape) keeps the committed view → β=0 stays the pristine seamless-flat handoff
    // (the "flat = committed view, no extension" invariant + pixel-identity preserved; the inflation is post-pan only).
    const wide = _packWide && betaShown === 0 && yawShown === 0 && (coords.lodK || 1) <= 1;
    _packWide = false;   // consume the one-shot flag (every renderFull resets to the committed-view default)
    if (wide) ext = overscanRange(coords, n, OVERSCAN_BARS, MAX_INSTANCES);
    let axisCoords = extCoords(coords, ext);
    let vpCoords = coords;   // Volume Profile is viewport-anchored: it keeps the COMMITTED bar window but must share the reveal's price band
    // BOUNDED VERTICAL AUTO-ZOOM: the reveal exposes bars at other price levels (an asset's history drifts) that
    // would clip off the committed band. revealBandFor expands the band toward them (capped per side; gated on
    // rotation + extension, exactly so β=yaw=0 stays the committed band → pixel-identity) — the SAME band the
    // autoscale-Y-at-β>0 fast path rebuilds the vp.Y at (shared helper → they can't drift apart).
    const axisBand = revealBandFor(coords, ext, series);
    if (axisBand.priceMin !== coords.priceMin || axisBand.priceMax !== coords.priceMax) {
      axisCoords = { ...axisCoords, priceMin: axisBand.priceMin, priceMax: axisBand.priceMax };
      vpCoords = { ...coords, priceMin: axisBand.priceMin, priceMax: axisBand.priceMax };
    }
    let packArg = arg;
    if (axisCoords !== coords) { const { values, ...rest } = arg; packArg = { ...rest, coords: axisCoords }; }
    const { pack, viewport } = buildFrameInstances(packArg);   // pack = the KIND-TAGGED §5 PrimitivePack; viewport = the data-space affine (null = pixel fallback)
    // L3a — the COMPARE lanes + the WIDENED main viewport (option A). null ⇒ mainViewport ≡ viewport (L2
    // byte-identical: the stub keeps gpu-oracle 82/82). vpCoords = the reveal-expanded band the viewport was
    // built at (like-for-like union); ext = the drawn bar range the ratio packs cover (they share the main's X).
    const compareLane = viewport ? buildCompareLane(vpCoords, viewport, ext, false) : null;
    const mainViewport = compareLane ? compareLane.mainViewport : viewport;
    // Per-kind narrowing (P4.2) — each stream fn is runtime-verified and THROWS on a mis-kinded pack
    // (producer bug, never a render fallback). The narrowed fields feed the SAME `last` cache; the
    // kind rides `last.kind` so redrawCamera/renderLive dispatch without re-touching the pack.
    let data: Float32Array, count: number, step: number, mainDraw: any;
    let lastFill: { data: Float32Array; count: number; auxKind?: number; split?: number } | undefined;
    let lastMarkers: { data: Float32Array; count: number; sized?: boolean } | undefined;   // DP-3 T2.1: the line-with-markers dot stream (mutually exclusive with lastFill per type); sized = the bubble 5-float stream
    let lastM3d: LastFrame['m3d'];                 // DP-5 P9: the relief-dot spec (scatter-3D dots / line-3D joins) — redrawCamera re-posts it (upload 'skip')
    let lastZLineDepth: number | undefined;        // DP-5 line-3D: the slab-depth override, cached for the redraw rebuild
    let lastHeat: Record<string, unknown> | undefined, lastSurface: Record<string, unknown> | undefined;   // DP-5 P5/P9: the BUILT lattice specs — a redraw re-posts them (version-gated uploads = free re-bind); without this stash a cached redraw dropped the lattice draw (P9 finding)
    let lastUp: { data: Float32Array; count: number } | undefined, lastDown: { data: Float32Array; count: number } | undefined;   // DP-3 T2.2: the columns UP/DOWN quad streams
    let lastBoxChrome: { whiskers: Float32Array<ArrayBuffer>; whiskerCount: number; medians: Float32Array<ArrayBuffer>; medianCount: number } | undefined, lastBodyAlpha: number | undefined;   // D15: the box chrome/body-alpha SURVIVE the redrawCamera reassembly (the intro's resting frame comes from there)
    let lastPfQuad = false;   // T4 pass-4: this 'quad' pack is the PF DEGRADE silhouette (band-dependent threshold — gate 2b re-packs band moves; the real columns type stays fast-path)
    let lastColK = 1;   // DP-3 T2.2: the baked LOD bucket width (K bars) — redrawCamera re-derives halfW from it × the rebuilt vp's px-per-bar
    let kagiArc: XfadeFrame['tgtArc'];   // ITEM C: THIS tick's kagi pen-order arc lift — postXfade rides it as tgtArc (the incoming-kagi pen draw-on); undefined on every other kind
    if (pack.kind === 'prism') {
      ({ data, count, step } = candlePackStream(pack));
      const committedStyle = candleNodeStyleOf(pack.pipelineKey);   // the incoming type's draw style (0 candle byte-identical)
      // DP-3 T2.4 typeMorph — the STYLE axis: while a candle-node type-switch animates, draw the OUTGOING style
      // (typeMorph.fromStyle) with a per-draw morph blend to the incoming one — a uniform on the prism pack (which
      // is the LERPED pack during a data morph, so ohlc↔heikin composes: the bar reshapes WHILE its values slide).
      // The morph uniform is set ONLY when the styles differ — candle↔heikin (a data-only morph, both style 0) is
      // a PLAIN style-0 draw of the lerped pack, never a degenerate shader blend. blend→1 clears typeMorph ⇒ the
      // steady committed style; no morph ⇒ the plain committed style (byte-identical).
      mainDraw = { kind: 'prism', data: data as Float32Array<ArrayBuffer>, count, viewport: vpArr(mainViewport), bodyFrac: bodyFracFor(axisCoords), widthMode: viewport != null,
        // style/data morphs draw the OUTGOING style; a CROSSFADE tick (fromMain) builds the TGT — it must
        // carry its COMMITTED style (review T3 pass-2 LOW: line→hollow drew plain candles for the transient).
        style: (typeMorph && !typeMorph.fromMain) ? typeMorph.fromStyle : committedStyle,
        morph: (typeMorph && typeMorph.fromStyle !== typeMorph.toStyle) ? { from: typeMorph.fromStyle, to: typeMorph.toStyle, blend: typeMorph.blend } : undefined };
    } else if (pack.kind === 'ribbon') {
      ({ data, count, step } = ribbonPackStream(pack));
      // width/colour v1: the mint token (colors.up — the chart's identity colour) at the shared overlay stroke width;
      // per-type styling params are a later knob (typeParams is empty in v1). The SECONDARY geometry is dispatched on
      // uniforms.auxKind (DP-3 T2.1): AUX_MARKERS = a dot-billboard stream (drawMainMarkers) via markerDotsOf;
      // otherwise a footprintStrip band fill (P4.3 AREA single-colour / HLC band / baseline two-colour) via areaFillOf
      // + ribbonFillSpec. Both readers return null on the bare LINE/step pack (no vertex slot) — the arm stays shared.
      const auxKind = (pack.uniforms.auxKind != null ? pack.uniforms.auxKind : AUX_FILL);
      let fillSpec: ReturnType<typeof ribbonFillSpec> | undefined;
      let markersSpec: { data: Float32Array<ArrayBuffer>; count: number; color: number[]; radiusPx: number; sized?: boolean } | undefined;
      let heatSpec: Record<string, unknown> | undefined;
      let surfaceSpec: Record<string, unknown> | undefined;
      let m3dSpec: { data: Float32Array<ArrayBuffer>; count: number; color: number[]; radiusPx: number; zSpanPx: number; flatDraw: boolean; colorByZ?: boolean; lut?: Uint8Array<ArrayBuffer>; lutId?: number } | undefined;   // DP-5 P9 relief dots (+§3.4 color-by-z)
      let zLineDepth: number | undefined;                    // DP-5 line-3D: the slab-depth override (the surface's z axis)
      if (auxKind === AUX_MARKERS) {
        const md = markerDotsOf(pack);
        if (md) { lastMarkers = { data: md.data, count: md.count }; markersSpec = { data: md.data as Float32Array<ArrayBuffer>, count: md.count, color: colors.up, radiusPx: DEFAULT_DOT_RADIUS }; fillOut = md.data; }
      } else if (auxKind === AUX_MARKERS_SIZED) {
        // DP-5 bubble — the per-vertex-radius stream rides the SAME markers slot, flagged `sized`
        // (draw-frame routes it to drawMainMarkersSized / the dotsSized pipeline).
        const bd = bubbleDotsOf(pack);
        if (bd) { lastMarkers = { data: bd.data, count: bd.count, sized: true }; markersSpec = { data: bd.data as Float32Array<ArrayBuffer>, count: bd.count, color: colors.up, radiusPx: 0, sized: true }; fillOut = bd.data; }
      } else if (auxKind === AUX_MARKERS_3D || auxKind === AUX_LINE_3D) {
        // DP-5 P9 relief dots — scatter-3D's series dots (flatDraw: the flat frame draws the SAME
        // stream z-collapsed = the flat scatter degrade) or line-3D's round joins (tilt-only; the
        // stroke itself rides the plain ribbon path below with per-point ds already in the stream).
        // Both map t onto the surface's z axis: zSpanPx = depthScale · chartH (one relief axis).
        const d3 = dots3dOf(pack);
        const zSpan = config.depthScale * axisCoords.chartH;
        if (d3 && d3.count > 0) {
          // §3.4 color-by-z: scatter-3D dots ramp height through the SEQUENTIAL LUT (default ON,
          // config.scatterColorByZ=false disables); line-3D joins ALWAYS keep the series colour
          const byZ = auxKind === AUX_MARKERS_3D && config.scatterColorByZ !== false;
          m3dSpec = {
            data: d3.data as Float32Array<ArrayBuffer>, count: d3.count, color: colors.up,
            radiusPx: auxKind === AUX_MARKERS_3D ? DEFAULT_DOT_RADIUS : DEFAULT_LINE_W / 2,   // series dot vs join-at-stroke-width
            zSpanPx: zSpan, flatDraw: auxKind === AUX_MARKERS_3D,
            colorByZ: byZ || undefined, lut: byZ ? (heatLutFor('sequential') as Uint8Array<ArrayBuffer>) : undefined, lutId: byZ ? 0 : undefined,
          };
          fillOut = d3.data;
        }
        if (auxKind === AUX_LINE_3D) zLineDepth = zSpan;     // the stroke's ds = t spans the SAME axis
        lastM3d = m3dSpec ? { data: m3dSpec.data, count: m3dSpec.count, radiusPx: m3dSpec.radiusPx, zSpanPx: m3dSpec.zSpanPx, flatDraw: m3dSpec.flatDraw, colorByZ: m3dSpec.colorByZ, lut: m3dSpec.lut, lutId: m3dSpec.lutId } : undefined;
        lastZLineDepth = zLineDepth;
      } else if (auxKind === AUX_HEAT) {
        // DP-5 heatmap (P5) — the pack carries the f32 lattice + its scalar contract; HERE we
        // resolve the display style (theme LUT; typeParams.smooth/colormap) and the pack-space
        // quad, into one drawHeatmap spec. Data-space packs only: the pixel fallback (origins
        // null — degenerate band) draws nothing, like the area fill's own degenerate path.
        const hg = heatGridOf(pack);
        const hpo = pack.uniforms.packOrigin, hvo = pack.uniforms.vOrigin;
        if (hg && hpo != null && hvo != null) {
          const tp = (getTypeParams ? getTypeParams() : null) as Record<string, unknown> | null;
          const hMode = getScaleMode();
          const diverging = !!(tp && tp.colormap === 'diverging');
          // Review F12 — DISPLAY-side log clamp: the band's ±pitch/2 half-level extension can
          // cross 0 even when every LEVEL is positive; priceToValue(≤0, 'log') is −∞/NaN and the
          // quad (the lattice's drawn extent) would degenerate. Clamp the QUAD's log input to
          // half the first level (a bounded ln2 margin below row 0) — the DATA is untouched
          // (yLoPrice stays raw: the fragment's row solve works in true price space).
          const pitch = hg.invPitch !== 0 ? 1 / hg.invPitch : 1;
          const lvl0 = hg.yLoPrice + pitch / 2;
          const logSafe = (p: number) => (hMode === 'log' && !(p > 0) ? (lvl0 > 0 ? lvl0 / 2 : 1e-9) : p);
          heatSpec = {
            values: hg.values, W: hg.W, H: hg.H, version: hg.version,
            gridId: hg.gridId, appended: hg.appended, writes: hg.writes, headCol: hg.headCol,   // D16 stream identity (undefined = the static WeakMap path)
            lut: heatLutFor(diverging ? 'diverging' : 'sequential'),
            lutId: diverging ? 1 : 0,   // the STABLE LUT texture key (review F9 — identity churns across the worker clone)
            quad: [-0.5 - hpo, priceToValue(logSafe(hg.yLoPrice), hMode) - hvo, (hg.W - 0.5) - hpo, priceToValue(hg.yHiPrice, hMode) - hvo],
            colOff: hpo + 0.5,
            mode: hMode === 'log' ? 1 : 0,
            yLoPrice: hg.yLoPrice, invPitch: hg.invPitch, vOrigin: hvo,
            smooth: !!(tp && tp.smooth),
            lo: hg.lo, hi: hg.hi, alpha: 1,
          };
          // Review F12 — a 1-column/1-row lattice has NO mesh cell ((W−1)(H−1) = 0: drawSurface's
          // W<2||H<2 guard would draw nothing under tilt while flat renders the heat quad). Skip
          // the surface bake ⇒ draw-frame's `else if (m.heat)` serves EVERY frame shape with the
          // heat degrade — one condition here, zero per-frame routing cost, and the xfade/faded
          // paths inherit it for free. The renderer guard stays as the belt.
          if (pack.pipelineKey === SURFACE_PIPELINE_KEY && hg.W >= 2 && hg.H >= 2) {
            // P9 — the SAME lattice as a relief mesh under tilt (draw-frame picks: flat frames
            // draw heatSpec, tilted frames this). The mesh plane spans NODE CENTERS (the quad
            // above spans cell EDGES — a mesh vertex is a node, not a boundary; node prices are
            // the LEVELS themselves, > 0 whenever the data is log-plottable, so no clamp here).
            surfaceSpec = {
              ...heatSpec,
              quad: [0 - hpo, priceToValue(logSafe(hg.yLoPrice + pitch / 2), hMode) - hvo, (hg.W - 1) - hpo, priceToValue(hg.yHiPrice - pitch / 2, hMode) - hvo],
              zSpanPx: config.depthScale * axisCoords.chartH,
            };
          }
          lastHeat = heatSpec; lastSurface = surfaceSpec;    // stash the BUILT specs — a cached redraw re-posts them (P9 finding: they were dropped)
        }
      } else {
        const areaFill = areaFillOf(pack);
        // L3b seal-2: SUPPRESS the AREA fill while the compare lane is active. The fill baseline is baked at
        // PACK time to the NATURAL band-lo, but the main draws at the WIDENED band (buildCompareLane) — so the
        // fill would stop mid-plot (widened band-lo < natural band-lo). A COMPARE view is a set of normalized
        // %-lines; rendering the main as a clean STROKE (no shaded region under one of N series) is both the
        // fix AND the better comparison UX. `!compareLane` = the lane actually DRAWS (≥1 visible compare +
        // percent) — the exact condition under which the widen (and thus the bug) fires; else byte-identical.
        if (areaFill && !compareLane) { lastFill = { data: areaFill.data, count: areaFill.count, auxKind, split: pack.uniforms.fillSplit }; fillSpec = ribbonFillSpec(lastFill, colors, config.areaGradient); fillOut = areaFill.data; }
      }
      // §7.1 — fillOut keeps the (possibly grown) fill/marker scratch for the next full frame (fullOut's twin); a bare
      // LINE/step pack keeps the current scratch warm for a later switch to a fill/marker type.
      mainDraw = { kind: 'ribbon', data: data as Float32Array<ArrayBuffer>, count, viewport: vpArr(mainViewport), halfW: DEFAULT_LINE_W / 2, color: colors.up, lineAlpha: 1, fill: fillSpec, markers: markersSpec, heat: heatSpec, surface: surfaceSpec, markers3d: m3dSpec, lineDepth: zLineDepth };
      // V2-1 — the STEADY dashed/dotted style: the dash descriptor rides the main + the euclidean px arc
      // stream (computed HERE at the pack's viewport scale — a pan reuses it as-is (sx/sy unchanged), a
      // zoom-X/autoscale re-enters renderFull via the redrawCamera scale guard, a live tick full-renders).
      const dash = dashOf(getTypeParams ? getTypeParams() : null);
      if (dash) {
        const arc = ribbonArcAttributes(mainDraw.data, count, mainDraw.viewport);
        mainDraw.dash = dash;
        mainDraw.arc = { data: arc.attr, total: arc.total };
      }
    } else if (pack.kind === 'quad') {
      // DP-3 T2.2 columns/histogram — TWO raw columnInstances streams (UP value≥baseline / DOWN below), each drawn by
      // drawMainColumn (the P2 column kernel, ONE per-draw colour) so the directions two-colour without a per-instance
      // shader. `data`/`count` mirror the UP stream nominally (the quad dispatch below reads last.up/last.down); halfW =
      // the candle body px width (bodyFrac · px-per-bar / 2); depth = the β>0 extrude. columns full-render each tick.
      const { up, down } = columnStreamsOf(pack);
      const isBox = pack.pipelineKey === BOX_PIPELINE_KEY;   // D15: bodies-only UP + a chrome lines pack (the vertex slot carries segments, never DOWN columns)
      data = up.data; count = up.count; step = 1;
      lastUp = { data: up.data, count: up.count }; lastDown = isBox ? { data: new Float32Array(0), count: 0 } : { data: down.data, count: down.count };
      lastPfQuad = pack.pipelineKey === 'quad:pf';   // the PF degrade silhouette (threshold-bearing) vs the plain columns type
      const pxPerBar = viewport != null ? viewport.sxX : axisCoords.slot;
      lastColK = axisCoords.lodK > 1 ? Math.floor(axisCoords.lodK) : 1;   // the bucket width (K bars) matching columnInstanceStreams' K-bucket decimation
      const halfW = Math.max(0.5, bodyFracFor(axisCoords) * lastColK * pxPerBar / 2);   // K-bar bucket width; min 0.5px half-width (bar ≥ 1px, never sub-pixel)
      mainDraw = { kind: 'quad', up: { data: up.data as Float32Array<ArrayBuffer>, count: up.count }, down: lastDown as { data: Float32Array<ArrayBuffer>; count: number }, viewport: vpArr(mainViewport), halfW, upColor: colors.up, downColor: colors.down, depth: config.lineDepth };
      lastBoxChrome = undefined; lastBodyAlpha = undefined;
      if (isBox) {
        // D15 chrome — PREBUILT here (identity-stable across camera redraws → vPack re-binds, never
        // re-pushes) with the one-hue tonal hierarchy off the up token: body 0.45 (capAlpha), whiskers
        // 0.9, median 1.0 full — zero new tokens, no up/down semantic clash on a distribution.
        mainDraw.bodyAlpha = lastBodyAlpha = 0.45;
        const segs = segmentsOf(pack);
        if (segs && segs.whiskerCount + segs.medianCount > 0) {
          mainDraw.boxChrome = lastBoxChrome = { whiskers: segs.whiskers as Float32Array<ArrayBuffer>, whiskerCount: segs.whiskerCount, medians: segs.medians as Float32Array<ArrayBuffer>, medianCount: segs.medianCount };
        }
      }
    } else if (pack.kind === 'pfglyph') {
      // DP-3 T4-P3 — P&F X/O marks: TWO per-cell instance streams (pfGlyphCellsOf — the columnStreamsOf
      // twin with the 'pfglyph' kind guard), drawn by drawPfGlyphs ×2 (X mode / O mode). halfW = the
      // candle body px width (the quad silhouette's exact width, so the glyph↔degrade threshold never pops
      // horizontally); columns never LOD (lodK pinned 1). FLAT marks — no depth field.
      const { x, o } = pfGlyphCellsOf(pack);
      data = x.data; count = x.count; step = 1;
      lastUp = { data: x.data, count: x.count }; lastDown = { data: o.data, count: o.count };
      const pxPerBar = viewport != null ? viewport.sxX : axisCoords.slot;
      lastColK = 1;
      const halfW = Math.max(0.5, bodyFracFor(axisCoords) * pxPerBar / 2);
      mainDraw = { kind: 'pfglyph', x: { data: x.data as Float32Array<ArrayBuffer>, count: x.count }, o: { data: o.data as Float32Array<ArrayBuffer>, count: o.count }, viewport: vpArr(mainViewport), halfW, strokePx: 0, upColor: colors.up, downColor: colors.down };
    } else if (pack.kind === 'kagi') {
      // DP-3 Kagi — TWO slab segment streams (kagiStreamsOf — the columnStreamsOf twin, 'kagi'-guarded), drawn
      // by drawMainRibbon ×2 (thin/yin + thick/yang) at distinct half-widths. thin ≈ a 1px stroke; thick ≈ the
      // candle body width (the classic yin/yang weight ratio). FLAT (ds=0); columns never LOD (lodK pinned 1).
      const { thin, thick, arc } = kagiStreamsOf(pack);
      if (arc) kagiArc = { thin: arc.thin as Float32Array<ArrayBuffer>, thick: arc.thick as Float32Array<ArrayBuffer>, totalX: arc.totalX, totalY: arc.totalY };   // ITEM C: the pen draw-on's arc streams (this tick's pack)
      data = thin.data; count = thin.count; step = 1;
      lastUp = { data: thin.data, count: thin.count }; lastDown = { data: thick.data, count: thick.count };
      const pxPerBar = viewport != null ? viewport.sxX : axisCoords.slot;
      lastColK = 1;
      const thickHalfW = Math.max(0.5, bodyFracFor(axisCoords) * pxPerBar / 2);   // the yang weight = the candle body width
      const thinHalfW = Math.max(0.5, DEFAULT_LINE_W / 2);                        // the yin weight = a 1px stroke
      mainDraw = { kind: 'kagi', thin: { data: thin.data as Float32Array<ArrayBuffer>, count: thin.count }, thick: { data: thick.data as Float32Array<ArrayBuffer>, count: thick.count }, viewport: vpArr(mainViewport), thinHalfW, thickHalfW, thinColor: colors.down, thickColor: colors.up, lineDepth: config.lineDepth };   // yin (thin) = the down colour, yang (thick) = the up colour — the TradingView Kagi convention
    } else {
      throw new Error(`unsupported main pack kind '${pack.kind}'`);   // polygon/grid have no shipped producer
    }
    fullOut = data;   // keep the (possibly grown) scratch for the next full frame — no per-frame realloc
    // data-driven line relief (source mode): per-bar normalized depth from the SAME candle Z-source (uniform).
    // buildDepths(values, extrema, 1) = the signed norm per bar, aligned to [viewStart..viewEnd]. null = constant.
    let lineScale = null;
    if (config.lineDepthMode === 'source' && arg.extrema) {
      // Phase 2.1: pull the line-relief Z over the SAME widened window the overlays cover (axisCoords), aligned to
      // drawStart, normalized by the COMMITTED extrema → in-view relief unchanged, the revealed edge bars get relief.
      // Not extended (axisCoords === coords) → reuse arg.values (the one-pull, byte-identical to the committed path).
      const wv = (axisCoords === coords && 'values' in arg) ? { values: arg.values, ok: arg.values != null }
        : windowValues(desc, series, axisCoords.viewStart, axisCoords.viewEnd, zSeries);
      if (wv.ok) lineScale = buildDepths(/** @type {ArrayLike<number>} */ (wv.values), arg.extrema, 1);
    }
    const ovItems = collectOverlayItems(axisCoords, lineScale, undefined, vpCoords, viewport);   // viewport ⇒ FACILE overlays (footprint/tube/dots/tri) built DATA-space (the candle pack's per-pane affine); Phase 2.1: per-bar overlays (EMA/bands/pivots/…) extend onto the revealed edge bars; VP stays on the COMMITTED bar window (vpCoords) but shares the reveal's price band
    // DP-5 §0 annotations (constant-line / freeform-line): PUBLIC data-anchored lines baked to
    // px segs per full frame and appended to the SAME dashed-level lane the VP lines ride
    // (screen-anchored like them; a pan/zoom re-enters renderFull the same way).
    if (annotationLinesIn.length) {
      const annot = annotationLineItems(annotationLinesIn, axisCoords, getScaleMode(), series);
      ovItems.families.dashLevels.push(...buildDashLevelGroups(annot.items, annot.colorOf, annot.dashOf));
    }
    // D15 marker overlay (outlier composition, charter #4) — PUBLIC data-anchored dots appended
    // to the SAME dots family the SAR billboards ride: data-space through the §4D fold origins
    // (x = bar − packOrigin, y = value − vOrigin — the imageMarks arithmetic verbatim) when the
    // pack viewport exists, px-baked on the legacy fallback. Fixed-px billboards
    // (DEFAULT_DOT_RADIUS), class-themed colour (.catalog-marker — colour BY CLASS, the dots
    // convention). A log-invalid y (≤0) drops that marker alone (no box-style all-or-nothing —
    // markers are independent points).
    if (overlayMarkersIn.length) {
      const mode = getScaleMode();
      const pts: Array<{ x: number; y: number }> = [];
      if (viewport) {
        for (const m of overlayMarkersIn) {
          const y = priceToValue(m.y, mode) - viewport.vOrigin;
          if (Number.isFinite(y)) pts.push({ x: m.bar - viewport.packOrigin, y });
        }
      } else {
        const py = makePriceToY(axisCoords.priceMin, axisCoords.priceMax, axisCoords.padT, axisCoords.chartH, mode);
        for (const m of overlayMarkersIn) {
          const y = py(m.y);
          if (Number.isFinite(y)) pts.push({ x: axisCoords.padX + (m.bar - axisCoords.viewStart + 0.5) * axisCoords.slot, y });
        }
      }
      if (pts.length) ovItems.families.dots.push({ center: dotVertices(pts), color: resolveOverlayColor({ cls: 'catalog-marker' }) });
    }
    applyOverlayHide(ovItems.hideKeys);
    maybeTestBox(ovItems.families.boxes, coords);             // P2 box flat-proof injection (test-only, no-op in prod — the box twin of maybeTestColumn); pre-pack so redrawCamera's lastOverlays reuse carries it
    lastOverlaysRaw = ovItems.families;                       // kept for the asset-switch morph (the source frame)
    lastOverlays = packFamilies(ovItems.families);            // on-chart overlays: glass tubes + line slabs + boxes, in 3D
    const paneDraws = collectPaneDraws(axisCoords, coords);   // étape 5 S3b-2/S5/S6: WebGPU sub-panes at ANY β; GEOM over the extended/overscan axisCoords (the data-space slab buffers cover the candle's pack range → a later pan reuses them) scissored to the COMMITTED plot (coords); at β>0 they ride the camera unscissored (S6). BEFORE beginFrame (fallible probes/pulls — design §1c: no open pass on throw).
    lastPaneDraws = { draws: paneDraws.draws, hideKeys: paneDraws.hideKeys, slot: coords.slot, paneCount: paneDraws.paneCount };   // S5 caching: the fast path (reusePaneDraws) reuses these packs across a pan/zoom-abort/autoscale, rebuilding only each pane's vp
    applyPaneHide(paneDraws.hideKeys, !(betaShown === 0 && yawShown === 0) && paneDraws.paneCount > 0);            // hide the 2D pane series we draw in WebGPU (β=0 flat AND β>0 tilted, S6) + the pane CHROME under tilt (ph.4 — the 3D pane axis is the voice there)
    // Open the render pass ONLY now — every fallible build above (overlay DOM colour probes in collectOverlayItems,
    // packFamilies, the lineScale pull) is done, so a throw can NEVER strand an open pass into the next frame
    // (design §1c: one pass per frame). The candle draw goes first so its opaque depth occludes the overlays.
    _paneStats.lastDraws = paneDraws.draws.length;   // (was set inside drawPaneSlabs) — main-thread observability set in the PRODUCER so it survives the A3 worker move
    // DP-3 T3-B — the CROSSFADE tick: post a TRANSIENT dual-alpha pass (the 'morph' discipline: no residency-
    // cache touch, `last` NOT advanced — the settle renderFull re-seeds everything). The tgt is THIS tick's
    // fresh build (follows live/camera); the src snapshot draws under its own captured affine.
    if (typeMorph && typeMorph.fromMain) {
      postXfade({
        camParams: camParamsOf(coords),
        clip: plotClipX(coords),
        ...spatialLane(),          // P5: parked panes ride the crossfade (never blink)
        src: typeMorph.fromMain, tgt: mainDraw, t: typeMorph.blend,
        drawColors: drawColors(),
        overlays: lastOverlays, ovVp: vpArr(viewport),
        lineDepth: config.lineDepth,
        panes: { flat: betaShown === 0 && yawShown === 0, clip: plotClipX(coords), lineDepth: config.lineDepth, draws: paneDraws.draws },
        tgtArc: kagiArc,   // ITEM C: present iff the tgt is kagi — the pen draw-on replaces the fade for the incoming line
      }, { cw: coords.cw, ch: coords.ch, dpr: dpr() });
      lastMainDraw = mainDraw;                       // the tgt is the live committed main — keep the stash fresh for a re-switch
      _packStats.full++;
      _tail = { cam, coords, axisCoords, wide };
    } else {
    const lastPriceLine = bakeLastPriceLine(viewport, coords, ext);   // W3-3: fresh per full frame (close/scale/origins/pack range all current)
    const imageMarkSpecs = bakeImageMarks(viewport);   // DP-5 P5 pictures — pack-space quads on the main affine
    const bandQuads = annotationBandsIn.length ? annotationBandQuads(annotationBandsIn, axisCoords, getScaleMode(), series) : null;   // ② axis-bands — px-baked at THIS frame's coords
    postFrame({
      camParams: camParamsOf(coords),
      clip: plotClipX(coords),   // β=0: clip to the committed plot's x-range (overscan margin candles stay hidden); β>0: null
      main: mainDraw,   // the kind-tagged main pack (per-kind narrowed above). viewport maps the data-space instances → px (identity when null); prism widthMode 1 ⇒ the shader recomputes the body width from sxX (a_halfW = bar span)
      drawColors: drawColors(),
      overlays: lastOverlays, ovVp: vpArr(mainViewport),   // ovVp = the DATA-space overlay affine (footprint/tube/dots/tri/slab/bandEdge) — on the WIDENED main band when compares are active so the overlays ride the same % axis; P2-box `boxes` + VP-ref `lines` stay PIXEL (no vp) — the screen-anchored carve-out
      lineDepth: config.lineDepth,
      panes: { flat: betaShown === 0 && yawShown === 0, clip: plotClipX(coords), lineDepth: config.lineDepth, draws: maybeTestColumn(paneDraws.draws, coords) },   // étape 5 S3b-2/S4: WebGPU sub-panes (scissored per pane; drawn last); maybeTestColumn = M0b flat-proof (test-only, no-op in prod)
      lastPrice: lastPriceLine,   // W3-3: the last-price dashed line (data-space, the main affine)
      imageMarks: imageMarkSpecs,   // DP-5 P5 pictures (null ⇒ zero draws + prune-to-empty, byte-identical)
      compares: compareLane ? compareLane.draws : [],   // L3a: the compare lanes (seeds the worker's resident 'cmp:'+key packs); [] ⇒ no compares (byte-identical)
      ...spatialLane(),           // P5: the lifted panes (absent key when none — byte-identical)
      ...(chromeTextIn && betaShown === 0 && yawShown === 0 ? { text: chromeTextIn } : {}),   // S-B.3b: the GPU axis labels — FLAT only (under tilt the projected 3D SVG voice speaks; absent key ⇒ byte-identical)
      ...(bandQuads && bandQuads.count > 0 ? { annotationBands: bandQuads } : {}),   // ② axis-bands (absent key ⇒ byte-identical)
    }, { cw: coords.cw, ch: coords.ch, dpr: dpr() });   // SEED the worker's residency cache (heavy) — or, local, resize + draw on the main thread
    last = { coords, data, count, step, kind: pack.kind as 'prism' | 'ribbon' | 'quad' | 'pfglyph' | 'kagi', pfQuad: lastPfQuad, fill: lastFill, markers: lastMarkers, m3d: lastM3d, zLineDepth: lastZLineDepth, heat: lastHeat, surface: lastSurface, up: lastUp, down: lastDown, colK: lastColK, boxChrome: lastBoxChrome, bodyAlpha: lastBodyAlpha, dash: mainDraw.kind === 'ribbon' ? mainDraw.dash : undefined, arc: mainDraw.kind === 'ribbon' ? mainDraw.arc : undefined, typeStamp: typeStampOf(), ext, band: { priceMin: axisCoords.priceMin, priceMax: axisCoords.priceMax }, widenedBand: compareLane ? compareLane.widenedBand : undefined, viewport, bodyFrac: bodyFracFor(axisCoords), style: candleNodeStyleOf(pack.pipelineKey), buildSpan: axisCoords.priceMax - axisCoords.priceMin, packRange: { renderStart: ext.drawStart, renderEnd: ext.drawEnd }, lastPrice: lastPriceLine, imageMarks: imageMarkSpecs };   // band = price band packed at; typeStamp = the type-coherence stamp (pass-B f1/pass-C s1); viewport = the affine reused by redrawCamera/renderLive/morph; buildSpan = autoscale-Y drift ref; packRange = the BAR range the buffer covers (wide after a pan-escape) for samePackX
    lastMainDraw = mainDraw;   // T3-B: the crossfade SRC stash (copyMainDraw right-sizes at snapshot — this holds scratch refs)
    mainUpload = 'skip'; fillUpload = 'skip';   // DP4-1: the committed full pack SUPERSEDES any pending live partial — a directive can now outlive its tick's rAF (scheduleRedraw), and one posed against the PREVIOUS pack must never slice/set ranges of THIS one (era-tight: posed ⇒ consumed or superseded within one pack era). Clear at commit only: a pre-commit throw keeps the previous pack AND its still-valid directive.
    _packStats.full++;   // step-3 perf observability: a FULL re-pack happened (debugPackStats)
    _tail = { cam, coords, axisCoords, wide };
    }
    } catch (e) {
      last = null; lastOverlays = null; lastOverlaysRaw = null; lastPaneDraws = null;   // the scratches may be half-overwritten — no cheap path may consume them; every fast-path gate (`!last` / `!lastOverlays` / reusePaneDraws null) already routes back HERE for a clean full frame
      throw e;
    }
    // OUTSIDE the try (revue H1 F1): from `last = {...}` on, every cache coherently describes the frame ALREADY
    // POSTED — a tail throw here (relabelTimeAxis' DOM walk is the only fallible statement) must NOT destroy
    // provably-good caches: nulling them would escalate every subsequent frame to a full re-pack AND open a new
    // exception escape through beginMorph's `!last` heal (a stranded setAsset). Tail throws keep the pre-guard
    // behavior: caches coherent, the exception propagates, the axis relabel is the only casualty. `_tail` is
    // null exactly on the early-return bails (which `return` out before it) — never here on success.
    if (_tail) {
      relabelTimeAxis(_tail.cam, _tail.wide ? _tail.coords : _tail.axisCoords, true);   // dates track the candles (+ the revealed edge bars at β>0); when WIDE (overscan), label the COMMITTED view only — not the off-plot margin bars (force: also repairs any 2D flat-axis clobber)
      relabelPriceAxis(_tail.cam, { ..._tail.coords, priceMin: _tail.axisCoords.priceMin, priceMax: _tail.axisCoords.priceMax }, true);   // prices track their rows: COMMITTED geometry (the camera's pivot) + the band the frame DREW at (reveal-expanded)
      onFirstPaint();   // first painted 3D frame → hide the 2D candles (LOCAL: now, the draw was synchronous; WORKER: deferred to its 'ready' message — see onWorkerMessage)
    }
  }

  // The widened pack/axis coords for the extended draw range (Phase 2): same geometry but viewStart/viewEnd cover
  // [drawStart..drawEnd], with padX SHIFTED back by the left extension so every bar (in-view AND extra) keeps the
  // exact x it had at the committed view — bar i → padX' + (i−drawStart+0.5)·slot = padX + (i−viewStart+0.5)·slot.
  // Returns the SAME coords object (identity) when there is no extension, so callers can `=== coords`-test it.
  function extCoords(coords: any, ext: DrawRange) {
    if (ext.drawStart === coords.viewStart && ext.drawEnd === coords.viewEnd) return coords;
    return { ...coords, viewStart: ext.drawStart, viewEnd: ext.drawEnd,
      padX: coords.padX - (coords.viewStart - ext.drawStart) * coords.slot };
  }

  // The price BAND a pack draws at: the COMMITTED band, EXPANDED toward the foreshorten-revealed drifting-price bars
  // (revealPriceRange), bounded per side. Gated EXACTLY as renderFull packs: only when the draw range actually extended
  // (extCoords !== coords) AND under rotation (β/yaw>0). At β=yaw=0 (or no extension) → the committed band UNCHANGED —
  // the LOD bucket-snap extends the range at β=0 but the 2D chart CLIPS those edge bars, it doesn't band-expand, so
  // expanding would shift Y at flat and break the β=0 pixel-identity. SHARED by renderFull (the pack) AND redrawCamera
  // (the autoscale-Y-at-β>0 fast path) so the two can NEVER disagree on the band the cached candle/overlay buffers map at
  // (the buffers are band-INDEPENDENT — y = value − vOrigin — so an autoscale-Y at β>0 only rebuilds the vp.Y at this band).
  function revealBandFor(coords: any, ext: DrawRange, series: any): { priceMin: number; priceMax: number } {
    if (extCoords(coords, ext) === coords || !series || !series.bars || (betaShown === 0 && yawShown === 0)) {
      return { priceMin: coords.priceMin, priceMax: coords.priceMax };
    }
    return revealPriceRange(coords.priceMin, coords.priceMax, ext.drawStart, ext.drawEnd, series.bars.l, series.bars.h, getScaleMode(), REVEAL_PRICE_MARGIN);
  }

  // The 3D bottom TIME AXIS: re-emit the SVG .time-axis group with the date labels at their PROJECTED
  // screen-x (chrome-follow, the .ma-labels/.vp-tags pattern) so the dates track the candles under
  // rotation and de-overlap. At β=yaw=0 the projection is the identity → the labels sit at the SAME positions
  // as the flat 2D axis (a seamless swap). The 3D label x is left UN-snapped (the 2D axis device-snaps via
  // snapLine) so the dates glide smoothly under rotation instead of jittering between device pixels — at β=0
  // on retina that is a ≤0.25 CSS-px text-centre difference, sub-pixel and momentary. When 3D turns OFF,
  // createChart.set3DMode→scheduleRender re-emits the (snapped) flat axis.
  //
  // MEMO (perf): the emitted SVG is a PURE function of (orientation, coords, paneH, series) — so a live tick at
  // a STILL orientation (renderLive → redrawCamera, same view + same betaShown/yawShown) would rebuild a
  // byte-identical group every frame (calendar walk + per-tick projection + an innerHTML reparse/reflow). We
  // skip that when the key AND the target node both match the last emit. SAFETY: only the camera-only redraw
  // passes force=false; renderFull ALWAYS forces (force=true). Every 2D-side axis clobber (a flat re-emit on
  // pan/zoom/resize/indicator-toggle) is routed back through paint3D→render()→renderFull, which re-writes
  // unconditionally — so a memo skip can NEVER leave stale flat labels on screen. redrawCamera is reached only
  // via the live tick (applyLiveBar never touches .time-axis), the entry anim (orientation moves each frame →
  // key differs), or setRotation/setYaw (orientation changed → key differs); none can clobber under a stale key.
  function relabelTimeAxis(cam: any, coords: any, force?: boolean) {
    let svg = null; try { svg = el.querySelector && el.querySelector('.chart-svg'); } catch (_e) { /* */ }
    const g = svg && svg.querySelector('.time-axis');
    if (!g) { axisMemoG = null; return; }   // node gone (blank frame) → drop the memo so the next emit always writes
    const ds = /** @type {*} */ (svg).dataset;
    const paneH = +(ds && ds.paneH) || 0;   // same gutter math as the 2D axis (render.js stamps svg.dataset.paneH)
    const series = getSeries();
    // key = every scalar the output depends on. betaShown/yawShown ARE the camera (cam is their deterministic
    // function, built moments ago with the same values); coords folds the geometry + the extended view bounds;
    // seriesLen catches an appended/closed bar (the forming bar's timestamp is fixed during formation).
    const c = coords;
    // TEXT-UNIFY S-B.3b — the GPU voice claims the time labels at FLAT only (see
    // relabelPriceAxis; ticks/separators stay SVG at every voice).
    const gpuVoiceT = chromeTextIn !== null && betaShown === 0 && yawShown === 0;
    const key = betaShown + '|' + yawShown + '|' + c.viewStart + '|' + c.viewEnd + '|' + c.slot + '|' + c.padX
      + '|' + c.padR + '|' + c.padT + '|' + c.chartH + '|' + c.cw + '|' + c.ch + '|' + (c.lodK || 1)
      + '|' + paneH + '|' + (series ? series.length : 0) + '|' + (gpuVoiceT ? 'g' : 's');
    if (!force && g === axisMemoG && key === axisMemoKey) return;   // unchanged + same node → the group is already correct
    g.innerHTML = buildTimeAxis3D(cam, coords, series, paneH, !gpuVoiceT);
    axisMemoKey = key; axisMemoG = g;
  }

  // The 3D side PRICE AXIS: re-emit the SVG .grid group with the price labels at their PROJECTED
  // screen-y (the exact mirror of relabelTimeAxis — DESIGN-axes §3) so the labels track their price
  // rows under PITCH and de-overlap; under tilt the full-width gridlines become short gutter ticks
  // ("a full grid on a tilted plane reads as noise"). At β=yaw=0 the flat emit reproduces the full
  // gridlines at the 2D positions (labels un-snapped — the time axis' documented sub-pixel glide
  // trade-off). `coords` = the COMMITTED geometry (cx must match the camera's pivot — never the
  // wide/extCoords padX) with priceMin/priceMax OVERRIDDEN to the band the frame actually drew at
  // (the reveal-expanded axisBand), so labels sit exactly on their rows. The 2D flat-axis clobber
  // story is the time axis' (memo header above): every 2D re-emit routes back through renderFull,
  // which forces. Optional seam: no getAxisChrome (older embedders/tests) or side:'none'
  // (chromeless) → never touches the DOM (legacy behavior).
  function relabelPriceAxis(cam: any, coords: any, force?: boolean) {
    if (!getAxisChrome) return;
    let svg = null; try { svg = el.querySelector && el.querySelector('.chart-svg'); } catch (_e) { /* */ }
    const g = svg && svg.querySelector('.grid');
    if (!g) { priceAxisMemoG = null; return; }
    const chrome = getAxisChrome();
    if (!chrome || chrome.side === 'none') { priceAxisMemoG = null; return; }
    const mode = getScaleMode();
    // percent-mode anchor — the same resolution the 2D axis uses (render.ts): the compare lane's
    // shared anchor when active, else the rolling first-visible close.
    let anchor: number | null = null;
    if (mode === 'percent') {
      const cmp = getCompares && (getCompares() as { aMain?: number } | null);
      const series = getSeries();
      anchor = (cmp && cmp.aMain != null && cmp.aMain > 0) ? cmp.aMain
        : (series && series.bars && series.bars.c && coords.viewStart >= 0 && coords.viewStart < series.length ? series.bars.c[coords.viewStart] : null);
    }
    const flat = betaShown === 0 && yawShown === 0;
    const c = coords;
    // L3b under tilt (DP-5 burndown): percent+compare packs the SCENE at the UNION band
    // (buildCompareLane's widen) — the labels must cover and position against THAT band, or
    // the rows drift off the widened candles. Inactive combo ⇒ null ⇒ byte-identical natural path.
    let bandMin = c.priceMin, bandMax = c.priceMax;
    if (mode === 'percent' && anchor != null && anchor > 0 && getCompares) {
      const cmp = getCompares() as { list?: Array<{ aligned: ArrayLike<number>; anchorVal: number; visible: boolean }>; aMain?: number } | null;
      const widened = cmp && cmp.list ? compareWidenedBand({ lo: c.priceMin, hi: c.priceMax, aMain: anchor }, cmp.list, c.viewStart, c.viewEnd) : null;
      if (widened) { bandMin = widened.priceMin; bandMax = widened.priceMax; }
    }
    // The RAW [lo, hi] the WHICH generates over: derived from the CURRENT drawn band by inverting
    // the ±3% logBand margin — never the stamped dataset priceLo/priceHi (chartCoords doesn't carry
    // them, and the stamp goes STALE mid-drift: the Y-follow/autoscale-at-β>0 fast paths restamp
    // only priceMin/priceMax). Inverse arithmetic of PS.logBand ⇒ β=0 tick values match the 2D emit
    // (float re-derivation ≪ niceTicks' 0.999/1.001 slack); a reveal-expanded band widens lo/hi the
    // same way it widens the rows on screen.
    const lo = valueToPrice(bandMin, mode) / MARGIN_MAIN.lo;
    const hi = valueToPrice(bandMax, mode) / MARGIN_MAIN.hi;
    // ph.4 §8: the sub-pane axes ride the same emit under tilt — band+rect straight from
    // getPaneInfo() (the SAME records the WebGPU slabs draw from) with the host-resolved axis
    // payload (PaneRenderInfo.axis — mode3d stays registry-free). At flat: no pane emit (the
    // 2D chrome is the voice; the applyPaneHide chrome gate un-hides it there).
    let paneSpecs: PriceAxisPane3D[] = [];
    if (!flat && typeof getPaneInfo === 'function') {
      let pfs: any[] = [];
      try { pfs = (getPaneInfo() as any[]) || []; } catch (_e) { pfs = []; }
      for (const p of pfs) {
        if (p && p.axis && p.vMin != null && p.vMax != null && p.vMax > p.vMin && p.h > 8) {
          paneSpecs.push({ top: p.top, h: p.h, vMin: p.vMin, vMax: p.vMax, axis: p.axis });
        }
      }
    }
    // TEXT-UNIFY S-B.3b — the GPU voice claims the MAIN price labels at FLAT only (the
    // lane is screen-fixed RUN strata; under tilt this emitter keeps its projected text).
    const gpuVoice = chromeTextIn !== null && flat;
    const key = betaShown + '|' + yawShown + '|' + bandMin + '|' + bandMax
      + '|' + c.padX + '|' + c.padR + '|' + c.padT + '|' + c.chartH + '|' + c.cw + '|' + mode + '|' + chrome.side
      + '|' + (anchor == null ? '' : anchor) + '|' + (gpuVoice ? 'g' : 's')
      + '|' + paneSpecs.map((p) => p.top + ':' + p.h + ':' + p.vMin + ':' + p.vMax).join(',');
    if (!force && g === priceAxisMemoG && key === priceAxisMemoKey) return;
    g.innerHTML = buildPriceAxis3D(cam, { ...c, priceMin: bandMin, priceMax: bandMax, priceLo: lo, priceHi: hi }, { mode, flat, side: chrome.side, priceCtx: chrome.priceCtx, percentAnchor: anchor, panes: paneSpecs, emitText: !gpuVoice });
    priceAxisMemoKey = key; priceAxisMemoG = g;
  }

  // CAMERA-ONLY redraw — reuse the cached packed instances; only the matrix + depthFactor change (rotation
  // / entry tilt). The cache is valid ONLY while the geometry is unchanged; if the view/band/size moved
  // since the cached pack (a pan/zoom/resize/DPR change raced the rAF), fall through to a full re-pack.
  function redrawCamera() {
    if (!active || disposed || !sinkReady() || morph || typeMorph) return;   // a morph owns the canvas (asset reflow OR T2.4 type morph); a tilt/pan mid-morph is dropped here — the morph's own renderFull reads betaShown/yawShown fresh, so it follows the camera. Sink = local renderer OR worker handle
    const upload = mainUpload; mainUpload = 'skip';   // S5 caching: consume the main-stream upload directive
    const fUpload = fillUpload; fillUpload = 'skip';   // P4.3: the fill directive rides the same consume-then-reset discipline ('skip' reuse by default; a { first, len } partial after a live-tick mutation, at the cached kind's stride). A bail to renderFull below uploads fresh regardless, so consuming here (before the bails) is safe.
    if (!_inView) { _missedRender = true; return; }   // B cull: off-screen → skip (the upload directive is already consumed/discarded — the re-seed full-uploads); owe a re-seed on re-entry
    if (_missedRender) { renderFull(); return; }       // a render was culled since the last paint → re-seed with a fresh full frame, never a cache reuse (this side never advanced `last` while culled). renderFull clears the debt. (Backstop for the entry anim's direct redrawCamera + any path bypassing the render()/rAF gates.)
    if (last && typeStampOf() !== last.typeStamp) { renderFull(); return; }   // pass-B f1: never redraw the stale opposite-kind pack after a setType swap (covers direct redrawCamera callers too)
    const coords = getCoords();
    if (!coords || !(coords.cw > 1) || !(coords.chartH > 1) || !last || !samePackX(coords, last)) { renderFull(); return; }
    // Overlays were INVALIDATED (lastOverlays nulled by invalidate() on a data/instances change, or setConfig on a
    // tube-depth / line-depth-mode change) while the candle cache `last` survived. A reuse here would draw the candles
    // with NO overlays for one frame — until the renderFull those sites also scheduleFull()'d runs on the next rAF — if
    // a synchronous render() (createChart.renderNow → paint3D) races it on an autoscale-Y / pan / zoom. Re-pack NOW so
    // the overlays rebuild in the same frame. lastOverlays is null ONLY when invalidated: a rendered chart (even with
    // zero indicators) packs a non-null empty-families object, so this never misfires on a legitimate reuse.
    if (!lastOverlays) { renderFull(); return; }
    // STEP 3 — reuse the cached data-space buffers when the view/band moved but the pack STILL covers it (samePackX):
    //   • AUTOSCALE-Y (band moved): rebuild the vp's Y around the cached vOrigin — at β=0 around the committed band,
    //     at β>0 around the REVEAL-EXPANDED band (revealBandFor; the candle/overlay buffers are band-independent).
    //   • PAN within the overscan margin (view moved, ⊆ packRange): rebuild the vp's X translate (packOrigin fixed).
    //   • ZOOM-X at the SAME lodK (slot changed, view ⊆ packRange): rebuild the vp's X SCALE (sxX = slot) — the
    //     candle/overlay buffers are bar-indexed so they rescale for free; the shader recomputes the body width from sxX.
    // All = a uniform change, NO re-pack. Fall through to a full re-pack when:
    const bandChanged = coords.priceMin !== last.coords.priceMin || coords.priceMax !== last.coords.priceMax;
    const viewMoved = coords.viewStart !== last.coords.viewStart || coords.viewEnd !== last.coords.viewEnd;
    // (1) at β/yaw>0 a VIEW move is the REVEAL's job (it owns the foreshorten range expansion → a different bar set →
    //     re-pack). A pure BAND move (autoscale-Y) at β>0 is NOT a view change: the cached buffers cover the same bars,
    //     so it's absorbed below by rebuilding vp.Y at the reveal-expanded band (revealBandFor) — gate (4) re-packs if
    //     the tilt ALSO shifted the reveal range. (A TILT with no view/band move also reaches the redraw, neither flag.)
    if (viewMoved && (betaShown !== 0 || yawShown !== 0)) { renderFull(); return; }
    // (2) VPVR carve-out: P2-box `boxes` + VP-ref `lines` + §0 annotation `dashLevels` are SCREEN-anchored
    //     PIXEL geometry recomputed per view+band (NOT data-space) → a band OR view move leaves them stale →
    //     re-collect via a full re-pack when present. dashLevels joined at annotations p1 MAJOR: the VP ref
    //     lines only survived autoscale/pan by CO-OCCURRING with boxes — an annotation-only chart skipped the
    //     guard and its lines froze at the old pixel Y/X until the next unrelated full re-pack.
    if ((bandChanged || viewMoved) && lastOverlays && (lastOverlays.boxes.ranges.length > 0 || lastOverlays.dashLevels.length > 0)) { renderFull(); return; }
    // (2b) T4 pfglyph carve-out (review pass-3 MEDIUM + pass-4 LOW mirror): the glyph cell streams are
    //     BAND-CLIPPED at pack time (visible rows only, ±1 overscan — §5 stress #1), so unlike the
    //     band-independent quad/prism buffers they cannot be reused across a band change: rows revealed by
    //     the new band were never emitted (the marks would render truncated). AND the MIRROR: a pf-DEGRADE
    //     silhouette ('quad' with last.pfQuad — the flag keeps the real `columns` type's autoscale-Y fast
    //     path intact) must also re-pack, else a band-narrow that clears the px/row threshold would keep
    //     the silhouette instead of upgrading to X/O marks. Either direction: the glyph↔silhouette
    //     threshold re-evaluates ONLY in renderFull. Re-pack — cheap for the tiny Class-B store.
    if (bandChanged && (last.kind === 'pfglyph' || last.pfQuad || last.kind === 'kagi')) { renderFull(); return; }   // DP-3 Kagi: the slab segments are value-mapped (yF at the flip, connector Ys) → a band change must re-pack
    const cam = makeCamera({ cw: coords.cw, ch: coords.ch, padX: coords.padX, padR: coords.padR, padT: coords.padT, chartH: coords.chartH, betaDeg: betaShown, yawDeg: yawShown });
    const sd = getSeries();
    const ext = extendedDrawRange(cam, coords, sd ? sd.length : 0);   // β>0 reveal range; β=0 → the committed view (BUCKET-ALIGNED under LOD); also the date relabel below
    // (β=0) a STEADY committed view (NO pan this frame) must render from a pack that MATCHES what a fresh β=0 renderFull
    // WOULD pack (= `ext` — the committed view, bucket-aligned under LOD). A WIDER cached pack (a reveal pack left over
    // from β>0, or an overscan pack after panning stopped) re-packs → flat is always the pristine seamless handoff.
    // ⚠️ Compare to `ext`, NOT the raw viewStart/viewEnd: under LOD the pristine pack snaps to bucket edges (≠ the raw
    // view), so a raw-view compare would re-pack EVERY steady frame and defeat the autoscale-Y fast path on decimated charts.
    if (betaShown === 0 && yawShown === 0 && !viewMoved && (last.packRange.renderStart !== ext.drawStart || last.packRange.renderEnd !== ext.drawEnd)) { renderFull(); return; }
    // (4) β>0 reveal staleness: a tilt that crossed a bar boundary makes the cached drawn range stale → re-pack.
    //     β=0: samePackX already proved the view ⊆ the cached pack (the overscan covers the pan) → no staleness check.
    if ((betaShown !== 0 || yawShown !== 0) && (!last.ext || ext.drawStart !== last.ext.drawStart || ext.drawEnd !== last.ext.drawEnd)) { renderFull(); return; }
    // The band the vp.Y rebuilds at = what a renderFull WOULD pack at NOW: β=0 → the committed band (revealBandFor is a
    // no-op there → β=0 byte-identical); β>0 → the reveal-EXPANDED band (the autoscale-Y β>0 payoff, AND the fix that
    // makes a β>0 tilt/live redraw a TRUE no-op ≡ last.viewport — which was packed at the expanded band, not committed).
    const axisBand = revealBandFor(coords, ext, sd);
    // (2b) AREA carve-out (P4.3 review f1 + pass-2 refinement): the band-fill BASELINE (band-lo) is
    //     BAKED into the fill floats at pack time — anchored to the DRAWN band (revealBandFor), which
    //     moves WITHOUT `bandChanged` under pure pitch + LOD (the reveal expansion) and vice-versa on
    //     the un-tilt. Compare the band this redraw WOULD draw at against the band the pack was BAKED
    //     at (last.band): any mismatch re-packs (the floor would hang above / spill below the pane
    //     over the X-only clip, persisting at rest). Strictly subsumes the committed-band compare
    //     (at β=0 axisBand ≡ the committed band; last.band is always the baked band while a fill is
    //     cached — the fast-path last.band update is unreachable under this carve-out).
    if (last.fill && (axisBand.priceMin !== last.band.priceMin || axisBand.priceMax !== last.band.priceMax)) { renderFull(); return; }
    // (3) the band drifted past the cached vOrigin's f32 headroom (Y) → re-base on a fresh pack. Tests the EXPANDED band
    //     (the values the candles are bounded by + the band the vp is built from). (X never drifts: packOrigin is fixed +
    //     the overscan pack is budget-bounded, so xRel stays f32-exact.)
    if (bandChanged && (!last.viewport || driftExceeds(last.viewport.vOrigin, axisBand.priceMin, axisBand.priceMax, 4, last.buildSpan, 4))) { renderFull(); return; }
    if (!colors) colors = readColors();
    // (the surface resize travels WITH the redraw — postRedraw resizes the LOCAL surface, or the worker resizes its own)
    // Rebuild the vp from the CURRENT coords (at the reveal-expanded band) but the CACHED rebase origins (packOrigin =
    // renderStart, vOrigin — both held across the pan/band move): a no-op (≡ last.viewport) for a tilt; the X rebuild on
    // a pan/zoom; the Y rebuild on an autoscale-Y. The buffer (xRel = bar−renderStart, vRel = value−vOrigin) stays valid;
    // only the affine moves. The committed viewStart + cached packOrigin reproduce last.viewport's txX exactly (the
    // packOrigin rebase doctrine), so feeding the committed coords with the expanded BAND ≡ how renderFull built it.
    const vpBandCoords = (axisBand.priceMin !== coords.priceMin || axisBand.priceMax !== coords.priceMax) ? { ...coords, priceMin: axisBand.priceMin, priceMax: axisBand.priceMax } : coords;
    const vp = last.viewport ? buildViewport(vpBandCoords, { packOrigin: last.viewport.packOrigin, vOrigin: last.viewport.vOrigin }) : null;
    // (2c) V2-1 dashed-ribbon carve-out: the STEADY dash rides a px arc stream computed at the PACK's
    // viewport scale — a redraw whose rebuilt scale differs (zoom-X → sxX, autoscale-Y → syY) would draw
    // a stretched/squeezed dash pitch off the stale arcs. Re-enter renderFull (which recomputes the arc
    // stream). In practice a pan under LIVE AUTOSCALE moves the band ⇒ syY changes ⇒ the dashed drag
    // re-packs per frame — the SAME class as gate 2b's value-mapped geometries (kagi/pfglyph re-pack
    // every band move, shipped + sealed; the O(n) hypot prefix over ~10³ segments is µs-scale). A pan
    // with the band held (no autoscale) keeps both scales → the 0-byte fast path serves it. SOLID
    // ribbons never enter this guard (last.dash undefined) — their drag fast path is untouched.
    if (last.dash && vp && last.viewport && (vp.sxX !== last.viewport.sxX || vp.syY !== last.viewport.syY)) { renderFull(); return; }
    if (last.viewport && !vp) { renderFull(); return; }   // degenerate rebuild → safe re-pack
    // L3a — the COMPARE lanes + the widened main viewport, REBUILT from the resident ratio packs (data unchanged;
    // only the vp moves — a pan re-txX's, an autoscale/union-shift re-syY's). null ⇒ mainVp ≡ vp (L2 byte-identical
    // — the stub). This one injection also covers the LIVE tick (renderLive → redrawCamera): the compares' aligned
    // columns are as-of the COMMITTED bars, unchanged by the forming bar's intra-bar wiggle, so the resident packs
    // stay valid; only the vp re-widens as the main's autoscale band breathes.
    const compareLane = vp ? buildCompareLane(vpBandCoords, vp, ext, true) : null;
    const mainVp = compareLane ? compareLane.mainViewport : vp;
    // S5 caching: REUSE the cached sub-pane packs (rebuild each pane's vp) when valid; else re-collect over the candle's
    // pack range (extCoords of last.packRange ≡ renderFull's axisCoords coverage → a subsequent pan still reuses) + re-cache.
    // β>0 → reusePaneDraws REUSES too (S6: the panes ride the camera; the vp is β-independent). BEFORE beginFrame (fallible) so a throw can't strand the pass.
    let paneDraws = reusePaneDraws(coords, viewMoved);
    if (!paneDraws) {
      const collected = collectPaneDraws(extCoords(coords, { drawStart: last.packRange.renderStart, drawEnd: last.packRange.renderEnd }), coords);
      lastPaneDraws = { draws: collected.draws, hideKeys: collected.hideKeys, slot: coords.slot, paneCount: collected.paneCount };
      paneDraws = collected;
    }
    applyPaneHide(paneDraws.hideKeys, !(betaShown === 0 && yawShown === 0) && ((lastPaneDraws && lastPaneDraws.paneCount) || 0) > 0);   // + chrome under tilt (ph.4; the reuse path reads the cached pane count — both branches above stamped it)
    _paneStats.lastDraws = paneDraws.draws.length;   // (was set inside drawPaneSlabs) — set in the PRODUCER so it survives the A3 worker move
    // ② axis-bands — re-baked at the REDRAW's coords (the drawn price band) + re-posted whole (the lastPrice discipline)
    const bandQuadsR = annotationBandsIn.length ? annotationBandQuads(annotationBandsIn, { ...coords, priceMin: axisBand.priceMin, priceMax: axisBand.priceMax }, getScaleMode(), getSeries()) : null;
    postRedraw({
      camParams: camParamsOf(coords),
      clip: plotClipX(coords),   // β=0: clip to the committed plot's x-range; β>0: null
      main: last.kind === 'ribbon'
        ? { kind: 'ribbon', data: last.data as Float32Array<ArrayBuffer>, count: last.count, viewport: vpArr(mainVp), halfW: DEFAULT_LINE_W / 2, color: colors.up, lineAlpha: 1, upload,
            dash: last.dash, arc: last.arc,   // V2-1: the cached dash + arc stream (scale-valid — gate 2c re-packs any sx/sy change)
            fill: last.fill ? ribbonFillSpec(last.fill, colors, config.areaGradient, fUpload) : undefined,
            markers: last.markers ? { data: last.markers.data as Float32Array<ArrayBuffer>, count: last.markers.count, color: colors.up, radiusPx: last.markers.sized ? 0 : DEFAULT_DOT_RADIUS, sized: last.markers.sized, upload } : undefined,   // DP-3 T2.1: reuse the cached marker stream; upload 'skip' on a camera redraw (unchanged dots). sized (DP-5 fix): a bubble redraw kept routing its 5-float stream through the 4-float dots kernel — carry the flag so it stays on drawMainMarkersSized
            markers3d: last.m3d ? { data: last.m3d.data as Float32Array<ArrayBuffer>, count: last.m3d.count, color: colors.up, radiusPx: last.m3d.radiusPx, zSpanPx: last.m3d.zSpanPx, flatDraw: last.m3d.flatDraw, colorByZ: last.m3d.colorByZ, lut: last.m3d.lut, lutId: last.m3d.lutId, upload } : undefined,   // DP-5 P9: reuse the cached relief-dot stream (a tilt/autoscale redraw re-streams 0 bytes)
            lineDepth: last.zLineDepth,       // DP-5 line-3D: the slab-depth override survives the redraw (absent ⇒ undefined ⇒ byte-identical)
            heat: last.heat, surface: last.surface }   // DP-5 P5/P9: the built lattice specs survive the redraw (version-gated uploads — the re-bind is free); without this a cached redraw (e.g. β>0 autoscale-Y with an unchanged reveal range) dropped the lattice (P9 finding)
        : last.kind === 'quad'
          ? { kind: 'quad', up: { data: last.up!.data as Float32Array<ArrayBuffer>, count: last.up!.count }, down: { data: last.down!.data as Float32Array<ArrayBuffer>, count: last.down!.count }, viewport: vpArr(mainVp), halfW: Math.max(0.5, last.bodyFrac * (last.colK ?? 1) * (vp ? vp.sxX : coords.slot) / 2), upColor: colors.up, downColor: colors.down, depth: config.lineDepth, upload, bodyAlpha: last.bodyAlpha, boxChrome: last.boxChrome }   // DP-3 T2.2: reuse the cached UP/DOWN quad streams (D15: + the box chrome/body-alpha off the `last` cache — the intro's resting frame IS this path); halfW re-derived from the BAKED bucket width (colK) × the rebuilt vp px-per-bar (zoom-X); upload 'skip' on a camera redraw (S5 caching)
          : last.kind === 'pfglyph'
            ? { kind: 'pfglyph', x: { data: last.up!.data as Float32Array<ArrayBuffer>, count: last.up!.count }, o: { data: last.down!.data as Float32Array<ArrayBuffer>, count: last.down!.count }, viewport: vpArr(mainVp), halfW: Math.max(0.5, last.bodyFrac * (vp ? vp.sxX : coords.slot) / 2), strokePx: 0, upColor: colors.up, downColor: colors.down, upload }   // DP-3 T4-P3: reuse the cached X/O cell streams (a camera redraw re-streams 0 bytes) — reachable only band-UNCHANGED (gate 2b re-packs any band move: the cells are band-clipped, and the glyph↔degrade threshold re-evaluates in renderFull)
          : last.kind === 'kagi'
            ? { kind: 'kagi', thin: { data: last.up!.data as Float32Array<ArrayBuffer>, count: last.up!.count }, thick: { data: last.down!.data as Float32Array<ArrayBuffer>, count: last.down!.count }, viewport: vpArr(mainVp), thinHalfW: Math.max(0.5, DEFAULT_LINE_W / 2), thickHalfW: Math.max(0.5, last.bodyFrac * (vp ? vp.sxX : coords.slot) / 2), thinColor: colors.down, thickColor: colors.up, lineDepth: config.lineDepth, upload }   // DP-3 Kagi: reuse the cached thin/thick slab streams (a camera redraw re-streams 0 bytes); NB a band change re-enters renderFull (the segments are value-mapped) via gate 2b below
            : { kind: 'prism', data: last.data as Float32Array<ArrayBuffer>, count: last.count, viewport: vpArr(mainVp), bodyFrac: last.bodyFrac, widthMode: vp != null, style: last.style, upload },   // reuse the cached pack per its kind; vp = rebuilt (autoscale-Y) or ≡ last.viewport (tilt). upload 'skip' ⇒ the main bytes don't re-stream (S5 caching). style = the cached candle-node draw style
      drawColors: drawColors(),
      overlays: lastOverlays, ovVp: vpArr(mainVp),   // reuse the cached overlay geometry (tilt + autoscale-Y) on the WIDENED main band when compares are active; the FACILE overlays are DATA-space, mapped by the rebuilt affine
      lineDepth: config.lineDepth,
      panes: { flat: betaShown === 0 && yawShown === 0, clip: plotClipX(coords), lineDepth: config.lineDepth, draws: maybeTestColumn(paneDraws.draws, coords) },   // étape 5 S3b-2/S4: WebGPU sub-panes (re-collected/reused each frame); maybeTestColumn = M0b flat-proof (test-only, no-op in prod)
      lastPrice: last.lastPrice,   // W3-3: the resident line, re-posted (a live tick may have moved it in place); the rebuilt vp re-maps it — the autoscale fast path needs no re-bake
      imageMarks: last.imageMarks,   // DP-5 P5 pictures — pack-space quads survive the redraw on the re-mapped affine
      compares: compareLane ? compareLane.draws : [],   // L3a: geometry-only on the wire (redrawMessage strips to {key,vp}); the worker reuses its resident 'cmp:'+key packs. [] ⇒ no compares (byte-identical)
      ...spatialLane(),            // P5: re-posted WHOLE on every redraw (the lastPrice discipline)
      ...(chromeTextIn && betaShown === 0 && yawShown === 0 ? { text: chromeTextIn } : {}),   // S-B.3b: re-posted WHOLE, FLAT only (the tilt voice is the projected 3D SVG; the atlas is worker-resident)
      ...(bandQuadsR && bandQuadsR.count > 0 ? { annotationBands: bandQuadsR } : {}),   // ② axis-bands re-posted whole
    }, { cw: coords.cw, ch: coords.ch, dpr: dpr() });   // REUSE the worker's resident cache (light) — or, local, resize + draw on the main thread
    if (bandChanged || viewMoved) {   // STEP 3: an autoscale-Y (β=0 or β>0) and/or a PAN/ZOOM was served from the cache.
      // Persist the rebuilt vp + the new committed view (last.coords keeps the COMMITTED band, so next frame's
      // bandChanged compares committed-to-committed) + last.band = the DRAWN (reveal-expanded) band (≡ how renderFull
      // records it, so debugRevealBand + a later tilt see the same band). widenedBand persists ALONGSIDE band
      // (widen p2 MED: the fast path re-derives the fresh compare union for the draw — forgetting to stash it
      // left debugRevealBand serving the PRE-move union to the tilted pill/tooltip while candles and axis labels
      // sat at the fresh one). buildSpan + packRange are NOT updated — the drift gate stays anchored to the last
      // FULL pack's span, and the buffer still covers the same packed range.
      last.viewport = vp; last.coords = coords; last.band = { priceMin: axisBand.priceMin, priceMax: axisBand.priceMax }; last.widenedBand = compareLane ? compareLane.widenedBand : undefined; _packStats.fast++;
    }
    relabelTimeAxis(cam, extCoords(coords, ext));   // re-project the dates (incl. the revealed edge bars) at the new camera
    relabelPriceAxis(cam, { ...coords, priceMin: axisBand.priceMin, priceMax: axisBand.priceMax });   // re-project the prices at the new camera/band (committed geometry + the drawn band — mirrors the tail call)
    onFirstPaint();   // LOCAL: synchronous paint → ready now; WORKER: deferred to its 'ready' message (no-op here)
  }

  // O(1) LIVE tick — rewrite ONLY the forming (last) candle's box, no re-pack/re-pull of the window
  // (design H8). Falls back to a full render when the cheap path doesn't apply. NB: it reuses the cached
  // overlay geometry (lastOverlays via redrawCamera), so an on-chart overlay's y AND a source-mode line
  // slab's per-bar depth refresh on the next FULL frame, not on the cheap tick (accepted — same as the
  // overlay y-lag that predates this).
  function renderLive() {
    if (!active || disposed || !sinkReady() || !last || morph || typeMorph) { scheduleFull(); return; }   // a morph owns the canvas (asset reflow OR T2.4 type morph) — a mid-morph live tick defers to scheduleFull (renderFull re-packs the fresh forming bar — lerped mid-morph — + keeps the morph uniform) instead of mutating last.data + stranding mainUpload='full'
    if (typeStampOf() !== last.typeStamp) { scheduleFull(); return; }   // pass-B f1: a tick between a setType swap and its re-pack must NOT hand the stale opposite-kind unit to the NEW type's updateLastUnit (mixed stride/ctx = buffer corruption on the reverse swap)
    if (last.kind === 'quad' || last.kind === 'pfglyph' || last.kind === 'kagi') { scheduleFull(); return; }   // DP-3 T2.2/T4/Kagi: columns + P&F marks + Kagi have no O(1) tick (a forming leg changes height / the latch / the segment set) — full-render (Class-B rebuilds per generation anyway)
    if (last.dash) { scheduleFull(); return; }   // V2-1: a DASHED ribbon has no O(1) tick either — the tail rewrite moves the last segment's arc AND the total (the reveal scale); full-render recomputes the arc stream (n is small)
    if (config.normWindow !== 'anchored') { scheduleFull(); return; }
    const coords = getCoords();
    const series = getSeries();
    if (!coords || !series || !series.bars || !sameGeom(coords, last.coords)) { scheduleFull(); return; }
    if (last.step > 1) { scheduleFull(); return; }   // LOD-strided last slot ≠ bar n−1 → re-pack fully
    const n = series.length;
    if (coords.viewEnd !== n - 1) {   // forming bar off-screen → the PACK is untouched (no partial posed) but the LEVEL LINE spans the whole plot and must follow the tick (W3-3 — the 2D price line already ticked via applyLiveBar's escape; before this, the 3D group lagged to the next full render). Then SCHEDULE (DP4-1 seal pass-1 f1: this arm posted synchronously per tick — a panned-back chart under a live feed burst rendered N frames; camera-only, so the coalesced rAF re-posts the moved group)
      const ovp = last.viewport;
      if (last.lastPrice && ovp) {
        const rc = rawCloses();
        if (rc) { const cc = drawColors(); updateLastPriceLine(last.lastPrice, rc.close, rc.prevClose, getScaleMode(), ovp.vOrigin, cc.upColor, cc.downColor); }
      }
      scheduleRedraw(); return;
    }
    if (last.ext && (last.ext.drawStart !== coords.viewStart || last.ext.drawEnd !== coords.viewEnd)) { scheduleFull(); return; }   // Phase 2: a range-extended pack offsets the bar indices → the O(1) last-slot rewrite doesn't apply, re-pack fully
    // PRISM-only Z pull (pass-F minor): the ribbon ctx carries no zLen — unconditional, the
    // indicator-engine window pull + its values alloc would be DISCARDED on every line-type tick
    // (the zero-alloc data-path doctrine). Byte-identical for prism ticks.
    let zLen = 0;
    if (last.kind === 'prism') {
      const desc = currentDescriptor();
      const ex = ensureAnchor(series, desc, resolvedMode(desc), paneRangeFor(desc, registryOf), n);
      const wv = windowValues(desc, series, n - 1, n - 1, zSeries);
      zLen = normalizeValue(wv.ok ? wv.values[0] : NaN, ex) * config.depthScale * coords.chartH;
    }
    const mode = getScaleMode();
    const vp = last.viewport;
    // DATA-SPACE live tick: use the CACHED pack's OWN origins (vp.vOrigin / vp.packOrigin) so the rewritten last bar
    // is consistent with the rest of last.data BY CONSTRUCTION — not via the committed-vs-reveal band invariant. The
    // degenerate fallback (vp null) keeps the legacy PIXEL yOf. redrawCamera below re-uploads + draws with vp.
    const yOf = vp
      ? (p: number) => priceToValue(p, mode) - vp.vOrigin
      : makePriceToY(coords.priceMin, coords.priceMax, coords.padT, coords.chartH, mode);
    // B3-e: the live tail rewrite flows through the REPRESENTATION registry too (the B1 deferral
    // closed): updateLastUnit wraps the SAME pure updateLastInstance — byte-identical floats —
    // and a landed rewrite is ALWAYS at (count−1)·INSTANCE_FLOATS, so the boolean + `last.count`
    // fully determine the partial-upload range (§7.1). NB the erased registry view types the ctx
    // as `unknown` (bivariant storage) — the ctx SHAPE is pinned by the descriptor's data-space
    // test (candle-representation.test), not by tsc at this call site; a typed local would
    // re-couple mode3d to CandleLiveCtx and defeat the registry-is-the-one-dispatch goal.
    // Per-kind live ctx + partial STRIDE (P4.2): the prism ctx carries the candle-only zLen; the
    // ribbon ctx is the LINE descriptor's (trailing-segment p1 rewrite). `series.bars` is the
    // DISPLAYED store (derived close-store under 'line' — getSeries → displaySeries), which is
    // exactly each descriptor's contract.
    const stride = last.kind === 'ribbon' ? 6 /* LINE_SEGMENT_FLOATS */ : INSTANCE_FLOATS;
    const landed = pickRepresentation(seriesTypeOf()).updateLastUnit(
      { data: last.data, count: last.count, fill: last.fill },
      last.kind === 'ribbon'
        ? { bars: series.bars, barIdx: n - 1, viewStart: coords.viewStart, viewEnd: coords.viewEnd, padX: coords.padX, slot: coords.slot, yOf, packOrigin: vp ? vp.packOrigin : null }
        : { bars: series.bars, barIdx: n - 1, viewStart: coords.viewStart, viewEnd: coords.viewEnd, padX: coords.padX, slot: coords.slot, yOf, zLen, packOrigin: vp ? vp.packOrigin : null, barColors: barColorsOf ? barColorsOf(series) : null },   // re-apply the forming bar's flux barColor on the live tick
    );
    // W3-3: the last-price line follows the tick — O(1) in place (y + colour); the redraw below re-posts it
    if (last.lastPrice && vp) {
      const rc = rawCloses();
      if (rc) { const cc = drawColors(); updateLastPriceLine(last.lastPrice, rc.close, rc.prevClose, mode, vp.vOrigin, cc.upColor, cc.downColor); }
    }
    // A refused rewrite means the pack CANNOT represent this tick with an O(1) trailing rewrite: converge via a full
    // re-pack, never hold the stale image. RIBBON refuses genuinely (the tail predates a NaN hole / the forming bar was
    // NaN at pack time — the descriptor's p1-identity check, review pass-A finding 1). The PRISM rewrite
    // (updateLastInstance) currently LANDS whenever the pre-guards above pass (count>0, barIdx in [viewStart,viewEnd]) —
    // it has no NaN check, and a NaN forming bar is already bailed to a full render upstream by applyLiveBar (bar>0) — so
    // a prism !landed is not reachable today. Bailing UNCONDITIONALLY is defensive totality: any future refusal (a prism
    // NaN guard, a new kind) converges instead of drawing stale, rather than the ribbon-special case it replaced.
    if (!landed) { scheduleFull(); return; }
    // O(1) PARTIAL upload: the rewrite touched ONLY the forming bar's instance — so the redrawCamera
    // below re-streams just those INSTANCE_FLOATS to the SAME spot in the cached buffer (§5.1 item 2),
    // not the whole window. Not landed (forming bar scrolled out of range — guarded above, defensive)
    // → the data is UNCHANGED → 'skip' (reuse). The partial first/len index last.data, which redrawCamera draws.
    mainUpload = landed ? { first: (last.count - 1) * stride, len: stride } : 'skip';   // the landed rewrite is ALWAYS the trailing unit at the KIND's stride (§7.1)
    fillUpload = (landed && last.fill && last.fill.count > 0) ? { first: (last.fill.count - 1) * AREA_FILL_QUAD_FLOATS, len: AREA_FILL_QUAD_FLOATS } : 'skip';   // P4.3: the AREA descriptor mirrored the landed y onto the trailing quad (verts 2+3) — same O(1) partial discipline
    // NB the sub-panes are NOT dirtied here: applyLiveBar updates only the candle + live-price line, NOT the indicator/
    // pane series (they hold their last full-render values until bar close / a full render — chart/index.ts). So the
    // redrawCamera below REUSES the cached pane packs (the same held-geometry contract the on-chart overlays already use
    // on a live tick — the documented "overlay y-lag"); the panes refresh on the next full render, consistent with them.
    // DP4-1 tick coalescing: SCHEDULE the redraw instead of drawing synchronously — N ticks between two
    // vsyncs render ONE frame (the compositor samples at vsync anyway, so latency is unchanged; each
    // avoided frame was ~133µs encode + GPU). The partials survive to the rAF because they're consume-reset
    // STATE (:309): a burst re-poses the SAME trailing unit of the in-place-mutated last.data (idempotent —
    // the buffer slice always carries the LATEST tick), any interleaved renderFull supersedes them at its
    // commit, and a mid-burst append/ineligible tick bails to scheduleFull upstream (pendingFull wins in
    // schedule()). The rAF's redrawCamera then partial-uploads once + draws at the current camera.
    scheduleRedraw();
  }

  // ── asset-switch CANDLE REFLOW in 3D (T1/#12) ── the 2D candle-reflow controller (chart/candle-reflow.ts)
  // drives this: beginMorph captures the OUTGOING pack (srcBuf = the old asset's last frame); captureMorphTgt,
  // called at the controller's TARGET-seed render (the engine is bound to the target then → getCoords = the
  // target frame, zSeries = the target Z), packs the INCOMING asset; setMorphPlan hands over the chosen deck
  // preset's motion; renderMorph(gt) glides the two streams right-aligned ("the latest N reshape into the new
  // asset's latest N") on the SAME staggered/eased per-candle clock the 2D path uses (morphProgress3D), and
  // draws at the LIVE camera, so the candles flow AND keep their tilt/yaw; endMorph (settle/abort) releases
  // the canvas to the normal renders.
  function beginMorph() {
    if (!active || disposed) { morph = null; return; }
    cancelTypeMorph();   // DP-3 T2.4: an asset-switch reflow takes the canvas — abort any in-flight type morph (both own the canvas; mutual exclusion)
    // pass-C f1: beginMorph is the 4th `last` consumer — a stale opposite-kind pack (a setType swap
    // whose healing render hasn't run yet — reachable via a CULLED swap, or a setAsset issued inside
    // a 'rendered' handler while mode3d's own re-pack rAF was FPS-cap-deferred; NOT via a plain
    // back-to-back setType+setAsset, which invalidateFrame gates out of the morph path entirely —
    // pass-E provenance correction) must never be sliced at the 11-float candle stride. pass-D f2 +
    // pass-E suspicion: HEAL before refusing, for EVERY incoherent-`last` shape (stale stamp/kind,
    // AND the device-loss single-frame `!last` window) — at this point the reflow controller has NOT
    // begun the transition (beginMorph precedes reflow.run), so getSeries() is still the committed
    // OLD asset: a synchronous renderFull() re-packs it under the CURRENT type and the morph
    // proceeds with a correct source (a refusal would let the 2D reflow run against a CLEARED 3D
    // canvas — no main series for the whole morph). Only a still-incoherent pack after the heal
    // (culled / sink-down: renderFull bailed) refuses — nothing is painting there anyway.
    if (!last || last.kind !== 'prism' || typeStampOf() !== last.typeStamp || !(last.count > 0)) renderFull();
    if (!last || last.kind !== 'prism' || typeStampOf() !== last.typeStamp || !(last.count > 0)) { morph = null; return; }   // still incoherent after the heal → refuse (this second check also re-narrows `last` for the body)
    // Capture the SOURCE overlays too (the just-rendered outgoing frame's raw families = lastOverlaysRaw, the t=0
    // truth). Pack the non-slab families ONCE (re-marked dirty each morph frame → cross-faded via the draw `fade`);
    // slabs are interpolated per-frame by morphSlabBatches. null source ⇒ the overlays fade IN from nothing. The
    // FACILE families (footprint/tube/dots/tri) are DATA-space when the last frame had a Viewport → BAKE them → px
    // (their own Viewport) so the morph cross-fades in the SAME pixel space as the target (collected without a vp →
    // px) and draws identity — mirrors the candle srcBuf viewportBake just above.
    const srcOverlays = (lastOverlaysRaw && last && last.viewport) ? bakeOverlaysToPixel(lastOverlaysRaw, last.viewport) : lastOverlaysRaw;
    // SOURCE candles = the COMMITTED in-view slice of last.data (the Phase-2 reveal-EXTENDED pack). captureMorphTgt
    // packs the COMMITTED window, so the morph must get the SAME committed columns — else right-alignment pairs the
    // revealed-edge columns and the surplus path collapses in-view ones. The slice is COLUMN-unit (one box per raw
    // bar at lodK=1, one per LOD bucket at lodK>1, one per dezoom-stride sample at lodK=1+extreme-dezoom) — see
    // morphSrcSlice (pure, node-tested). last.step is the authoritative column stride for whichever pack ran.
    const { srcOff, srcCount } = morphSrcSlice(last.coords, last.ext, last.count, last.step);
    _lastMorphOvDraws = 0;   // fresh peak for THIS morph (accumulated each renderMorph tick; read after settle)
    _lastMorphSrcCount = srcCount;   // committed-slice column count — constant for THIS morph (read after settle)
    _lastMorphPlan = null;   // fresh per-morph observables (setMorphPlan persists the incoming plan; renderMorph logs ticks)
    _lastMorphProg = { n: 0, ticks: [] };
    _morphSeq++;             // this switch STARTED a morph (the early-return guard above kept no-op switches out)
    morph = {
      // bake the cached DATA-space frame → pixels (its own Viewport) so the reflow lerps the two assets in a COMMON
      // pixel space (their bands differ → data-space coords aren't comparable); the morph then draws identity Viewport.
      srcBuf: (last.viewport
        ? viewportBake(last.data.slice(srcOff * INSTANCE_FLOATS, (srcOff + srcCount) * INSTANCE_FLOATS), srcCount, last.viewport, last.bodyFrac).data
        : last.data.slice(srcOff * INSTANCE_FLOATS, (srcOff + srcCount) * INSTANCE_FLOATS)), srcCount,
      tgtBuf: null, tgtCount: 0,
      frame: null, out: null, plan: null, progressFn: null, pBuf: null, wpBuf: null, surplusBuf: null,
      srcOverlays, tgtOverlays: null, srcPacks: srcOverlays ? packFamilies(srcOverlays) : null, tgtPacks: null, ovDraws: 0,
    };
  }
  // The 2D controller picked 1 of 63 deck presets; mirror its stagger + easing in 3D (else every switch would
  // glide on one linear clock — the same transition each time). The controller INJECTS its own progress fn
  // (morphProgress3D) so this 3D module needn't import the 2D reflow module — keeps the wave math single-source
  // without pulling chart/candle-reflow.ts into the type-checked 3D graph. Both stored on `morph`.
  function setMorphPlan(plan: any, progressFn: any) {
    if (!(morph && plan && typeof progressFn === 'function')) return;
    morph.plan = plan; morph.progressFn = progressFn;
    _lastMorphPlan = { pat: plan.pat, ease: plan.ease, spread: plan.spread, wick: plan.wick };   // persisted copy (survives endMorph — settle-time readers)
  }
  function captureMorphTgt(tgtSeries: any) {
    if (!morph || !active || disposed) return;
    const coords = getCoords();   // engine is bound to the target during its seed render → this IS the target frame
    if (!coords || !(coords.cw > 1) || !(coords.chartH > 1) || !tgtSeries || !tgtSeries.bars || !(tgtSeries.length > 0)) return;
    const desc = currentDescriptor();
    const mode = resolvedMode(desc);
    const paneRange = paneRangeFor(desc, registryOf);
    const n = tgtSeries.length;
    const arg: any = { coords, series: tgtSeries, descriptor: desc, extrema: null, depthScale: config.depthScale, zSeries, scaleMode: getScaleMode(), seriesType: seriesTypeOf(), barColors: barColorsOf ? barColorsOf(tgtSeries) : null };   // seriesType threads through (the reflow morph is candle-only — the P4.2 gate keeps non-candle types out of beginMorph entirely; candlePackStream below enforces prism). barColors = the TARGET asset's flux override (the morph snap crossfades it from the source's, morphInstances F_BARCOLOR)
    if (config.normWindow === 'visible') {
      const wv = windowValues(desc, tgtSeries, coords.viewStart, coords.viewEnd, zSeries);
      arg.values = wv.ok ? wv.values : null;
      arg.extrema = wv.ok ? computeExtrema(wv.values, mode, paneRange) : null;
    } else {   // anchored: extrema over the whole target series — computed fresh (NOT via ensureAnchor, which caches per the committed descriptor)
      arg.extrema = resolveExtrema({ descriptor: desc, series: tgtSeries, mode, paneRange, normWindow: 'anchored', a: coords.viewStart, b: coords.viewEnd, n, zSeries });
    }
    // Land the morph on the SAME reveal-zoom band the post-settle renderFull will draw the target at — else the
    // settle re-expands the band and the candles pop vertically at the morph→settle seam. Compute the target's
    // bounded zoom (gated on rotation, exactly as renderFull) and pack + project at it. The bar window stays the
    // COMMITTED [viewStart..viewEnd] (morph right-alignment unaffected); only the price band changes.
    let frameCoords = coords;
    if (betaShown !== 0 || yawShown !== 0) {
      const cam = makeCamera({ cw: coords.cw, ch: coords.ch, padX: coords.padX, padR: coords.padR, padT: coords.padT, chartH: coords.chartH, betaDeg: betaShown, yawDeg: yawShown });
      const ext = extendedDrawRange(cam, coords, n);
      if (extCoords(coords, ext) !== coords) {
        const pr = revealPriceRange(coords.priceMin, coords.priceMax, ext.drawStart, ext.drawEnd, tgtSeries.bars.l, tgtSeries.bars.h, getScaleMode(), REVEAL_PRICE_MARGIN);
        if (pr.priceMin !== coords.priceMin || pr.priceMax !== coords.priceMax) frameCoords = { ...coords, priceMin: pr.priceMin, priceMax: pr.priceMax };
      }
      arg.coords = frameCoords;
    }
    const { pack, viewport } = buildFrameInstances(arg);
    const { data, count } = candlePackStream(pack);   // the morph is CANDLE-ONLY machinery — the prism narrowing throws on any other kind (producer bug; the P4.2 setType gate keeps non-candle types out of the reflow path)
    // bake the data-space target → pixels (its own band's Viewport) so the morph lerps both assets in a COMMON pixel
    // space (the bands differ → data coords aren't comparable); the morph draws an identity Viewport (see beginMorph).
    const tgt = viewport ? viewportBake(data, count, viewport, bodyFracFor(arg.coords)) : { data, count };
    morph.tgtBuf = tgt.data; morph.tgtCount = tgt.count; morph.frame = { ...frameCoords };
    // Capture the TARGET overlays while the engine is bound to the target (zSeries = target Z). getSeries() is the
    // COMMITTED series here (not the target — see the reflow-timing note), so thread tgtSeries explicitly for VP's
    // bars/vol. Recompute the source-mode line relief over the target window (else the target slabs would have
    // ds=1 flat depth and the morph's depth would pop at settle). NO applyOverlayHide — the live hide must keep
    // hiding the SOURCE 2D paths (on screen under the canvas) for the whole morph; settle's renderFull re-hides.
    let tgtLineScale = null;
    if (config.lineDepthMode === 'source' && arg.extrema) {
      const wv = ('values' in arg) ? { values: arg.values, ok: arg.values != null } : windowValues(desc, tgtSeries, coords.viewStart, coords.viewEnd, zSeries);
      if (wv.ok) tgtLineScale = buildDepths(/** @type {ArrayLike<number>} */ (wv.values), arg.extrema, 1);
    }
    morph.tgtOverlays = collectOverlayItems(coords, tgtLineScale, tgtSeries).families;
    morph.tgtPacks = packFamilies(morph.tgtOverlays);
  }
  function renderMorph(gt: number) {
    if (!active || disposed || !sinkReady() || !morph || !morph.tgtBuf || !morph.frame) return;   // the sink = local renderer OR worker handle
    if (!_inView) return;   // B cull: off-screen → skip the morph tick (0 worker post — the heaviest per-tick work) so an asset switch on a scrolled-off chart doesn't drive the shared worker. The morph still SETTLES (candle-reflow's own rAF advances gt→1 → endMorph nulls `last` → the settle renderFull re-seeds the incoming asset); re-entry MID-morph resumes posting (morph ticks are self-contained — no worker-cache dependency)
    const fr = morph.frame;
    if (!(fr.cw > 1) || !(fr.chartH > 1)) return;
    // Per-candle progress from the chosen deck preset (staggered + eased) so the 3D candles ripple like the 2D ones.
    // Computed by the controller-INJECTED progress fn (a closure → CAN'T cross the worker, so ALL the morph math stays
    // main-side; only the DRAW relocates). n = min(src,tgt). A missing plan/fn or n≤0 → the uniform linear clock.
    const n = Math.min(morph.srcCount | 0, morph.tgtCount | 0);
    let prog = null;
    if (morph.plan && morph.progressFn && n > 0) {
      prog = morph.progressFn(morph.plan, gt, n, morph.pBuf, morph.wpBuf);
      if (prog) { morph.pBuf = prog.p; morph.wpBuf = prog.wp; }
    }
    // Log this tick's (gt, stagger-span) — the values the instance stream FEEDS THE GPU below. Bounded,
    // persists after settle (see _lastMorphProg): a settle-time reader verifies each entry against the
    // analytic morphProgress3D span at the same (gt, n) — exact under any rAF timing, unlike sampling.
    if (prog && n > 0 && _lastMorphProg.ticks.length < MORPH_PROG_LOG_CAP) {
      _lastMorphProg.n = n;
      _lastMorphProg.ticks.push({ gt, spread: progressSpan(prog.p, n) });
    }
    const r = morphInstances(morph.srcBuf, morph.srcCount, morph.tgtBuf, morph.tgtCount, gt, morph.out, prog);   // reuses morph.out across ticks → NEVER transfer it (postMorph structuredClones)
    morph.out = r.data;
    if (!colors) colors = readColors();
    const dc = drawColors();
    // étape 5 S3b-2: the morph has NO WebGPU sub-pane draw → DEFER the panes to 2D for its duration (un-hide; they glide
    // via candle-reflow's pane-path rewrite). beginFrame's clear drops the stale WebGPU pane; endMorph nulls `last` →
    // settle's renderFull re-hides + redraws the WebGPU twin. (Same "panes stay 2D" stance as β>0.)
    applyPaneHide([]);
    _paneStats.lastDraws = 0;   // the morph draws NO WebGPU panes (deferred to 2D) → keep the observable count truthful
    // ── prep the pure typed-array builds (morphSlabBatches/packBatches/morphSurplus) — drawMorphFrame opens the pass
    //    AFTER, so a throw here can't strand an open pass (design §1c). overlays GLIDE: SLABS vertex-LERP src→tgt where
    //    matched (else cross-fade); the others cross-fade. ip = uniform smoothstep. drawMorphFrame re-dirties the src/tgt
    //    packs so the transient pass re-uploads (markPacksDirty moved into it). ──
    const dfac = depthFactor();
    const ip = gt <= 0 ? 0 : gt >= 1 ? 1 : gt * gt * (3 - 2 * gt);
    const sp = morph.srcPacks, tp = morph.tgtPacks;
    morph._lastSurplus = null;
    const morphedSlabs = morphSlabBatches(morph.srcOverlays && morph.srcOverlays.slabs, morph.tgtOverlays && morph.tgtOverlays.slabs, ip);
    const slabPack = packBatches(morphedSlabs, SLAB_INSTANCE_FLOATS, SLAB_INSTANCE_FLOATS, (it) => it.positions, (it) => ({ color: it.color, lineAlpha: it.lineAlpha, depthAlpha: it.depthAlpha }));
    // SURPLUS oldest candle(s) on a K>1 ±1-bucket mismatch: collapse + fade (2D enter/exit parity). morph.surplusBuf is
    // reused across ticks → NEVER transfer surplus.data (postMorph structuredClones). No plan (reduced-motion) → none; K=1 → none.
    let surplus: MorphFrame['surplus'] = null;
    if (prog && morph.srcCount !== morph.tgtCount) {
      if (morph.srcCount > morph.tgtCount) {                 // surplus oldest SOURCE columns EXIT (collapse + fade out)
        const ex = prog.exit;
        if (ex < 1) { const s = morphSurplus(morph.srcBuf, morph.srcCount, n, ex, morph.surplusBuf); morph.surplusBuf = s.data; surplus = { data: s.data as Float32Array<ArrayBuffer>, count: s.count, alpha: 1 - ex }; morph._lastSurplus = { count: s.count, alpha: 1 - ex, kind: 'exit' }; }
      } else {                                               // surplus oldest TARGET columns ENTER (grow + fade in)
        const en = prog.enter;
        if (en > 0) { const s = morphSurplus(morph.tgtBuf, morph.tgtCount, n, 1 - en, morph.surplusBuf); morph.surplusBuf = s.data; surplus = { data: s.data as Float32Array<ArrayBuffer>, count: s.count, alpha: en }; morph._lastSurplus = { count: s.count, alpha: en, kind: 'enter' }; }
      }
    }
    // ovDraws (debug) computed main-side so BOTH the local + worker draw paths report it (the worker draws off-thread +
    // can't return a count). Mirrors drawMorphFrame's xfade: slabPack + each cross-faded family present in src and/or tgt.
    let ovDraws = slabPack.ranges.length;
    for (const fam of MORPH_XFADE_FAMILIES) {
      if (sp && sp[fam].ranges.length) ovDraws += sp[fam].ranges.length;
      if (tp && tp[fam].ranges.length) ovDraws += tp[fam].ranges.length;
    }
    morph.ovDraws = ovDraws;
    if (ovDraws > _lastMorphOvDraws) _lastMorphOvDraws = ovDraws;   // race-free peak (survives the settle-microtask null; see _lastMorphOvDraws)
    // hand the morph tick to the SINK (LOCAL: drawMorphFrame on the main thread; WORKER: post a transient 'morph').
    postMorph({
      camParams: camParamsOf(fr),
      candle: { data: r.data as Float32Array<ArrayBuffer>, count: r.count },
      drawColors: dc, srcPacks: sp, tgtPacks: tp, slabPack, surplus, ip, dfac, lineDepth: config.lineDepth,
      ...spatialLane(),            // P5: parked panes ride the asset-switch morph (never blink)
    }, { cw: fr.cw, ch: fr.ch, dpr: dpr() });
  }
  // Clear `last` too: the morph held the OUTGOING asset's cached frame (srcBuf came from it) and never re-packed.
  // Without this, the settle render() could fast-path (samePack + band-changed at β=0) against the OLD asset's
  // candles/overlays when the incoming asset shares the window geometry → stale wrong-asset display. last=null forces
  // the settle to renderFull (re-pack the incoming asset) — exactly the pre-step-3 behavior (render() was renderFull).
  // A morph posts only 'morph' ticks (they never touch the WORKER's residency cache), so across an asset switch the
  // worker still holds the OUTGOING asset's seed AT THE SAME epoch — a stale-but-present cache. Bump the generation so
  // that once the B cull can DROP the settle 'frame', a 'redraw' slipping through is caught (epoch mismatch) instead of
  // drawing the wrong asset. (Today the settle renderFull always reaches the worker, so this is latent — but it makes
  // the "asset changed → worker cache stale" invariant self-contained, per the two B1 reviews.)
  function endMorph() { morph = null; last = null; bumpRenderGeneration(); }

  // pendingFull is consumed ONLY here (never cleared inside renderFull/redrawCamera), so a scheduleFull()
  // racing the entry-tilt anim's redrawCamera can't be silently downgraded to a camera-only redraw (L7).
  function schedule() {
    if (raf || disposed) return;
    raf = requestAnimationFrame((ts) => {
      raf = 0;
      if (!_inView) { _missedRender = true; return; }   // B cull: off-screen → skip the coalesced render (renderFull/redrawCamera would bail too; short-circuit here). Precedes the FPS cap: no point deferring a culled frame.
      // B FPS cap: a 120Hz+ display firing faster than a ~9ms frame → DEFER this frame (re-arm the rAF; the coalescer
      // collapses the intervening schedule() calls, and pendingFull is preserved — consumed only on a real render below).
      // A strict no-op up to ~110Hz (a ≤100Hz frame interval ≥ MIN_FRAME_MS). Only schedule()-driven renders throttle
      // here (rotation drags / config / live-tick bursts — DP4-1: renderLive coalesces through scheduleRedraw, so a
      // >110Hz tick+drag storm defers at most one frame); the chart's own rAF (pan/zoom via render()) is unaffected.
      if (_lastRenderTs && ts - _lastRenderTs < MIN_FRAME_MS) { schedule(); return; }
      const full = pendingFull; pendingFull = false;
      _lastRenderTs = ts;
      (full ? renderFull : redrawCamera)();
    });
  }
  function scheduleFull() { pendingFull = true; schedule(); }
  function scheduleRedraw() { schedule(); }   // full wins if one is already pending this frame

  function cancelAnim() { if (animRaf) { cancelAnimationFrame(animRaf); animRaf = 0; } }
  // Ease betaShown from its current value to `target` (a programmatic eased entry; the wheel uses animate:false).
  function animateBeta(target: number) {
    cancelAnim();
    const from = betaShown;
    if (prefersReduced() || Math.abs(from - target) < 0.01) { betaShown = target; scheduleFull(); return; }
    animT0 = 0;
    const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const tick = (ts: number) => {
      if (!animT0) animT0 = ts;
      const p = Math.min(1, (ts - animT0) / ENTRY_MS);
      betaShown = from + (target - from) * ease(p);
      redrawCamera();                            // last===null on the first tick → renderFull packs it
      animRaf = p < 1 ? requestAnimationFrame(tick) : 0;
    };
    animRaf = requestAnimationFrame(tick);
  }

  function cancelTypeMorph() { if (typeMorphRaf) { cancelAnimationFrame(typeMorphRaf); typeMorphRaf = 0; } typeMorph = null; typeMorphT0 = 0; }
  // A mid-morph RE-SWITCH while the DATA axis is animating: the on-screen values are the lerp scratch (at the blend
  // the last frame actually RENDERED — the tick clock runs a frame ahead), not the committed outgoing store the new
  // caller passes. Snapshot them (values + the band at the SAME provenance blend) so the new morph glides from the
  // exact on-screen state — a value snap is far more visible than Phase A's accepted style-shape snap. Returns null
  // when the scratch doesn't belong to the in-flight morph (no frame rendered yet — e.g. a same-turn double switch:
  // the caller's committed store is then the honest FROM) or the world moved under it (length/coords degenerate).
  function snapshotLerp(): { series: any; band: { priceMin: number; priceMax: number } | null } | null {
    const tm = typeMorph, s = lerpScratch;
    if (!tm || !tm.fromSeries || !s || lerpScratchOwner !== tm) return null;
    const cur = getSeries();
    if (!cur || !cur.bars || !(cur.length > 0) || s.o.length < cur.length) return null;
    const n = cur.length;
    const series = { ...cur, bars: { ...cur.bars, o: s.o.slice(0, n), h: s.h.slice(0, n), l: s.l.slice(0, n), c: s.c.slice(0, n) } };   // COPY — the new morph's lerp reuses the scratch in place
    let band: { priceMin: number; priceMax: number } | null = null;
    const c = getCoords();
    if (tm.fromBand && c && c.priceMax > c.priceMin) {
      const b = lerpScratchBlend, fb = tm.fromBand;   // the band the scratch was RENDERED under (tm.blend may be a tick ahead)
      band = { priceMin: fb.priceMin * (1 - b) + c.priceMin * b, priceMax: fb.priceMax * (1 - b) + c.priceMax * b };
    }
    return { series, band };
  }
  // DP-3 T2.4 — animate a CANDLE-NODE type switch on ONE eased blend clock over TWO orthogonal axes:
  //   STYLE fromStyle→toStyle (the per-draw shader shape uniform — Phase A) and
  //   DATA  fromSeries→the committed display store + its band (the renderFull series/band lerp — Phase B).
  // candle↔ohlc/hollow/hi-low = style-only (fromSeries null); candle↔heikin = data-only (equal styles);
  // ohlc↔heikin = both compose. Reduced-motion / no axis to animate / inactive ⇒ instant (a plain scheduleFull —
  // renderFull draws the incoming frame, since the caller already committed the type). The first frame is blend 0
  // (the outgoing values under the outgoing band at the outgoing style ⇒ byte-equal to the pre-switch frame, no
  // flash); blend→1 clears typeMorph ⇒ the steady committed frame (no settle snap).
  function typeMorphTo(fromStyle: number, toStyle: number, fromSeries?: any) {
    const live = snapshotLerp();   // BEFORE cancel — a data-morph re-switch glides from the on-screen lerp state
    cancelTypeMorph();
    const from = fromSeries != null ? fromSeries : null;
    // `morph` (asset reflow) owns the canvas exclusively. index.setType aborts any reflow SYNCHRONOUSLY before calling
    // here (abort→endMorph→morph=null), so `morph` is normally null; this belt keeps the mutual exclusion local +
    // explicit (a future reorder / second caller degrades to an instant commit, never a type+asset double-morph).
    if (!active || disposed || morph || prefersReduced() || (fromStyle === toStyle && !from)) { scheduleFull(); return; }
    // the pre-switch COMMITTED band: getCoords() still serves the outgoing frame's committed coords here — the 2D
    // dispatch re-render (which re-fits the band to the incoming store) runs on ITS OWN rAF after this call. A
    // degenerate read ⇒ null ⇒ the data morph rides the committed band (values still lerp; band snaps — safe).
    const c = from ? getCoords() : null;
    typeMorph = {
      fromStyle, toStyle,
      fromSeries: from ? (live ? live.series : from) : null,
      fromBand: from ? (live && live.band ? live.band : (c && c.priceMax > c.priceMin ? { priceMin: c.priceMin, priceMax: c.priceMax } : null)) : null,
      fromMain: null,
      blend: 0,
    };
    startTypeMorphClock();
  }
  // The ONE eased blend clock every typeMorph axis rides (style shader blend · data series+band lerp ·
  // T3-B crossfade): blend 0 first frame (seamless with the pre-switch one), ease→1, then COMMIT (cleared ⇒
  // renderFull posts the steady incoming frame). Each tick re-seeds a full frame via scheduleFull.
  function startTypeMorphClock() {
    typeMorphT0 = 0;
    const dur = (typeof window !== 'undefined' && (window as any).__REFLOW_DUR_MS) || TYPE_MORPH_MS;   // e2e seam: pin a long morph for rAF-aligned sampling (shared with the asset reflow's __REFLOW_DUR_MS)
    const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);   // easeInOutQuad (the animateBeta curve)
    const tick = (ts: number) => {
      const tm = typeMorph; if (!tm) return;               // cancelled between frames (cancelTypeMorph / a re-switch)
      if (!typeMorphT0) typeMorphT0 = ts;
      const p = Math.min(1, (ts - typeMorphT0) / dur);
      if (p < 1) { tm.blend = ease(p); scheduleFull(); typeMorphRaf = requestAnimationFrame(tick); }
      else { typeMorph = null; typeMorphRaf = 0; scheduleFull(); }   // COMMIT: cleared ⇒ renderFull draws the steady incoming frame
    };
    scheduleFull();                                        // first frame at blend 0 (the outgoing frame — seamless with the pre-switch one)
    typeMorphRaf = requestAnimationFrame(tick);
  }
  // DP-3 T3-B — the type-switch CROSSFADE (runCrossfade): the catch-all transition for the pairs the
  // style/data axes can't serve (a pack KIND change — candle↔renko/line —, path↔path, a B-param regrid).
  // Snapshot the LAST POSTED steady main (right-sized copy — the stash references reused scratches) as the
  // fading SRC and ride the ONE typeMorph clock; renderFull's fromMain branch posts the transient dual-alpha
  // pass each tick. Returns whether a crossfade STARTED — false ⇒ the caller keeps its instant path (the
  // reduced-motion / inactive / no-frame degrades).
  function crossfadeTo(): boolean {
    cancelTypeMorph();
    if (!active || disposed || morph || prefersReduced() || !lastMainDraw) return false;
    typeMorph = { fromStyle: 0, toStyle: 0, fromSeries: null, fromBand: null, fromMain: copyMainDraw(lastMainDraw), blend: 0 };
    startTypeMorphClock();
    return true;
  }

  return {
    canvas,
    isActive: () => active,
    /** Turn 3D on/off. Returns whether 3D is being ATTEMPTED (false ⇒ WebGPU unavailable / turning off → the
     * caller stays 2D). Because the device acquires ASYNCHRONOUSLY, an `on` that returns true is OPTIMISTIC: the
     * first frame paints a beat later and the host hides the 2D candles via onReady (seamless — β=0 is pixel-
     * identical); a HARD failure after that fires onUnavailable so the host reverts. opts.animate === false ⇒
     * land at the current betaDeg with NO eased entry (the jog-wheel supplied the angle by rolling). */
    setActive(on: boolean, opts?: any) {
      if (disposed) return false;
      if (on) {
        if (gpuFailed) return false;
        // B7 — THE funnel edge: the sync no-WebGPU gate routes through notifyUnavailable like every other
        // unavailable state (async acquire fail, worker init fail, worker death), so the host's ONE handler
        // owns the GPU-unsupported boundary for the most common case too. At this point active is still
        // false and the canvas still hidden ⇒ notifyUnavailable's own resets are no-ops; only the
        // load-bearing opts.onUnavailable() fires. The latch keeps re-toggles refusing (definite no-API).
        if (typeof navigator === 'undefined' || !navigator.gpu) { gpuFailed = true; notifyUnavailable(); return false; }
        active = true;
        readyNotified = false;
        pendingEntry = true;
        pendingActivateOpts = opts || null;
        if (!sinkMode) canvas.style.display = 'block';   // transparent until the first 3D frame paints (sink mode: the SHARED scene canvas paints — this one stays hidden, C6)
        if (ensureGPU()) { pendingEntry = false; applyActivation(opts); }   // device already ready (re-activation) → run the entry now; else the async init runs it on ready
        return true;                               // optimistic: 3D is being attempted (onReady / onUnavailable settles it)
      }
      active = false;
      readyNotified = false;
      pendingEntry = false; pendingActivateOpts = null;   // drop any deferred-entry state (a still-in-flight init will tear its device down on resolve)
      canvas.style.display = 'none';
      cancelAnim();
      cancelTypeMorph();   // DP-3 T2.4: turning 3D off aborts any in-flight type morph (its rAF would keep firing against a hidden canvas)
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      morph = null;      // a reflow mid-switch: turning 3D off releases the morph state (is3DMorphing honest, srcBuf/tgtBuf freed)
      // WORKER sink: the chart STAYS registered (the canvas is permanently transferred; the GPU resources are kept, the
      // canvas just hidden — mirroring the LOCAL device staying alive across a toggle), but DEACTIVATE re-arms the worker's
      // `painted` flag + drops its residency cache, so a 3D-off→on re-activation's first 'frame' re-posts 'ready' (the host
      // re-hides the 2D candles) against a fresh cache. (The `last = null` below independently forces that re-activation to
      // renderFull, so a stale cross-asset worker cache is never reused — the same safety invariant the local path has.)
      if (workerHandle) workerHandle.deactivate();       // (the worker's route('deactivate') runs policy.rest() + renderer.evict() — drops the 4× pair AND the per-canvas streams/FX textures; renderer/device kept)
      else if (msaaPolicy) { msaaPolicy.rest(); if (renderer) renderer.evict(); }   // LOCAL mirror (F-c3 + DP-4 option S): a hidden chart is DEEP REST — release the pair immediately (no hysteresis) and free the streams/FX textures (the `last = null` below already forces the re-activation renderFull that re-seeds every lazily re-minted stream)
      last = null;       // drop the cached frame: while 3D is off the asset/view can change in 2D, so on re-activation the
                         // step-3 fast path must NOT reuse this (now-foreign) pack — re-activation re-packs (renderFull). Same
                         // reason as endMorph; without it a 3D-off → switch-asset → 3D-on at β=0 fast-paths a stale wrong asset.
      syncDepthSpec();   // clear it — no compute while 2D
      return active;     // false
    },
    /** A committed 3D frame — called synchronously by createChart.renderNow (already in the chart's rAF). STEP 3:
     * • at β=yaw=0 a PAN and/or ZOOM-X within the cached pack and/or an AUTOSCALE-Y reuse the cached buffers via the
     *   camera-only fast path (only the vp rebuilds — X translate for the pan, X scale for the zoom, Y for the band),
     *   NO re-pack (the data-space buffer is view/slot/band-independent). A PAN that ESCAPES the pack (or the first pan
     *   from a committed-view pack) sets _packWide so the NEXT renderFull packs the overscan margin → the subsequent
     *   pans reuse. Re-packs narrow: a zoom that ESCAPES the pack or CROSSES an LOD boundary (lodK changes → different
     *   buckets), a size change, OR an indicator / data change (band+view UNCHANGED → can't reuse stale overlays).
     * • at β/yaw>0 a pure AUTOSCALE-Y (band moved, view UNCHANGED) also reuses (redrawCamera rebuilds vp.Y at the
     *   reveal-EXPANDED band) — a VIEW move at β>0 is the reveal's RANGE job (different bars) → renderFull.
     * β=0 with NO view/band move stays the committed view (the seamless-flat handoff is byte-identical). */
    render() {
      if (!active || disposed) return;
      if (!_inView) { _missedRender = true; return; }   // B cull: off-screen → skip the pack + routing entirely (0 work); the re-entry renderFull re-seeds
      if (last && typeStampOf() !== last.typeStamp) { renderFull(); return; }   // pass-B f1: a setType swap must NEVER route to the cached opposite-kind pack (samePackX/bandMoved know nothing of the type)
      const flat = betaShown === 0 && yawShown === 0;
      const c = last ? getCoords() : null;
      if (c) {
        const viewMoved = c.viewStart !== last!.coords.viewStart || c.viewEnd !== last!.coords.viewEnd;
        const bandMoved = c.priceMin !== last!.coords.priceMin || c.priceMax !== last!.coords.priceMax;
        if (flat) {
          if (samePackX(c, last!)) {
            if (viewMoved || bandMoved) {
              // re-center BEFORE the margin runs out: if a pan brought the view within RECENTER_BARS of a pack edge that
              // can still EXTEND (not the data edge), re-pack WIDE (recentred) now → continuous panning never stalls AT
              // the edge. Data-edge guard (renderStart>0 / renderEnd<len−1): at series ends the margin is clamped, so the
              // view sits near that edge permanently → reuse there (no re-pack loop). Otherwise reuse the cached pack.
              const sLen = (getSeries() || {}).length || 0;
              const nearStart = c.viewStart - last!.packRange.renderStart < RECENTER_BARS && last!.packRange.renderStart > 0;
              const nearEnd = last!.packRange.renderEnd - c.viewEnd < RECENTER_BARS && last!.packRange.renderEnd < sLen - 1;
              if (viewMoved && (nearStart || nearEnd)) { _packWide = true; renderFull(); return; }   // re-center
              redrawCamera(); return;   // pan-within-pack / zoom-X / autoscale-Y → reuse
            }
          }
          // a PAN escaped the pack but the plot geometry is unchanged (slot/lodK/size/pads) → re-pack WIDE (overscan) so
          // the next pans reuse. The slot-EQUAL guard scopes this to a true pan: a ZOOM-X within the pack already reused
          // above (samePackX), and a zoom that ESCAPED the pack (slot changed) falls through to the NARROW renderFull
          // below — overscan-on-zoom isn't worth it (you don't zoom continuously the way you drag-pan).
          else if (viewMoved && c.slot === last!.coords.slot && (c.lodK || 1) === (last!.coords.lodK || 1)
                   && c.cw === last!.coords.cw && c.ch === last!.coords.ch && c.padX === last!.coords.padX
                   && c.padR === last!.coords.padR && c.padT === last!.coords.padT && c.chartH === last!.coords.chartH) { _packWide = true; }
        }
        // β/yaw>0 AUTOSCALE-Y: a pure band move (view UNCHANGED) reuses via redrawCamera (vp.Y at the reveal-expanded
        // band; the cached buffers cover the same bars). A VIEW move at β>0 is the reveal's RANGE job → renderFull below.
        // samePackX (the committed view ⊆ the cached reveal-extended pack) gates it; redrawCamera re-checks VPVR / drift /
        // reveal-range staleness (a stale ext → re-pack). An indicator/data change (no band move) → renderFull (re-collect).
        else if (bandMoved && !viewMoved && samePackX(c, last!)) { redrawCamera(); return; }
      }
      renderFull();
    },
    /** O(1) live-tick 3D update — called from createChart's live fast path. */
    renderLive() { if (!active || disposed) return; if (!_inView) { _missedRender = true; return; } renderLive(); },   // B cull: off-screen → skip the O(1) live update (the re-entry renderFull repaints the forming bar)
    setRotation(deg: number) { const b = clampBetaDeg(deg); noteOrient(b, yawShown); betaDeg = b; betaShown = b; cancelAnim(); savePrefs(); scheduleRedraw(); return betaDeg; },   // noteOrient BEFORE the mutation (the rising edge needs the pre-state) — F-c3 tilt-intent
    getRotation: () => betaDeg,
    setYaw(deg: number) { const y = clampYawDeg(deg); noteOrient(betaShown, y); yawDeg = y; yawShown = y; cancelAnim(); scheduleRedraw(); return yawDeg; },   // 2nd axis (session-only, not persisted); yaw-only twists ALSO need the 4× (depthFactor hypots both axes)
    /** P5 SPATIAL — the layout glue pushes the lifted-pane lane (plain SpatialDraw data; the
     *  producer resolved every camera-dependent datum at build). null/[] clears. Coalesced
     *  through the existing redraw scheduler — a pose tick costs ONE light redraw; at rest
     *  the lane simply rides whatever the chart posts next (rest-zero is structural). */
    setSpatialQuads(list: readonly SpatialDraw[] | null) {
      spatialQuads = list !== null && list.length > 0 ? list : null;
      if (active && !disposed) scheduleRedraw();
    },
    /** P5 SPATIAL — EVENT-TIME introspection for camera.unproject/zLimOf: EXACTLY what the
     *  posted frames ride (one builder, no drift). null before layout/first coords. */
    cameraParams() {
      const c = getCoords();
      return c && c.cw > 0 ? camParamsOf(c) : null;
    },
    /** DP-3 T2.4 silhouetteMorph — animate a candle-node type switch (outgoing→incoming DRAW STYLE) as a shape blend on
     *  the shared prism pack. The caller (index.setType) has already committed the new type; this drives only the transient
     *  animation + the steady commit. Reduced-motion / equal styles / inactive ⇒ an instant scheduleFull. */
    typeMorphTo,
    crossfadeTo,   // DP-3 T3-B: the type-switch crossfade (returns false ⇒ the caller keeps its instant path)
    getYaw: () => yawDeg,
    debugLastCount: () => (last ? last.count : 0),   // candle boxes packed last frame (LOD buckets when decimated) — tests/debug
    // step-3 perf observability (tests/debug): full = FULL re-packs (buildFrameInstances + collectOverlays + pack),
    // fast = frames served from the cached buffers via a vp rebuild only, NO re-pack — an autoscale-Y (vp.Y), a PAN
    // within the overscan margin (vp.X translate), OR a same-LOD ZOOM-X (vp.X scale). A pure such gesture at β=0 must
    // increment ONLY fast — the proof that the band/view/zoom move costs no re-pack.
    debugPackStats: () => ({ ..._packStats }),
    // B cull observability (tests/debug): debugPostCount = total sink posts (frame/redraw/clear/morph) — a scrolled-off
    // chart FREEZES it (0 worker work); scrolling back increments it (the re-seed). debugInView = the IntersectionObserver
    // state (false = culled). Together they prove the cull: off-screen → inView false + postCount frozen; back → both flip.
    debugPostCount: () => _postCount,
    debugInView: () => _inView,
    // F-c3 observability (tests/debug): tilt-intent prefetches fired at the orientation rising edge — the e2e proof
    // the gesture→msaaIntent wiring is LIVE (the prefetch itself is render-invisible: a missed intent only costs the
    // in-frame alloc hitch). Increments ONCE per flat→relief engagement, never on later moves of the same gesture.
    debugMsaaIntentCount: () => _msaaIntentCount,
    // B7 device-loss/boundary e2e seams (tests/debug — the get3D* family precedent):
    // debugKillDevice = LOCAL-SINK-ONLY (the worker owns its own device; false when a worker handle is
    // active or no local device is live). device.destroy() resolves device.lost (reason 'destroyed') and
    // deliberately does NOT pre-set disposed/swap `device` — watchDeviceLoss's guards treat those as
    // intentional teardown, and the kill wants the REAL loss branch (recovery, not the boundary).
    debugKillDevice: () => {
      if (workerHandle || !device) return false;
      try { device.destroy(); } catch (_e) { return false; }
      return true;
    },
    // debugKillWorker = the page-worker death path (state 4): the shared worker-client fail() broadcasts
    // 'unavailable' to every registered chart (the boundary) then terminates — the SAME code a real
    // worker error runs. False when no worker is live (local sink).
    debugKillWorker: () => debugKillWorker(),
    // S5 caching observability (tests/debug): collect = sub-pane re-collections (the windowValues pull + geometry +
    // packBatches), reuse = fast-path frames that served the CACHED pane packs (reusePaneDraws rebuilt only each vp). A
    // pan/zoom-abort/autoscale at β=0 with a banded pane must increment ONLY reuse (the proof the pane geometry is reused).
    debugPaneStats: () => ({ ..._paneStats }),
    // P5-B observability (tests/debug — the get3D* family precedent): the VP bin-group classes the LAST overlay
    // collect produced. Under a line/area DISPLAYED store with a volume:'updown' VPVR, ['vp-up','vp-dn'] proves
    // the RAW-direction threading (getRawSeries → rawBars → collectVolumeProfile dirBars) is LIVE end-to-end —
    // an aliased-only read degrades to ['vp-up'] (close−open ≡ 0). Empty when no VP instance is mounted.
    debugVpBinClasses: () => [..._lastVpClasses],
    debugDashLevels: () => [..._lastDashLevels],   // W3-3: per-GROUP instance counts at the last collect ([2,1] = VA pair, then POC — the 2D emit order)
    debugBoxChrome: () => (last && last.boxChrome ? { whiskerCount: last.boxChrome.whiskerCount, medianCount: last.boxChrome.medianCount, bodyAlpha: last.bodyAlpha ?? null } : null),   // D15: the chrome streams the redraw path re-posts (null = no box chrome cached)
    debugLastPrice: () => {   // W3-3: the resident line, decoded for the specs — price = the exact inverse through the pack origins (pins the whole value chain end to end)
      if (!last || !last.lastPrice || !last.viewport) return null;
      const lp = last.lastPrice; const rc = rawCloses();
      return { y: lp.data[1], price: valueToPrice(lp.data[1] + last.viewport.vOrigin, getScaleMode()), up: rc ? lastPriceDir(rc.close, rc.prevClose) : null, color: [...lp.color] };
    },
    // The price band the candles were last packed at (tests/debug). EQUALS the committed band at β=yaw=0 (the reveal
    // auto-zoom is gated on rotation → the flat view's Y is pixel-identical); a rotation that reveals drifting-price
    // history may EXPAND it (bounded). Lets a test pin the β=0-identity gate + the auto-zoom.
    debugRevealBand: () => (last && last.band ? { ...(last.widenedBand ?? last.band) } : null),   // widen p1 MED-2: under tilt+compare the scene packs at the UNION — cam.priceBand heads the §8 chain and must report it
    /** DP-5 P5 pictures — replace the image-mark set (data anchors + loaded bitmaps; the
     *  facade owns URL loading and version bumps). Renders on the next full frame. */
    setImageMarks(marks: Array<{ id: string; version: number; bitmap: ImageBitmap; t0: number; t1: number; pLo: number; pHi: number; opacity?: number }>) {
      imageMarksIn = Array.isArray(marks) ? marks.slice() : [];
    },
    /** D15 marker overlay — replace the resolved {bar, y} dot set (renders next full frame;
     *  the api door resolves categories → bars and validates BEFORE threading here). */
    setOverlayMarkers(pts: Array<{ bar: number; y: number }>) {
      overlayMarkersIn = Array.isArray(pts) ? pts.slice() : [];
    },
    /** TEXT-UNIFY S-B.3b — replace the GPU axis-label set (textBackend:'gpu'). The 2D
     * pass hands fresh labels BEFORE every 3D paint (full render and gesture relabel),
     * so the very next frame/redraw mounts them; empty/null clears the lane (the frame
     * key stays absent — byte-identical). The array is adopted, not copied (the producer
     * builds a fresh one per hand-off; the worker post structured-clones anyway). */
    setChromeText(labels: readonly TextLabel[] | null) {
      chromeTextIn = Array.isArray(labels) && labels.length > 0 ? labels : null;
    },
    /** S-D.1 — the GPU-label ORACLE (tests/debug; the debugRevealBand pattern): the CURRENT
     * stashed label set, or null when the lane is silent (svg voice / tilt / fallback).
     * Display-only, never authoritative (the labels derive from the CPU models; this just makes
     * the lane's mounted state observable to e2e specs without reading pixels).
     * COPIES, like radial's twin and for the same reason: several producers POOL their TextLabel
     * objects and rewrite them in place per frame (the badge since S-D.2, the ③ data labels since
     * their door), so handing out the live objects gives a caller a view that mutates under it —
     * a "before" read compared against an "after" read then reports a delta of ZERO, which is a
     * passing test measuring nothing. A debug-only surface: the copy costs nothing where it
     * matters (never a frame path) and closes a trap already stepped in twice. */
    debugTextLabels: () => (chromeTextIn ? chromeTextIn.map((l) => ({ ...l })) : null),
    /** DP-5 §0 annotations — replace the constant/freeform line set (renders next full frame). */
    setAnnotationLines(lines: AnnotationLine[]) {
      annotationLinesIn = Array.isArray(lines) ? lines.slice() : [];
    },
    /** ② axis-bands — replace the under-data band set (renders next full frame; redraws re-bake). */
    setAnnotationBands(bands: AnnotationBand[]) {
      annotationBandsIn = Array.isArray(bands) ? bands.slice() : [];
    },
    // Reflow morph debug (T1 variety): the deck preset in flight + the spread of per-candle progress the LAST
    // rendered morph frame fed the GPU. pSpread > 0 ⇒ a staggered preset's wave reached the candles (≠ a single
    // linear lockstep); pSpread === 0 ⇒ a uniform preset (or a gt extreme); −1 ⇒ no per-candle progress (the
    // uniform-linear fallback). null when no morph is in flight.
    debugMorph: () => {
      if (!morph) return null;
      const pb = morph.pBuf; let spread = -1;
      if (pb && pb.length) { let lo = Infinity, hi = -Infinity; for (let i = 0; i < pb.length; i++) { const v = pb[i]; if (v < lo) lo = v; if (v > hi) hi = v; } spread = hi - lo; }
      // surplus = the last frame's collapse+fade pass for the unmatched oldest candle(s) (K>1 ±1-bucket mismatch);
      // count>0 ⇒ the surplus is animating (not snapping). srcCount/tgtCount expose the mismatch for tests/debug.
      return { plan: morph.plan ? { ...morph.plan } : null, pSpread: spread, srcCount: morph.srcCount, tgtCount: morph.tgtCount, surplus: morph._lastSurplus || null, ovDraws: morph.ovDraws || 0 };
    },
    // Last frame's on-chart line-slab border opacities (tests/debug): a flat3d ("transparent in 3D") line drops
    // its border to SLAB_DEPTH_ALPHA (0.6); an opaque line keeps the 2D stroke alpha (~1). Lets a test confirm
    // the per-instance toggle actually reached the render. [] when no overlays were built.
    debugSlabAlphas: () => (lastOverlays && lastOverlays.slabs ? lastOverlays.slabs.batchU.map((u) => u.lineAlpha) : []),
    // Last 3D frame's overlay batch counts (tests/debug): lines (VP-ref VAH/VAL/POC), tubes (glass bands), slabs
    // (EMA/indicator relief lines), bandEdges (band upper/mid/lower edge strokes), dots (SAR billboards). Lets a test
    // confirm a band emits its 3 edge lines (upper+mid+lower), not just the tube+mid. {0,…} when none were built.
    debugOverlayCounts: () => ({
      dashLevels: lastOverlays ? lastOverlays.dashLevels.length : 0,   // W3-3: dashed-level GROUPS (≠ instances — see debugDashLevels)
      tubes: lastOverlays ? lastOverlays.tubes.ranges.length : 0,
      slabs: lastOverlays ? lastOverlays.slabs.ranges.length : 0,
      bandEdges: lastOverlays ? lastOverlays.bandEdges.ranges.length : 0,
      dots: lastOverlays ? lastOverlays.dots.ranges.length : 0,
      tris: lastOverlays ? lastOverlays.tris.ranges.length : 0,
      footprints: lastOverlays ? lastOverlays.footprints.ranges.length : 0,
      boxes: lastOverlays ? lastOverlays.boxes.ranges.length : 0,
      slabFloats: lastOverlays ? lastOverlays.slabs.buf.length : 0,   // total slab geometry size — GROWS when Phase-2 reveals more bars (the overlay extends onto them)
    }),
    // Total SAR-dot billboards the last 3D frame drew (tests/debug): >0 confirms dots render as camera-facing
    // billboards (6 verts × DOT_FLOATS each), not flat-on-plane quads. Triangle fractal markers are NOT counted
    // here (they're a separate `tris` family/pipeline). Reads the packed dots buf (length / floats-per-dot).
    debugDotCount: () => (lastOverlays && lastOverlays.dots ? (lastOverlays.dots.buf.length / (DOT_FLOATS * 6)) | 0 : 0),
    // Count of Ichimoku cloud footprint batches the last frame built (tests/debug): >0 confirms the depth-shadow is
    // wired (geometry is camera-independent so the batch exists at any tilt; the ×depthFactor fade makes it invisible at β=0).
    debugFootprintCount: () => (lastOverlays && lastOverlays.footprints ? lastOverlays.footprints.ranges.length : 0),
    // DATA-SPACE overlay parity (tests/debug): re-collect the data-space families BOTH ways at the last committed
    // frame — DATA-space (the cached Viewport) baked back to px, vs PIXEL directly — and return the max abs vertex
    // diff. Proves the px→data inverse + the shader's data→px forward round-trip to the SAME pixels (a no-op flip at
    // the committed view) → sub-pixel (~1 ULP). Covers footprint/tube/dots/tri AND slabs/bandEdges (their endpoints).
    // null when no data-space frame is cached. lineScale=null ⇒ slab ds=1 in BOTH paths (so only x/y differ, by the
    // round-trip); ds is identical, not compared for drift.
    debugFacileOverlayParity: () => {
      if (!last || !last.viewport) return null;
      // Use the band the VIEWPORT was actually built at (last.band = axisCoords' band) for BOTH paths — under a tilt
      // reveal the auto-zoom EXPANDS the band, so last.viewport ≠ last.coords' band; the pixel yOf must match the
      // viewport's band or the round-trip (data→px) vs pixel diverges by the band shift (not a production issue —
      // renderFull always pairs axisCoords WITH its viewport; this only aligns the debug comparison).
      const c = last.band ? { ...last.coords, priceMin: last.band.priceMin, priceMax: last.band.priceMax } : last.coords;
      const dataB = bakeOverlaysToPixel(collectOverlayItems(c, null, undefined, c, last.viewport).families, last.viewport);
      const px = collectOverlayItems(c, null, undefined, c, null).families;
      let maxDiff = 0;
      const cmp = (A: any[], B: any[], key: 'positions' | 'center') => {
        for (let n = 0; n < Math.min(A.length, B.length); n++) { const a = A[n][key], b = B[n][key]; for (let i = 0; i < Math.min(a.length, b.length); i++) { const d = Math.abs(a[i] - b[i]); if (d > maxDiff) maxDiff = d; } }
      };
      cmp(dataB.footprints, px.footprints, 'positions'); cmp(dataB.tubes, px.tubes, 'positions');
      cmp(dataB.dots, px.dots, 'center'); cmp(dataB.tris, px.tris, 'positions');
      cmp(dataB.slabs, px.slabs, 'positions'); cmp(dataB.bandEdges, px.bandEdges, 'positions');
      return maxDiff;
    },

    listZSources: () => listZSources(getInstances(), registryOf, instSeriesKey, labelOf, getRegistryIds ? getRegistryIds() : null),
    getZSource: () => zSourceId,
    setZSource(id: string) { if (id === zSourceId) return; zSourceId = id; anchor = null; syncDepthSpec(); savePrefs(); scheduleFull(); },
    getConfig: () => ({ ...config }),
    setConfig(patch: any) {
      if (!patch) return;
      if (patch.depthScale != null && Number.isFinite(patch.depthScale)) config.depthScale = Math.max(0.02, Math.min(1.0, patch.depthScale));
      if (patch.tubeDepth != null && Number.isFinite(patch.tubeDepth)) { config.tubeDepth = Math.max(0.1, Math.min(3, patch.tubeDepth)); lastOverlays = null; bumpRenderGeneration(); }   // geometry depends on it → rebuild (new worker cache generation)
      if (patch.lineDepth != null && Number.isFinite(patch.lineDepth)) config.lineDepth = Math.max(0, Math.min(60, patch.lineDepth));   // slab depth is a uniform — no rebuild needed
      if (patch.lineDepthMode === 'flat' || patch.lineDepthMode === 'source') { config.lineDepthMode = patch.lineDepthMode; lastOverlays = null; bumpRenderGeneration(); }   // the per-point scale is baked into the slab geometry → rebuild (new worker cache generation)
      if (patch.normMode) config.normMode = patch.normMode;
      if (patch.normWindow) config.normWindow = patch.normWindow;
      if (patch.normMode || patch.normWindow) anchor = null;   // extrema basis changed → recompute
      if (typeof patch.scatterColorByZ === 'boolean') config.scatterColorByZ = patch.scatterColorByZ;   // §3.4 color-by-z (p1 F3): a resolve-time read — the scheduleFull below re-derives the m3dSpec; session-only (savePrefs has no field for it, per the config comment)
      savePrefs();
      scheduleFull();
    },
    /** Drop the cached anchored extrema + overlay geometry/colours (asset/tf or instance add/remove/cfg
     * edit) so the next frame re-pulls and re-resolves. */
    invalidate() { anchor = null; lastOverlays = null; lastPaneDraws = null; bumpRenderGeneration(); ovColorCache.clear(); ovFillCache.clear(); if (active) scheduleFull(); },   // drop the pane cache too (a data/instance/cfg change restyles or re-values the panes) — in lockstep with lastOverlays; the new worker cache generation stops a racing redraw reusing the stale worker buffer
    // ── asset-switch candle reflow (T1) — driven by chart/candle-reflow.ts (no-ops when 3D is OFF) ──
    isMorphing: () => !!morph,
    isTypeMorphing: () => !!typeMorph,   // DP-3 T2.4: a candle-node type-switch morph (style and/or data axis) is in flight (tests/debug)
    // DP-3 T2.4 Phase B — HOST-side abort of an in-flight type morph (index.setScaleMode): fromBand + the lerp
    // scratch were captured in the OUTGOING scale space (priceMin/priceMax are scale-space — log values in log
    // mode), so a log↔linear toggle mid-morph would blend two different coordinate spaces in the band lerp and
    // fling the candles off-band until settle. Cancel + settle-now instead (the reflow.abort precedent: "the
    // morph's closures captured the OLD mode → abort, settle in the new one, no pop"). scheduleFull repaints the
    // steady committed frame for a DIRECT caller; setScaleMode's own re-render would land it anyway.
    cancelTypeMorph: () => { cancelTypeMorph(); if (active && !disposed) scheduleFull(); },
    lastMorphOvDraws: () => _lastMorphOvDraws,   // debug/test: the PEAK overlay-draw count of the last morph (race-free vs per-tick polling)
    lastMorphSrcCount: () => _lastMorphSrcCount,   // debug/test: the committed-slice srcCount of the last morph (race-free vs per-tick polling)
    lastMorphPlan: () => (_lastMorphPlan ? { ..._lastMorphPlan } : null),   // debug/test: the persisted deck plan of the last morph (race-free vs the transient morph.plan)
    lastMorphProg: () => ({ n: _lastMorphProg.n, ticks: _lastMorphProg.ticks.map((t) => ({ ...t })) }),   // debug/test: the per-tick (gt, stagger-span) log of the last morph (copies — callers can't mutate the log)
    morphSeq: () => _morphSeq,   // debug/test: count of STARTED morphs — "did the last switch morph?" for settle-time readers
    /** F4 region ASSIGNMENT (RendererHost.region — B3): route the layout-cell list to the live sink
     *  (worker message / local renderer.region). A LAYOUT-CHANGE call — the sink applies it between
     *  frames, never mid-pass. No sink yet (GPU init pending / 3D never activated) is a producer-
     *  ORDERING bug at this seam → deterministic throw (the LM owns that ordering at P-layout). */
    setRegions(list: readonly { id: string; rect: { x: number; y: number; w: number; h: number } }[] | null) {
      if (disposed) throw new Error('mode3d.setRegions: disposed');
      if (workerHandle) { workerHandle.region(list); return; }
      if (renderer) { renderer.region(list); return; }
      throw new Error('mode3d.setRegions: no renderer sink (GPU init pending or 3D inactive)');
    },
    beginMorph() { beginMorph(); },
    captureMorphTgt(tgtSeries: any) { captureMorphTgt(tgtSeries); },
    setMorphPlan(plan: any, progressFn: any) { setMorphPlan(plan, progressFn); },
    renderMorph(gt: number) { if (active && !disposed) renderMorph(gt); },
    endMorph() { endMorph(); },
    dispose() {
      if (disposed) return;
      disposed = true; active = false;
      try { if (typeof setDepthZSource === 'function') setDepthZSource(null); } catch (_e) {}   // free the hidden engine spec
      if (io) { try { io.disconnect(); } catch (_e) {} io = null; }   // B cull: stop observing `el` (the chart is torn down)
      cancelAnim();
      cancelTypeMorph();   // DP-3 T2.4: drop any in-flight type morph rAF on teardown
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      try { if (workerHandle) workerHandle.unregister(); } catch (_e) {}   // WORKER sink: free THIS chart's worker-side GPU resources (renderer + surface); the shared device + the worker stay (page singleton)
      workerHandle = null;
      if (msaaPolicy) { msaaPolicy.dispose(); msaaPolicy = null; }   // F-c3: cancel the pending release timer BEFORE the surface goes (a late fire would no-op, but never leave a live timer)
      try { if (renderer) renderer.dispose(); } catch (_e) {}   // LOCAL sink: free the renderer's buffers FIRST…
      try { if (surface) surface.dispose(); } catch (_e) {}     // …then the surface textures + canvas context…
      try { if (device) device.destroy(); } catch (_e) {}       // …then the device LAST (frees pipelines/modules + the device itself)
      renderer = null; surface = null; device = null;
      canvas.remove();
      if (hideStyle) { hideStyle.remove(); hideStyle = null; }   // drop the auto-sync hide <style>
      if (paneHideStyle) { paneHideStyle.remove(); paneHideStyle = null; }   // étape 5 S3b-2: drop the sub-pane hide <style> too
      // Drop every retained reference so the disposed controller frees its memory immediately, not only when
      // the host createChart closure is itself GC'd (createChart calls dispose() but keeps the mode3d var):
      // the cached instance/overlay Float32Arrays (last/lastOverlays*/morph can be MBs) + the .time-axis node
      // the relabel memo pins. (Same per-lifecycle-leak discipline as the host's indicators.dispose() Worker.)
      axisMemoG = null; axisMemoKey = '';
      priceAxisMemoG = null; priceAxisMemoKey = '';
      last = null; lastOverlays = null; lastOverlaysRaw = null; lastPaneDraws = null; morph = null; colors = null; fullOut = null; fillOut = null;   // fillOut rides the same drop (revue C: a disposed controller must not pin the grown AREA fill scratch)
      lerpScratch = null; lerpScratchOwner = null;   // DP-3 T2.4 Phase B: the data-morph lerp columns (4×n f64) + the owner→fromSeries chain (the outgoing OHLC store) ride the same drop
      lastMainDraw = null;   // T3-B: the crossfade SRC stash (scratch refs) rides the drop too
      ovColorCache.clear(); ovFillCache.clear();
    },
  };
}
