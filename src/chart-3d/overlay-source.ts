// src/chart-3d/overlay-source.ts — PURE: enumerate on-chart overlay instances, classify into archetypes
// (LINE incl. step rails + X-shifted lines / BAND glass tube / CLOUD Ichimoku Kumo / ZIGZAG connected line /
// MARKERS→dots / PROFILE→Volume-Profile depth bins), pull each instance's series for the EXACT rendered
// window via the host zSeries (THE H1 CONTRACT: cols[k][j] ↔ bar viewStart+j), and convert to pixel-space
// geometry (NaN/log-safe, LOD-stride-matched to the candle pack so overlays track the boxes at any zoom).
// The browser layer (overlay-geometry + the GL renderer wired in mode3d) turns this into vertex buffers
// and resolves colours. Mirrors z-source/mode3d-core conventions; node-tested.
//
// Output:
//   lines: [{ key, type, name, cls, cfgColor, flat3d, segments:number[][] }]  each segment = flat [x0,y0,ds0,x1,y1,ds1,…] px (ds = per-point depth scale)
//   bands: [{ key, type, cssClass, cfgColor, upperCls, midCls, lowerCls, isCloud?, bars:(null | {x,yU,yMid,yL})[] }]  isCloud=true ⇒ an Ichimoku Kumo run (drives the depth-shadow footprint)
//   dots:  [{ key, type, name, cls, shape, points:{x,y}[] }]  MARKERS (SAR dots / Williams-Fractal triangles) → flat marker geometry (dot/triVertices), z=0; colour BY CLASS
//   vp:    [{ key, type, kind:'bins'|'line', cls, bins?:{x0,x1,yT,yB,z}[], seg?:[x0,y0,x1,y1] }]  Volume-Profile depth bins (extruded boxes) + VAH/VAL/POC lines
//   capped: boolean                                                LOD-bucketed or stride-capped (decimated)
//   hideKeys: Array<{key,cls}>   the 2D paths the caller must hide in 3D — INSTANCE-SCOPED (EXACTLY the redrawn set → nothing vanishes)
// `cls` = the series CSS class (sd.cssClass); `cssClass`/`upperCls`/`midCls`/`lowerCls` = the band fill +
// per-edge classes; `cfgColor` = cfg.color or null — the browser layer resolves to RGB+α via a cached probe.
// A BAND emits ONE record (the geometry layer draws its 3 edge/centre lines in T7a, the glass tube in T7b).
// maChannel (3 lines, no def.band) → 3 LINE records. A CLOUD (def.cloud, Ichimoku Kumo) → bicolour X-shifted
// tube runs in `bands` (T7c) + its tenkan/kijun/chikou as LINEs. STEP rails (pivots) + X-shifted lines
// (Alligator) → LINEs; ZigZag → a connected LINE (collectZigzag); markers (SAR dots + Williams-Fractal
// triangles) → `dots` (collectMarkers); profile (Volume Profile) → `vp` depth bins (collectVolumeProfile).
// Every on-chart overlay now pivots in 3D (no overlay stays 2D-flat).

import { MAX_INSTANCES } from '../chart-render/instance-buffer.ts';
import { binProfile } from '../chart-render/drawings/volume-profile-core.ts';   // shared VP binning kernel (same as the 2D profileRects)
import { priceToValue, type ScaleMode } from '../chart-render/price-scale.ts';   // DATA-space value (price→log|linear) for the viewport-folded overlays — the SAME seam buildFrameInstances uses for candles
import { defOffsetOf } from './mode3d-core.ts';   // #14a — the def-level causal display offset (def.offset), shared with the pane/provider twins

const VP_BIN_DEPTH = 28;   // CSS px — the heaviest Volume-Profile bin's depth-lift toward the viewer (collapses at β=0)

const clampN = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

// The dynamic host accessors threaded through the collectors. The registry `def` + `inst` are the host's
// data-driven shapes (the registry spec / a stored indicator instance) — `any` mirrors their JSDoc `*`.
type YOf = (price: number) => number;
type ZSeries = (keys: string[], a: number, b: number) => any;
type InstSeriesKey = (instanceKey: string, seriesName: string) => string;
type AddHide = (cls: string) => void;
// A cloud tube vertex (a real Senkou bar or a synthesised crossover pinch) — explicit so the run/pinch read
// chain has a fixed type instead of self-referential inference (the `flush` closure mutates `run`, so SNC
// re-derives `run`'s element from each `run = [pinch]` assignment → prev→px→pinch→run cycles → TS7022).
type CloudBar = { x: number; yA: number; yB: number; yU: number; yMid: number; yL: number };

// Series types the LINE-FAMILY loop doesn't handle (they're not plain/step/x-shifted price polylines), each
// owned by its own collector: ZigZag → collectZigzag (connect-across-gaps line); markers (SAR dots +
// Fractal triangles) → collectMarkers (dot/triangle quads); profile (Volume Profile) → collectVolumeProfile
// (depth bins). STEP rails (pivots) + X-shifted
// lines (Alligator) ARE in the LINE family. Listed here so they don't ALSO flow through the plain-line path.
const LINE_FAMILY_SKIP = new Set(['markers', 'zigzag', 'profile']);

/**
 * Does this indicator emit a flat3d-bearing slab LINE in 3D (the depth slab whose border honours cfg.flat3d)? This
 * is the SINGLE predicate the UI uses to offer the per-instance "transparent in 3D" toggle, so it MUST match the
 * LINE-family emission below EXACTLY (else the toggle drifts from what's drawn). TRUE for any non-band,
 * non-passthrough on-chart overlay with ≥1 series that becomes a slab line: a plain price line OR a STEP rail
 * (pivots) OR an X-shifted line that is NOT a cloud edge (Alligator — a cloud's own Senkou edges are drawn as the
 * tube, not a slab) OR a ZigZag. Markers (SAR → flat dot quads) + profile (VP → depth bins) DON'T carry flat3d, so
 * they're excluded. Bands (glass tubes, ignore flat3d) are excluded. `def` = the registry def.
 */
export function producesLine3DOverlay(def: any): boolean {
  if (!def || def.passthrough || def.mode !== 'overlay' || !def.series || def.band) return false;
  const cloudEdges = def.cloud ? new Set([def.cloud.upper, def.cloud.lower]) : null;
  return def.series.some((sd: any) => {
    if (!sd) return false;
    if (sd.type === 'zigzag') return true;                              // collectZigzag → flat3d slab line
    if (sd.type === 'markers' || sd.type === 'profile') return false;  // dots / VP bins — no flat3d
    if (sd.xShift) return !(cloudEdges && cloudEdges.has(sd.name));     // Alligator (cloud edges → tube, not a slab)
    return true;                                                       // plain line OR step rail → pushLine slab
  });
}

/** Clamp+round an X-shift param using the registry bounds (def.params[field]) — no engine call needed. */
function shiftParam(def: any, field: string, cfg: any): number {
  let v = Math.round(Number((cfg && cfg[field]) != null ? cfg[field] : (def.defaults && def.defaults[field]) || 0));
  if (!Number.isFinite(v)) v = 0;
  const pb = def.params && def.params[field];
  if (pb) v = Math.max(pb.min != null ? pb.min : 0, Math.min(pb.max != null ? pb.max : v, v));
  return v < 0 ? 0 : v;
}

