// src/chart-render/bubble-representation.ts — BUBBLE (DP-5 phase 1): scatter with a per-point
// radius driven by a third channel — P3 points on the dotsSized kernel (per-vertex radius, its
// own 5-float billboard stream). The radius scale is AREA-TRUE: r ∝ √(size/sizeMax) (a bubble
// twice the value reads twice the AREA, the honest encoding — a linear-radius bubble lies
// quadratically), clamped to [R_MIN, R_MAX] CSS px. sizeMax = the max FINITE size over the WHOLE
// column (never the visible window — a pan must not re-scale every bubble). Missing size (NaN)
// renders the minimum radius (the point exists; its magnitude is unknown — omitting it would
// hide the y datum, inflating it would lie).
//
// Data: BUBBLE_DATA_SPEC = {x, y(close), size(aux 'size', nonNegative — negatives are BIND
// errors, never abs)}. The trading path (setData, no aux) renders every dot at R_MIN — a
// degenerate but honest scatter.

import type {
  RepresentationDescriptor, RepresentationParams, PrimitivePack, SeriesCore,
  LiveTick, LiveReduceResult,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { deriveCloseStore } from './line-representation.ts';
import { scatterPoints } from './scatter-representation.ts';
import { AUX_MARKERS_SIZED } from './line-family-representations.ts';
import { SERIES_DATA_SPECS, type SeriesDataSpec } from './table-series.ts';
import { INTERACTIONS, formatQty, type SeriesLike } from './interaction-registry.ts';

export const BUBBLE_PIPELINE_KEY = 'ribbon:bubble';
export const BUBBLE_DOT_FLOATS = 5;              // cx, cy, cornerX, cornerY, radiusPx
export const BUBBLE_R_MIN = 2;                   // CSS px — the missing/zero-size floor
export const BUBBLE_R_MAX = 18;                  // CSS px — the sizeMax bubble

const EMPTY_STROKE = new Float32Array(0);

/** The Table data contract of the bubble type. */
export const BUBBLE_DATA_SPEC: SeriesDataSpec = {
  type: 'bubble',
  sortX: true,   // ④ the scatter twin — same cloud semantics
  channels: [
    { channel: 'x', kinds: ['numeric', 'datetime'], required: true },
    { channel: 'y', kinds: ['numeric'], required: true, storeRole: 'close' },
    { channel: 'size', kinds: ['numeric'], required: true, constraint: 'nonNegative', auxRole: 'size' },
  ],
};

// setTable's per-type dispatch reads the T0 registry; this T1 module contributes its contract at
// load (registries-not-switches — representations.ts imports us, so registration precedes any bind).
SERIES_DATA_SPECS['bubble'] = BUBBLE_DATA_SPEC;

/** Area-true radius for one size value against the column max. Pure, pinned by tests. */
export function bubbleRadiusPx(size: number, sizeMax: number): number {
  if (!Number.isFinite(size) || !(size > 0) || !(sizeMax > 0)) return BUBBLE_R_MIN;
  const t = Math.sqrt(Math.min(1, size / sizeMax));
  return BUBBLE_R_MIN + (BUBBLE_R_MAX - BUBBLE_R_MIN) * t;
}

/** The max FINITE size over the whole column (stable under pan/zoom — deterministic selection). */
export function bubbleSizeMax(size: ArrayLike<number> | null | undefined): number {
  if (!size) return 0;
  let m = 0;
  for (let i = 0; i < size.length; i++) { const v = size[i]; if (Number.isFinite(v) && v > m) m = v; }
  return m;
}

/**
 * Expand the scatter point runs into the SIZED billboard stream — 6 vertices × 5 floats per
 * point, the dots corner winding, radius from the point's ROW (the runs carry x = bar −
 * packOrigin, so row = x + packOrigin re-derives the size index; the pixel fallback path passes
 * rowOf to invert its own x). `out` is the §7.1 reuse seam.
 */
export function bubbleDotStream(segments: number[][], radiusOf: (xStream: number) => number, out?: Float32Array | null): { data: Float32Array; count: number } {
  let nPts = 0;
  for (const seg of segments) nPts += Math.floor(seg.length / 3);
  const need = nPts * 6 * BUBBLE_DOT_FLOATS;
  const data = (out && out.length >= need) ? out : new Float32Array(need);
  let o = 0;
  for (const seg of segments) {
    const n = Math.floor(seg.length / 3);
    for (let p = 0; p < n; p++) {
      const cx = seg[p * 3], cy = seg[p * 3 + 1];
      const r = radiusOf(cx);
      const v = (ix: number, iy: number) => { data[o++] = cx; data[o++] = cy; data[o++] = ix; data[o++] = iy; data[o++] = r; };
      v(-1, -1); v(-1, 1); v(1, -1);
      v(1, -1); v(-1, 1); v(1, 1);
    }
  }
  return { data, count: nPts };
}

/** The engine-facing view of a bubble pack's SIZED dot stream — null on any other ribbon. */
export function bubbleDotsOf(pack: PrimitivePack): { data: Float32Array; count: number } | null {
  if (pack.kind !== 'ribbon' || pack.uniforms.auxKind !== AUX_MARKERS_SIZED) return null;
  const v = pack.buffers.vertex;
  if (!v) return null;
  if (!(v.shadow instanceof Float32Array)) throw new Error('bubble pack: a Float32Array sized-dot stream is the kernel contract');
  const count = pack.uniforms.markerCount ?? 0;
  if (v.shadow.length < count * 6 * BUBBLE_DOT_FLOATS) throw new Error('bubble pack: markerCount exceeds the sized-dot stream');
  return { data: v.shadow, count };
}

export interface BubblePackUnit { data: Float32Array; count: number }
interface BubbleLiveState { bars: SeriesCore['bars'] }

export function bubbleRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = scatterPoints(frame, scope.bars, scope.seriesLen);
  const size = scope.aux ? scope.aux['size'] : null;
  const sizeMax = bubbleSizeMax(size);
  // invert the stream x back to the data ROW: data-space x = row − packOrigin; pixel fallback
  // x = padX + (row − renderStart + 0.5)·slot.
  const po = frame.packOrigin;
  const rowOf = po != null
    ? (x: number) => Math.round(x + po)
    : (x: number) => Math.round((x - frame.padX) / frame.slot - 0.5 + frame.renderStart);
  const radiusOf = (x: number) => (size ? bubbleRadiusPx(size[rowOf(x)], sizeMax) : BUBBLE_R_MIN);
  const markers = bubbleDotStream(segments, radiusOf, scope.fillOut);
  const vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: BUBBLE_PIPELINE_KEY,
    instances: 0,                                             // NO stroke — the sized dots are the series
    buffers: {
      instance: { gpu: null, shadow: EMPTY_STROKE },
      vertex: { gpu: null, shadow: markers.data },
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,
      capped: 0,
      auxKind: AUX_MARKERS_SIZED,
      markerCount: markers.count,
    },
  };
}

