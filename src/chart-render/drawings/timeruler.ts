// src/chart-render/drawings/timeruler.ts — #98 « Règle des délais » (timeruler): the FIFTH consumer of S-STATS. The
// user draws a 2-anchor projection (p1 = the base anchor: a price at a bar; p2 = the target price AND the horizon
// |p2.bar−p1.bar|). The tool scans EVERY closed historical bar forward over a fixed horizon H and measures the
// FIRST-PASSAGE TIME — the first bar k ≤ H at which price moves the drawn distance θ (= log(p2.price/p1.price)) in
// the drawn direction — then reports, per (direction × base), the KAPLAN-MEIER survival of that time: « atteint dans
// H: X% · médiane si atteint: M barres · jamais: Z% ». A leaf engine (no cycle): pure, DOM-free, imported by
// makeDataHost (the commit-time seam) AND chart/stats-worker.js (the off-thread band). Printed by the `timeruler`
// kind (types.js). Reference patterns: measure-rank.js (#96, the sliding cacheable shape) + volcone.js (#97, the
// bar-scan + overlap-capped effective-N + the bootstrap band). DESIGN: docs/DESIGN-s-stats.md §4 (#98 row) / §5.3.
//
// THE THESIS (the « anti-numerology »): an eyeballed target says nothing about WHEN — or whether — price gets there.
// « atteint dans H: X% » is the measured frequency that a comparable move COMPLETED inside the horizon; the median is
// the typical delay AMONG the windows that reached. Descriptive, never a forecast of THIS bar (the doctrine, §9).
//
// THE KEYSTONE — KAPLAN-MEIER (DESIGN §5.3): first-passage reached times are the FAST ones; a reached-only median is
// downward-biased (the slow windows that never reached are silently dropped). So the headline median is read off the
// KM survivor S(t) over reached+censored (`kmQuantile(km,0.5)` = min{t : S(t) ≤ 0.5}), **SUPPRESSED when S(H) ≥ 0.5**
// (the median is not identified inside the window) → « médiane non atteinte en H barres ». The biased reached-only
// quantile is unreachable by construction (the card never reads quantile(reachedSorted,·) for the median).
//
// THE STATISTICS (SOTA, no debt — DESIGN §5.3 / §5):
//   · For each entry bar i with a FULL forward window (i+H ≤ last): target = C[i]·exp(θ). Scan k = 1..H, early-exit at
//     the first crossing. TWO bases per direction: WICK (the intrabar extreme touches the level — H[i+k]/L[i+k]) and
//     CLOSE (a bar CLOSES beyond it — C[i+k]). τ_close ≥ τ_wick always (a close beyond ⇒ the wick reached at-or-before).
//     A window that never crosses within H is RIGHT-CENSORED at H. Bar-indexed → gap-immune (inv 14). Closed bars only
//     (inv 10a; the recent H bars lack a full window ⇒ censored-out, disclosed via the sampled span).
//   · `DistByDirBase<CensoredDist1D>`: the drawn direction's cell carries {wick, close}; the other direction is null.
//   · effective-N = level-series IAT floor(n/τ) CAPPED by the overlap ceiling floor(n/H) (the #97 lesson: adjacent
//     windows overlap by H−1 bars ⇒ at most floor(n/H) are independent; the τ-or-censored outcome series can look
//     spuriously independent on a sparse/saturated horizon, which would overstate independence ~H×).
//
// THE BAND = a BAR-LEVEL moving-block bootstrap (the #97 volcone pattern, NOT the outcome-series resample): each τ is a
// function of H OVERLAPPING bars, so block-resampling the outcomes would shatter the window dependence and UNDER-cover
// (MC ~74% vs 90% — the v1 bug the §10 coverage test now guards). Instead it block-resamples the asset's OWN (log-return,
// hi/lo-offset) bar tuples, rebuilds a synthetic OHLC path, and RECOMPUTES the first-passage census per resample (the
// overlap regenerates inside each resample) → a CI on the reached share AND the KM median, per base. Off the main thread
// (stats-worker.js) or sync (computeTimeruler, tests).
//
// THE SPLIT (async offload, mirrors #96): computeTimerulerPoint is the CHEAP synchronous half (the cached census +
// the KM survivors show instantly, carrying the bootstrap inputs). timerulerBands (the CIs) is the EXPENSIVE half —
// run off-thread or sync. finalizeTimeruler merges the pending point + its bands. cacheable:true (sliding — the
// census is a light per-(symbol,tf,θ,H,dir) leaf, byte-cached like #96/#95; only the band is recomputed off-thread).