/** #8 — the CONST per-series X-shift (flux definition offsets : ichimoku senkou +disp / chikou −disp,
 * fractal −2). SIGNED (<0 draws into the past) ; defensive ±500 clamp mirrors the 2D host + flux
 * MAX_OFFSET_BARS. 0/absent → 0 (native series never carry it). */
function constShift(sd: any): number {
  const v = Number(sd && sd.xShiftConst) | 0;
  return v ? Math.max(-500, Math.min(500, v)) : 0;
}

/**
 * Build the Ichimoku Kumo CLOUD (T7c) as bicolour tube runs pushed into `bands`. The cloud is projected
 * forward by `displacement` bars: a screen column at raw bar `col.bar` shows the edges from bar col.bar−shift,
 * so we pull [viewStart−shift, viewEnd−shift] and sample at (col.bar−shift). Each same-sign run (Senkou A≥B =
 * bull) becomes one tube record coloured by up/down class; the crossover joins both runs so the tube pinches
 * (ry→0) and flips colour at the cross. A NaN breaks a run. Driven by the SAME display `cols` as the candles
 * (raw bars or LOD bucket centres) so the cloud tracks the boxes at any zoom. `addHide` hides a 2D class FOR
 * THIS instance (instance-scoped).
 */
function collectCloud(
  inst: any, def: any,
  ctx: { viewStart: number; viewEnd: number; cols: Array<{ x: number; bar: number }>; shift: number; yOf: YOf; instSeriesKey: InstSeriesKey; zSeries: ZSeries },
  bands: any[], addHide: AddHide,
): void {
  const cl = def.cloud;
  const { viewStart, viewEnd, cols, yOf, instSeriesKey, zSeries } = ctx;
  const shift = ctx.shift;                                     // computed at the call site — the SAME value that built ctx.cols (source-grid under shift, (e)-rest fix)
  const a = Math.max(0, viewStart - shift);
  const b = viewEnd - shift;
  if (b < a) return;
  const aK = instSeriesKey(inst.key, cl.upper), bK = instSeriesKey(inst.key, cl.lower);
  const r = zSeries([aK, bK], a, b);
  if (!r || !r.ok || !r.cols) return;                          // uncomputed → leave the 2D cloud visible (hide only on success)
  const SA = r.cols[aK], SB = r.cols[bK];
  if (!SA || !SB) return;
  // hide the 2D cloud fill + senkou edge lines ONLY now (after a successful pull) so a transient uncomputed
  // frame keeps its 2D fallback instead of blinking the Kumo out — matches the band path's hide-on-success.
  if (cl.upClass) addHide(cl.upClass);
  if (cl.downClass) addHide(cl.downClass);
  for (const sd of def.series) if (sd.xShift && sd.cssClass) addHide(sd.cssClass);
  let run: CloudBar[] | null = null, runBull = false;
  // cloud runs are bicolour BY CLASS (up/down) — never tinted by cfg.color, so the bull/bear semantics win.
  const flush = () => { if (run && run.length >= 2) bands.push({ key: inst.key, type: inst.type, cssClass: runBull ? cl.upClass : cl.downClass, cfgColor: null, upperCls: null, midCls: null, lowerCls: null, isCloud: true, bars: run }); run = null; };
  for (let k = 0; k < cols.length; k++) {
    const col = cols[k];
    // (e)-rest fix: under shift, ctx.cols are SOURCE-grid columns (col.bar = the source rep, x = display of
    // sourceCentre+shift — the 2D shiftedSamples grid at every lodK); at shift 0 they are the display cols and
    // col.bar − a ≡ the historical (col.bar − 0) − viewStart read. Out-of-pull → break the run (2D clip).
    const m = col.bar - a;                                     // source rep − pull start (shift 0: bar − viewStart, the historical read verbatim)
    if (m < 0 || m >= SA.length) { flush(); continue; }        // off the pulled window → break the run
    const yA = yOf(SA[m]), yB = yOf(SB[m]);
    if (!Number.isFinite(yA) || !Number.isFinite(yB)) { flush(); continue; }   // warm-up / log≤0 → break the run
    const bull = SA[m] >= SB[m];
    // yU = the UPPER edge (the higher-PRICE senkou), yL = the lower. Pick by the raw price (bull = SA≥SB), NOT by
    // Math.min/max of the mapped coord — min/max picks the opposite extreme in DATA space (value, y-up) vs PIXEL
    // (y-down), which would mis-label yU/yL under the step-4 fold. Byte-identical in pixel (the higher-price senkou
    // IS the min-y there). The tube is immune (it averages yU/yL), but the footprint strip uses them directly.
    const yU = bull ? yA : yB, yL = bull ? yB : yA;
    const bar = { x: col.x, yA, yB, yU, yMid: (yA + yB) / 2, yL };
    if (run && bull !== runBull) {
      // sign change → a shared PINCH (ry→0) at the TRUE Senkou A=B intersection (linear), matching the 2D
      // cloud's exact twist x — not the bar midpoint. ts = where (A−B) crosses zero between prev and this bar.
      // Every REAL bar keeps its own colour (no shared-bar mis-colour — fixes the trailing-flip edge).
      const prev: CloudBar = run[run.length - 1];
      const dP = prev.yA - prev.yB, dC = bar.yA - bar.yB;
      const ts = (dP - dC) !== 0 ? clampN(dP / (dP - dC), 0, 1) : 0.5;   // degenerate (parallel) → midpoint
      const px = prev.x + (bar.x - prev.x) * ts;
      const py = prev.yA + (bar.yA - prev.yA) * ts;   // = prev.yB + ts·(yB−prev.yB) at the crossover
      const pinch = { x: px, yA: py, yB: py, yU: py, yMid: py, yL: py };
      run.push(pinch); flush();
      run = [pinch]; runBull = bull;
    }
    if (!run) { run = []; runBull = bull; }
    run.push(bar);
  }
  flush();
}

/**
 * Build a ZigZag overlay (sparse: NaN except at swing pivots) as ONE connected slab polyline. Pulls the FULL
 * series [0, n−1] so the pivots JUST OUTSIDE the view drive the entry/exit segments (clipped to the view edges by
 * value interpolation) — mirrors chart/indicators-host.ts zigzagPath exactly. A log-invalid price (y NaN) is
 * DROPPED but the line stays continuous (no break), like the 2D path. Pivots sit at their EXACT bar X
 * (padX+(bar−viewStart+0.5)·slot) — consistent with the LOD bucket centres (slot is per-raw-bar).
 */
