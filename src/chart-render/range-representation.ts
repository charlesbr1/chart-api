// src/chart-render/range-representation.ts — the RANGE-BAR RepresentationDescriptor (DP-3 item A, the 16th
// type; DESIGN-price-representations §1 Class B). Range bars re-bin the price path into columns of a FIXED
// PRICE RANGE (x = column ordinal, time non-linear): a bar spans exactly `R` from low to high once closed;
// price travelling beyond the current bar's range CLOSES it at the range boundary (close = high going up,
// close = low going down) and OPENS the next bar AT that close (the classic Nicolellis chain: open[k+1] ==
// close[k]); a move spanning several ranges emits full-body PHANTOM bars so no bar ever exceeds one range.
// Columns carry real OHLC — the open can sit strictly inside [low, high] when price oscillates before
// overflowing — so the render is the CANDLE prism verbatim (wicks and all), NOT a box lattice.
//
// GPU: zero new surface — `renderPrimitive` IS candleRenderPrimitive with the pack's representation key
// rewritten to 'prism:range' (candleNodeStyleOf defaults any non-T1 prism key to the full-candle style 0,
// the heikin precedent). The mode3d prism arm, the crossfade (prism⇄prism via drawFading), redrawCamera and
// the worker route all consume it unchanged. LIVE: `updateLastUnit` REFUSES (a tick can re-emit columns) —
// mode3d's unconditional refusal bail converges through a full render (the Class-B per-generation rebuild).
//
// RANGE MODELS (gridParamKeys — they re-scope the drawings slot AND the display cache key):
//   • percent (default) — R is |open|·pct/100 PER BAR (re-anchored at each column's open): phantom runs are
//     geometric, the walk is scale-free across price regimes (the Wyckoff-log spirit; metamorphic-tested).
//   • fixed — R in absolute price units (the resolution floor keeps edge arithmetic advancing).
//   • atr — R = multiplier × the Wilder-ATR snapshot over the raw series (pfAtrSnapshot, the P&F/Kagi twin).
// METHODS: 'close' (default — one event per source bar) · 'hl' (the OHLC path assumption: O→L→H→C on an
// up source bar, O→H→L→C on a down one — the open is fed too, so an overnight GAP walks as a real move).
//
// The COLUMN-COUNT GUARD mirrors renko's (§3): a dry COUNT walk projects the emission over the whole feed
// and SELF-COARSENS the effective range until it fits RANGE_MAX_COLUMNS. Unlike renko, the dry pass and the
// real pass share ONE walk skeleton (`walkRange` with an emit callback), so the estimator can never drift
// from the emitter by construction (the renko "estimator-drift belt" class is structurally closed here).
//
// Tier: T0 (chart-render). Every function PURE + deterministic (no Date/random; a pure fn of bars+params).

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { candleRenderPrimitive } from './candle-representation.ts';
import { pfAtrSnapshot } from './pf-representation.ts';   // the Wilder-ATR snapshot is generic (raw bars → scalar)

/** The RANGE pack's representation key (kind:name). The candle-node STYLE is 0 (a full candle body) —
 *  `candleNodeStyleOf` returns 0 for any non-T1 prism key, so range bars draw as candles (the heikin twin). */
export const RANGE_PIPELINE_KEY = 'prism:range';

/** Grid params (the ONLY grid-affecting knobs — they re-scope the drawings slot, Break #2). `method`
 *  IS grid-affecting (close vs high-low feeds differ). */
export const RANGE_GRID_PARAM_KEYS = Object.freeze(['rangeMode', 'range', 'method', 'atrPeriod'] as const);
export const RANGE_DEFAULT_MODE = 'percent';    // per-bar % range self-scales across regimes (Wyckoff-log spirit)
export const RANGE_DEFAULT_RANGE = 1;           // percent: 1%/bar (the renko default's spirit) · fixed: 1 price unit · atr: ×1 multiplier
export const RANGE_DEFAULT_METHOD = 'close';    // one close per period; 'hl' = the OHLC path-assumption feed
export const RANGE_DEFAULT_ATR_PERIOD = 14;

/** FP tolerance for range-boundary classification (the renko/kagi CELL_EPS discipline): a price EXACTLY at
 *  the range boundary is ABSORBED (the bar closes only when the range is strictly exceeded); symmetric
 *  relative-tolerance comparisons kill the touch off-by-one class. */
const CELL_EPS = 1e-9;

/** The COLUMN-COUNT GUARD cap (§3 — the renko discipline): emission scales with the price PATH LENGTH / R,
 *  so a degenerate range would emit millions; the guard dry-counts and self-coarsens instead. */
