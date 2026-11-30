// src/chart-render/candle-representation.ts — the CANDLE RepresentationDescriptor: the FIRST real
// implementation of the F5 contract (representation.ts), and DP-2/B1's deliverable — the GPU
// `renderPrimitive` BODY that was DP-2-gated. The body canonises the exact data-space packing
// `mode3d-core.buildFrameInstances` runs today (same packInstances, same origin/yOf recipe) so the
// runtime rewire is byte-identical by construction; the pack passes `validatePrimitivePack` (the
// structural golden) and carries the §4 rebase origins in its uniforms.
//
// Tier: T0 (chart-render) — imports ONLY T0 siblings (instance-buffer relocated here in B1-a for
// exactly this reason; price-scale was always T0). Every hook is PURE (frame = frozen snapshot,
// scope = data — the depths are DATA computed upstream by the engine's Z pipeline, never a handle).
// The SVG `renderCandles` path is UNTOUCHED (the dormant headless oracle — DESIGN-display §2.3).

import type {
  PrimitivePack, RenderFrame, RenderScope, RepresentationDescriptor, RepresentationParams,
  LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import { packInstances, updateLastInstance } from './instance-buffer.ts';
import { priceToValue, makePriceToY, type ScaleMode } from './price-scale.ts';

// ── The DP-2 candle narrowings (ADDITIVE on the F5 core — hooks typed against the core keep
//    compiling against these richer shapes; DESIGN-display §5 "DP-2 NARROWS this") ──────────────

/**
 * The concrete frame the shipped data-space candle pack reads. `renderStart/renderEnd` (the core)
 * ARE the candle's view bounds (A1: the emit range is the view); the narrowing adds the px
 * x-mapping (width/z stay px both ways — §4), the y mapping mode, LOD parity, and the §4 rebase
 * origins. `packOrigin/vOrigin` null = the DEGENERATE-GEOMETRY pixel fallback (slot ≤ 0 / empty
 * band — buildViewport returned null): y falls back to makePriceToY and x to absolute px,
 * byte-identical to the legacy pixel pack; the engine then draws an identity Viewport.
 */
export interface CandleRenderFrame extends RenderFrame {
  readonly padX: number;
  readonly slot: number;
  readonly padT: number;
  readonly chartH: number;
  readonly scaleMode: ScaleMode;
  readonly lodK: number;
  readonly packOrigin: number | null;
  readonly vOrigin: number | null;
}

/**
 * The concrete scope: bars + the per-bar Z depths (viewStart-aligned — the H1 contract packInstances
 * documents). Depths are DATA: the engine resolves its Z source + normalisation UPSTREAM
 * (mode3d windowValues/buildDepths) and hands the resolved floats in — the descriptor never sees a
 * config or an engine handle (§2.2 role separation). `seriesLen` clamps the last LOD bucket.
 */
export interface CandleRenderScope extends RenderScope {
  readonly seriesLen: number;
  readonly depths: ArrayLike<number>;
  /** The §7.1 alloc-reuse seam: the ENGINE's full-pack scratch (renderFull's `fullOut`), forwarded
   *  to packInstances — written into when big enough, else a grown array is returned (the caller
   *  re-anchors its scratch to `pack.buffers.instance.shadow`). Output bytes are IDENTICAL either
   *  way (an explicit capacity hint, not state) — the zero-alloc data-path invariant, not a cache. */
  readonly out?: Float32Array | null;
  /** The AREA band-fill's twin of `out` (renderFull's `fillOut` → areaFillStream) — a SEPARATE
   *  scratch because the stroke and its fill are alive simultaneously in one pack. Ignored by every
   *  non-area representation. Same §7.1 semantics: capacity hint, bytes identical either way. */
  readonly fillOut?: Float32Array | null;
  /** The flux `color bars:` per-BAR u32 0xRRGGBBAA column (indexed by DATA bar). null/absent ⇒ every candle keeps its
   *  up/down colour ⇒ mode3d BYTE-IDENTICAL. packInstances gathers the bucket's representative bar at LOD. */
  readonly barColors?: ArrayLike<number> | null;
  /** DP-5 catalog: per-point AUX channels riding the series (table-series auxRole columns — bubble
   *  `size`…). null/absent for every trading producer; only the catalog types read it. */
  readonly aux?: Record<string, Float64Array> | null;
  /** D16-full: the live ring behind a STREAMING heat lattice (series.heatStream) — the heatmap
   *  representation reads it FIRST; null/absent everywhere else (the static path). */
  readonly heatStream?: import('./lattice-stream.ts').LatticeStream | null;
}

/** The candle pack's REPRESENTATION key (kind:name — the pickRepresentation routing). B2's compiler keys its
 *  pipeline cache INDEPENDENTLY by pipelineKeyOf(descriptor) (kernel space — DESIGN-b2 §5); this stable literal is
 *  the representation identity, unchanged (documented, greppable, one place). */
export const CANDLE_PIPELINE_KEY = 'prism:candle';

/**
 * The candle `renderPrimitive` BODY — the §5 pack from the SAME pure packing the engine runs today:
 * data-space when the origins are present (x = bar − packOrigin; y = priceToValue(price, mode) −
 * vOrigin), the pixel fallback otherwise. `step`/`capped` ride the uniforms as plain scalars (the
 * engine's morph slicer needs the column stride; the schema's index signature is exactly for such
 * per-kernel scalars). dirty:'all' — a renderPrimitive call IS a fresh pack (the engine's cached
 * stream/reuse machinery decides when NOT to call it; §7.1's partial-dirty rides updateLastUnit).
 */
export function candleRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const po = frame.packOrigin, vo = frame.vOrigin;              // const-capture → natural narrowing (no casts)
  const dataSpace = po != null && vo != null;
  const yOf = (po != null && vo != null)
    ? (p: number) => priceToValue(p, frame.scaleMode) - vo
    : makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);
  const r = packInstances({
    bars: scope.bars, viewStart: frame.renderStart, viewEnd: frame.renderEnd,
    padX: frame.padX, slot: frame.slot, yOf, depths: scope.depths,
    lodK: frame.lodK, seriesLen: scope.seriesLen,
    packOrigin: dataSpace && po != null ? po : undefined,
    out: scope.out != null ? scope.out : undefined,
    barColors: scope.barColors != null ? scope.barColors : null,   // flux `color bars:` override column (null ⇒ default up/down ⇒ byte-identical)
  });
  return {
    kind: 'prism',
    pipelineKey: CANDLE_PIPELINE_KEY,
    instances: r.count,
    buffers: { instance: { gpu: null, shadow: r.data } },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: r.step,                     // the pack's column stride (LOD bucket / dezoom sample / 1) — the morph slicer's input
      capped: r.capped ? 1 : 0,         // extreme-dezoom stride cap engaged
    },
  };
}

