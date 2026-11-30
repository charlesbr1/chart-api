// src/chart-render/spline-representation.ts — SPLINE (DP-5 phase 1): the smoothed line — a
// Catmull-Rom curve-preprocess over the close polyline, rendered by the SAME ribbon path as
// 'line' (P1; no new GPU surface — the §1 lowering's "spline = a curve-preprocess transform").
//
// Interpolation: UNIFORM Catmull-Rom, SUBDIV points per interval, endpoint-clamped (P₋₁=P₀,
// Pₙ₊₁=Pₙ — the curve starts/ends exactly on the data). Uniform (not centripetal) on purpose:
// the ordinal series model makes x bar-index-uniform BY CONSTRUCTION, where the two coincide up
// to parameterization — and the centripetal chord lengths would mix data-space y units with
// bar-index x units (incommensurable; the "right" centripetal lives in pixel space, a later
// P1-curve slice if data ever warrants it). The curve PASSES THROUGH every control point (the
// Catmull-Rom property — pinned by test); each NaN-broken run interpolates independently (a gap
// never bridges).

import type {
  RepresentationDescriptor, RepresentationParams, PrimitivePack, SeriesCore,
  LiveTick, LiveReduceResult,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { deriveCloseStore, lineSegments, lineSegmentStream } from './line-representation.ts';

export const SPLINE_PIPELINE_KEY = 'ribbon:spline';
/** Interpolated points per control interval (8 reads smooth at every zoom; instances ×8 — trivial GPU load). */
export const SPLINE_SUBDIV = 8;

/**
 * Uniform Catmull-Rom over one [x,y,0]* run → the densified run (same layout). Control points
 * are the run's own points, endpoint-clamped. Every control point is emitted EXACTLY (t=0 of its
 * interval + the final point), so the curve is anchored to the data.
 */
export function catmullRomRun(run: number[], subdiv = SPLINE_SUBDIV): number[] {
  const n = Math.floor(run.length / 3);
  if (n < 3 || subdiv < 2) return run;                 // 1-2 points: a dot/straight segment — nothing to smooth
  const px = (i: number) => run[Math.max(0, Math.min(n - 1, i)) * 3];
  const py = (i: number) => run[Math.max(0, Math.min(n - 1, i)) * 3 + 1];
  const out: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const x0 = px(i - 1), y0 = py(i - 1), x1 = px(i), y1 = py(i);
    const x2 = px(i + 1), y2 = py(i + 1), x3 = px(i + 2), y3 = py(i + 2);
    for (let s = 0; s < subdiv; s++) {
      const t = s / subdiv, t2 = t * t, t3 = t2 * t;
      out.push(
        0.5 * ((2 * x1) + (-x0 + x2) * t + (2 * x0 - 5 * x1 + 4 * x2 - x3) * t2 + (-x0 + 3 * x1 - 3 * x2 + x3) * t3),
        0.5 * ((2 * y1) + (-y0 + y2) * t + (2 * y0 - 5 * y1 + 4 * y2 - y3) * t2 + (-y0 + 3 * y1 - 3 * y2 + y3) * t3),
        0,
      );
    }
  }
  out.push(px(n - 1), py(n - 1), 0);                   // the last control point, exact
  return out;
}

export interface SplinePackUnit { data: Float32Array; count: number }
interface SplineLiveState { bars: SeriesCore['bars'] }

export function splineRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = lineSegments(frame, scope.bars, scope.seriesLen).map((run) => catmullRomRun(run));
  const stroke = lineSegmentStream(segments, scope.out);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: SPLINE_PIPELINE_KEY,
    instances: stroke.count,
    buffers: { instance: { gpu: null, shadow: stroke.data } },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,
      capped: 0,
    },
  };
}

export const SPLINE_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, SplinePackUnit, unknown, SplineLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'spline',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: splineRenderPrimitive,
  updateLastUnit(_unit: SplinePackUnit, _ctx: unknown): boolean { return false; },   // live tick full-renders (the forming point re-shapes its whole tail interval)
  liveReduce(state: SplineLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};