export const RANGE_MAX_COLUMNS = 4096;

export interface RangeBuild {
  bars: BarStore;            // kind:'column' — o/h/l/c = REAL prices (closed bars: h−l == R, c ∈ {h, l})
  vol: Float64Array | null;  // per-column source-volume attribution (committing-bar rule + pot)
  times: Float64Array;       // per-column commit epoch (unix s) — the lossy Class-B time map
  count: number;
}

/** The per-column emit callback — the ONE walk skeleton serves the dry count (a counter) and the real
 *  build (array pushes). `commitVol`/`epoch` follow the committing-bar rule (volume rides the FIRST column
 *  a source bar commits; later same-bar phantoms carry 0). */
type EmitFn = (o: number, h: number, l: number, c: number, epoch: number, commitVol: number) => void;

/**
 * The ONE range-bar walk skeleton (pure): feeds every walkable price event through the fixed-range
 * accumulator and calls `emit` per CLOSED column, returning the trailing PROVISIONAL state. Both the
 * count guard (emit = counter) and the real build (emit = push) run THIS function — the projection can
 * never drift from the emission. `rOf(open)` resolves the effective range at a column's open (percent
 * re-anchors per bar; fixed/atr are constants).
 */
function walkRange(
  raw: { bars: BarStore; vol: Float64Array | null; length: number; timeAt(i: number): number },
  method: 'close' | 'hl',
  walkable: (p: number) => boolean,
  rOf: (open: number) => number,
  emit: EmitFn,
  hardCap: number,
): { seeded: boolean; open: number; hi: number; lo: number; lastClose: number; lastEpoch: number; pot: number; emitted: number } {
  const n = raw.length | 0;
  const { o: bo, h: bh, l: bl, c: bc } = raw.bars;
  const vols = raw.vol;
  let seeded = false;
  let open = NaN, lo = NaN, hi = NaN, lastClose = NaN;
  let lastEpoch = 0;
  let pot = 0;               // uncommitted source volume (rides onto the next commit / the provisional)
  let emitted = 0;

  for (let i = 0; i < n; i++) {
    if (emitted >= hardCap) break;                       // the guard's belt (shared skeleton ⇒ same stop in both passes)
    const up = bc[i] >= bo[i];
    // the event feed: 'close' = one event; 'hl' = the OHLC path assumption (O→L→H→C up, O→H→L→C down)
    const e0 = bo[i], e1 = up ? bl[i] : bh[i], e2 = up ? bh[i] : bl[i], e3 = bc[i];
    const events = method === 'hl' ? [e0, e1, e2, e3] : [bc[i]];
    // method 'hl' walkability: every leg must be walkable or the BAR is a hole (feeding half a path would
    // fabricate a move the source never resolved — the kagi barWalkable discipline)
    let ok = true;
    for (const p of events) if (!walkable(p)) { ok = false; break; }
    if (!ok) continue;                                   // a hole: no walk step, no volume
    const barVol = vols ? (Number.isFinite(vols[i]) ? vols[i] : 0) : 0;
    const epoch = raw.timeAt(i);
    lastEpoch = epoch;
    let committedThisBar = false;
    for (const p of events) {
      if (!seeded) { seeded = true; open = p; lo = p; hi = p; lastClose = p; continue; }
      const R = rOf(open);
      const hi2 = p > hi ? p : hi, lo2 = p < lo ? p : lo;
      if (hi2 - lo2 <= R * (1 + CELL_EPS)) { hi = hi2; lo = lo2; lastClose = p; continue; }   // absorbed (touch stays open)
      if (p > lo + R) {
        // UP overflow: close the current bar at its top boundary (close == high == lo+R), then emit full
        // ascending phantoms until p fits one range above the running open.
        emit(open, lo + R, lo, lo + R, epoch, committedThisBar ? 0 : pot + barVol);
        if (!committedThisBar) { pot = 0; committedThisBar = true; }
        emitted++;
        open = lo + R; lo = open; hi = open;
        let Rp = rOf(open);
        while (p > open + Rp * (1 + CELL_EPS) && emitted < hardCap) {
          emit(open, open + Rp, open, open + Rp, epoch, 0);
          emitted++;
          open = open + Rp; lo = open; hi = open;
          Rp = rOf(open);
        }
        hi = p > open ? p : open; lo = open; lastClose = p;
      } else {
        // DOWN overflow (exclusive with up: p < hi − R): close at the bottom boundary, descend phantoms.
        emit(open, hi, hi - R, hi - R, epoch, committedThisBar ? 0 : pot + barVol);
        if (!committedThisBar) { pot = 0; committedThisBar = true; }
        emitted++;
        open = hi - R; lo = open; hi = open;
        let Rp = rOf(open);
        while (p < open - Rp * (1 + CELL_EPS) && emitted < hardCap) {
          emit(open, open, open - Rp, open - Rp, epoch, 0);
          emitted++;
          open = open - Rp; lo = open; hi = open;
          Rp = rOf(open);
        }
        lo = p < open ? p : open; hi = open; lastClose = p;
      }
    }
    if (!committedThisBar) pot += barVol;                // nothing committed: the bar's volume waits in the pot
  }
  return { seeded, open, hi, lo, lastClose, lastEpoch, pot, emitted };
}