/**
 * The engine-facing view of a CANDLE pack: the instance stream + the stride scalars, narrowed and
 * runtime-verified in ONE place (the pack schema types shadow as ArrayBufferView and the slots as
 * optional — a consumer destructuring raw would need casts at every site). A malformed candle pack
 * (a non-prism kind / no instance slot / a non-f32 shadow) THROWS: that is a producer bug, never a
 * render fallback. The kind check is load-bearing (DP-3): a ribbon pack ALSO carries an f32
 * instance stream, so without it a mis-routed pack would silently draw 6-float segments as
 * 11-float candle instances.
 */
export function candlePackStream(pack: PrimitivePack): { data: Float32Array; count: number; step: number; capped: boolean } {
  if (pack.kind !== 'prism') throw new Error(`candle pack: kind 'prism' is the kernel contract (got '${pack.kind}')`);
  const inst = pack.buffers.instance;
  if (!inst || !(inst.shadow instanceof Float32Array)) throw new Error('candle pack: a Float32Array instance stream is the kernel contract');
  return { data: inst.shadow, count: pack.instances, step: pack.uniforms.step ?? 1, capped: pack.uniforms.capped === 1 };
}

/** The trailing-unit live context: the pack + the SAME mapping the full pack used (§7.1 — the
 *  O(1) last-bar rewrite must land in the identical value space or the bar pops). `packOrigin`
 *  = the CACHED pack's §4 x-rebase origin (data-space: the rewritten x must be pack-relative,
 *  bar − packOrigin, exactly as the full pack laid it out); null/absent = the pixel fallback
 *  (x from padX/slot — the engine's degenerate-geometry path). */
