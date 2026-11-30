// src/chart-render/drawings/measure-rank.ts — #96 Règle percentile: the FIRST consumer of S-STATS. It augments
// the #12 Measure with the HISTORICAL RANK of the drawn move — « cette baisse de 8,3 % en 12 barres est plus
// forte que 91 % des baisses de 12 barres (n=470, ≲ 120 indép.) » — a band on that rank, and the honest
// effective sample size. A leaf engine (no cycle): pure, imported by makeDataHost (the commit-time stamp
// seam) + by chart/stats-worker.js (the async band). Printed by measureLines (types.js). DESIGN:
// docs/DESIGN-s-stats.md §4 (#96) / §5.
//
// HONESTY (the doctrine, the product): a percentile is a DESCRIPTIVE RANK, not a forecast. Closed bars only
// (the caller passes a closed/reveal-clamped lastBar). The rank is ranked magnitude-WITHIN-direction (D9): a
// down move is ranked among down moves, so its floor + nEff are the direction's own, never a pooled count.
//
// THE STATISTICS (corrected in review): we rank the drawn |log-return| in the distribution of same-direction
// H-bar endpoint log-returns over a recent window. The uncertainty (BAND) comes from a MOVING-BLOCK BOOTSTRAP of
// that same-direction MAGNITUDE SUBSEQUENCE in entry order — the H-window overlap dependence is carried by a
// block over entries (NOT by re-pairing resampled bars). The displayed effective-N is winretEffN = floor(n/τ),
// the rank-INDEPENDENT level-series IAT (NOT the bootstrap variance-ratio, which tail-inverts for this bounded
// [0,100] rank — a near-record move collapses both resample variances, ratio → 0/0 ≈ 1, nEff snaps to n). The
// subsequence is capped to the most-recent BOOT_CAP entries so the bootstrap cost is bounded; the displayed
// SCOPE is the REAL span of the sample used (« sur 35 j » at fine TFs).
//
// THE SPLIT (async offload, review-mandated): computeMeasureRankPoint is the CHEAP synchronous half (the
// cached distribution + the rank + the bootstrap INPUTS), so the rank shows instantly. winretRankBootstrap is
// the EXPENSIVE half (the band) — run off the main thread in chart/stats-worker.js, or synchronously via
// computeMeasureRank (tests + the no-Worker fallback). finalizeMeasureRank merges a pending point + its band.

// Imports kept DOM-free + minimal: this module is loaded INSIDE chart/stats-worker.js, so its whole graph
// (stats-core + stats-cache, both pure) must be Worker-safe — no lifecycle/DOM coupling.
import { sortedClone, percentileRank, politisWhiteBlockLen, quantileBootstrap, integratedAutocorrTime, IAT_MIN_N } from '../../core/stats-core.ts';
import { statsCacheKey } from '../../core/stats-cache.ts';

const MAX_LOOKBACK_SEC = 2 * 365.25 * 86400;   // never look back further than 2y (the regime-honest ceiling)
const BOOT_CAP = 2000;                          // cap the same-direction sample → bounded bootstrap cost (~70 ms sync; off-thread async)
const BAND_MIN_N = Math.max(50, IAT_MIN_N);     // ≥ this many same-direction moves to attempt a band. BOUND to stats-core's bootstrap floor IAT_MIN_N (single source of truth): below it quantileBootstrap returns null, so a 'pending' point would round-trip to the Worker only to demote to « indicatif » — keeping BAND_MIN_N ≥ IAT_MIN_N means every pending point yields a band.
const NEFF_MIN = 10;                            // below this effective-N the rank is below-floor (precision unquantifiable)
const BOOT_B = 200;
const VERSION = 'winret-3';

/** series bar-index → epoch-seconds (time-ordered, ascending). */
type TimeAt = (i: number) => number;
/** the price-series host the rank reads (closes + a time map). */
interface RankSeries {
  bars: { c: ArrayLike<number> };  // close array (others ignored here)
  timeAt: TimeAt;
}
/** the #12 Measure's two anchors (bar index + price). */
interface RankLine {
  p1: { bar: number, price: number };
  p2: { bar: number, price: number };
}
/** the per-call identity + closed-bar boundary + (optional) distribution LRU. */
interface RankEnv {
  asset?: string;  // symbol, into the cache key
  tf?: string;     // timeframe, into the cache key
  lastBar: number;  // the closed / reveal-clamped last bar (≥ 1)
  cache?: { get: (key: string, build: () => any) => any } | null | undefined;  // statsCache (or absent → recompute)
}
/** the band's bootstrap inputs. */
type RankBootInputs = { magSeq: Float64Array, mag: number, block: number, seed: number };
/** the synchronous rank point estimate + status (+ band inputs while pending). */
interface RankPoint {
  pct: number;  // rank percentile in [0,100]
  dir: 'up' | 'down';  // direction the move is ranked within
  H: number;  // horizon in bars
  n: number;  // same-direction sample size
  nEff: number;  // rank-independent effective sample size (≥ 1)
  ci: { lo: number, hi: number } | null;  // the band (null until finalized / when none)
  spanSec: number;  // real span of the sample used, in seconds
  stampEpoch: number;  // commit-time stamp (timeAt(lastBar))
  version: string;
  geom: string;  // geometry fingerprint
  status: 'saturated' | 'below-floor' | 'pending' | 'ok';
  _boot?: RankBootInputs;  // present only on a 'pending' point
}