/**
 * The pure RANGE-BAR walk. Returns the committed columns PLUS the running PROVISIONAL trailing column
 * (always present once seeded — the §5 "always a trailing unit" contract). Closed columns satisfy
 * h − l == R (the bar's own effective range) and c ∈ {h, l}; open[k+1] == close[k] chains the whole
 * series. NaN-holed bars — and non-positive prices on the PERCENT model — are skipped wholly. A
 * degenerate range SELF-COARSENS via the shared-skeleton count guard (never an OOM).
 */
export function rangeColumns(
  raw: { bars: BarStore; vol: Float64Array | null; length: number; timeAt(i: number): number },
  params: RepresentationParams | null | undefined,
): RangeBuild {
  const modeP = params && params.rangeMode;
  const mode = modeP === 'fixed' || modeP === 'atr' ? modeP : RANGE_DEFAULT_MODE;
  let rangeRaw = params && typeof params.range === 'number' && Number.isFinite(params.range) && (params.range as number) > 0 ? (params.range as number) : RANGE_DEFAULT_RANGE;
  const method = (params && params.method) === 'hl' ? 'hl' as const : RANGE_DEFAULT_METHOD as 'close';
  const atrPeriod = params && typeof params.atrPeriod === 'number' && Number.isFinite(params.atrPeriod) && (params.atrPeriod as number) >= 1 ? Math.floor(params.atrPeriod as number) : RANGE_DEFAULT_ATR_PERIOD;

  const n = raw.length | 0;
  const closes = raw.bars.c;

  // FIXED/ATR resolution floor (the renko lesson): a range below the f64 resolution of the price magnitude
  // stagnates the accumulator (open ± R === open numerically) — floor it at ×10 the touch-tolerance scale.
  // absCap = the magnitude of the WALKED PATH, not just the closes (seal A pass-1ter finding): the 'hl'
  // method feeds o/l/h/c as walk events, so a bar whose wick magnitude dwarfs its close (h=1e12, c=1)
  // must scale the fixed/atr stall floor too — a closes-only cap under-floors the range and re-opens
  // the coarsen-exhaustion → ×2-belt path through a third axis (wick magnitude). 'close' keeps the
  // closes-only scan (the only events it walks — byte-identical behaviour).
  let absCap = 0;
  const capScan = (arr: ArrayLike<number>) => { for (let i = 0; i < n; i++) { const p = arr[i]; if (Number.isFinite(p)) { const a = Math.abs(p); if (a > absCap) absCap = a; } } };
  capScan(closes);
  if (method === 'hl') { capScan(raw.bars.o); capScan(raw.bars.h); capScan(raw.bars.l); }
  const atrScalar = mode === 'atr' ? pfAtrSnapshot(raw, atrPeriod) : 1;

  // ── the STALL FLOORS (seal A pass-1 + pass-1bis findings), applied to the LOOP VARIABLE BEFORE the
  // coarsen loop — a floor inside rOf does NOT help: the loop multiplies rangeRaw itself, so with the
  // requested range far under the floor its ×~70/iteration multiplications are wasted while the resolved
  // R stays clamped, the 8 iterations exhaust, and the real walk lands on the ×2 belt (≈2× the nominal
  // cap). Flooring rangeRaw itself makes every iteration effective (coarsen converges in ≤ 4).
  //   • percent: 1e-6 % (= a 1e-8 relative range — far below display use; ~1e8× ULP progress headroom).
  //   • fixed: the |price|-scaled resolution floor (absCap·1e-8 — the renko discipline).
  //   • atr: the same resolved-R floor divided through the snapshot, iff it is a real positive scale
  //     (a degenerate ATR ⇒ a motionless feed ⇒ zero emission anyway; rOf's R=1 fallback covers it).
  if (mode === 'percent' && rangeRaw < 1e-6) rangeRaw = 1e-6;
  else if (mode === 'fixed' && absCap > 0 && rangeRaw < absCap * 1e-8) rangeRaw = absCap * 1e-8;
  else if (mode === 'atr' && absCap > 0 && Number.isFinite(atrScalar) && atrScalar > 0 && rangeRaw * atrScalar < absCap * 1e-8) rangeRaw = (absCap * 1e-8) / atrScalar;

  const walkable = (p: number): boolean => Number.isFinite(p) && (mode !== 'percent' || p > 0);
  const rOfFor = (rw: number): ((open: number) => number) => {
    if (mode === 'percent') { const r = rw / 100; return (open: number) => Math.abs(open) * r; }
    let R = mode === 'atr' ? rw * atrScalar : rw;
    if (absCap > 0 && R < absCap * 1e-8) R = absCap * 1e-8;   // defense-in-depth: a no-op once rangeRaw is pre-floored (same expression — cannot drift)
    if (!(R > 0)) R = 1;
    return () => R;
  };

  // ── the COUNT GUARD: dry-run the SAME skeleton (emit = counter), self-coarsen until it fits ──
  const noEmit: EmitFn = () => {};
  for (let iter = 0; iter < 8; iter++) {
    const dry = walkRange(raw, method, walkable, rOfFor(rangeRaw), noEmit, RANGE_MAX_COLUMNS * 64);
    if (dry.emitted <= RANGE_MAX_COLUMNS) break;
    rangeRaw = rangeRaw * (dry.emitted / RANGE_MAX_COLUMNS) * 1.1;   // emission count is monotone non-increasing in R
  }

  // ── the real walk (the IDENTICAL skeleton — the guard cannot drift from it) ──
  const o: number[] = [], h: number[] = [], l: number[] = [], c: number[] = [], t: number[] = [], v: number[] = [];
  const emit: EmitFn = (eo, eh, el, ec, epoch, commitVol) => { o.push(eo); h.push(eh); l.push(el); c.push(ec); t.push(epoch); v.push(commitVol); };
  const end = walkRange(raw, method, walkable, rOfFor(rangeRaw), emit, RANGE_MAX_COLUMNS * 2);   // ×2 belt (the guard already fitted it)

  // the PROVISIONAL trailing column — the running partial bar (open/hi/lo/lastClose), pot volume, last epoch
  if (end.seeded) {
    o.push(end.open); h.push(end.hi); l.push(end.lo); c.push(end.lastClose); t.push(end.lastEpoch); v.push(end.pot);
  }

  const count = o.length;
  const bars: BarStore = {
    o: Float64Array.from(o), h: Float64Array.from(h), l: Float64Array.from(l), c: Float64Array.from(c),
    vol: null, length: count, __barStore: true, kind: 'column',
  } as BarStore;
  return { bars, vol: count ? Float64Array.from(v) : null, times: Float64Array.from(t), count };
}

