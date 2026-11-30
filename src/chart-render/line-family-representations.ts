// src/chart-render/line-family-representations.ts — the remaining A2 LINE-FAMILY types (DP-3 T2.1). Per
// DESIGN-price-representations §1: the line family (line · line-with-markers · step-line) + plain area share
// ONE transform (the derived o=h=l=c close-store, close-fit band) and differ ONLY in `renderPrimitive`. This
// file adds the variants on TOP of the shipped LINE descriptor (P4.2, line-representation.ts): each reuses the
// line's transform + reduce + the O(1) trailing-segment rewrite VERBATIM, swapping only the segment geometry.
//
// step-line — a STEP path: each close holds horizontally to the next bar, then steps vertically (the TradingView
// step convention). Built by post-processing the SAME close polyline `lineSegments` produces (so K>1 M4
// decimation, gap breaks, and the data-space/pixel mapping are all INHERITED, byte-parity by construction), then
// inserting one corner per interior point. kind:'ribbon' — drawn by the SAME drawMainRibbon arm (no renderer
// change); the pipelineKey is representation identity only. The live tail reuses LINE's updateLastUnit: a step's
// LAST segment is the trailing VERTICAL whose p1 IS (x_forming, close_forming), exactly the point the line rewrite
// targets — so a same-bar tick rewrites p1.y O(1), and a new bar (new store identity) full-renders (line parity).
//
// Tier: T0 (chart-render) — imports only T0 siblings. Every hook PURE. arcade:false (D5), persistenceScope
// shared-A (A1/A2 share the candle drawings slot — same time map).

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import {
  LINE_REPRESENTATION, deriveCloseStore, lineSegments, columnSegments, lineSegmentStream, LINE_SEGMENT_FLOATS,
  type LinePackUnit, type LineLiveCtx, type LineLiveState,
} from './line-representation.ts';
import { areaFillStream, AREA_FILL_QUAD_FLOATS } from './area-representation.ts';
import { priceToValue, makePriceToY } from './price-scale.ts';

// ── auxiliary vertex-geometry kinds (uniforms.auxKind) — how the mode3d ribbon arm reads buffers.vertex ────────
// The shipped LINE pack sets NO auxKind (undefined ⇒ 0). AREA reuses AUX_FILL (single-colour band). The three new
// line-family types tag their secondary geometry so the arm dispatches WITHOUT string-matching the pipelineKey:
//   FILL       = an 18-float footprintStrip quad band, ONE colour, gradient allowed (the shipped AREA path)
//   MARKERS    = a 4-float dot-billboard stream (DOT_FLOATS) → drawMainMarkers (fixed-px round dots)
//   TWO_COLOUR = an 18-float quad band split [above|below] at uniforms.fillSplit → two drawAreaFill sub-ranges
//   BAND       = an 18-float quad band, ONE colour, NO gradient (the floor VARIES per bar — HLC high↔low)
export const AUX_FILL = 0, AUX_MARKERS = 1, AUX_TWO_COLOUR = 2, AUX_BAND = 3, AUX_MARKERS_SIZED = 4, AUX_HEAT = 5, AUX_MARKERS_3D = 6, AUX_LINE_3D = 7, AUX_SEGMENTS = 8;   // 4 = DP-5 bubble (per-vertex-radius billboards); 5 = DP-5 heatmap (the P5 texture grid, heatmap-representation.ts); 6/7 = DP-5 P9 relief leftovers (scatter-3D dot stream / line-3D joint-dot stream, relief3d-representations.ts); 8 = D15 box chrome (data-space PAIR-instance segments → drawMainRibbon ×2, box-representation.ts)

/** Floats per SEGMENT instance ([x0,y0,x1,y1,ds0,ds1] — the lineExpand PAIR-instance layout,
 *  the ribbon stroke's shipped kernel: data-space endpoints + a per-draw px half-width the
 *  shader expands, so the chrome keeps a constant px stroke at any zoom). The stream is
 *  [whiskers… | medians…] with segment-count uniforms. */