export interface CandleLiveCtx {
  readonly bars: BarStore;
  readonly barIdx: number;
  readonly viewStart: number;
  readonly viewEnd: number;
  readonly padX: number;
  readonly slot: number;
  readonly yOf: (price: number) => number;
  readonly zLen: number;
  readonly packOrigin?: number | null;
  readonly barColors?: ArrayLike<number> | null;   // re-gather the forming bar's flux barColor on the live tick (it can flip intra-bar)
}

/** The trailing unit — the pack slot (§7.1: post-flip the unit IS the instance-stream tail). */
export interface CandlePackUnit {
  data: Float32Array;
  count: number;
}

const CANDLE_ID = 'candle';

/** The A-class live-reducer state: the displayed store (identity IS the fast-path key). */
export interface CandleLiveState {
  readonly bars: BarStore;
}

/**
 * The candle descriptor — A1 (native time bars): transform = identity, reduce = the pinned
 * canonical mip builder (byte-identical to the engine's decimation by construction), the GPU
 * renderPrimitive above, the O(1) trailing-unit rewrite, and the A-class live reducer (extend in
 * place — the store identity is the fast-path key; a Class-B type appends a NEW store instead).
 * The F/Sc generics bind the DP-2 narrowings — no downcast anywhere (the contract carries them).
 */
export const CANDLE_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, CandlePackUnit, CandleLiveCtx, CandleLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: CANDLE_ID,
  klass: 'A1',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore { return rawSeries; },
  reduce: reduceOhlcColumnar,
  renderPrimitive: candleRenderPrimitive,
  updateLastUnit(unit: CandlePackUnit, ctx: CandleLiveCtx): boolean {
    // the pure O(1) in-place rewrite of the pack tail (the engine's renderLive guard already
    // refuses step>1 packs — a strided last slot is NOT bar n−1; see the instance-buffer test).
    // A landed rewrite is ALWAYS at (count−1)·INSTANCE_FLOATS — the engine derives its partial-
    // upload range from `count`, so the boolean is the complete §7.1 contract.
    const off = updateLastInstance({
      data: unit.data, count: unit.count, bars: ctx.bars, barIdx: ctx.barIdx,
      viewStart: ctx.viewStart, viewEnd: ctx.viewEnd, padX: ctx.padX, slot: ctx.slot,
      yOf: ctx.yOf, zLen: ctx.zLen,
      packOrigin: ctx.packOrigin != null ? ctx.packOrigin : undefined,
      barColors: ctx.barColors != null ? ctx.barColors : null,   // re-apply the forming bar's flux barColor
    });
    return off >= 0;
  },
  liveReduce(state: CandleLiveState, _tick: LiveTick): LiveReduceResult {
    // A-class: the feed reconciler already mutated the trailing bar in place — the store identity
    // is UNCHANGED (the last-bar fast path stays warm). This hook exists for Class B (a reversal
    // COMMITS the column → 'append' with a new store); the candle verdict is constant.
    return { kind: 'extend', store: state.bars };
  },
  capabilities: {
    seriesKind: 'ohlc',
    arcade: true,
    persistenceScope: 'shared-A',
  },
};