// Imports kept DOM-free + minimal: this module is loaded INSIDE chart/stats-worker.js, so its whole graph
// (stats-core + stats-cache, both pure) must be Worker-safe — no lifecycle/DOM coupling.
import { sortedClone, quantile, kaplanMeier, politisWhiteBlockLen, mulberry32, integratedAutocorrTime, IAT_MIN_N } from '../../core/stats-core.ts';
import { statsCacheKey } from '../../core/stats-cache.ts';

/** one drawn anchor (a price at a bar) */
interface Anchor { bar: number; price: number; }
/** the 2-anchor projection (p1 base, p2 target+horizon) */
interface TimerulerLine { p1: Anchor; p2: Anchor; }
/** the bar store the scan reads (DOM-free, gap-immune via timeAt) */
interface TimerulerSeries {
  length: number;
  bars: { h: ArrayLike<number>; l: ArrayLike<number>; c: ArrayLike<number> };
  timeAt: (idx: number) => number;
}
/** the per-stamp environment (id tuple + the LRU) */
interface TimerulerEnv {
  asset?: string;
  tf?: string;
  lastBar: number;
  cache?: { get: (key: string, build: () => any) => any };
}

type KMCurve = import('../../core/stats-core.ts').KMCurve;
/** the split KM survivor + its reached/censored counts (kmFromOutcome's payload; km is null only on an empty sample,
 *  which the caller guards via `!k.km`) */
interface KMFromOutcome { km: (KMCurve | null); reachedFrac: number; reachedN: number; censoredN: number; reached: number[]; }
/** a per-(dir,base) first-passage delay leaf */
interface CensoredDist1D {
  reachedSorted: Float64Array;
  reachedN: number;
  censoredN: number;
  km: KMCurve;
  n: number;
  nEff: number;
  ci: (TimerulerCellCi | null);
}
/** a cell's bootstrap CI */
interface TimerulerCellCi { reachedPct: ([number, number] | null); median: ([number, number] | null); }
/** the {wick,close} cell for one direction */
interface TimerulerBaseCell { wick: (CensoredDist1D | null); close: (CensoredDist1D | null); }

/** the per-base reached-share + KM-median CIs (timerulerBands' payload) */
interface TimerulerBands {
  wick: { reachedPct: ([number, number] | null); median: ([number, number] | null) };
  close: { reachedPct: ([number, number] | null); median: ([number, number] | null) };
}

/** the transient bootstrap inputs the band rebuilds paths from */
interface TimerulerBoot {
  C: Float64Array;
  Hf: Float64Array;
  Lf: Float64Array;
  last: number;
  H: number;
  up: boolean;
  expTheta: number;
  seed: number;
}

/** the stamped point result (every variant of the leaf object) */
interface TimerulerPoint {
  up: (TimerulerBaseCell | null);
  down: (TimerulerBaseCell | null);
  dir: ('up' | 'down');
  horizon: number;
  n: number;
  refLevel: number;
  anchorPrice: number;
  scope: string;
  stampEpoch: number;
  spanSec: number;
  version: string;
  geom: string;
  status: ('below-floor' | 'ok' | 'pending');
  provisional: boolean;
  _boot?: TimerulerBoot;
}

// ── tuning + the displayed contract ──────────────────────────────────────────────────────────────────────
export const VERSION = 'timeruler-1';               // bumped if the census / KM / band scheme changes (displayed + cache-bust)
export const BASES = ['wick', 'close'];             // the two first-passage bases per direction (DESIGN §4 #98 DistByDirBase)
export const N_MIN = 30;                            // per-(dir,base) raw-entry floor: below this → that cell is undrawn (DESIGN §4)
export const NEFF_MIN = 10;                         // below this effective-N a cell is undrawn (too few INDEPENDENT forward windows — overlap)
export const BAND_MIN_N = Math.max(50, IAT_MIN_N);  // ≥ this many entries to draw CI bands; below ⇒ cells PROVISIONAL (no band)
export const H_MIN = 2, H_MAX = 1000;              // the drawn horizon (box width) is clamped to this sane range
const BOOT_B = 200;                                 // bootstrap resamples (matches #96/#97)
const BOOT_CAP = 2000;                              // cap the recent entries used (point AND band, coherent) — bounds the scan + bootstrap cost; span disclosed (matches #96)
const CI = 0.90;                                    // central coverage of the bootstrap CI
const MAX_LOOKBACK_SEC = 2 * 365.25 * 86400;        // never look back further than 2y (the regime-honest ceiling, matches #96)