export const SEGMENT_FLOATS = 6;

/** The engine-facing view of an AUX_SEGMENTS chrome stream (buffers.vertex on a 'quad' pack —
 *  the box's DOWN slot repurposed): zero-copy SUBARRAY views [whiskers, medians] for the two
 *  drawMainRibbon batches. null on a pack without the tag; throws on a malformed stream. */
export function segmentsOf(pack: { kind: string; buffers: { vertex?: { shadow: unknown } | null }; uniforms: Record<string, number | undefined> }): { whiskers: Float32Array; whiskerCount: number; medians: Float32Array; medianCount: number } | null {
  if (pack.uniforms.auxKind !== AUX_SEGMENTS) return null;
  const v = pack.buffers.vertex;
  if (!v || !(v.shadow instanceof Float32Array)) throw new Error('segments pack: a Float32Array chrome stream is the kernel contract');
  const whiskerCount = pack.uniforms.segWhiskerCount ?? 0;
  const medianCount = pack.uniforms.segMedianCount ?? 0;
  if (v.shadow.length < (whiskerCount + medianCount) * SEGMENT_FLOATS) throw new Error('segments pack: segment counts exceed the stream');
  return {
    whiskers: v.shadow.subarray(0, whiskerCount * SEGMENT_FLOATS),
    whiskerCount,
    medians: v.shadow.subarray(whiskerCount * SEGMENT_FLOATS, (whiskerCount + medianCount) * SEGMENT_FLOATS),
    medianCount,
  };
}

/** Floats per marker-dot VERTEX (cx, cy, cornerX, cornerY) — MIRRORS chart-3d `DOT_FLOATS`; 6 verts/dot (2 tris).
 *  Byte-parity with `dotVertices` is pinned by line-family-representations.test.mjs (T0 cannot import chart-3d). */
export const MARKER_DOT_FLOATS = 4;

/** The STEP-LINE pack's representation key (kind:name — pickRepresentation routing space). */
export const STEP_LINE_PIPELINE_KEY = 'ribbon:step-line';

/**
 * Convert each close polyline (`[x0,y0,ds0, x1,y1,ds1, …]` per gap-broken sub-segment) into a STEP polyline:
 * hold each y horizontally to the next x, then step vertically — points become
 * `(x0,y0),(x1,y0),(x1,y1),(x2,y1),(x2,y2),…` (one extra corner per interior point). Pure; preserves ds
 * (the depth stays 0/flat) and the gap-break topology (each input sub-segment maps to one output sub-segment).
 */
export function stepSegments(lineSegs: number[][]): number[][] {
  const out: number[][] = [];
  for (const seg of lineSegs) {
    const n = Math.floor(seg.length / 3);
    if (n < 2) continue;                                  // a single-point island can't draw a step
    const step: number[] = [seg[0], seg[1], seg[2]];      // the first close point verbatim
    for (let i = 1; i < n; i++) {
      const nx = seg[i * 3], ny = seg[i * 3 + 1], nds = seg[i * 3 + 2];
      const prevY = seg[(i - 1) * 3 + 1];
      step.push(nx, prevY, nds);                          // horizontal hold: (x_i, y_{i-1})
      step.push(nx, ny, nds);                             // vertical step:  (x_i, y_i)
    }
    out.push(step);
  }
  return out;
}

export function stepLineRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = stepSegments(lineSegments(frame, scope.bars, scope.seriesLen));
  const r = lineSegmentStream(segments, scope.out);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: STEP_LINE_PIPELINE_KEY,
    instances: r.count,
    buffers: { instance: { gpu: null, shadow: r.data } },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,   // the renderLive step>1 guard (K>1 ticks full-render — line parity)
      capped: 0,
    },
  };
}

/**
 * The STEP-LINE descriptor — A2 (derived close-store), the LINE recipe with the step geometry: transform +
 * reduce delegate to the line's (the derived o=h=l=c wrap, the canonical mip), renderPrimitive = the step ribbon,
 * updateLastUnit = LINE's trailing-segment p1.y rewrite VERBATIM (the step's last segment IS the forming vertical),
 * liveReduce = extend (the aliased close column follows the raw tick by construction).
 */