function collectZigzag(
  inst: any, def: any,
  ctx: { viewStart: number; viewEnd: number; padX: number; slot: number; packOrigin: number | null; yOf: YOf; instSeriesKey: InstSeriesKey; zSeries: ZSeries; seriesLen: number; lineScale: ArrayLike<number> | null },
  lines: any[], addHide: AddHide,
): void {
  const sd = def.series.find((s: any) => s.type === 'zigzag');
  if (!sd) return;
  const { viewStart: rs, viewEnd: re, padX, slot, packOrigin, yOf, instSeriesKey, zSeries, seriesLen, lineScale } = ctx;
  const n = seriesLen;
  const key = instSeriesKey(inst.key, sd.name);
  const r = zSeries([key], 0, n - 1);                          // FULL span — off-window pivots feed the entry/exit
  if (!r || !r.ok || !r.cols) return;                          // uncomputed → leave the 2D zigzag visible
  const arr = r.cols[key];
  if (!arr) return;
  const xb = packOrigin != null ? (i: number) => i - packOrigin : (i: number) => padX + (i - rs + 0.5) * slot;   // DATA (bar − packOrigin) or PIXEL
  const vi: number[] = [], vv: number[] = [];                  // VISIBLE pivots (bar, value)
  for (let i = rs; i <= re; i++) { const v = arr[i]; if (Number.isFinite(v)) { vi.push(i); vv.push(v); } }
  let loI = -1, loV = 0; for (let i = rs - 1; i >= 0; i--) { if (Number.isFinite(arr[i])) { loI = i; loV = arr[i]; break; } }
  let hiI = -1, hiV = 0; for (let i = re + 1; i < n; i++) { if (Number.isFinite(arr[i])) { hiI = i; hiV = arr[i]; break; } }
  const pts: Array<{ b: number; v: number }> = [];            // {bar (may be a clipped rs/re), value}
  const fI = vi.length ? vi[0] : hiI, fV = vi.length ? vv[0] : hiV;
  if (loI >= 0 && fI > rs) { const t = (rs - loI) / (fI - loI); pts.push({ b: rs, v: loV + t * (fV - loV) }); }   // entry, clipped to rs
  for (let k = 0; k < vi.length; k++) pts.push({ b: vi[k], v: vv[k] });
  const lI = vi.length ? vi[vi.length - 1] : loI, lV = vi.length ? vv[vv.length - 1] : loV;
  if (hiI >= 0 && lI >= 0 && lI < re) { const t = (re - lI) / (hiI - lI); pts.push({ b: re, v: lV + t * (hiV - lV) }); }   // exit, clipped to re
  const seg: number[] = [];
  for (const p of pts) {
    const y = yOf(p.v);
    if (!Number.isFinite(y)) continue;                         // drop a log-invalid point, keep the polyline continuous (2D parity)
    const j = clampN(Math.round(p.b), rs, re) - rs;            // depth at the pivot's display column
    const ds = lineScale ? (Number.isFinite(lineScale[j]) ? Math.abs(lineScale[j]) : 0) : 1;
    seg.push(xb(p.b), y, ds);
  }
  if (seg.length >= 6) {   // ≥2 points → a drawable slab; only then hide the 2D zigzag (else it would vanish)
    lines.push({ key: inst.key, type: inst.type, name: sd.name, cls: sd.cssClass || null, cfgColor: (inst.cfg && inst.cfg.color) || null, flat3d: !!(inst.cfg && inst.cfg.flat3d), segments: [seg] });
    addHide(sd.cssClass);
  }
}

/**
 * Build MARKER overlays as per-bar marker CENTRES — DOT (SAR) AND TRIANGLE (Williams Fractals) shapes. One
 * marker per display column with a finite value (sampled at col.j — the SAME column grid as the candles, so
 * markers track the boxes at any zoom). The browser layer turns each centre into marker geometry: dotVertices →
 * a camera-facing billboard (drawDots); triVertices → a flat-on-plane triangle (drawTri) at the
 * ±TRI_GAP/TRI_H offset + orientation the 2D markersPath uses. The CENTRE is the on-bar value (high/low →
 * yOf) for ALL shapes; the ±offset belongs to the GEOMETRY layer (triVertices), so a 'dot' and a 'triangle'
 * record both carry on-bar centres — collectMarkers stays shape-agnostic and just threads sd.shape through.
 * Pulls the windowed series [viewStart,viewEnd] (markers are per-bar/sparse-per-bar, not connected lines).
 */
function collectMarkers(
  inst: any, def: any,
  ctx: { viewStart: number; viewEnd: number; cols: Array<{ x: number; j: number; bar: number }>; colsFor: (sh: number) => Array<{ x: number; j: number; bar: number }>; seriesLen: number; yOf: YOf; instSeriesKey: InstSeriesKey; zSeries: ZSeries },
  dots: any[], addHide: AddHide,
): void {
  const { viewStart, viewEnd, colsFor, seriesLen, yOf, instSeriesKey, zSeries } = ctx;
  for (const sd of def.series) {
    if (sd.type !== 'markers') continue;                         // dot (SAR) AND triangle (Fractals) markers — both pivot in 3D
    // #8 : const X-shift (flux williamsFractal −2 : the confirmed signal sits ON the fractal bar).
    // (e)-rest fix: pull the SHIFTED source window and walk SOURCE-grid columns (colsFor(sh) — the 2D
    // shiftedSamples grid at every lodK; sh=0 keeps the shared display cols + the historical pull, byte-identical).
    const sh = constShift(sd);
    const sa = Math.max(0, viewStart - sh), sb = Math.min(viewEnd - sh, seriesLen - 1);
    if (sb < sa) continue;
    const key = instSeriesKey(inst.key, sd.name);
    const r = zSeries([key], sa, sb);
    if (!r || !r.ok || !r.cols) continue;                        // uncomputed → leave the 2D markers visible
    const arr = r.cols[key];
    if (!arr) continue;
    const mCols = colsFor(sh);
    const points: Array<{ x: number; y: number }> = [];
    for (let k = 0; k < mCols.length; k++) { const col = mCols[k]; const jj = col.bar - sa; if (jj < 0 || jj >= arr.length) continue; const y = yOf(arr[jj]); if (Number.isFinite(y)) points.push({ x: col.x, y }); }
    if (points.length) {   // only hide the 2D markers once at least one 3D marker is drawn (else nothing redrawn → don't vanish)
      dots.push({ key: inst.key, type: inst.type, name: sd.name, cls: sd.cssClass || null, shape: sd.shape || 'dot', points });   // colour BY CLASS (2D markers ignore cfg.color); shape drives the 3D geometry
      addHide(sd.cssClass);
    }
  }
}

/**
 * Build the VOLUME PROFILE (VPVR) — a viewport-anchored horizontal histogram — as 3D depth bins. Mirrors the 2D
 * profileRects (chart/indicators-host.ts): the SAME shared binProfile kernel, the SAME PIXEL-space binning
 * (rows uniform on screen), the SAME edge anchor + width% + up/down split + value-area / POC. The 3D twist: each
 * bin is LIFTED toward the viewer by z ∝ its volume, so at β=0 (depthFactor 0) it collapses to the EXACT 2D
 * width-histogram (parity) and tilting reveals the depth dimension. Needs the RAW per-bar volume + OHLC (ctx.vol /
 * ctx.bars) — profile forces a FULL-span pull so the series index is ABSOLUTE (aligned to bars/vol). Emits, into
 * `vp`, per-colour bin groups ({kind:'bins', cls, bins}) + the VAH/VAL/POC reference lines ({kind:'line', cls, seg}).
 */
