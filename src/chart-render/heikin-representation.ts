// src/chart-render/heikin-representation.ts — the HEIKIN-ASHI RepresentationDescriptor (DP-3 T2.3). Per DESIGN-price-
// representations §1: Heikin-Ashi is the A2 VALUE-CHANGING type — a RECURSIVE derived OHLC store (real, smoothed
// o/h/l/c; NOT the close-alias of line/area), rendered on the SAME prism candle pack as the candle (a CANDLE-NODE:
// `isCandleNodeType('heikin')` is true → the prism reveal arm + the silhouetteMorph set). It differs from the T1
// candle-node types (ohlc/hollow/hilow — pure draw-STYLE swaps on the raw pack) in that it TRANSFORMS the data: the
// pack is candleRenderPrimitive over the HA store, drawn at the plain candle style (0).
//
// HA recurrence (the classic smoothing):
//   haClose = (o + h + l + c) / 4
//   haOpen  = bar 0: (o + c)/2 ;  bar i: (haOpen[i−1] + haClose[i−1]) / 2   ← the RECURSION (forbids column aliasing)
//   haHigh  = max(h, haOpen, haClose)
//   haLow   = min(l, haOpen, haClose)
// Direction dir = haClose ≥ haOpen two-colours the bodies (the shader's a_direction), as for the candle.
//
// THE LIVE / Q4 SEAMS (app layer, NOT here): (1) the forming HA bar must be RECOMPUTED each tick from the prev
// COMMITTED HA bar + the live raw OHLC — the identity-keyed A2 cache would serve a stale last bar (chart/index.ts
// wiring); (2) indicators feed the DISPLAYED HA store (a value-changing type — TradingView computes MAs on HA closes),
// unlike the close-display family which feeds RAW (D3). The transform HERE is a PURE function of the raw bars.
//
// Tier: T0 (chart-render). Every hook PURE. arcade:false (D5 — only the literal candle mounts arcades),
// persistenceScope shared-A (same time map as the candle).

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import {
  candleRenderPrimitive, CANDLE_REPRESENTATION,
  type CandleRenderFrame, type CandleRenderScope, type CandlePackUnit, type CandleLiveCtx, type CandleLiveState,
} from './candle-representation.ts';

/**
 * The indicator host's live-recompute stamps (indicators-host precompute): `__liveGen` (the in-place
 * mutation generation — bumped by live.ts combine so the host recomputes under a stable store identity),
 * `__committedN` (the live frontier — committed prefix is [0, committedN)), `__committedSrc` (an identity
 * token for "committed prefix unchanged" driving the setLive/setSeries split). The runtime carries these
 * on `any`-typed bar stores (chart-api ChartSeries.bars is `any`); this is the local read/write view.
 * Heikin FORWARDS them onto its DISPLAYED store (Q4 — it feeds indicators the HA bars, capability
 * `indicatorSource:'displayed'`), UNLIKE the close-family which DROPS them (D3 — those feed raw).
 */
type LiveStamped = { __liveGen?: number; __committedSrc?: unknown; __committedN?: number };

/** The HEIKIN pack's representation key (kind:name). The candle-node STYLE is 0 (a full candle body) —
 *  `candleNodeStyleOf` returns 0 for any non-T1 prism key, so heikin draws as a candle with HA values. */
export const HEIKIN_PIPELINE_KEY = 'prism:heikin';

/**
 * The recursive Heikin-Ashi derived store — COMPUTED columns (the recurrence forbids aliasing the raw close). A hole
 * (any non-finite raw o/h/l/c) emits a NaN HA bar and the recurrence RESUMES from the last finite HA bar (a single
 * gap must not NaN-poison the rest of the series). Pure: same raw bars → same HA columns (byte-stable).
 */
/**
 * The HA recurrence, written into the four PROVIDED columns (each length n = bars.length). Factored so
 * both the fresh-store build (`heikinStore`) and the in-place live refresh (`refreshDerived`) run the
 * IDENTICAL math — a live tick recomputes into the cached store's OWN columns (stable identity, the
 * aliased-store live contract), never a new alloc. A hole (any non-finite raw o/h/l/c) is a NaN HA bar;
 * prevO/prevC HOLD so the recurrence resumes from the last finite HA bar (one gap never NaN-poisons the rest).
 */
function computeHeikinInto(bars: BarStore, haO: Float64Array, haH: Float64Array, haL: Float64Array, haC: Float64Array): void {
  const n = bars.length;
  const o = bars.o, h = bars.h, l = bars.l, c = bars.c;
  let prevO = NaN, prevC = NaN;
  for (let i = 0; i < n; i++) {
    const oi = o[i], hi = h[i], li = l[i], ci = c[i];
    if (!(Number.isFinite(oi) && Number.isFinite(hi) && Number.isFinite(li) && Number.isFinite(ci))) {
      haO[i] = NaN; haH[i] = NaN; haL[i] = NaN; haC[i] = NaN;   // a hole → a NaN HA bar; prevO/prevC hold (recurrence resumes)
      continue;
    }
    const hc = (oi + hi + li + ci) / 4;
    const ho = Number.isFinite(prevO) && Number.isFinite(prevC) ? (prevO + prevC) / 2 : (oi + ci) / 2;
    haO[i] = ho; haC[i] = hc;
    haH[i] = Math.max(hi, ho, hc);
    haL[i] = Math.min(li, ho, hc);
    prevO = ho; prevC = hc;
  }
}