export const STEP_LINE_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, LinePackUnit, LineLiveCtx, LineLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'step-line',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: stepLineRenderPrimitive,
  updateLastUnit: LINE_REPRESENTATION.updateLastUnit,   // the step's last instance's p1 IS (x_forming, close) — the line rewrite's exact target
  liveReduce(state: LineLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};

// ══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// line-with-markers (T2.1) — the LINE stroke + a fixed-px round MARKER at every close point.
// ══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// The markers reuse the shipped DOTS billboard kernel (chart-3d dots.wgsl → renderer.drawMainMarkers): the dot
// CENTRE rides the SAME data-space viewport affine as the stroke (tracks the bar/price at any zoom/tilt) while the
// ±radius corner is a fixed CLIP-space px offset (a round dot, never foreshortened). The dot stream re-emits the
// `dotVertices` layout HERE (T0 cannot import chart-3d; byte-parity pinned by the test) and rides buffers.vertex +
// uniforms.markerCount + auxKind AUX_MARKERS — the arm reads it via markerDotsOf, NOT areaFillOf (4-float ≠ 18).

export const LINE_MARKERS_PIPELINE_KEY = 'ribbon:line-markers';

/**
 * Expand the close-polyline POINTS into the marker-dot billboard stream — one 6-vertex quad per point, each vertex
 * carrying the dot centre (cx,cy) + a unit-quad corner ∈ {−1,+1}². Byte-identical to chart-3d `dotVertices` (same
 * corner winding: (−,−)(−,+)(+,−) + (+,−)(−,+)(+,+)). A gap-broken point is simply absent (no dot on a NaN close).
 * `out` is the §7.1 alloc-reuse seam (mirrors lineSegmentStream).
 */
export function markerDotStream(segments: number[][], out?: Float32Array | null): { data: Float32Array; count: number } {
  let nPts = 0;
  for (const seg of segments) nPts += Math.floor(seg.length / 3);
  const need = nPts * 6 * MARKER_DOT_FLOATS;
  const data = (out && out.length >= need) ? out : new Float32Array(need);
  let o = 0;
  const v = (cx: number, cy: number, ix: number, iy: number) => { data[o++] = cx; data[o++] = cy; data[o++] = ix; data[o++] = iy; };
  for (const seg of segments) {
    const n = Math.floor(seg.length / 3);
    for (let p = 0; p < n; p++) {
      const cx = seg[p * 3], cy = seg[p * 3 + 1];
      v(cx, cy, -1, -1); v(cx, cy, -1, 1); v(cx, cy, 1, -1);
      v(cx, cy, 1, -1); v(cx, cy, -1, 1); v(cx, cy, 1, 1);
    }
  }
  return { data, count: nPts };
}

/** The engine-facing view of a line-markers pack's DOT stream (buffers.vertex as 4-float billboards) — null on a
 *  non-marker ribbon (the arm dispatches on auxKind first). Throws only on a malformed stream (producer bug). */
export function markerDotsOf(pack: PrimitivePack): { data: Float32Array; count: number } | null {
  if (pack.kind !== 'ribbon') return null;
  const v = pack.buffers.vertex;
  if (!v) return null;
  if (!(v.shadow instanceof Float32Array)) throw new Error('line-markers pack: a Float32Array dot stream is the kernel contract');
  const count = pack.uniforms.markerCount ?? 0;
  if (v.shadow.length < count * 6 * MARKER_DOT_FLOATS) throw new Error('line-markers pack: markerCount exceeds the dot stream');
  return { data: v.shadow, count };
}

export interface LineMarkersPackUnit { data: Float32Array; count: number; markers?: { data: Float32Array; count: number } }