/** The drawn horizon from the box width (anti-cherry-pick: the user can't tune it independent of the geometry).
 *  integer ∈ [H_MIN, H_MAX] */
export function horizonOf(line: TimerulerLine): number {
  const w = Math.abs(Math.round(line.p2.bar) - Math.round(line.p1.bar));
  return Math.max(H_MIN, Math.min(H_MAX, w || H_MIN));
}

/** First bar index i with timeAt(i) ≥ cutoff (the series is time-ordered). Binary search over [0, lastBar]. */
function firstBarAtOrAfter(timeAt: (idx: number) => number, cutoff: number, lastBar: number): number {
  let lo = 0, hi = lastBar;
  while (lo < hi) { const m = (lo + hi) >> 1; if (timeAt(m) < cutoff) lo = m + 1; else hi = m; }
  return lo;
}

// ── (1) THE FORWARD FIRST-PASSAGE SCAN (cached) ──────────────────────────────────────────────────────────

/**
 * Scan every FULL forward window of width H over closed bars [startBar, lastBar] and return the entry-ordered
 * first-passage OUTCOME series for BOTH bases (capped to the most-recent BOOT_CAP entries). outcome[j] = τ ∈ [1,H]
 * (the first bar at which the base crossed the target) or 0 (right-censored: never crossed within H). One forward
 * scan per entry computes both bases (close crossing ⇒ wick already crossed). `expTheta = exp(θ)` (θ = the drawn
 * log-distance); `up` = θ ≥ 0. `H`/`L` are the raw OHLC arrays (a NaN/≤0 forward bar is a non-crossing bar, never a
 * fabricated crossing; a corrupt ENTRY close is skipped). Pure; null when there is no usable window.
 */
export function buildFirstPassDist(
  C: ArrayLike<number>, Hf: ArrayLike<number>, Lf: ArrayLike<number>,
  startBar: number, lastBar: number, H: number, up: boolean, expTheta: number,
): { wick: Float64Array; close: Float64Array; n: number; firstBar: number } | null {
  const lastEntry = lastBar - H;                            // a full forward window needs i + H ≤ lastBar
  if (lastEntry < startBar) return null;
  // PERF: scan only the entries that SURVIVE the BOOT_CAP slice — clamp the INPUT (the recent BOOT_CAP entries), not
  // the output. Each entry runs an O(H) forward scan (early-exit on a CLOSE crossing; an all-censored target pays the
  // full H), so an output-only cap (measure-rank's pattern, fine there because it is O(1)/entry) would still scan the
  // whole 2y history O(history·H) — ~830 ms on a 2y/5m history. The clamp makes it O(BOOT_CAP·H), the volcone
  // input-slice. Byte-identical output: only the most-recent BOOT_CAP entries survive either way.
  const effStart = Math.max(startBar, lastEntry - BOOT_CAP + 1);
  const wick: number[] = [], close: number[] = [], bars: number[] = [];
  for (let i = effStart; i <= lastEntry; i++) {
    const c0 = C[i];
    if (!(c0 > 0)) continue;                                // need a positive entry close (proportional target safe)
    const target = c0 * expTheta;
    let tw = 0, tc = 0;                                     // first-passage bar for wick / close (0 = not yet)
    for (let k = 1; k <= H; k++) {
      const j = i + k, hi = Hf[j], lo = Lf[j], cc = C[j];
      if (up) {
        if (!tw && hi >= target && Number.isFinite(hi)) tw = k;     // intrabar high touches the level
        if (cc >= target && Number.isFinite(cc)) { if (!tw) tw = k; tc = k; break; }  // a close beyond ⇒ the wick reached at-or-before (pin tw even if THIS bar's high is corrupt ⇒ τ_close ≥ τ_wick always)
      } else {
        if (!tw && lo > 0 && lo <= target) tw = k;                    // a finite positive low touches the downward level (a corrupt ≤0 low is NOT a crossing)
        if (cc > 0 && cc <= target) { if (!tw) tw = k; tc = k; break; }
      }
    }
    wick.push(tw); close.push(tc); bars.push(i);
  }
  if (!wick.length) return null;
  return { wick: Float64Array.from(wick), close: Float64Array.from(close), n: wick.length, firstBar: bars[0] };
}