function collectVolumeProfile(
  inst: any, def: any,
  ctx: { viewStart: number; viewEnd: number; coords: any; yOf: YOf; instSeriesKey: InstSeriesKey; zSeries: ZSeries; seriesLen: number; bars: any; rawBars?: any; vol: ArrayLike<number> },
  vp: any[], addHide: AddHide,
): void {
  const sd = def.series.find((s: any) => s.type === 'profile');
  if (!sd) return;
  const { viewStart, viewEnd, coords, yOf, instSeriesKey, zSeries, seriesLen, bars, vol } = ctx;
  // D3/pass-H — the up/down split DIRECTION reads the INSTRUMENT OHLC (rawBars, threaded from the host's raw
  // store): under line/area the displayed `bars` is the DERIVED o=h=l=c alias, where close−open ≡ 0 ⇒ every bin
  // splits 'up' (wrong vs TV, which colours by instrument direction). Geometry stays on the DISPLAYED bars
  // (spread rows follow what's on screen). Absent rawBars → bars (candle: raw ≡ displayed, byte-identical).
  const dirBars = ctx.rawBars || bars;
  if (!vol || !bars) return;                                  // need the raw per-bar volume + OHLC (else nothing to bin)
  const cw = coords.cw || 0, padR = coords.padR || 0, plotL = coords.padX, plotR = cw - padR;
  const chartW = plotR - plotL, yTop = coords.padT, span = coords.chartH;
  if (!(chartW > 0) || !(span > 0)) return;
  const cfg = inst.cfg || {}, dflt = def.defaults || {};
  // = clampParam(def, key, cfg[key] ?? defaults[key]) (indicators/param-bounds.js) inlined verbatim — that pure
  // module isn't in the type-checked graph, so we copy its EXACT spec rather than import it: step===1 → round
  // then clamp, else clamp; a non-finite value (+v=NaN, NaN>=min false) falls to min; no bounds → passthrough.
  const numP = (key: string) => {
    const b = def.params && def.params[key];
    const v = cfg[key] != null ? cfg[key] : dflt[key];
    if (!b) return v;
    const n = b.step === 1 ? Math.round(+v) : +v;
    return n >= b.min ? (n <= b.max ? n : b.max) : b.min;
  };
  const enumOr = (key: string) => (def.enums && def.enums[key] && def.enums[key].includes(cfg[key]) ? cfg[key] : dflt[key]);
  const buckets = numP('buckets'), vaPct = numP('va') / 100, maxW = (numP('width') / 100) * chartW;
  if (!(buckets > 0) || !(maxW > 0)) return;
  const side = enumOr('side'), dist = enumOr('dist'), volMode = enumOr('volume');
  const key = instSeriesKey(inst.key, sd.name);
  const r0 = zSeries([key], 0, seriesLen - 1);                // FULL span → ABSOLUTE index (aligns prices[i] with bars/vol[i])
  if (!r0 || !r0.ok || !r0.cols) return;                      // uncomputed → leave the 2D profile visible
  const prices = r0.cols[key];
  if (!prices) return;
  const py = yOf;
  const spread = dist === 'spread' && bars.h && bars.l;       // band over [high,low] in pixels (TV proxy) — DISPLAYED bars (geometry)
  const split = volMode === 'updown' && dirBars.o;            // green/red by close≥open — INSTRUMENT bars (direction, D3)
  const cl = (i: number) => py(prices[i]);
  const c0 = spread ? (i: number) => py(bars.h[i]) : cl, c1 = spread ? (i: number) => py(bars.l[i]) : cl;
  const dcl = dirBars.c || prices;
  const dirOf = split ? (i: number) => (dcl[i] >= dirBars.o[i] ? 1 : -1) : undefined;
  const r = binProfile(viewStart, viewEnd, buckets, vaPct, c0, c1, yTop, span, (i: number) => vol[i], dirOf);
  const bv = r.vol, maxV = r.maxV, poc = r.poc, inVa = r.inVa, vaLo = r.vaLo, vaHi = r.vaHi;
  if (!(maxV > 0)) return;
  const left = side === 'left', x0 = left ? plotL : plotR;    // bars grow inward from the anchor edge
  const groups = new Map<string, any[]>();                    // colour class → bin rects
  const add = (cls: string, xa: number, xb: number, yT: number, yB: number, z: number) => { let g = groups.get(cls); if (!g) groups.set(cls, g = []); g.push({ x0: Math.min(xa, xb), x1: Math.max(xa, xb), yT, yB, z }); };
  for (let b = 0; b < buckets; b++) {
    if (!(bv[b] > 0)) continue;
    const yT = yTop + (b / buckets) * span, yB = yT + span / buckets;   // uniform pixel rows, contiguous
    const w = (bv[b] / maxV) * maxW;
    if (!(w > 0)) continue;
    const z = (bv[b] / maxV) * VP_BIN_DEPTH;                   // depth-lift ∝ volume (β=0 → 0 → flat 2D parity)
    if (split) {
      const upW = (r.up![b] / bv[b]) * w, dnW = w - upW;       // up adjacent to the edge, dn further in (matches 2D); r.up non-null ⇔ dirOf passed ⇔ split (line ~261) — TS can't correlate `split` with r.up
      if (upW > 0) add('vp-up', left ? x0 : x0 - upW, left ? x0 + upW : x0, yT, yB, z);
      if (dnW > 0) add('vp-dn', left ? x0 + upW : x0 - w, left ? x0 + w : x0 - upW, yT, yB, z);
    } else {
      const cls = b === poc ? 'vp-poc' : (inVa[b] ? 'vp-va' : (sd.cssClass || 'vp-bar'));
      add(cls, left ? x0 : x0 - w, left ? x0 + w : x0, yT, yB, z);
    }
  }
  let any = false;
  for (const [cls, bins] of groups) { vp.push({ key: inst.key, type: inst.type, kind: 'bins', cls, bins }); any = true; }
  if (poc >= 0) {   // VAH/VAL/POC reference lines — full plot width, flat (z=0), at the value-area edges.
    // EMIT ORDER = the 2D DOM's (indicators-host: VAH, VAL, then POC) — W3-3 groups these per class in
    // first-appearance order and paints the groups in sequence, so POC-last ⇒ POC ON TOP, the 2D stacking.
    const pocY = yTop + ((poc + 0.5) / buckets) * span, vahY = yTop + (vaLo / buckets) * span, valY = yTop + ((vaHi + 1) / buckets) * span;
    vp.push({ key: inst.key, type: inst.type, kind: 'line', cls: 'vp-va-line', seg: [plotL, vahY, plotR, vahY] });
    vp.push({ key: inst.key, type: inst.type, kind: 'line', cls: 'vp-va-line', seg: [plotL, valY, plotR, valY] });
    vp.push({ key: inst.key, type: inst.type, kind: 'line', cls: 'vp-poc-line', seg: [plotL, pocY, plotR, pocY] });
    any = true;
  }
  if (any) for (const c of [sd.cssClass, 'vp-up', 'vp-dn', 'vp-va', 'vp-poc', 'vp-va-line', 'vp-poc-line']) addHide(c);   // hide the redrawn 2D vp paths/lines (instance-scoped)
}