export function lineMarkersRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = lineSegments(frame, scope.bars, scope.seriesLen);
  const stroke = lineSegmentStream(segments, scope.out);
  const markers = markerDotStream(segments, scope.fillOut);   // §7.1 — the marker stream's reuse seam (the fill scratch's twin)
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: LINE_MARKERS_PIPELINE_KEY,
    instances: stroke.count,
    buffers: {
      instance: { gpu: null, shadow: stroke.data },   // the STROKE — lineExpand pair instances
      vertex: { gpu: null, shadow: markers.data },     // the MARKERS — 4-float dot billboards (drawMainMarkers's view)
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,
      capped: 0,
      auxKind: AUX_MARKERS,
      markerCount: markers.count,
    },
  };
}

export const LINE_MARKERS_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, LineMarkersPackUnit, LineLiveCtx, LineLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'line-markers',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: lineMarkersRenderPrimitive,
  // v1: a live tick FULL-RENDERS (uniform with baseline/HLC — the secondary geometry is rebuilt, not O(1)-rewritten).
  // Correct (the re-pack keeps the stroke+markers in lock-step), O(visible bars) per coalesced frame; the O(1)
  // line-family live-tail (stroke p1.y + trailing dot cy) is a documented optimization seam.
  updateLastUnit(_unit: LineMarkersPackUnit, _ctx: LineLiveCtx): boolean { return false; },
  liveReduce(state: LineLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};

// ══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// baseline (T2.1) — the LINE stroke + a TWO-COLOUR band spanning close↔a horizontal reference level.
// ══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// refLevel = the FIRST FINITE VISIBLE close (Q5 default, computed per pack — stable within a static view and across
// live ticks since renderStart is fixed; a persistent user-set refLevel via typeParams is a later seam — renderPrimitive
// does not receive typeParams). The band = areaFillStream floored at refY, but each pair is PARTITIONED above/below
// refY (a straddling pair SPLIT at its close=ref crossing so the two colours meet exactly on the line), emitted
// [above-quads | below-quads] with uniforms.fillSplit = the above count → the arm draws two sub-ranges (up then down).

export const BASELINE_PIPELINE_KEY = 'ribbon:baseline';

/** The first FINITE close in [renderStart..renderEnd] (Q5: baseline's default reference), as a PRICE; NaN if the
 *  window is all-holes (the caller then floors at the frame's band-lo — a degenerate but safe fallback). */
export function firstVisibleClose(bars: BarStore, renderStart: number, renderEnd: number, seriesLen: number): number {
  const s = Math.max(0, renderStart), e = Math.min(seriesLen - 1, renderEnd);
  for (let i = s; i <= e; i++) { const v = bars.c[i]; if (Number.isFinite(v)) return v; }
  return NaN;
}

/**
 * The baseline band: areaFillStream's per-pair quad, floored at refY, but PARTITIONED — a pair fully on one side of
 * refY emits one quad into that side; a straddling pair splits at the close=ref crossing into two pinch quads (each a
 * degenerate quad whose crossing endpoint collapses to refY). Output = [above… , below…] contiguous; `split` = the
 * above-quad count (the two-draw boundary). `upSign` = +1 when a higher price maps to a higher y (data-space) / −1 for
 * the pixel fallback (higher price = lower y) — so "above" is always the HIGHER-price side in either mode.
 */
