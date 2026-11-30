// src/chart-render/columns-representation.ts — the COLUMNS / HISTOGRAM RepresentationDescriptor (DP-3 T2.2). Per
// DESIGN-price-representations §1: columns is A2 (value-transform) — the derived store encodes `o=baseline, c=value`
// so the engine's `dir = c≥o` two-colours the bars (up for value≥baseline, down below), and the band INCLUDES the
// baseline (`l=min(baseline,v)`, `h=max(baseline,v)`) so the pane fits from the baseline to the values. baseline = 0
// (Q5 default; a user-set baseline via typeParams is a later seam — renderPrimitive has no typeParams). The GPU
// primitive is the P2 COLUMN (`kind:'quad'`), NOT the ribbon/prism: a flat abutting rect from the baseline to the
// value, the correct histogram primitive (DESIGN-display §5).
//
// TWO-COLOUR without a shader change: `renderPrimitive` PARTITIONS the bars by direction into TWO columnInstances
// streams — UP (value≥baseline) rides `buffers.instance`, DOWN rides `buffers.vertex` (the 2-slot PackBuffers, the
// AREA stroke+fill precedent). The mode3d quad arm draws each via `renderer.drawMainColumn` (the shipped `column`
// pipeline, ONE per-draw colour) — up in the up token, down in the down token. v1 with baseline 0 + price (value>0):
// the DOWN stream is empty ⇒ all-green (correct); a value below the baseline populates DOWN ⇒ red. The columnInstances
// layout is re-emitted HERE (T0 cannot import chart-3d; byte-parity pinned by the test against chart-3d columnInstances).
//
// Tier: T0 (chart-render). Every hook PURE. arcade:false (D5), persistenceScope shared-A (same time map as candle).

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { deriveCloseStore } from './line-representation.ts';
import { priceToValue, makePriceToY } from './price-scale.ts';

/** The COLUMNS pack's representation key (kind:name — pickRepresentation routing space). */
export const COLUMNS_PIPELINE_KEY = 'quad:columns';

/** Floats per COLUMN instance: xCenter, yA (baseline), yB (value) — MIRRORS chart-3d `COLUMN_INSTANCE_FLOATS`;
 *  byte-parity with `columnInstances` is pinned by columns-representation.test.mjs (T0 cannot import chart-3d). */
export const COLUMN_INSTANCE_FLOATS = 3;

/** The v1 baseline (Q5): 0. A user-set baseline rides typeParams once the transform threads it (renderPrimitive has
 *  no typeParams today — the same seam as baseline's refLevel). */
export const COLUMNS_BASELINE = 0;

/**
 * The COLUMNS derived store: `o=h=l=c=close` (ALIAS the raw close column) — the CLOSE-FIT band, exactly like line/area.
 * Crucially it does NOT extend the band to the baseline: a baseline of 0 would drive the price band's min to 0, and
 * `priceToValue(0,'log')` is NaN → the 2D price grid/axis (and any log mapping) breaks. The bars still ORIGIN at the
 * baseline — the render CLAMPS it into the visible band (log-safe) — so the histogram fills the visible range from the
 * (clamped) baseline. A true "from-0" band in LINEAR is a documented seam (needs a scale-aware band). The aliasing
 * keeps the band FRESH on every in-place live tick (the deriveCloseStore discipline); indicators feed the RAW series.
 */
export function columnStore(bars: BarStore): BarStore {
  return deriveCloseStore(bars);   // the SAME close-fit alias as line/area (o=h=l=c=close) — one recipe, no drift
}

/**
 * Build the UP + DOWN column-instance streams for [renderStart..renderEnd]. Each bar → `[xCenter, yA=baselineY,
 * yB=valueY]` (data-space or the pixel fallback per the frame), partitioned by `value ≥ baseline`. A non-finite value
 * is dropped (no column). Byte-identical per-instance layout to chart-3d `columnInstances`.
 */
export function columnInstanceStreams(
  frame: CandleRenderFrame, bars: BarStore, seriesLen: number, baseline: number,
): { up: { data: Float32Array; count: number }; down: { data: Float32Array; count: number } } {
  const po = frame.packOrigin, vo = frame.vOrigin;
  const dataSpace = po != null && vo != null;
  const yOf = dataSpace
    ? (p: number) => priceToValue(p, frame.scaleMode) - (vo as number)
    : makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);
  const xOf = dataSpace
    ? (i: number) => i - (po as number)
    : (i: number) => frame.padX + (i - frame.renderStart + 0.5) * frame.slot;
  const c = bars.c;
  // The bars ORIGIN at the baseline, but the baseline is CLAMPED into the visible band [priceMin, priceMax] so a
  // baseline below the range (0 for a price series) maps to the pane floor — never to a log-invalid price (yOf(0) is
  // NaN in log). The DIRECTION uses the RAW baseline (two-colour about the true reference); only the origin y is clamped.
  const clampedBaseline = Math.min(Math.max(baseline, frame.priceMin), frame.priceMax);
  const yBase = yOf(clampedBaseline);
  const up: number[] = [], down: number[] = [];
  const emit = (xi: number, v: number) => (v >= baseline ? up : down).push(xOf(xi), yBase, yOf(v));
  // LOD PARITY with candle (packInstances lodK buckets) + line (m4Level): at K>1 emit ONE column per K-bar BUCKET,
  // never one per raw bar — else a zoomed-out columns pack emits K× the candle's instances (unbounded, past the
  // MAX_INSTANCES budget) as sub-pixel overlapping slivers. The bucket's column = its LAST finite close (the bucket
  // "close"), positioned at the bucket CENTRE (the mode3d halfW widens to the K-bar bucket width to match).
  const K = frame.lodK > 1 ? Math.floor(frame.lodK) : 1;
  if (K < 2) {
    const s = Math.max(0, frame.renderStart), e = Math.min(seriesLen - 1, frame.renderEnd);
    for (let i = s; i <= e; i++) { const v = c[i]; if (Number.isFinite(v)) emit(i, v); }   // a hole draws no column
  } else {
    const lo = Math.max(0, Math.floor(frame.renderStart / K) * K);      // snap to absolute bucket edges (pan-stable)
    const hi = Math.min(seriesLen - 1, (Math.floor(frame.renderEnd / K) + 1) * K - 1);
    for (let b = lo; b <= hi; b += K) {
      const end = Math.min(b + K - 1, hi);
      let li = -1;
      for (let i = end; i >= b; i--) { if (Number.isFinite(c[i])) { li = i; break; } }   // the bucket's LAST finite close
      if (li >= 0) emit((b + end) / 2, c[li]);                          // x = bucket centre; value = the bucket close
    }
  }
  return { up: { data: Float32Array.from(up), count: up.length / COLUMN_INSTANCE_FLOATS }, down: { data: Float32Array.from(down), count: down.length / COLUMN_INSTANCE_FLOATS } };
}

