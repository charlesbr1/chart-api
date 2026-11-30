// src/chart-render/box-representation.ts — the BOX PLOT RepresentationDescriptor (D15,
// DESIGN-chart-types-general §6.10). ZERO new GPU primitives:
//   BODY   = column instances [xCenter, yOf(q1), yOf(q3)] — per-instance y-bounds on the shipped
//            'quad' column pipeline (drawMainColumn, UP stream only: a box has no sign partition,
//            the DOWN slot is repurposed for the segment stream).
//   CHROME = the median + 2 whisker stems + 2 caps as lineExpand PAIR instances
//            ([x0,y0,x1,y1,ds0,ds1] — the ribbon stroke's SHIPPED, live kernel: data-space
//            endpoints, per-draw px half-width expanded in the shader ⇒ constant-px strokes at
//            any zoom; the dormant overlay 'line' pipeline builds triangle-list and cannot draw
//            line-lists — found headed). [whiskers… | medians…] with segment-count uniforms:
//            two drawMainRibbon batches (whiskers 1px dim, median ~2px full — the hierarchy).
//
// Store contract (BOX_DATA_SPEC, table-series.ts): l=min, h=max, c=o=median, aux.q1/q3 — so the
// l/h band scan spans the whiskers and the ARIA/tooltip scans read the five-number natively.
// transform = IDENTITY (the store already IS the five-number — a deriveCloseStore wrap would
// flatten l/h and destroy the whisker band). A row with ANY of the five NaN draws NOTHING (the
// hole contract). LOD (lodK>1): the columns bucket rule — ONE box per K-bucket at the bucket
// centre, from the bucket's LAST fully-finite row; widths widen to the bucket span (the columns
// halfW convention). Categorical LOD is an edge (few categories) — the documented LOW-3 stance.
//
// Tier: T0 (chart-render). Every hook PURE. Node-tested in box-representation.test.mjs.

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { makePriceToY, priceToValue } from './price-scale.ts';
import { DEFAULT_BODY_FRAC, LOD_BODY_FRAC } from './instance-buffer.ts';
import { AUX_SEGMENTS, SEGMENT_FLOATS } from './line-family-representations.ts';
import { COLUMN_INSTANCE_FLOATS } from './columns-representation.ts';

/** The BOX pack's representation key (kind:name — pickRepresentation + the mode3d quad-arm
 *  sub-dispatch routing space). */
export const BOX_PIPELINE_KEY = 'quad:box';

/** Whisker-cap half-width as a fraction of the BODY half-width (the Tukey convention: caps at
 *  half the box width). The median spans the full body width. */
export const CAP_FRAC = 0.5;

export interface BoxStreams {
  body: { data: Float32Array; count: number };
  /** lineExpand pair instances (6 floats/segment): [whiskers… | medians…], counts in SEGMENTS. */
  segs: { data: Float32Array; whiskerCount: number; medianCount: number };
}

/**
 * Build the box BODY instances + CHROME segments for [renderStart..renderEnd]. Data-space when
 * the frame carries packOrigin/vOrigin (the GPU path), px fallback otherwise — the exact
 * columnInstanceStreams duality. A row with any of {min,q1,median,q3,max} non-finite emits
 * NOTHING (no partial box). LOD bucketing mirrors the columns rule (absolute bucket edges,
 * pan-stable; the bucket's LAST fully-finite row; bucket-centre x; bucket-wide body).
 */