export function baselineFillStream(stroke: { data: Float32Array; count: number }, refY: number, upSign: number, out?: Float32Array | null): { data: Float32Array; count: number; split: number } {
  const above: number[] = [], below: number[] = [];
  const d = stroke.data, n = stroke.count;
  const quad = (arr: number[], ax: number, ayTop: number, bx: number, byTop: number, floor: number) => {
    // footprintStrip winding (byte-parity with areaFillStream): (A.x,yU)(A.x,floor)(B.x,yU) + (B.x,yU)(A.x,floor)(B.x,floor)
    arr.push(ax, ayTop, 0, ax, floor, 0, bx, byTop, 0, bx, byTop, 0, ax, floor, 0, bx, floor, 0);
  };
  for (let i = 0; i < n; i++) {
    const s = i * LINE_SEGMENT_FLOATS;
    const ax = d[s], ay = d[s + 1], bx = d[s + 2], by = d[s + 3];
    const aAbove = (ay - refY) * upSign > 0, bAbove = (by - refY) * upSign > 0;
    if (aAbove === bAbove) {
      quad(aAbove ? above : below, ax, ay, bx, by, refY);
    } else {
      const cx = ax + (refY - ay) / (by - ay) * (bx - ax);   // close=ref crossing x (ay,by straddle ⇒ t∈[0,1])
      quad(aAbove ? above : below, ax, ay, cx, refY, refY);  // A-side pinch (collapses to a point at the crossing)
      quad(bAbove ? above : below, cx, refY, bx, by, refY);  // B-side pinch
    }
  }
  const aFloats = above.length, total = (aFloats + below.length) / AREA_FILL_QUAD_FLOATS;
  const need = total * AREA_FILL_QUAD_FLOATS;
  const data = (out && out.length >= need) ? out : new Float32Array(need);
  data.set(above, 0); data.set(below, aFloats);
  return { data, count: total, split: aFloats / AREA_FILL_QUAD_FLOATS };
}

/** refY + the y-orientation in the pack's value space — the SAME mapping the stroke's yOf uses (mirrors areaBaseY for
 *  an arbitrary reference PRICE). upSign encodes which y-direction is the higher-price side. */
function refLevelY(frame: CandleRenderFrame, refPrice: number): { y: number; upSign: number } {
  const po = frame.packOrigin, vo = frame.vOrigin;
  if (po != null && vo != null) return { y: priceToValue(refPrice, frame.scaleMode) - vo, upSign: 1 };
  const map = makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);
  return { y: map(refPrice), upSign: -1 };   // pixel fallback: higher price → smaller y
}

export interface BaselinePackUnit { data: Float32Array; count: number; fill?: { data: Float32Array; count: number } }

export function baselineRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = lineSegments(frame, scope.bars, scope.seriesLen);
  const stroke = lineSegmentStream(segments, scope.out);
  const refPrice = firstVisibleClose(scope.bars, frame.renderStart, frame.renderEnd, scope.seriesLen);
  const refP = Number.isFinite(refPrice) ? refPrice : frame.priceMin;   // all-holes window → band-lo (degenerate, safe)
  const { y: refY, upSign } = refLevelY(frame, refP);
  const fill = baselineFillStream(stroke, refY, upSign, scope.fillOut);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: BASELINE_PIPELINE_KEY,
    instances: stroke.count,
    buffers: {
      instance: { gpu: null, shadow: stroke.data },
      vertex: { gpu: null, shadow: fill.data },
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,
      capped: 0,
      auxKind: AUX_TWO_COLOUR,
      fillCount: fill.count,
      fillSplit: fill.split,   // the above|below two-draw boundary (in QUADS)
    },
  };
}

export const BASELINE_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, BaselinePackUnit, LineLiveCtx, LineLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'baseline',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: baselineRenderPrimitive,
  // v1: a live tick FULL-RENDERS (the split band's trailing-quad identity flips when the forming close crosses refY —
  // no cheap O(1) rewrite). Correct (the re-pack keeps derived-band parity), O(visible bars) per coalesced frame; the
  // O(1) baseline live-tail is a documented optimization seam.
  updateLastUnit(_unit: BaselinePackUnit, _ctx: LineLiveCtx): boolean { return false; },
  liveReduce(state: LineLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};

// ══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// HLC area (T2.1) — the real HIGH-LOW band + the CLOSE line. Unlike the close-fit line family, HLC keeps the REAL
// h/l/c (only `o` synthesised = close) so the band fits the true high-low range (reduceOhlcColumnar scans h/l).
// ══════════════════════════════════════════════════════════════════════════════════════════════════════════════
// The band = quads between the HIGH poly and the LOW poly (columnSegments reads .h / .l on the CLOSE topology, so
// high/low/close share points and the band zips the stroke pair-for-pair). The close line rides buffers.instance; the
// band rides buffers.vertex (18-float footprintStrip quads — areaFillOf's exact view) → the shipped AREA fill path
// draws it UNCHANGED, single-colour, NO gradient (auxKind AUX_BAND — the floor VARIES, so the per-trend gradient off).