/** The engine-facing view of a COLUMNS quad pack — the up/down instance streams (throws on a mis-kinded pack:
 *  producer bug, never a render fallback). The mode3d quad arm draws each via drawMainColumn (up/down tokens). */
export function columnStreamsOf(pack: PrimitivePack): { up: { data: Float32Array; count: number }; down: { data: Float32Array; count: number } } {
  if (pack.kind !== 'quad') throw new Error(`columns pack: kind 'quad' is the kernel contract (got '${pack.kind}')`);
  const inst = pack.buffers.instance, vert = pack.buffers.vertex;
  if (!inst || !(inst.shadow instanceof Float32Array)) throw new Error('columns pack: a Float32Array UP stream is the kernel contract');
  const up = { data: inst.shadow, count: pack.uniforms.upCount ?? 0 };
  const down = (vert && vert.shadow instanceof Float32Array) ? { data: vert.shadow, count: pack.uniforms.downCount ?? 0 } : { data: new Float32Array(0), count: 0 };
  return { up, down };
}

export function columnsRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const { up, down } = columnInstanceStreams(frame, scope.bars, scope.seriesLen, COLUMNS_BASELINE);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'quad',
    pipelineKey: COLUMNS_PIPELINE_KEY,
    instances: up.count + down.count,
    buffers: {
      instance: { gpu: null, shadow: up.data },     // the UP columns (value≥baseline) — the up token
      vertex: { gpu: null, shadow: down.data },     // the DOWN columns (value<baseline) — the down token
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      upCount: up.count,
      downCount: down.count,
      baseline: COLUMNS_BASELINE,
    },
  };
}

export interface ColumnsPackUnit { data: Float32Array; count: number }
export interface ColumnsLiveState { readonly bars: BarStore }

/**
 * The COLUMNS descriptor — A2 (value-transform, `o=baseline / c=value`): transform = the columnStore wrap (aliased
 * close-fit band incl. the baseline), reduce = the pinned canonical mip, renderPrimitive = the two-stream quad pack,
 * updateLastUnit = FULL-RENDER the tick (v1: a forming column changing height — and possibly crossing the baseline,
 * flipping its up/down stream — is rebuilt, not O(1)-rewritten; correct, O(visible)/frame; the O(1) tail is a seam),
 * liveReduce = extend (the aliased close column follows the raw tick by construction).
 */
export const COLUMNS_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, ColumnsPackUnit, ColumnsLiveState, ColumnsLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'columns',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: columnStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: columnsRenderPrimitive,
  updateLastUnit(_unit: ColumnsPackUnit, _ctx: ColumnsLiveState): boolean { return false; },
  liveReduce(state: ColumnsLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};

/** DP-5 burndown — the CATEGORICAL BAR: the SAME P2 column render at baseline 0 (sign
 *  partition up/down), byte-identical streams; "distinct from a price bar series only in
 *  its axis" (DESIGN-chart-types-general.md:102) is realized as an id-only clone — the
 *  ordinal X voice rides the series' `categories` (table-series BAR_DATA_SPEC), never this
 *  descriptor. The LINEAR band is zero-anchored at the frame (chart-frame zeroAnchor — review
 *  p1 MED-1); log keeps the columns seam. CONTRACTS on file (review p1): LOD lodK>1 buckets K
 *  categories into one drawn column while the hover voice titles the SNAPPED single category
 *  (LOW-3 — pre-existing columns machinery surfacing at sub-pixel pitch; the axis thins
 *  independently); the inherited liveReduce 'extend' would outgrow `categories` (LOW-4 —
 *  unreachable today: categorical series only enter via the static setTable; a future live
 *  door must grow categories WITH bars or the appended bar falls back to the date voice). */
export const BAR_REPRESENTATION: typeof COLUMNS_REPRESENTATION = {
  ...COLUMNS_REPRESENTATION,
  id: 'bar',
  capabilities: { ...COLUMNS_REPRESENTATION.capabilities, zeroBaseline: true },   // D16 p2 MED-1: the categorical bar is the ONE magnitude type — its linear band anchors at 0
};
