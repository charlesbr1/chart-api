// src/chart-render/scatter-representation.ts — SCATTER (DP-5 phase 1, the first general-catalog
// type): every close point gets a fixed-px round marker and NO stroke — the dots-only half of
// line-markers. Lowers onto P3 points (the shipped DOTS billboard kernel) through the SAME pack
// shape as line-markers (kind 'ribbon', auxKind AUX_MARKERS): the stroke stream is EMPTY
// (instances 0 → the slab arm draws nothing), the marker stream carries one 6-vertex billboard
// per present point. A NaN y (a Table missing cell → the NaN close sentinel) simply has no dot.
//
// Data: the trading path feeds it like any A2 type (close = the value); the catalog path binds a
// Table through SCATTER_DATA_SPEC (x numeric|datetime · y numeric — size/color join with the
// bubble/palette work) and rides table-series.ts into the same SeriesCore.

import type {
  RepresentationDescriptor, RepresentationParams, PrimitivePack, SeriesCore,
  LiveTick, LiveReduceResult,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { deriveCloseStore } from './line-representation.ts';
import { markerDotStream, AUX_MARKERS } from './line-family-representations.ts';
import { priceToValue, makePriceToY } from './price-scale.ts';
import type { BarStore } from './bar-store.ts';
import { SERIES_DATA_SPECS, type SeriesDataSpec } from './table-series.ts';

export const SCATTER_PIPELINE_KEY = 'ribbon:scatter';

const EMPTY_STROKE = new Float32Array(0);

/** The Table data contract of the scatter type (bindTable validates it ONCE — DESIGN-chart-types
 *  §4). size/color channels land with the bubble/palette slice of phase 1. */
export const SCATTER_DATA_SPEC: SeriesDataSpec = {
  type: 'scatter',
  sortX: true,   // ④ a CLOUD: rows carry no order, so the adapter sorts by x and tolerates duplicates
  channels: [
    { channel: 'x', kinds: ['numeric', 'datetime'], required: true },
    { channel: 'y', kinds: ['numeric'], required: true, storeRole: 'close' },
  ],
};

export interface ScatterPackUnit { data: Float32Array; count: number }
interface ScatterLiveState { bars: SeriesCore['bars'] }

/**
 * Every FINITE close in the render range becomes a point — one flat [x,y,0]* run, marker-stream
 * ready. Deliberately NOT lineSegments: a polyline drops sub-2-point runs (an isolated point
 * between gaps draws no LINE), but a scatter owes every present point its dot — connectivity is
 * not part of the type. LOD note (v1): every point is emitted regardless of lodK — dots are one
 * billboard each and the §11.3 harness watches the budget; an M4-selected scatter decimation is
 * a later slice. x/y reuse columnSegments' exact spaces (data-space packOrigin/vOrigin, else the
 * pixel fallback) so scatter points land byte-where a line vertex would.
 */
export function scatterPoints(frame: CandleRenderFrame, bars: BarStore, seriesLen: number): number[][] {
  const po = frame.packOrigin, vo = frame.vOrigin;
  const dataSpace = po != null && vo != null;
  const yOf = dataSpace
    ? (p: number) => priceToValue(p, frame.scaleMode) - (vo as number)
    : makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);
  const xOf = dataSpace
    ? (i: number) => i - (po as number)
    : (i: number) => frame.padX + (i - frame.renderStart + 0.5) * frame.slot;
  const c = bars.c;
  const run: number[] = [];
  const s = Math.max(0, frame.renderStart), e = Math.min(seriesLen - 1, frame.renderEnd);
  for (let i = s; i <= e; i++) {
    const cv = c[i];
    if (Number.isFinite(cv)) run.push(xOf(i), yOf(cv), 0);
  }
  return run.length ? [run] : [];
}

export function scatterRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = scatterPoints(frame, scope.bars, scope.seriesLen);
  const markers = markerDotStream(segments, scope.fillOut);   // §7.1 — the same reuse seam as line-markers
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: SCATTER_PIPELINE_KEY,
    instances: 0,                                             // NO stroke — the dots are the series
    buffers: {
      instance: { gpu: null, shadow: EMPTY_STROKE },          // empty lineExpand stream (the arm draws 0 pairs)
      vertex: { gpu: null, shadow: markers.data },            // the dot billboards (drawMainMarkers's view)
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

// ④ — setTable's per-type dispatch reads the T0 registry; without this line a `setType('scatter')`
// chart bound its Table through the GENERIC XY spec, so the cloud contract declared above was
// never reached. The bubble twin has registered since its own slice — same registries-not-switches
// seam, and the reason ④'s door-level sort belongs on the SPEC rather than on the type id.
SERIES_DATA_SPECS['scatter'] = SCATTER_DATA_SPEC;

export const SCATTER_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, ScatterPackUnit, unknown, ScatterLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'scatter',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: scatterRenderPrimitive,
  // a live tick FULL-RENDERS (uniform with line-markers v1 — the trailing dot is rebuilt with the
  // pack; the O(1) trailing-dot rewrite is the same documented optimization seam).
  updateLastUnit(_unit: ScatterPackUnit, _ctx: unknown): boolean { return false; },
  liveReduce(state: ScatterLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};