export const HLC_AREA_PIPELINE_KEY = 'ribbon:hlc';

/** The HLC derived store: REAL h/l/c preserved, `o` synthesised as the close alias (zero-copy — `o` is unread by the
 *  band/stroke and the h/l band scan, but the BarStore shape needs the column). Length/vol/identity follow the raw. */
export function hlcStore(bars: BarStore): BarStore {
  return { o: bars.c, h: bars.h, l: bars.l, c: bars.c, vol: bars.vol, length: bars.length, __barStore: true };
}

/**
 * The HLC band: one quad per pair between the high poly (yU) and the low poly (yL), the footprintStrip winding
 * (byte-parity with areaFillStream). high/low share the close's x-topology (columnSegments), so the two strokes zip
 * index-for-index. `out` is the §7.1 reuse seam.
 */
export function bandFillStream(hi: { data: Float32Array; count: number }, lo: { data: Float32Array; count: number }, out?: Float32Array | null): { data: Float32Array; count: number } {
  const n = Math.min(hi.count, lo.count);
  const need = n * AREA_FILL_QUAD_FLOATS;
  const data = (out && out.length >= need) ? out : new Float32Array(need);
  const H = hi.data, L = lo.data;
  let o = 0;
  for (let i = 0; i < n; i++) {
    const s = i * LINE_SEGMENT_FLOATS;
    const ax = H[s], ayH = H[s + 1], bx = H[s + 2], byH = H[s + 3];
    const ayL = L[s + 1], byL = L[s + 3];   // the low poly shares x (same topology) — read only its y's
    data[o] = ax; data[o + 1] = ayH; data[o + 2] = 0;
    data[o + 3] = ax; data[o + 4] = ayL; data[o + 5] = 0;
    data[o + 6] = bx; data[o + 7] = byH; data[o + 8] = 0;
    data[o + 9] = bx; data[o + 10] = byH; data[o + 11] = 0;
    data[o + 12] = ax; data[o + 13] = ayL; data[o + 14] = 0;
    data[o + 15] = bx; data[o + 16] = byL; data[o + 17] = 0;
    o += AREA_FILL_QUAD_FLOATS;
  }
  return { data, count: n };
}

export interface HlcPackUnit { data: Float32Array; count: number; fill?: { data: Float32Array; count: number } }

export function hlcRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const bars = scope.bars;
  const closeSeg = columnSegments(frame, bars, scope.seriesLen, bars.c);
  const hiSeg = columnSegments(frame, bars, scope.seriesLen, bars.h);
  const loSeg = columnSegments(frame, bars, scope.seriesLen, bars.l);
  const stroke = lineSegmentStream(closeSeg, scope.out);   // the visible CLOSE line
  const hiStroke = lineSegmentStream(hiSeg);               // high poly (transient — only its pairs feed the band)
  const loStroke = lineSegmentStream(loSeg);               // low poly
  const band = bandFillStream(hiStroke, loStroke, scope.fillOut);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: HLC_AREA_PIPELINE_KEY,
    instances: stroke.count,
    buffers: {
      instance: { gpu: null, shadow: stroke.data },
      vertex: { gpu: null, shadow: band.data },
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,
      capped: 0,
      auxKind: AUX_BAND,
      fillCount: band.count,
    },
  };
}

export const HLC_AREA_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, HlcPackUnit, LineLiveCtx, LineLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'hlc',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: hlcStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: hlcRenderPrimitive,
  // v1: a live tick FULL-RENDERS (the forming bar's high/low/close all move → the trailing band quad's top AND floor
  // shift; the close stroke alone would be O(1) but the band re-pack is simplest/safest). Correct, O(visible)/frame.
  updateLastUnit(_unit: HlcPackUnit, _ctx: LineLiveCtx): boolean { return false; },
  liveReduce(state: LineLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};