// ── (2) effective-N (per cell) ───────────────────────────────────────────────────────────────────────────

/** The rank-INDEPENDENT effective sample size of a base's entry-ordered first-passage outcome series at horizon H:
 *  floor(n/τ), τ = the integrated autocorrelation time, CAPPED by the overlap ceiling floor(n/H). Adjacent forward
 *  windows overlap by H−1 bars ⇒ at most floor(n/H) are independent; the τ-or-censored outcome series can look
 *  spuriously independent when crossings are sparse OR saturated (the IAT collapses → would overstate independence
 *  ~H×, the #97 sparse-indicator inversion). The cap is uniform across both bases — the honest independent-window
 *  count. When τ is unestimable (n < IAT_MIN_N / near-constant) the overlap cap holds directly.
 *  Returns ≥ 1. */
export function timerulerEffN(outcomeSeq: ArrayLike<number>, H: number): number {
  const n = outcomeSeq.length;
  if (!n) return 1;
  const hh = Math.max(1, H | 0);
  const overlapCap = Math.max(1, Math.floor(n / hh));
  const tau = integratedAutocorrTime(outcomeSeq);
  const iatN = tau >= 1 ? Math.floor(n / tau) : overlapCap;
  return Math.max(1, Math.min(iatN, overlapCap));
}

// ── (3) KM survivor from an outcome series + the bootstrap CI ─────────────────────────────────────────────

/** Split an entry-ordered outcome series into (reached τ array, censoredN) and build the KM survivor. reachedFrac =
 *  reachedN / n (the « atteint dans H » share). null only when the series is empty.
 *  Returns {km, reachedFrac, reachedN, censoredN, reached}, or null. */
function kmFromOutcome(outcomeSeq: ArrayLike<number>, H: number): KMFromOutcome | null {
  const n = outcomeSeq.length;
  if (!n) return null;
  const reached: number[] = [];
  let censoredN = 0;
  for (let j = 0; j < n; j++) { const v = outcomeSeq[j]; if (v > 0) reached.push(v); else censoredN++; }
  const km = kaplanMeier(reached, censoredN, H);
  return { km, reachedFrac: reached.length / n, reachedN: reached.length, censoredN, reached };
}

/**
 * The CI on the reached share AND the KM median, per base, by a BAR-LEVEL moving-block bootstrap (DESIGN §5.1, the
 * #97 volcone pattern). It does NOT resample the entry-ordered outcome series — each τ is a function of H OVERLAPPING
 * bars, so block-resampling the outcomes shatters the window dependence at every block join and UNDER-covers (a Monte-
 * Carlo of that method measured ~51-75 % coverage vs the 90 % nominal). Instead it block-resamples the asset's OWN
 * (log-return, hi-offset, lo-offset) bar tuples, rebuilds a synthetic OHLC path, and RECOMPUTES the first-passage
 * census per resample — so the H-window overlap regenerates inside each resample (bar-resampling recovers ~92 %).
 *   block = max(PW(return), PW(|return|)) — the vol-proxy lifts it to span volatility clustering (signed-only picks
 *   block≈1 on a GARCH path; the #97 §10 lesson). Pure / DOM-free / no clock.
 *   · reached-share CI: the central (1−CI) interval of {reachedFrac_b}·100, per base.
 *   · median CI: the central interval of {kmMedian_b} over resamples where the median is IDENTIFIED (S_b(H) < 0.5);
 *     suppressed (null) when too few resamples identify it (the median is not stable → never a fake-precise band).
 * Returns { wick:{reachedPct:[lo,hi]|null, median:[lo,hi]|null}, close:{...same} } | null
 */