/**
 * The collectOverlays input. `coords` = the host's stamped plot geometry; `*`-shaped host accessors mirror the
 * registry's data-driven design. profileCoords = the COMMITTED-view coords for the viewport-anchored Volume
 * Profile aggregate (bin window + padX/cw/padR), so a Phase-2 reveal-extended `coords` doesn't rescale the
 * in-view histogram; absent → coords. boundsOf = exact block boundaries [0,…,n] for a STEP (pivot) instance
 * (def.bounds via the host) — the rail breaks at the true session edge (even same-level blocks); absent/null →
 * the legacy level-change break. seriesLen = the full bar count (clamps the last LOD bucket — same as
 * packInstances); lineScale = per-bar depth scale (norm, aligned to [viewStart..viewEnd]) for data-driven line
 * relief — null/absent = constant depth. bars/vol = the raw per-bar OHLC + volume (ABSOLUTE index) — Volume
 * Profile bins them (null/absent → no VP). zSeries(keys, a, b) → { cols:Record<string,ArrayLike<number>>, ok:boolean }.
 */
interface CollectOverlaysInput {
  coords: any;
  getInstances: () => Array<{ key: string; type: string; visible?: boolean; cfg?: any }>;
  registryOf: (t: string) => any;
  instSeriesKey: InstSeriesKey;
  zSeries: any;            // host accessor (the original JSDoc contract is `Function`) — widened so mode3d's Function-typed accessor assigns; the internal collector ctx keeps the descriptive ZSeries shape
  makePriceToY: any;       // host accessor (original JSDoc `Function`); builds the per-frame price→y closure
  scaleMode: string;
  seriesLen?: number;
  lineScale?: ArrayLike<number> | null;
  bars?: { o: ArrayLike<number>; h: ArrayLike<number>; l: ArrayLike<number>; c: ArrayLike<number> };
  // D3/pass-H — the INSTRUMENT (raw) OHLC for DIRECTION reads (the VP up/down split): under line/area `bars`
  // is the derived o=h=l=c close-store (close−open≡0 ⇒ always 'up'). Absent → bars (candle: raw ≡ displayed).
  rawBars?: { o: ArrayLike<number>; h: ArrayLike<number>; l: ArrayLike<number>; c: ArrayLike<number> };
  vol?: ArrayLike<number>;
  boundsOf?: (instanceKey: string) => (ArrayLike<number> | null);
  profileCoords?: any;
  // the candle pack's per-pane Viewport — present ⇒ emit overlay geometry in DATA space (y=value−vOrigin, x=bar−packOrigin)
  // for the vp-folded families; absent (the morph capture / a degenerate pack) ⇒ legacy PIXEL. VPVR stays pixel either way.
  viewport?: { sxX: number; txX: number; syY: number; tyY: number; packOrigin: number; vOrigin: number } | null;
}

