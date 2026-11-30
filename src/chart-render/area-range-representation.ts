// src/chart-render/area-range-representation.ts — AREA-RANGE (DP-5 phase 1): a filled band
// between TWO value series (lo/hi) with both edge strokes — the general catalog's P6 band over
// arbitrary data. Structurally the HLC band with the close line replaced by the pair of edge
// polylines: the band quads ride bandFillStream (AUX_BAND, byte-parity winding with the area
// fill) and BOTH edges concatenate into the ONE lineExpand instance stream (segments are
// independent runs — the stream carries any number of them).
//
// Data: the catalog path binds a Table through RANGE_DATA_SPEC (x · lo · hi — table-series maps
// them into the store's low/high, c = mid for the badge/legend/autoscale read-outs; a NaN on
// either side is a gap that breaks band AND edges together). The trading path (setData OHLC)
// renders the bars' own high-low envelope — the same hlcStore transform HLC uses.

import type {
  RepresentationDescriptor, RepresentationParams, PrimitivePack, SeriesCore,
  LiveTick, LiveReduceResult,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { columnSegments, lineSegmentStream } from './line-representation.ts';
import { hlcStore, bandFillStream, AUX_BAND } from './line-family-representations.ts';

export const AREA_RANGE_PIPELINE_KEY = 'ribbon:area-range';

export interface AreaRangePackUnit { data: Float32Array; count: number; fill?: { data: Float32Array; count: number } }
interface AreaRangeLiveState { bars: SeriesCore['bars'] }

export function areaRangeRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const bars = scope.bars;
  const hiSeg = columnSegments(frame, bars, scope.seriesLen, bars.h);
  const loSeg = columnSegments(frame, bars, scope.seriesLen, bars.l);
  const edges = lineSegmentStream([...hiSeg, ...loSeg], scope.out);   // BOTH edges in one stream (independent runs)
  const hiStroke = lineSegmentStream(hiSeg);                          // transient — pairs feed the band zip
  const loStroke = lineSegmentStream(loSeg);
  const band = bandFillStream(hiStroke, loStroke, scope.fillOut);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: AREA_RANGE_PIPELINE_KEY,
    instances: edges.count,
    buffers: {
      instance: { gpu: null, shadow: edges.data },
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

export const AREA_RANGE_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, AreaRangePackUnit, unknown, AreaRangeLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'area-range',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: hlcStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: areaRangeRenderPrimitive,
  // v1: a live tick FULL-RENDERS (uniform with HLC — the trailing band quad's top AND floor move together).
  updateLastUnit(_unit: AreaRangePackUnit, _ctx: unknown): boolean { return false; },
  liveReduce(state: AreaRangeLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};