export function timerulerBands(boot: TimerulerBoot): TimerulerBands | null {
  const { Hf, Lf, last, H, up, expTheta, seed } = boot;
  const Cb = boot.C;
  // (1) per-bar tuples over finite-positive OHLC (a corrupt bar is skipped — never resampled into the synthetic path)
  const ret: number[] = [], hiOff: number[] = [], loOff: number[] = [];
  for (let i = 1; i <= last; i++) {
    const c0 = Cb[i - 1], c1 = Cb[i], hi = Hf[i], lo = Lf[i];
    if (!(c0 > 0) || !(c1 > 0) || !Number.isFinite(hi) || !Number.isFinite(lo) || !(hi > 0) || !(lo > 0)) continue;
    ret.push(Math.log(c1 / c0)); hiOff.push(Math.log(hi / c1)); loOff.push(Math.log(lo / c1));
  }
  const m = ret.length;
  if (m < IAT_MIN_N || m - H < 1) return null;                           // too little history to bootstrap, or no full forward window in the resampled path
  const retArr = Float64Array.from(ret);
  const absArr = Float64Array.from(ret, (x) => Math.abs(x));
  const block = Math.max(1, Math.min(m, Math.max(politisWhiteBlockLen(retArr), politisWhiteBlockLen(absArr))));   // vol-proxy block (the #97 lesson)
  const rng = mulberry32((seed >>> 0) || 1);
  const blk = Math.max(1, Math.min(m, Math.floor(block)));
  const sC = new Float64Array(m), sH = new Float64Array(m), sL = new Float64Array(m), idxBuf = new Int32Array(m);
  const reW = new Float64Array(m), reC = new Float64Array(m);             // reused reached-τ scratch per resample
  const wReach = new Float64Array(BOOT_B), cReach = new Float64Array(BOOT_B);
  const wMed: number[] = [], cMed: number[] = [];
  const lastEntry = m - H;                                                // entries with a full forward window in the synthetic path
  for (let b = 0; b < BOOT_B; b++) {
    let w = 0; while (w < m) { const s = Math.floor(rng() * m); for (let j = 0; j < blk && w < m; j++) idxBuf[w++] = (s + j) % m; }   // circular-block resample
    let price = 1; for (let j = 0; j < m; j++) { const s = idxBuf[j]; price *= Math.exp(ret[s]); sC[j] = price; sH[j] = price * Math.exp(hiOff[s]); sL[j] = price * Math.exp(loOff[s]); }
    let rw = 0, rc = 0, total = 0;                                        // recompute first-passage on the synthetic path (the overlap regenerates here)
    for (let i = 0; i <= lastEntry; i++) {
      const target = sC[i] * expTheta; let tw = 0, tc = 0;
      for (let k = 1; k <= H; k++) {
        const jj = i + k;
        if (up) { if (!tw && sH[jj] >= target) tw = k; if (sC[jj] >= target) { if (!tw) tw = k; tc = k; break; } }
        else { if (!tw && sL[jj] <= target) tw = k; if (sC[jj] <= target) { if (!tw) tw = k; tc = k; break; } }
      }
      total++; if (tw > 0) reW[rw++] = tw; if (tc > 0) reC[rc++] = tc;
    }
    wReach[b] = total ? (rw / total) * 100 : NaN; cReach[b] = total ? (rc / total) * 100 : NaN;
    const kmW = kaplanMeier(reW.subarray(0, rw), total - rw, H); if (kmW && kmW.median != null) wMed.push(kmW.median);
    const kmC = kaplanMeier(reC.subarray(0, rc), total - rc, H); if (kmC && kmC.median != null) cMed.push(kmC.median);
  }
  const loQ = (1 - CI) / 2, hiQ = 1 - loQ;
  const pctCi = (arr: Float64Array): [number, number] | null => { const f = arr.filter(Number.isFinite); return f.length ? [quantile(sortedClone(Float64Array.from(f)), loQ), quantile(sortedClone(Float64Array.from(f)), hiQ)] : null; };
  const minMed = Math.ceil(0.9 * BOOT_B);                                 // the median CI needs ≥90% of resamples to identify a median (else not stable)
  const medCi = (arr: number[]): [number, number] | null => arr.length >= minMed ? [quantile(sortedClone(Float64Array.from(arr)), loQ), quantile(sortedClone(Float64Array.from(arr)), hiQ)] : null;
  return { wick: { reachedPct: pctCi(wReach), median: medCi(wMed) }, close: { reachedPct: pctCi(cReach), median: medCi(cMed) } };
}

// ── (4) the point / finalize / sync / geom ───────────────────────────────────────────────────────────────

/** Build a CensoredDist1D leaf from a base's outcome series, or null only when the series is empty. The cell carries
 *  its own n/nEff/km/counts unconditionally (so a below-floor card can disclose them); `isDrawn` gates whether it is
 *  rendered as a crisp delay. Returns a CensoredDist1D leaf, or null. */