// The §8 interaction entry rides the same self-registration seam as the data spec: hits are
// EDGE-distance against the same area-true radius the pixels draw (one radius source); the
// column max is memoized per aux array (the scan calls radiusOf per candidate).
const SIZE_MAX_CACHE = new WeakMap<Float64Array, number>();
function cachedSizeMax(size: Float64Array): number {
  let m = SIZE_MAX_CACHE.get(size);
  if (m === undefined) { m = bubbleSizeMax(size); SIZE_MAX_CACHE.set(size, m); }
  return m;
}
INTERACTIONS['bubble'] = {
  snap: 'point',
  maxDistPx: 24,
  maxRadiusPx: BUBBLE_R_MAX,
  radiusOf: (s: SeriesLike, i: number) => {
    const size = s.aux ? s.aux['size'] : undefined;
    return size ? bubbleRadiusPx(size[i], cachedSizeMax(size)) : BUBBLE_R_MIN;
  },
  voice: (s: SeriesLike, i: number, fmt: (v: number) => string) => {
    const size = s.aux ? s.aux['size'] : undefined;
    return {
      title: INTERACTIONS['scatter'].voice(s, i, fmt).title,
      lines: [fmt(s.bars.c[i]), `taille ${formatQty(size ? size[i] : NaN)}`],
    };
  },
};

export const BUBBLE_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, BubblePackUnit, unknown, BubbleLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'bubble',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };   // the {...rawSeries} spread carries series.aux through
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: bubbleRenderPrimitive,
  updateLastUnit(_unit: BubblePackUnit, _ctx: unknown): boolean { return false; },   // live tick full-renders (the scatter v1 rule)
  liveReduce(state: BubbleLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};
