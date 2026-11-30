// src/chart-render/ohlc-representations.ts — the remaining A1 candle-node types (DP-3 T1): OHLC bar,
// hollow candle, hi-low. Per DESIGN-price-representations §1 (A1, raw-series-sharing) + §7 T1: "pure
// primitive swaps on the shared series". They share the CANDLE data path VERBATIM — identity transform,
// reduceOhlcColumnar, the SAME 10-float prism instance stream (candleRenderPrimitive), the SAME O(1)
// trailing-unit rewrite — differing ONLY in the GPU DRAW STYLE, selected by the pack's `pipelineKey`
// (prism:ohlc | prism:hollow | prism:hilow); the renderer's drawCandles maps that suffix → a per-DRAW
// style uniform (candle = style 0 = the byte-identical default — the DESIGN-display fold/plasma/widthMode
// no-op-default precedent). The candle pack + `candleRenderPrimitive` are UNTOUCHED (byte-identity is the
// SACRED contract): each renderPrimitive calls candleRenderPrimitive VERBATIM and overrides ONLY the
// pipelineKey on the returned pack (the style rides the DRAW, never the pack — so the candle pack the
// golden pins is unchanged, and these types cost zero pack churn).
//
// The candle-node INVARIANT: every prism unit carries the body span (yTop/yBot = yOf(max/min(o,c))) AND
// the wick span (yHigh/yLow), and `dir` recovers open vs close (up ⇒ o=yBot,c=yTop). So bar/hollow/hi-low
// render from the SAME instance stream (open/close ticks, hollow stroke, hi-low collapse are all shader
// geometry off those floats) — and the shape-blend `silhouetteMorph` (T2) lerps them in one draw.
//
// Tier: T0 (chart-render) — imports only T0 siblings. Every hook PURE. `arcade:false` (D5: only the literal
// candle type mounts arcades — the game terrain assumes candle bodies; canSetType refuses these while an
// arcade is mounted). `persistenceScope:'shared-A'` (A1/A2 share the candle drawings slot — same time map, §3).

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import {
  candleRenderPrimitive, CANDLE_REPRESENTATION,
  type CandleRenderFrame, type CandleRenderScope, type CandlePackUnit, type CandleLiveCtx, type CandleLiveState,
} from './candle-representation.ts';

/** The candle-node A1 pack keys (kind:style — pickRepresentation routing space + the drawCandles style map). */
export const OHLC_BAR_PIPELINE_KEY = 'prism:ohlc';
export const HOLLOW_PIPELINE_KEY = 'prism:hollow';
export const HILOW_PIPELINE_KEY = 'prism:hilow';

/**
 * The DP-3 candle-node draw STYLE ints — the per-draw uniform the renderer writes (renderer.draw block[42] →
 * candle.wgsl `u.width.z`). 0 = candle (the byte-identical default: ticks degenerate, body drawn normally).
 */
export const CANDLE_STYLE = 0, HOLLOW_STYLE = 1, OHLC_BAR_STYLE = 2, HILOW_STYLE = 3;

/**
 * Map a prism pack's `pipelineKey` → its draw style int. 'prism:candle' — and ANY non-candle-node key (a ribbon's,
 * an unknown) — resolves to 0 (candle), so the candle/line/area paths draw byte-identically. The renderer reads
 * this PER DRAW (never from the pack): the candle prism pack the golden pins is unchanged for every style.
 */
export function candleNodeStyleOf(pipelineKey: string): number {
  switch (pipelineKey) {
    case HOLLOW_PIPELINE_KEY: return HOLLOW_STYLE;
    case OHLC_BAR_PIPELINE_KEY: return OHLC_BAR_STYLE;
    case HILOW_PIPELINE_KEY: return HILOW_STYLE;
    default: return CANDLE_STYLE;
  }
}

/**
 * DP-3 T2.4 typeMorph — the candle-node draw STYLE for a TYPE id, or null if the type is not a candle-node
 * (⇒ not type-morph-eligible). A candle-node type is a point on TWO orthogonal morph axes: STYLE (this int —
 * candle 0 / hollow 1 / ohlc-bar 2 / hi-low 3; the per-draw shader shape blend) × DATA (raw vs Heikin-Ashi
 * values — a per-tick series lerp, Phase B). heikin is style 0 (a full candle body over the HA store): its
 * candle↔heikin switch is a DATA-only morph, ohlc↔heikin composes both axes. index.setType routes a from↔to
 * that are BOTH non-null here (and differ on either axis) to mode3d.typeMorphTo; a non-candle-node (or 2D)
 * stays an instant re-pack. Keyed on the TYPE id (not a pipelineKey) — the caller has type ids, not packs.
 */