function censCell(outcomeSeq: ArrayLike<number>, H: number): CensoredDist1D | null {
  const k = kmFromOutcome(outcomeSeq, H);
  if (!k || !k.km) return null;
  return { reachedSorted: sortedClone(k.reached), reachedN: k.reachedN, censoredN: k.censoredN, km: k.km, n: outcomeSeq.length, nEff: timerulerEffN(outcomeSeq, H), ci: null };
}

/** A cell clears the per-(dir,base) floor (drawn as a crisp delay) iff n≥N_MIN AND nEff≥NEFF_MIN — never a fabricated
 *  crisp delay on a thin / heavily-dependent sample. */
export function isDrawn(c: CensoredDist1D | null): boolean { return !!c && c.n >= N_MIN && c.nEff >= NEFF_MIN; }

/**
 * The CHEAP synchronous half: validate the draw, build the first-passage census (cached), the KM survivors per base,
 * the effective-N + status, with the `_boot` inputs the band needs. `env = { asset, tf, lastBar, cache }`. Returns
 * null ONLY for an invalid draw.
 */
export function computeTimerulerPoint(
  series: TimerulerSeries | null | undefined,
  line: TimerulerLine | null | undefined,
  env: TimerulerEnv | null | undefined,
): TimerulerPoint | null {
  if (!series || !series.bars || !series.bars.h || !series.bars.l || !series.bars.c || typeof series.timeAt !== 'function') return null;
  if (!line || !line.p1 || !line.p2) return null;
  if (!env || !(env.lastBar >= 1)) return null;                        // lastBar must be a present number ≥ 1 → its presence proves env is too (the #96 measure-rank guard)
  let lastBar = Math.min((series.bars.c.length | 0) - 1, env.lastBar | 0);   // defensive: never read past the series end
  if (lastBar < 1) return null;
  const b1 = Math.round(line.p1.bar), b2 = Math.round(line.p2.bar);
  const anchorPrice = line.p1.price, targetPrice = line.p2.price;
  if (!(anchorPrice > 0) || !(targetPrice > 0)) return null;            // both prices must be positive (proportional target safe)
  if (!(Math.abs(b2 - b1) >= 1)) return null;                          // a zero-width draw is not a horizon
  const theta = Math.log(targetPrice / anchorPrice);
  if (!(theta !== 0) || !Number.isFinite(theta)) return null;          // a flat target has no direction → not a delay
  const up = theta > 0, dir = (up ? 'up' : 'down') as 'up' | 'down';
  const H = horizonOf(line);
  const C = series.bars.c, Hf = series.bars.h, Lf = series.bars.l;
  const cutoff = series.timeAt(lastBar) - MAX_LOOKBACK_SEC;
  const startBar = firstBarAtOrAfter(series.timeAt, cutoff, lastBar);

  const cache = env.cache;
  const key = statsCacheKey({ symbol: env.asset ?? '', tf: env.tf ?? '', metricId: 'firstpass', params: { H, dir, theta, scope: 't2y' }, lastClosedBar: lastBar });   // asset/tf optional; statsCacheKey joins absent === '' — coerce to keep that exact key
  const dist = cache ? cache.get(key, () => buildFirstPassDist(C, Hf, Lf, startBar, lastBar, H, up, Math.exp(theta)))
    : buildFirstPassDist(C, Hf, Lf, startBar, lastBar, H, up, Math.exp(theta));
  if (!dist) return null;

  const wickCell = censCell(dist.wick, H), closeCell = censCell(dist.close, H);
  const cell = { wick: isDrawn(wickCell) ? wickCell : null, close: isDrawn(closeCell) ? closeCell : null };
  const leaf = { up: up ? cell : null, down: up ? null : cell };
  const spanSec = Math.max(0, series.timeAt(lastBar) - series.timeAt(dist.firstBar));
  const base = {
    up: leaf.up, down: leaf.down, dir, horizon: H, n: dist.n,
    refLevel: targetPrice, anchorPrice,                                 // θ = log(refLevel/anchorPrice) is derived at render (not a stored field)
    scope: 'sampled-period', stampEpoch: series.timeAt(lastBar), spanSec, version: VERSION, geom: timerulerGeom(line),
  };
  // a thin-but-present base keeps its counts (for the below-floor card), so attach the raw cells for disclosure when
  // BOTH are below the floor (the card prints n + ≲nEff + « échantillon insuffisant », never a silent bare projection).
  if (!cell.wick && !cell.close) return { ...base, up: up ? { wick: wickCell, close: closeCell } : null, down: up ? null : { wick: wickCell, close: closeCell }, status: 'below-floor', provisional: false };
  if (dist.n < BAND_MIN_N) return { ...base, status: 'ok', provisional: true };   // thin: KM shown PROVISIONAL (no band)
  // a band is only needed when a DRAWN cell is strictly INTERIOR (0 < reachedN < n) — an out-of-support cell
  // (reachedN 0 or n) renders count-anchored « aucune des / toutes les fenêtres » with no CI, so skip the (expensive,
  // all-censored) bootstrap entirely. Reached-share + KM already on the cells; nothing left to fill ⇒ final 'ok'.
  const interior = (c: CensoredDist1D | null) => c && c.reachedN > 0 && c.reachedN < c.n;
  if (!interior(cell.wick) && !interior(cell.close)) return { ...base, status: 'ok', provisional: false };
  // the bar window the bootstrap resamples (the SAME capped span the census used: [firstBar, lastBar]) — sliced fresh,
  // NOT cached (a transient _boot input the Worker rebuilds synthetic paths from, like volcone's _boot.C/Hf/Lf).
  const wfirst = dist.firstBar, wlen = lastBar - wfirst + 1;
  const bC = new Float64Array(wlen), bH = new Float64Array(wlen), bL = new Float64Array(wlen);
  for (let k = 0; k < wlen; k++) { const j = wfirst + k; bC[k] = C[j]; bH[k] = Hf[j]; bL[k] = Lf[j]; }
  const seed = ((b1 * 73856093) ^ (b2 * 19349663) ^ (H * 83492791) ^ (Math.round(theta * 1e6) * 2971215073) ^ (up ? 0x1 : 0x2)) >>> 0;
  return { ...base, status: 'pending', provisional: false,
    _boot: { C: bC, Hf: bH, Lf: bL, last: wlen - 1, H, up, expTheta: Math.exp(theta), seed } };
}