export function collectOverlays(o: CollectOverlaysInput): { lines: any[]; bands: any[]; dots: any[]; vp: any[]; capped: boolean; hideKeys: Array<{ key: string; cls: string }> } {
  const { coords, getInstances, registryOf, instSeriesKey, zSeries, makePriceToY, scaleMode } = o;
  const lineScale = o.lineScale || null;   // per-bar depth SCALE (aligned to [viewStart..viewEnd] by col.j) for data-driven line relief; null = constant (ds=1)
  const lines: any[] = [], bands: any[] = [], dots: any[] = [], vp: any[] = [];
  // the 2D overlay paths we REDRAW in 3D, keyed by (INSTANCE, css class) — the caller hides EXACTLY this set
  // INSTANCE-SCOPED (`[data-inst-key=…].cls`), so two instances sharing a class (an Auto EMA + an MTF-locked EMA,
  // both `.ema-line`) don't collaterally hide each other: only the redrawn instance's path is hidden. The hidden
  // set always equals the redrawn set (a step/zigzag/x-shifted overlay we DON'T redraw is never hidden → can't
  // silently vanish). Auto-syncs; no hand-maintained CSS exclusion list.
  const hide = new Map<string, { key: string; cls: string }>();
  const addHide = (key: string, cls: string | null) => { if (cls) hide.set(key + '\0' + cls, { key, cls }); };
  if (!coords || !(coords.slot > 0) || typeof zSeries !== 'function' || typeof makePriceToY !== 'function') {
    return { lines, bands, dots, vp, capped: false, hideKeys: [] };
  }
  const { viewStart, viewEnd, padX, padT, chartH, priceMin, priceMax, slot } = coords;
  // Volume Profile is VIEWPORT-anchored: it AGGREGATES the window (bins → POC/VA). It must bin + anchor over the
  // COMMITTED view, NOT the Phase-2 reveal-extended `coords` — else the in-view histogram rescales/jumps under yaw.
  // profileCoords falls back to coords (no extension, or callers that don't widen), so this is a no-op at β=0.
  const pc = o.profileCoords || coords;
  const total = viewEnd - viewStart + 1;
  if (!(total > 0)) return { lines, bands, dots, vp, capped: false, hideKeys: [] };
  // DATA-SPACE FOLD (step 4-D): when a Viewport is supplied, emit overlay geometry in DATA space (y = value−vOrigin,
  // x = bar−packOrigin) so the packed buffers are VIEW-INDEPENDENT — the per-pane vp maps them → px in the shader, the
  // SAME seam buildFrameInstances uses for the candles (yOf = priceToValue−vOrigin). No viewport (the morph capture / a
  // degenerate pack) ⇒ the legacy PIXEL yOf. yOfPixel ALWAYS stays pixel for the Volume Profile (screen-anchored: it
  // bins into uniform PIXEL rows + emits plot-edge x, so it must NOT fold — see collectVolumeProfile).
  const vport = o.viewport || null;   // the per-pane affine (NOT `vp` — that's the Volume-Profile records array below)
  const yOfPixel = makePriceToY(priceMin, priceMax, padT, chartH, scaleMode);   // LOG: takes RAW price (logs internally)
  const yOf = vport ? (p: number) => priceToValue(p, scaleMode as ScaleMode) - vport.vOrigin : yOfPixel;
  // Display COLUMNS — the SAME selection the candle pack uses (instance-buffer.js packInstances/packBuckets),
  // so overlays sit EXACTLY under the boxes at any zoom. With lodK>1: one column per ABSOLUTE-aligned LOD bucket
  // centre (matches the 2D aggregateBarsColumnar grid). Else: one per raw bar, stride-sampled only past the GPU
  // cap. Each column = { x: screen px, j: index into the [viewStart..viewEnd] pull, bar: representative raw bar }.
  const K = coords.lodK > 1 ? Math.floor(coords.lodK) : 1;
  const n = o.seriesLen != null ? o.seriesLen : viewEnd + 1;
  const cols: Array<{ x: number; j: number; bar: number }> = [];
  let capped = false;
  if (K > 1) {
    capped = true;
    const bStart = Math.floor(viewStart / K), bLast = Math.floor(viewEnd / K);
    for (let b = bStart; b <= bLast; b++) {
      const lo = Math.max(0, b * K), hi = Math.min(n - 1, b * K + K - 1);
      if (hi < lo) continue;
      const centre = (lo + hi) / 2;
      // the two EDGE buckets can overhang the view; their read index clamps into [viewStart,viewEnd] (the pull
      // window) — a ≤K/2-bar deviation vs the 2D overscan read, but those vertices land at/beyond the clip edges
      // (x < padX or x = padX+chartW) so they're not visible. Interior buckets are exact (clamp is a no-op).
      const bar = clampN(Math.round(centre), viewStart, viewEnd);
      cols.push({ x: vport ? centre - vport.packOrigin : padX + (centre - viewStart + 0.5) * slot, j: bar - viewStart, bar });   // DATA (bucket centre − packOrigin) or PIXEL

    }
  } else {
    const step = total > MAX_INSTANCES ? Math.ceil(total / MAX_INSTANCES) : 1;
    capped = step > 1;
    const cnt = step === 1 ? total : Math.ceil(total / step);
    for (let k = 0; k < cnt; k++) {
      const i = viewStart + k * step;
      const xCentreBar = i + (step > 1 ? (step - 1) * 0.5 : 0);   // the strided column's centre bar (matches packInstances)
      // DATA (centre bar − packOrigin) or PIXEL. The pixel branch keeps the ORIGINAL f64 associativity (two ·slot terms,
      // NOT (a+b)·slot) so the no-viewport path stays byte-identical to pre-fold AND matches packInstances' legacy-pixel
      // candle xCenter in the degenerate (makeViewport null) fallback (a (a+b)·slot fold would drift ≤2 ULP from both).
      cols.push({ x: vport ? xCentreBar - vport.packOrigin : padX + (i - viewStart + 0.5) * slot + (step > 1 ? ((step - 1) * 0.5) * slot : 0), j: i - viewStart, bar: i });
    }
  }

  for (const inst of (getInstances ? getInstances() : []) || []) {
    if (!inst || inst.visible === false) continue;
    const def = registryOf(inst.type);
    if (!def || def.passthrough || def.mode !== 'overlay' || !def.series) continue;   // on-chart price overlays only
    const cfgColor = (inst.cfg && inst.cfg.color) || null;   // explicit per-instance colour (else canonical), resolved by the browser layer
    const flat3d = !!(inst.cfg && inst.cfg.flat3d);          // per-instance "transparent in 3D": the line border also goes translucent
    // #14a — def.offset (the flux CAUSAL display offset, §3.2.6 rule 6), hoisted for the BAND branch too:
    // a `fill(a, b) { offset: N }` sink lowers to def.band + def.offset (residual (a), user GO) — the whole
    // band (fill + edges, one coherent tube) shifts by the def-level offset like the plot lanes. 0 ⇒ inert.
    const defOff = defOffsetOf(def);
    // Residual (e) fix — SOURCE-grid columns for a SHIFTED lane: the 2D decimates SOURCE-aligned LOD buckets and
    // shifts the emit (drawSamples/shiftedSamples: x = emitXOf(i + shift)), so under lodK>1 the drawn grid is the
    // SOURCE bucket grid displaced by +shift — the old display-grid re-index sat off by (shift mod K) with drifted
    // representative reads (revue A round-3). Column shape mirrors `cols`: x = display position of
    // (sourceCentre + shift); j = the DISPLAY index the point lands on (the ds relief stays display-anchored, the
    // shipped xShift-lane semantic); bar = the SOURCE representative (the value read, clamped into the pull like
    // the candle edge buckets). K=1 emits the exact point set of the old model (x expression identical in f64);
    // memoized per shift (ichimoku senkouA+senkouB share the displacement — the 2D shiftedSamples memo parity).
    let _srcColsCache: { shift: number; cols: Array<{ x: number; j: number; bar: number }> } | null = null;
    const shiftedCols = (shift: number): Array<{ x: number; j: number; bar: number }> => {
      if (!shift) return cols;
      if (_srcColsCache && _srcColsCache.shift === shift) return _srcColsCache.cols;
      const out: Array<{ x: number; j: number; bar: number }> = [];
      const sa = Math.max(0, viewStart - shift), sb = Math.min(viewEnd - shift, n - 1);
      if (sb >= sa) {
        if (K > 1) {
          const bStart = Math.floor(sa / K), bLast = Math.floor(sb / K);
          for (let b2 = bStart; b2 <= bLast; b2++) {
            const lo = Math.max(0, b2 * K), hi = Math.min(n - 1, b2 * K + K - 1);
            if (hi < lo) continue;
            const centre = (lo + hi) / 2;
            const bar = clampN(Math.round(centre), sa, sb);                            // source rep, clamped into the pulled window (edge buckets — the candle-pack class)
            const dispBar = clampN(Math.round(centre) + shift, viewStart, viewEnd);    // the display column the point lands on (ds relief read)
            out.push({ x: vport ? (centre + shift) - vport.packOrigin : padX + ((centre + shift) - viewStart + 0.5) * slot, j: dispBar - viewStart, bar });
          }
        } else {
          const totalS = sb - sa + 1;
          const step = totalS > MAX_INSTANCES ? Math.ceil(totalS / MAX_INSTANCES) : 1;
          const cnt = step === 1 ? totalS : Math.ceil(totalS / step);
          for (let k = 0; k < cnt; k++) {
            const i = sa + k * step;
            const xCentreBar = i + (step > 1 ? (step - 1) * 0.5 : 0);
            const dispBar = clampN(Math.round(xCentreBar) + shift, viewStart, viewEnd);
            // the pixel branch keeps the plain-cols f64 associativity with (i+shift) as the anchor bar — at K=1
            // this is byte-equal to the old display-grid emission (x of column i+shift), point for point.
            out.push({ x: vport ? (xCentreBar + shift) - vport.packOrigin : padX + ((i + shift) - viewStart + 0.5) * slot + (step > 1 ? ((step - 1) * 0.5) * slot : 0), j: dispBar - viewStart, bar: i });
          }
        }
      }
      _srcColsCache = { shift, cols: out };
      return out;
    };

    if (def.cloud) {
      // ── CLOUD (Ichimoku Kumo) → a bicolour glass tube between the two X-shifted edges (T7c). Projected
      //    forward by `displacement` bars, cut green(A≥B)/red(A<B) at each cross; each same-sign RUN is a tube
      //    record (colour = up/down class), the cross pinches naturally (ry→0). The non-shifted lines
      //    (tenkan/kijun/chikou) fall through to the LINE path; senkouA/B (xShift) are skipped there. ──
      const cShift = shiftParam(def, def.cloud.xShift, inst.cfg);   // (e)-rest: the tube walks SOURCE-grid columns under its displacement (2D shiftedSamples grid at every lodK)
      collectCloud(inst, def, { viewStart, viewEnd, cols: cShift ? shiftedCols(cShift) : cols, shift: cShift, yOf, instSeriesKey, zSeries }, bands, (cls) => addHide(inst.key, cls));
      // NO continue — render the plain lines below too.
    }

    // ── ZIGZAG (sparse swing-pivot polyline) → one connected slab line (collectZigzag pulls the full span so
    //    off-window pivots feed the entry/exit). The LINE-family loop skips 'zigzag', so no double-draw. ──
    if (def.series.some((s: any) => s.type === 'zigzag')) {
      collectZigzag(inst, def, { viewStart, viewEnd, padX, slot, packOrigin: vport ? vport.packOrigin : null, yOf, instSeriesKey, zSeries, seriesLen: n, lineScale }, lines, (cls) => addHide(inst.key, cls));
    }

    // ── MARKERS (SAR dots + Williams-Fractal triangles) → flat marker geometry on the price plane
    //    (collectMarkers builds the on-bar centres + threads sd.shape; the LINE family loop skips 'markers'
    //    so no double-handling). ──
    if (def.series.some((s: any) => s.type === 'markers')) {
      collectMarkers(inst, def, { viewStart, viewEnd, cols, colsFor: (sh: number) => (sh ? shiftedCols(sh) : cols), seriesLen: n, yOf, instSeriesKey, zSeries }, dots, (cls) => addHide(inst.key, cls));
    }

    // ── VOLUME PROFILE (profile) → viewport-anchored depth-bin histogram (collectVolumeProfile; needs the raw
    //    per-bar volume + OHLC threaded in via o.vol/o.bars). The LINE family loop skips 'profile'. ──
    if (o.vol && o.bars && def.series.some((s: any) => s.type === 'profile')) {
      collectVolumeProfile(inst, def, { viewStart: pc.viewStart, viewEnd: pc.viewEnd, coords: pc, yOf: yOfPixel, instSeriesKey, zSeries, seriesLen: n, bars: o.bars, rawBars: o.rawBars, vol: o.vol }, vp, (cls) => addHide(inst.key, cls));   // yOfPixel: VPVR is screen-anchored (pixel rows), NEVER data-folded; rawBars = the D3 direction source
    }

    if (def.band) {
      // ── BAND → one record (upper/mid/lower). Gate on U & L ONLY; the middle is opportunistic so a band
      //    with no real middle series still renders (the 5 current bands all have one). ──
      const upN = def.band.upper, loN = def.band.lower;
      const sUp = def.series.find((s: any) => s.name === upN), sLo = def.series.find((s: any) => s.name === loN);
      const sMid = def.series.find((s: any) => s.name !== upN && s.name !== loN);   // may be undefined (2-series band)
      const uK = instSeriesKey(inst.key, upN), lK = instSeriesKey(inst.key, loN);
      const mK = sMid ? instSeriesKey(inst.key, sMid.name) : null;
      // #14a residual (a): under def.offset the WHOLE band shifts — pull the source window and walk the
      // SOURCE-grid columns emitted at sourceCentre+off (the (e) recipe; col.bar is the source rep, j is
      // display-relative and only valid on the unshifted path). defOff 0 ⇒ the historical pull + walk verbatim.
      const bSa = Math.max(0, viewStart - defOff), bSb = Math.min(viewEnd - defOff, n - 1);
      const hideBand = () => { for (const c of [def.band.cssClass, sUp && sUp.cssClass, sLo && sLo.cssClass, sMid && sMid.cssClass]) addHide(inst.key, c); };
      // revue (a) F1: under def.offset, a LEGITIMATE emptiness (the source window provably off the data — not a
      // transient zSeries failure) must STILL hide the 2D twins: the 2D band is the torn one (edges shifted,
      // fill NOT — indicators-host :1051), so un-hiding it pops a full-width band at the WRONG position. The
      // correct display for an off-data shifted band is NOTHING. defOff 0 never reaches this bail (viewStart ≤
      // viewEnd ⊂ [0, n−1]), so the historical hide ≡ redrawn invariant is untouched there.
      if (bSb < bSa) { if (defOff) hideBand(); continue; }        // the whole band shifted off the data
      const r = zSeries(mK ? [uK, mK, lK] : [uK, lK], bSa, bSb);
      if (!r || !r.ok || !r.cols) continue;                       // uncomputed/mis-sized → skip (never plausible-but-wrong)
      const U = r.cols[uK], L = r.cols[lK], M = mK ? r.cols[mK] : null;
      if (!U || !L) continue;
      const bCols = defOff ? shiftedCols(defOff) : cols;
      const barsArr = new Array(bCols.length);
      for (let k = 0; k < bCols.length; k++) {
        const col = bCols[k];
        const j = defOff ? col.bar - bSa : col.j;                 // source-rep read (shifted) vs the display read (historical)
        const yU = yOf(U[j]), yL = yOf(L[j]), yM = M ? yOf(M[j]) : NaN;
        barsArr[k] = (Number.isFinite(yU) && Number.isFinite(yL))
          ? { x: col.x, yU, yMid: Number.isFinite(yM) ? yM : (yU + yL) / 2, yL }
          : null;                                                  // warm-up / log price≤0 → break
      }
      // need ≥2 ADJACENT finite bars for the tube to emit ANY geometry (tubeMesh joins adjacent rings); if
      // fewer (extreme warm-up), DON'T hide the 2D band — else it would vanish with nothing redrawn (the very
      // failure the hide-sync exists to prevent). A cheap adjacent-pair scan, exact to what tubeMesh draws.
      let adj = false;
      for (let k = 0; k + 1 < barsArr.length; k++) if (barsArr[k] && barsArr[k + 1]) { adj = true; break; }
      // revue (a) F1 (second facet): the pull SUCCEEDED but <2 adjacent finite source columns exist (edge pan /
      // warm-up under offset) — same reasoning as the off-data bail above: under def.offset the 2D fallback is
      // the WRONG-POSITION torn fill, so hide it; at defOff 0 keep the historical don't-vanish fallback (the 2D
      // band is correctly positioned there and nothing replaces it).
      if (!adj) { if (defOff) hideBand(); continue; }
      const upperCls = sUp && sUp.cssClass, lowerCls = sLo && sLo.cssClass, midCls = sMid && sMid.cssClass;
      bands.push({ key: inst.key, type: inst.type, cssClass: def.band.cssClass, cfgColor, upperCls, midCls, lowerCls, bars: barsArr });
      // we REPLACE the band fill + its 3 edge lines → hide all of them in 2D (instance-scoped)
      for (const c of [def.band.cssClass, upperCls, lowerCls, midCls]) addHide(inst.key, c);
      continue;
    }

    // ── LINE family → slab polylines. Build segments from a per-column value accessor, break on NaN (a gap) OR
    //    — for STEP series (pivot rails) — at the TRUE block boundary (def.bounds, threaded as `stepBounds`: break
    //    when the column's representative bar crosses a bounds[] edge, so even two adjacent blocks of the SAME level
    //    each get their own rail) or, absent bounds, on a level CHANGE (the legacy fallback). per-point depth scale
    //    = |norm| (MAGNITUDE — a signed source still LIFTS) or 1 (constant); NaN/warmup → ds 0. Hide a 2D class only
    //    if a DRAWABLE segment (≥2 pts → ≥6 floats) exists (else nothing redrawn → don't vanish it).
    const pushLine = (valAt: (col: { x: number; j: number; bar: number }) => number, name: string, cls: string | null, breakOnChange: boolean, stepBounds?: ArrayLike<number> | null, colsArg?: Array<{ x: number; j: number; bar: number }> | null) => {
      const segments: number[][] = [];
      let seg: number[] | null = null, prevV = NaN, bp = 0, prevBlock = -1;
      const walk = colsArg || cols;                                // residual (e) fix: a shifted lane walks its SOURCE-grid columns
      for (let k = 0; k < walk.length; k++) {
        const col = walk[k];
        const v = valAt(col);
        const y = yOf(v);
        let block = -1;
        if (stepBounds) { while (bp + 1 < stepBounds.length && stepBounds[bp + 1] <= col.bar) bp++; block = bp; }   // block of the rep bar
        if (Number.isFinite(y)) {
          const brk = stepBounds ? (seg && prevBlock >= 0 && block !== prevBlock)             // step: a flat rail per TRUE block
            : (breakOnChange && seg && Number.isFinite(prevV) && v !== prevV);                // fallback: per level change
          if (brk) seg = null;
          if (!seg) { seg = []; segments.push(seg); }
          const ds = lineScale ? (Number.isFinite(lineScale[col.j]) ? Math.abs(lineScale[col.j]) : 0) : 1;
          seg.push(col.x, y, ds);                                  // 3 floats/point (x, y, depth scale) → slabInstances
          prevV = v;
        } else { seg = null; prevV = NaN; }                        // NaN run → start a fresh segment after the gap
        prevBlock = block;
      }
      // STEP rails (breakOnChange): a block that fell on a SINGLE display column is a 1-point segment, which
      // slabRibbon (<2 pts → empty) would drop in 3D — yet the record is still hidden in 2D → the rail vanishes
      // from BOTH layers (the "don't vanish" invariant, per-block). Give it its ~one-column width (the 2D stepPath
      // spans boundary midpoints, ≈ one column for a single-column block) so the rail stays visible. No-op for
      // multi-point segments and for non-step lines (an isolated EMA point must NOT become a horizontal rail).
      if (breakOnChange) {
        const halfCol = cols.length > 1 ? Math.abs(cols[1].x - cols[0].x) / 2 : 0;
        if (halfCol > 0) for (const sg of segments) {
          if (sg.length === 3) { const x = sg[0], y = sg[1], ds = sg[2]; sg.length = 0; sg.push(x - halfCol, y, ds, x + halfCol, y, ds); }
        }
      }
      if (segments.some((sg) => sg.length >= 6)) { lines.push({ key: inst.key, type: inst.type, name, cls, cfgColor, flat3d, segments }); addHide(inst.key, cls); }
    };
    // pivot STEP rails get the EXACT block boundaries (def.bounds, re-computed from the series timeAt — same as the
    // 2D host) so the rail breaks at the true session edge even between same-level blocks; null for non-step / no boundsOf.
    const stepBounds = (o.boundsOf && def.series.some((s: any) => s.type === 'step')) ? o.boundsOf(inst.key) : null;
    // Classify the series: PLAIN price lines (EMA/SMA/VWAP, Ichimoku tenkan/kijun) + STEP rails (pivots) share one
    // [viewStart,viewEnd] pull; X-SHIFTED lines (Alligator jaw/teeth/lips) pull a FORWARD-shifted window so a value
    // from N bars back lands at the display column (the collectCloud shift model). markers/zigzag/profile (SAR +
    // Fractals / ZigZag / Volume Profile) are other archetypes drawn by their OWN collectors above — excluded here
    // (LINE_FAMILY_SKIP) so they don't ALSO flow through the line path (no double-draw). A cloud's own X-shifted
    // EDGES (Senkou A/B) are rendered by collectCloud as the tube, so they're excluded from the shifted-line path.
    const cloudEdges = def.cloud ? new Set([def.cloud.upper, def.cloud.lower]) : null;
    // #14a — def.offset consumers in the LINE family are EXACTLY the 2D's drawSamples consumers (plain lines) —
    // NOT step rails, markers, zigzag, profile or xShift/xShiftConst series (unshifted `samples` in 2D). A plain
    // non-step line routes through the SHIFTED pull with shift = defOff. defOff 0 ⇒ byte-identical classification.
    const plainKeys: string[] = [], plainSd: any[] = [], shiftedSd: any[] = [];
    for (const sd of def.series) {
      if (LINE_FAMILY_SKIP.has(sd.type)) continue;               // markers/profile (own/no archetype) + zigzag (collectZigzag owns it)
      // #8 : xShiftConst (flux definition offsets) rides the SAME shifted-line path as the native
      // cfg-keyed xShift — else a flux ichimoku would draw its senkou/chikou UNSHIFTED in 3D while
      // the 2D host shifts them (revue B, MED-2 : 2D↔3D divergence).
      if (sd.xShift || sd.xShiftConst) { if (!(cloudEdges && cloudEdges.has(sd.name))) shiftedSd.push(sd); }
      else if (defOff && sd.type !== 'step') shiftedSd.push(sd);  // #14a — def.offset shifts the plain lines (2D: drawSamples); step rails keep the UNSHIFTED samples (2D :1135-1136)
      else { plainSd.push(sd); plainKeys.push(instSeriesKey(inst.key, sd.name)); }
    }
    if (plainKeys.length) {
      const r = zSeries(plainKeys, viewStart, viewEnd);
      if (r && r.ok && r.cols) for (let s = 0; s < plainSd.length; s++) {
        const arr = r.cols[plainKeys[s]];
        if (arr) pushLine((col) => arr[col.j], plainSd[s].name, plainSd[s].cssClass || null, plainSd[s].type === 'step', plainSd[s].type === 'step' ? stepBounds : null);
      }
    }
    for (const sd of shiftedSd) {
      // per-series xShift/xShiftConst win over def.offset (mutually exclusive at the flux lowering — the
      // authored `offset` SUPPLANTS per-series offsets; and the 2D shifted-line path never adds def.offset).
      const shift = sd.xShift ? shiftParam(def, sd.xShift, inst.cfg) : (sd.xShiftConst ? constShift(sd) : defOff);
      // NEGATIVE shift (chikou −disp) pulls the window FORWARD (a = viewStart+|shift|) — clamp the
      // far edge to the data end (n−1) : the last |shift| display columns sample past the series
      // (j ≥ arr.length → NaN → segment break), ≡ the 2D host clipping at the last bar.
      const a = Math.max(0, viewStart - shift), b = Math.min(viewEnd - shift, n - 1);
      if (b < a) continue;
      const key = instSeriesKey(inst.key, sd.name);
      const r = zSeries([key], a, b);
      if (!r || !r.ok || !r.cols) continue;
      const arr = r.cols[key];
      // residual (e) fix: walk the SOURCE-grid columns (col.bar IS the source rep) — value at the rep, drawn at
      // sourceCentre+shift; K=1 emits the old point set verbatim, K>1 lands on the 2D's shifted source grid.
      if (arr) pushLine((col) => { const j = col.bar - a; return j >= 0 && j < arr.length ? arr[j] : NaN; }, sd.name, sd.cssClass || null, false, null, shiftedCols(shift));
    }
  }
  return { lines, bands, dots, vp, capped, hideKeys: [...hide.values()] };
}