const CANDLE_NODE_TYPE_STYLE: ReadonlyMap<string, number> = new Map([['candle', CANDLE_STYLE], ['hollow', HOLLOW_STYLE], ['ohlc', OHLC_BAR_STYLE], ['hilow', HILOW_STYLE], ['heikin', CANDLE_STYLE]]);
export function candleNodeStyleOfType(typeId: string | null | undefined): number | null {
  return typeId != null && CANDLE_NODE_TYPE_STYLE.has(typeId) ? CANDLE_NODE_TYPE_STYLE.get(typeId)! : null;
}

/**
 * The candle-node TYPE IDS — the types that render on the shared candle PRISM pack (candle + the DP-3 A1 style
 * variants; T2 appends 'heikin'). A site that branches on "candle-shaped vs path/ribbon" (the intro-reveal
 * per-kind dispatch) must test THIS, not the literal `=== 'candle'` — the latter wrongly routed bar/hollow/
 * hi-low down the LINE ribbon reveal (they render on the prism arm, so `revealInstances` owns them). An absent
 * type id → candle (the pickRepresentation default) → true. (T2's columns type is `quad`, a THIRD reveal arm —
 * this predicate stays the prism gate; the ribbon/quad split lands with columns.)
 */
export const CANDLE_NODE_TYPE_IDS = Object.freeze(['candle', 'ohlc', 'hollow', 'hilow', 'heikin']);   // DP-3 T2.3: heikin renders on the prism candle pack (a value transform, not a draw-style swap) → the prism reveal arm + the silhouetteMorph set
const CANDLE_NODE_SET: ReadonlySet<string> = new Set(CANDLE_NODE_TYPE_IDS);
export function isCandleNodeType(typeId: string | null | undefined): boolean {
  return !typeId || CANDLE_NODE_SET.has(typeId);
}

/**
 * A candle-node A1 descriptor: the CANDLE data path VERBATIM (identity transform · reduceOhlcColumnar · the
 * candle prism pack · the O(1) trailing rewrite · extend live-reduce), with the pack's `pipelineKey` swapped
 * to select the GPU draw style. `candleRenderPrimitive` is called verbatim and only `pipelineKey` is overridden
 * on its returned pack — the candle pack the structural + pixel goldens pin is untouched (byte-identity). The
 * live update reuses CANDLE_REPRESENTATION.updateLastUnit (the identical 10-float prism-tail rewrite — the
 * runtime live path is the same INSTANCE_FLOATS stride, so a bar/hollow/hi-low forming unit rewrites like a candle).
 */
function candleNodeDescriptor(id: string, pipelineKey: string): RepresentationDescriptor<
  SeriesCore, CandlePackUnit, CandleLiveCtx, CandleLiveState, CandleRenderFrame, CandleRenderScope
> {
  return {
    id,
    klass: 'A1',
    transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore { return rawSeries; },
    reduce: reduceOhlcColumnar,
    renderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
      // candle pack VERBATIM (byte-identity) — only the routing key differs; the style rides the DRAW, not the pack.
      return { ...candleRenderPrimitive(frame, scope), pipelineKey };
    },
    updateLastUnit: CANDLE_REPRESENTATION.updateLastUnit,
    liveReduce(state: CandleLiveState, _tick: LiveTick): LiveReduceResult {
      // A-class: the feed reconciler mutated the trailing bar in place; store identity unchanged (fast path warm).
      return { kind: 'extend', store: state.bars };
    },
    capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
  };
}

/** OHLC bar (§1 A1): a high-low spine + a left OPEN tick + a right CLOSE tick. */
export const OHLC_BAR_REPRESENTATION = candleNodeDescriptor('ohlc', OHLC_BAR_PIPELINE_KEY);
/** Hollow candle (§1 A1): the candle body, up-bodies STROKE-ONLY (fill→outline); down-bodies filled. */
export const HOLLOW_REPRESENTATION = candleNodeDescriptor('hollow', HOLLOW_PIPELINE_KEY);
/** Hi-low (§1 A1): a high-low spine + the body COLLAPSED (zero height) to a mark at the close. */
export const HILOW_REPRESENTATION = candleNodeDescriptor('hilow', HILOW_PIPELINE_KEY);