/** The RANGE renderPrimitive — the CANDLE prism pack verbatim (the displayed store already IS the range
 *  columns through the Class-B display cache) with the representation key rewritten. Zero new GPU surface. */
export function rangeRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  return { ...candleRenderPrimitive(frame, scope), pipelineKey: RANGE_PIPELINE_KEY };
}

export interface RangePackUnit { data: Float32Array; count: number }
export interface RangeLiveState { readonly bars: BarStore }

/**
 * The RANGE descriptor — Class B (the renko/kagi contract shape). `transform` is identity-shaped for the
 * interface only (the app routes B types through the Class-B display cache, which calls `rangeColumns` and
 * OWNS the wrapper/time-map). renderPrimitive = the candle prism pack (key-rewritten); updateLastUnit
 * REFUSES (a tick can re-emit columns — the Class-B live contract; mode3d's refusal bail full-renders);
 * liveReduce declares extend (the cache rebuilds per generation).
 */
export const RANGE_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, RangePackUnit, RangeLiveState, RangeLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'range',
  klass: 'B',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return rawSeries;   // the Class-B display cache owns the real build (wrapper-level length/timeAt/idxAt)
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: rangeRenderPrimitive,
  updateLastUnit(_unit: RangePackUnit, _ctx: RangeLiveState): boolean { return false; },
  liveReduce(state: RangeLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: {
    seriesKind: 'column', arcade: false, persistenceScope: 'own-slot',
    gridParamKeys: RANGE_GRID_PARAM_KEYS, indicatorSource: 'displayed',
  },
};