/** First bar index i with timeAt(i) ≥ cutoff (the series is time-ordered). Binary search over [0, lastBar]. */
function firstBarAtOrAfter(timeAt: TimeAt, cutoff: number, lastBar: number): number {
  let lo = 0, hi = lastBar;
  while (lo < hi) { const m = (lo + hi) >> 1; if (timeAt(m) < cutoff) lo = m + 1; else hi = m; }
  return lo;
}

/**
 * The cached, EXPENSIVE-SCAN half: the same-direction magnitude SUBSEQUENCE of H-bar endpoint log-returns over
 * [startBar, lastBar], in ENTRY ORDER, capped to the most-recent BOOT_CAP. Pure; null when there is no usable
 * same-direction sample (so an all-up history + a down move ⇒ null, never a fabricated rank).
 */
export function buildWinretDist(C: ArrayLike<number>, startBar: number, lastBar: number, H: number, dir: 'up' | 'down'): { mags: Float64Array, magSeq: Float64Array, block: number, n: number, firstBar: number, maxObserved: number } | null {
  const lastEntry = lastBar - H;
  if (lastEntry < startBar) return null;
  const seq = [], bars = [], wantDown = dir === 'down';
  for (let i = startBar; i <= lastEntry; i++) {
    const ca = C[i], cb = C[i + H];
    if (!(ca > 0) || !(cb > 0)) continue;                    // log needs positive closes; skip a corrupt bar
    const r = Math.log(cb / ca);
    if (r !== 0 && (r < 0) === wantDown) { seq.push(Math.abs(r)); bars.push(i); }   // same-direction magnitude (entry order)
  }
  if (!seq.length) return null;
  const from = seq.length > BOOT_CAP ? seq.length - BOOT_CAP : 0;   // cap to the most-recent BOOT_CAP (contiguous ⇒ block-preserving)
  const magSeq = Float64Array.from(from ? seq.slice(from) : seq);
  const mags = sortedClone(magSeq);
  return { mags, magSeq, block: politisWhiteBlockLen(magSeq), n: magSeq.length, firstBar: bars[from], maxObserved: mags[mags.length - 1] };
}

/**
 * The rank-INDEPENDENT effective sample size: floor(n / τ) where τ is the integrated autocorrelation time of
 * the same-direction magnitude subsequence (its volatility-clustering persistence). This is the honest scalar
 * « ≲ N indép. »: a property of the SAMPLE, not of where the drawn move ranks, so it CANNOT invert at the tail
 * (the variance-ratio nEff DOES — both resample variances collapse against the [0,100] rank ceiling, ratio →
 * 0/0 ≈ 1, nEff snaps to n exactly at a record move). τ not estimable (n<50 / near-constant) → no deflation.
 * @returns ≥ 1
 */
export function winretEffN(magSeq: Float64Array): number {
  const tau = integratedAutocorrTime(magSeq);
  return tau >= 1 ? Math.max(1, Math.floor(magSeq.length / tau)) : magSeq.length;
}

/**
 * The BAND (rank-specific uncertainty) by moving-block bootstrap of the same-direction magnitude subsequence.
 * The piece run off the main thread (chart/stats-worker.js) — pure, no DOM, no clock. nEff is NOT taken from
 * the bootstrap (it tail-inverts); winretEffN supplies it — so we pass `bandOnly` to skip the iid-reference run
 * (~half the cost, for a variance-ratio nEff we discard).
 * @returns null when n is too small to bootstrap
 */
export function winretRankBootstrap(magSeq: Float64Array, mag: number, opts: { block: number, seed: number }): { ci: ({ lo: number, hi: number } | null) } | null {
  const bs = quantileBootstrap({
    n: magSeq.length, qs: [0.5], block: opts.block, B: BOOT_B, ciLevel: 0.9, seed: opts.seed, bandOnly: true,
    recompute: (idx) => [percentileRank(sortedClone(Array.from(idx, (k) => magSeq[k])), mag) * 100],
  });
  if (!bs) return null;
  return { ci: Number.isFinite(bs.lo[0]) && Number.isFinite(bs.hi[0]) ? { lo: bs.lo[0], hi: bs.hi[0] } : null };
}

/**
 * The CHEAP synchronous half: the rank point estimate + status, plus the `_boot` inputs the band needs. Status
 * is FINAL for 'saturated' / 'below-floor' (no band), or **'pending'** for the band-needed case (the caller
 * computes the band sync or off-thread, then finalizeMeasureRank()s it). `env = { asset, tf, lastBar, cache }`.
 */