export function heikinStore(bars: BarStore): BarStore {
  const n = bars.length;
  const haO = new Float64Array(n), haH = new Float64Array(n), haL = new Float64Array(n), haC = new Float64Array(n);
  computeHeikinInto(bars, haO, haH, haL, haC);
  return { o: haO, h: haH, l: haL, c: haC, vol: bars.vol, length: n, __barStore: true };
}

export function heikinRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  return { ...candleRenderPrimitive(frame, scope), pipelineKey: HEIKIN_PIPELINE_KEY };   // the candle prism pack over the HA store
}

/**
 * Forward the indicator host's live-recompute stamps from the raw store onto the DISPLAYED HA store (Q4).
 * `__liveGen` (mutation generation) + `__committedN` (live frontier) copy verbatim; `__committedSrc` is a
 * FRESH per-transform identity token — stable across in-place ticks (refreshDerived keeps it) so the host
 * takes the O(live-region) setLive, but distinct on every re-transform (new bar / TYPE SWITCH / reload) so
 * a candle↔heikin flip (SAME raw prefix, DIFFERENT displayed values) forces a full setSeries — the raw
 * store's own token would let the host wrongly serve stale candle-based committed checkpoints. Only stamped
 * when the raw store is LIVE (has a committed frontier); a static series stays fully committed (→ setSeries).
 */
function stampHeikinLive(haBars: BarStore, rawBars: BarStore): void {
  const rb = rawBars as BarStore & LiveStamped, hb = haBars as BarStore & LiveStamped;
  hb.__liveGen = rb.__liveGen;                  // undefined on a non-live store → the host reads -1 (no in-place gate)
  if (rb.__committedN !== undefined) {           // a live store: forward the frontier + mint the displayed-prefix token
    hb.__committedN = rb.__committedN;
    hb.__committedSrc = {};
  }
}

/**
 * The HEIKIN-ASHI descriptor — A2 (recursive value transform), rendered on the candle prism pack. transform = the HA
 * store (+ the host live stamps, Q4), reduce = the pinned canonical mip (the HA h/l feed the band — a REAL high-low,
 * unlike the close-fit family), renderPrimitive = the candle pack tagged `prism:heikin`. LIVE: `refreshDerived`
 * recomputes the forming HA bar into the cached store IN PLACE each tick (representation-a2), so `updateLastUnit`
 * reuses the candle's O(1) prism trailing-rewrite VERBATIM (it reads the now-fresh HA bar — no full re-pack).
 * `indicatorSource:'displayed'` feeds indicators the HA bars (MAs/ATR on HA closes, like TradingView).
 */
export const HEIKIN_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, CandlePackUnit, CandleLiveCtx, CandleLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'heikin',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    const haBars = heikinStore(rawSeries.bars);
    stampHeikinLive(haBars, rawSeries.bars);   // Q4: the DISPLAYED HA store carries the host's live-recompute stamps
    return { ...rawSeries, bars: haBars, vol: rawSeries.vol };
  },
  // LIVE in-place recompute (representation-a2 calls this on a live-gen advance): rebuild the HA columns into the
  // cached store's OWN arrays (stable wrapper + column identity — applyLiveBar/renderLive read a fresh forming bar
  // without a new wrapper) + re-mirror __liveGen (the host's in-place gate; __committedN/__committedSrc are invariant
  // across a same-identity tick — the committed prefix never moves).
  refreshDerived(cached: SeriesCore, raw: SeriesCore, _params: RepresentationParams): void {
    const cb = cached.bars, rb = raw.bars;
    computeHeikinInto(rb, cb.o, cb.h, cb.l, cb.c);
    (cb as BarStore & LiveStamped).__liveGen = (rb as BarStore & LiveStamped).__liveGen;
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: heikinRenderPrimitive,
  // The O(1) prism trailing-instance rewrite — the candle's VERBATIM (heikin renders on the SAME prism pack, style 0).
  // It LANDS because refreshDerived recomputed the forming HA bar into the displayed store before renderLive reads it,
  // so ctx.bars[n−1] is the fresh HA bar the rewrite packs — byte-identical to a full re-pack's trailing instance. A
  // NaN forming HA bar never reaches here (applyLiveBar's bar>0 guard full-renders first); mode3d's !landed→re-pack is
  // the safety net for any future refusal.
  updateLastUnit: CANDLE_REPRESENTATION.updateLastUnit,
  liveReduce(state: CandleLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A', indicatorSource: 'displayed' },
};