export function boxStreams(frame: CandleRenderFrame, scope: CandleRenderScope): BoxStreams {
  const bars = scope.bars;
  const q1c = scope.aux ? scope.aux['q1'] : null;
  const q3c = scope.aux ? scope.aux['q3'] : null;
  const po = frame.packOrigin, vo = frame.vOrigin;
  const dataSpace = po != null && vo != null;
  const yOf = dataSpace
    ? (p: number) => priceToValue(p, frame.scaleMode) - (vo as number)
    : makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);
  const xOf = dataSpace
    ? (i: number) => i - (po as number)
    : (i: number) => frame.padX + (i - frame.renderStart + 0.5) * frame.slot;
  const K = frame.lodK > 1 ? Math.floor(frame.lodK) : 1;
  // body half-width in the STREAM's x units: data-space = bar units (frac/2, ×K at LOD — the
  // bucket-wide body); px fallback = frac×slot/2. The renderer's own body halfW (mode3d) uses
  // the same frac constants — the chrome extents stay glued to the rendered body by sharing them.
  const frac = K > 1 ? LOD_BODY_FRAC : DEFAULT_BODY_FRAC;
  const bodyHalf = dataSpace ? (frac * K) / 2 : (frac * frame.slot) / 2;
  const capHalf = bodyHalf * CAP_FRAC;

  const body: number[] = [];
  const whisk: number[] = [];
  const med: number[] = [];
  const seg = (arr: number[], x0: number, y0: number, x1: number, y1: number) => { arr.push(x0, y0, x1, y1, 0, 0); };   // the lineExpand pair contract: p0.x, p0.y, p1.x, p1.y, ds0, ds1 (line-representation.ts:47)
  const emit = (xi: number, mn: number, q1: number, md: number, q3: number, mx: number) => {
    const x = xOf(xi);
    const yMin = yOf(mn), yQ1 = yOf(q1), yMed = yOf(md), yQ3 = yOf(q3), yMax = yOf(mx);
    if (!Number.isFinite(yMin) || !Number.isFinite(yQ1) || !Number.isFinite(yMed) || !Number.isFinite(yQ3) || !Number.isFinite(yMax)) return;   // a log-invalid value (≤0) draws nothing — never a broken box
    body.push(x, yQ1, yQ3);
    seg(whisk, x, yMin, x, yQ1);                          // low stem
    seg(whisk, x, yQ3, x, yMax);                          // high stem
    seg(whisk, x - capHalf, yMin, x + capHalf, yMin);     // low cap
    seg(whisk, x - capHalf, yMax, x + capHalf, yMax);     // high cap
    seg(med, x - bodyHalf, yMed, x + bodyHalf, yMed);     // the median — full body width, its own batch
  };
  const fiveOf = (i: number): [number, number, number, number, number] | null => {
    const mn = bars.l[i], q1 = q1c ? q1c[i] : NaN, md = bars.c[i], q3 = q3c ? q3c[i] : NaN, mx = bars.h[i];
    return (Number.isFinite(mn) && Number.isFinite(q1) && Number.isFinite(md) && Number.isFinite(q3) && Number.isFinite(mx))
      ? [mn, q1, md, q3, mx] : null;
  };
  if (K < 2) {
    const s = Math.max(0, frame.renderStart), e = Math.min(scope.seriesLen - 1, frame.renderEnd);
    for (let i = s; i <= e; i++) { const f = fiveOf(i); if (f) emit(i, f[0], f[1], f[2], f[3], f[4]); }
  } else {
    const lo = Math.max(0, Math.floor(frame.renderStart / K) * K);
    const hi = Math.min(scope.seriesLen - 1, (Math.floor(frame.renderEnd / K) + 1) * K - 1);
    for (let b = lo; b <= hi; b += K) {
      const end = Math.min(b + K - 1, hi);
      for (let i = end; i >= b; i--) { const f = fiveOf(i); if (f) { emit((b + end) / 2, f[0], f[1], f[2], f[3], f[4]); break; } }
    }
  }
  const whiskerCount = whisk.length / SEGMENT_FLOATS;
  const medianCount = med.length / SEGMENT_FLOATS;
  const segs = new Float32Array(whisk.length + med.length);
  segs.set(whisk, 0); segs.set(med, whisk.length);
  return {
    body: { data: Float32Array.from(body), count: body.length / COLUMN_INSTANCE_FLOATS },
    segs: { data: segs, whiskerCount, medianCount },
  };
}

export function boxRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const { body, segs } = boxStreams(frame, scope);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'quad',
    pipelineKey: BOX_PIPELINE_KEY,
    instances: body.count,
    buffers: {
      instance: { gpu: null, shadow: body.data },   // the BODIES (q1→q3 column instances, up token)
      vertex: { gpu: null, shadow: segs.data },      // the CHROME segments [whiskers… | medians…]
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      upCount: body.count,
      downCount: 0,                                  // no sign partition — the vertex slot carries chrome, never DOWN columns
      baseline: 0,
      auxKind: AUX_SEGMENTS,
      segWhiskerCount: segs.whiskerCount,
      segMedianCount: segs.medianCount,
    },
  };
}

export interface BoxPackUnit { data: Float32Array; count: number }
export interface BoxLiveState { readonly bars: import('./bar-store.ts').BarStore }

/**
 * The BOX descriptor — klass A1 (direct store: the five-number IS the store, no derive — a
 * deriveCloseStore wrap would flatten l/h and destroy the whisker band). updateLastUnit =
 * full-render (an updateLastBox repaint rebuilds the visible pack — O(visible), the columns
 * contract); liveReduce = extend.
 */
export const BOX_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, BoxPackUnit, BoxLiveState, BoxLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'box',
  klass: 'A1',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return rawSeries;
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: boxRenderPrimitive,
  updateLastUnit(_unit: BoxPackUnit, _ctx: BoxLiveState): boolean { return false; },
  liveReduce(state: BoxLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A', chromeVoice: 'none' },   // owner chore: the pseudo-OHLC legend voiced O=C=median (a fabricated reading) and a last-price line is alien to a categorical axis — the five-number voice lives in the tooltip + ARIA (the box-plot class stance: Plotly/ECharts hover-only)
};