export function computeMeasureRankPoint(series: RankSeries | null | undefined, line: RankLine | null | undefined, env: RankEnv | null | undefined): RankPoint | null {
  if (!series || !series.bars || !series.bars.c || typeof series.timeAt !== 'function') return null;
  if (!line || !line.p1 || !line.p2) return null;
  if (!env || !(env.lastBar >= 1)) return null;   // lastBar must be a present number ≥ 1 → its presence proves env is too
  const lastBar = env.lastBar;
  const C = series.bars.c;
  const b1 = Math.round(line.p1.bar), b2 = Math.round(line.p2.bar), H = Math.abs(b2 - b1);
  const p1 = line.p1.price, p2 = line.p2.price;
  if (!(H >= 1) || !(p1 > 0) || !(p2 > 0)) return null;
  const v = Math.log(p2 / p1), mag = Math.abs(v);
  if (!(mag > 0)) return null;                               // a flat move has no direction → not rankable
  const dir = v < 0 ? 'down' : 'up';
  const cutoff = series.timeAt(lastBar) - MAX_LOOKBACK_SEC;
  const startBar = firstBarAtOrAfter(series.timeAt, cutoff, lastBar);

  const cache = env.cache;
  const key = statsCacheKey({ symbol: env.asset ?? '', tf: env.tf ?? '', metricId: 'winret', params: { H, dir, scope: 't2y' }, lastClosedBar: lastBar });   // asset/tf optional; statsCacheKey joins absent === '' — coerce to keep that exact key
  const dist = cache ? cache.get(key, () => buildWinretDist(C, startBar, lastBar, H, dir))
    : buildWinretDist(C, startBar, lastBar, H, dir);
  if (!dist) return null;

  const pct = percentileRank(dist.mags, mag) * 100;
  const spanSec = Math.max(0, series.timeAt(lastBar) - series.timeAt(dist.firstBar));
  const nEff = winretEffN(dist.magSeq);   // rank-INDEPENDENT (sync) → shown immediately with the point, even while the band computes
  const base = ({ pct, dir, H, n: dist.n, nEff, ci: null, spanSec, stampEpoch: series.timeAt(lastBar), version: VERSION,
    geom: b1 + ',' + p1 + ',' + b2 + ',' + p2 } as Omit<RankPoint, 'status' | '_boot'>);
  // beyond EVERY observed same-direction move: « plus forte que toutes » — but ONLY when the sample clears the
  // floor (a near-empty / heavily-dependent illiquid history must not claim a confident all-history record).
  if (mag > dist.maxObserved && dist.n >= BAND_MIN_N && nEff >= NEFF_MIN) return { ...base, pct: 100, status: 'saturated' };
  if (dist.n < BAND_MIN_N || nEff < NEFF_MIN) return { ...base, status: 'below-floor' };   // too few / too dependent → « indicatif »
  const seed = ((b1 * 73856093) ^ (b2 * 19349663) ^ (H * 83492791) ^ (dir === 'down' ? 0x1 : 0x2)) >>> 0;
  return { ...base, status: 'pending', _boot: { magSeq: dist.magSeq, mag, block: dist.block, seed } };
}

/** Merge a 'pending' point + its computed band into a FINAL result (status ok / below-floor). Idempotent on a
 * non-pending point. `band` is winretRankBootstrap's output (or null). */
export function finalizeMeasureRank(point: RankPoint | null | undefined, band: { ci: ({ lo: number, hi: number } | null) } | null): RankPoint | null | undefined {
  if (!point || point.status !== 'pending') return point;
  const out = ({ ...point, ci: band ? band.ci : null, status: band ? 'ok' : 'below-floor' } as RankPoint);   // nEff already final (sync, on the point)
  delete out._boot;
  return out;
}

/** The fully-SYNCHRONOUS rank (point + band) — used by tests + as the no-Worker fallback. Never 'pending'. */
export function computeMeasureRank(series: RankSeries | null | undefined, line: RankLine | null | undefined, env: RankEnv | null | undefined): RankPoint | null | undefined {
  const pt = computeMeasureRankPoint(series, line, env);
  if (!pt || pt.status !== 'pending') return pt;
  // 'pending' ⇒ _boot is present (set in computeMeasureRankPoint); cast inline per access so the emitted JS is identical (no new binding).
  return finalizeMeasureRank(pt, winretRankBootstrap((pt._boot as RankBootInputs).magSeq, (pt._boot as RankBootInputs).mag, { block: (pt._boot as RankBootInputs).block, seed: (pt._boot as RankBootInputs).seed }));
}

/** The geometry fingerprint render-side validation compares against (must match the stamped result's `geom`). */
export function measureRankGeom(line: RankLine): string {
  return Math.round(line.p1.bar) + ',' + line.p1.price + ',' + Math.round(line.p2.bar) + ',' + line.p2.price;
}