/** Merge a 'pending' point + its computed bands into a FINAL result. A pending point is ALWAYS a healthy sample
 *  (n ≥ BAND_MIN_N), so null bands degrade to PROVISIONAL (KM shown, no band), NEVER to below-floor. Descriptive. */
export function finalizeTimeruler(point: TimerulerPoint | null, bands: TimerulerBands | null): TimerulerPoint | null {
  if (!point || point.status !== 'pending') return point;
  if (!bands) { const o = ({ ...point, status: 'ok', provisional: true } as TimerulerPoint); delete o._boot; return o; }
  const attach = (cell: TimerulerBaseCell | null): TimerulerBaseCell | null => {
    if (!cell) return null;
    const out = ({} as any) as TimerulerBaseCell;
    for (const base of BASES) {
      const c = cell[base as 'wick' | 'close'], bc = bands[base as 'wick' | 'close'];
      // INVARIANT at the source: a median CI is attached ONLY when the POINT median is identified (S(H) < 0.5). The
      // band's own ≥90%-of-resamples gate is independent of the point's S(H)<0.5 gate, so near the 50 % reach boundary a
      // resample-majority could yield a finite median CI for a cell whose headline reads « médiane non atteinte » — never
      // let ci.median outlive km.median (so no consumer can show a confident band for a suppressed median).
      out[base as 'wick' | 'close'] = c ? { ...c, ci: bc ? { reachedPct: bc.reachedPct, median: (c.km && c.km.median != null) ? bc.median : null } : null } : null;
    }
    return out;
  };
  const out = ({ ...point, up: attach(point.up), down: attach(point.down), status: 'ok', provisional: false } as TimerulerPoint);
  delete out._boot;
  return out;
}

/** The fully-SYNCHRONOUS result (census + KM + CIs) — tests + the no-Worker fallback. Never 'pending'. */
export function computeTimeruler(
  series: TimerulerSeries | null | undefined,
  line: TimerulerLine | null | undefined,
  env: TimerulerEnv | null | undefined,
): TimerulerPoint | null {
  const pt = computeTimerulerPoint(series, line, env);
  if (!pt || pt.status !== 'pending') return pt;
  return finalizeTimeruler(pt, timerulerBands(pt._boot as TimerulerBoot));
}

/** The geometry fingerprint render-side validation compares against (the anchors fix H + θ + dir — all pure
 *  functions of the 2 anchors). */
export function timerulerGeom(line: TimerulerLine): string {
  return Math.round(line.p1.bar) + ',' + line.p1.price + ',' + Math.round(line.p2.bar) + ',' + line.p2.price;
}
