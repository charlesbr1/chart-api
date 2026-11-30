// src/chart-render/drawings/nullodds.ts — #94 « Cote nulle » (nullodds): the THIRD consumer of S-STATS. The user draws a
// trade setup (entry / stop / target, the position 3-level geometry) and the tool REPLAYS that ATR-normalised setup at
// EVERY closed historical bar, racing the stop against the target (first-passage), and reports the THREE shares —
// targetFirst / stopFirst / neither-within-horizon — NEVER a single « win-rate » (DESIGN §9 invariant 8). A leaf engine
// (no cycle): pure, DOM-free, imported by makeDataHost (the commit-time seam) AND chart/stats-worker.js (the off-thread
// scan). Printed by the `nullodds` kind (types.js). Reference pattern: qfib.js (#95) + measure-rank.js (#96).
//
// THE THESIS (the product, the « anti-numerology »): a win-rate is MEANINGLESS without the R:R. A 2:1 reward:risk setup
// breaks even at ~33 % target-first, not 50 % — so a 40 % « win-rate » is barely an edge and a 30 % one is a LOSS. The
// « cote nulle » (null odds) is the target-first share a NO-EDGE setup (a driftless version of THIS asset) would still
// produce. The tool shows whether the HISTORICAL share beats that null (an edge) or is indistinguishable from it
// (« aucun avantage mesuré » — a CONFIDENT, first-class verdict, DESIGN §8).
//
// THE NULL IS MEASURED, NOT 0.5 NOR s/(s+t) (Monte-Carlo, the design's « brackets 0.5 » is wrong for asymmetric R:R):
// the textbook gambler-ruin s/(s+t) is only the σ→0 limit — at real ATR/bar-vol ratios OVERSHOOT (a jump lands past the
// barrier) biases a 2:1 null to ~0.38, and the asset's FAT TAILS + the finite horizon shift it again. So the honest null
// RACES the SAME (sUnits,tUnits,H) barriers over a « pure random walk » SURROGATE built by IID-resampling the asset's OWN
// de-meaned per-bar (return, intrabar-offset) tuples (mulberry32-seeded). De-meaning kills the DRIFT; the iid order kills
// the MOMENTUM (return autocorrelation — a block-resample would PRESERVE it and so LEAK a real trend edge into the null,
// the central bug pass-1 caught). The per-bar marginal (return + range) is kept ⇒ the right overshoot + tails + ambiguous
// geometry + finite-H « neither » mass — none of which a closed form gives — while every serial structure (drift, momentum,
// vol clustering) is destroyed, exactly the textbook null the « cote nulle » teaches.
//
// HONESTY (the 14 invariants): the three shares (never a quotient — inv 8); the AMBIGUOUS share (a bar whose [low,high]
// spans BOTH barriers → intrabar order unknowable → reported as worst/best BOUNDS on target-first, required-visible, inv
// 14); n AND the level-IAT effective-N; closed bars only (entries read ≤ lastBar, no lookahead — inv 10a) + a full-H
// window per replay (the recent H bars are CENSORED, disclosed); refuse under the floor; bar-indexed (gap-immune, inv 14).
//
// THE SPLIT (async offload, mirrors qfib): computeNulloddsPoint is the CHEAP synchronous half (the race scan is ~2 ms →
// the shares show instantly, carrying the bootstrap inputs). nulloddsBandsBootstrap (per-share CI) + nullBaseRate (the
// measured null, K control re-races) are the EXPENSIVE half — run off the main thread in stats-worker.js, or sync via
// computeNullodds (tests + the no-Worker fallback). finalizeNullodds merges + evaluates the no-edge verdict. cacheable:
// false (DESIGN §6: a race × CI would dwarf the byte budget) — the race re-runs every stamp, Worker-transient.

import { wilderAtr, sortedClone, quantile, politisWhiteBlockLen, circularBlockResample, mulberry32, integratedAutocorrTime, IAT_MIN_N } from '../../core/stats-core.ts';

interface Anchor { bar: number; price: number; }   // one drawn anchor (a price at a bar)
interface NulloddsLine { p1: Anchor; p2: Anchor; stop: number; }   // the 3-level setup (p1 = entry, p2 = target + horizon, stop = the stop level — a 3rd geometry input, unlike qfib's 2 anchors)
// the bare OHLC store the race + the null surrogate read (the synthetic paths build one of these — no timeAt needed).
// Float64Array (not ArrayLike): the host always stamps typed arrays AND computeNulloddsPoint .slice()s them into `_boot`.
interface BarSeries { bars: { h: Float64Array; l: Float64Array; c: Float64Array }; }
// the bar store the point reads (DOM-free, gap-immune via timeAt — the stamp epoch + the sampled span)
interface NulloddsSeries extends BarSeries { timeAt: (idx: number) => number; }
interface NulloddsEnv { asset?: string; tf?: string; lastBar: number; atrPeriod?: number; }   // the per-stamp environment (id tuple + the last closed bar + an optional ATR period override)

// the full race census (entry-ordered category sequence + the per-category counts)
interface RaceCensus {
  catSeq: Float64Array;
  targetFirstN: number;
  stopFirstN: number;
  ambiguousN: number;
  neitherN: number;
  n: number;
  censoredN: number;
  firstBar: number;
}
// the measured driftless null point (target-first share + its Monte-Carlo SE)
interface NullBase { share: number; se: number; }
// the per-share CI (target-first / stop-first percentile intervals)
interface NulloddsCi { targetFirst: [number, number]; stopFirst: [number, number]; }
// the transient bootstrap inputs the band/null rebuild paths from (the `_boot` payload + the worker message)
interface NulloddsBoot {
  catSeq: Float64Array;
  block: number;
  seed: number;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  side: number;
  sUnits: number;
  tUnits: number;
  horizon: number;
  atrPeriod: number;
}
// the per-share CI + the measured null + its SE (nulloddsBands' payload)
interface NulloddsBands { ci: NulloddsCi; nullShare: number; nullSE: number; }
// the ambiguous-aware target-first BOUNDS (worst = ambiguous→stop, best = ambiguous→target)
interface AmbiguousBounds { worst: number; best: number; }
// the stamped point result (every variant of the leaf object the render reads off `_nullodds`)
interface NulloddsPoint {
  side: 'long' | 'short';
  sUnits: number;
  tUnits: number;
  horizon: number;
  targetFirst: number;
  stopFirst: number;
  neither: number;
  ambiguous: AmbiguousBounds;
  n: number;
  nEff: number;
  resolvedN: number;
  censoredN: number;
  ambiguousN: number;
  ci: NulloddsCi | null;
  nullShare: number;
  scope: string;
  stampEpoch: number;
  spanSec: number;
  version: string;
  geom: string;
  status: 'below-floor' | 'ok' | 'pending' | 'no-edge';
  provisional: boolean;
  degenerate?: boolean;
  wideHorizon?: boolean;
  _boot?: NulloddsBoot;
}

// ── tuning + the displayed contract ──────────────────────────────────────────────────────────────────────
export const DEFAULT_ATR_PERIOD = 14;                // Wilder ATR period (the platform convention)
export const VERSION = 'nullodds-1';                 // bumped if the race / null / band scheme changes (displayed + cache-bust)
export const N_MIN = 30;                             // event-metric floor (DESIGN §4): below this many full-window replays → below-floor, no shares
export const NEFF_MIN = 10;                          // below this effective-N the shares are « undrawn » (provisional, no confident numbers, no verdict) — DESIGN §4/§13
export const BAND_MIN_N = Math.max(50, IAT_MIN_N);   // ≥ this many replays to draw a CI band (bootstrap returns null below IAT_MIN_N). 30..BAND_MIN_N ⇒ shares shown PROVISIONAL
const BOOT_B = 200;                                  // per-share bootstrap resamples (matches qfib)
const NULL_K = 40;                                   // driftless-surrogate control paths averaged for the measured null point. The point SE is HISTORY-DEPENDENT (Monte-Carlo: ≈ 0.005 on a long history, ≈ 0.015–0.03 near the band floor n≈50–400) — NOT a constant; nullBaseRate returns it so the verdict can carry the null's own uncertainty (finalizeNullodds widens the bracket by 2·SE).
const H_MIN = 10, H_MAX = 1000;                      // the replay horizon (the drawn bar-width) is clamped to this sane range
const CI = 0.90;                                     // share-CI coverage (5th..95th percentile)
const EMPTY_F64 = new Float64Array(0);

/** The replay horizon from the drawn time extent (the box width sets it — anti-cherry-pick: the user can't tune it
 *  independently of the geometry). @param {Object} line @returns {number} integer ∈ [H_MIN, H_MAX] */
export function horizonOf(line: NulloddsLine): number {
  const w = Math.abs(Math.round(line.p2.bar) - Math.round(line.p1.bar));
  return Math.max(H_MIN, Math.min(H_MAX, w || H_MIN));
}

// ── (1) THE FIRST-PASSAGE RACE (one entry) ───────────────────────────────────────────────────────────────

/**
 * Race ONE entry at bar i forward over [i+1, i+H] (a FULL window — the caller guarantees i+H ≤ len−1). The ATR-
 * normalised barriers: target = entry + side·tUnits·atr[i], stop = entry − side·sUnits·atr[i]. Intrabar touches via
 * high/low (the no-intrabar-order honesty): a bar whose range hits BOTH barriers is AMBIGUOUS (order unknowable).
 * @returns {0|1|2|3} 0 stopFirst · 1 targetFirst · 2 ambiguous · 3 neither · -1 unusable (no ATR / bad entry)
 */
function raceOne(H: ArrayLike<number>, L: ArrayLike<number>, C: ArrayLike<number>, atr: ArrayLike<number>, i: number, side: number, sUnits: number, tUnits: number, h: number): -1 | 0 | 1 | 2 | 3 {
  const a = atr[i], entry = C[i];
  if (!(a > 0) || !(entry > 0)) return -1;                            // need a positive ATR + entry (log/normalisation safe)
  const target = entry + side * tUnits * a, stop = entry - side * sUnits * a;
  const end = i + h;
  for (let k = i + 1; k <= end; k++) {
    const hi = H[k], lo = L[k];
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) continue;       // a corrupt bar is transparent (no false touch)
    const tgtHit = side > 0 ? hi >= target : lo <= target;
    const stpHit = side > 0 ? lo <= stop : hi >= stop;
    if (tgtHit && stpHit) return 2;                                    // same bar spans both → ambiguous (intrabar order unknowable, inv 14)
    if (tgtHit) return 1;
    if (stpHit) return 0;
  }
  return 3;                                                           // neither barrier within H
}

/**
 * The full census: replay the setup at every closed entry bar with a FULL H-window. Bar-indexed (gap-immune, inv 14);
 * no-lookahead (entries i ≤ lastBar−H so the race reads only ≤ lastBar). @param {{bars:{h,l,c}}} series
 * @returns {{ catSeq:Float64Array, targetFirstN, stopFirstN, ambiguousN, neitherN, n, censoredN, firstBar } | null}
 */
export function runRace(series: BarSeries, lastBar: number, atrPeriod: number, side: number, sUnits: number, tUnits: number, h: number, atrPre?: ArrayLike<number>): RaceCensus | null {
  const H = series.bars.h, L = series.bars.l, C = series.bars.c;
  const len = lastBar + 1;
  const atr = atrPre || wilderAtr(H, L, C, atrPeriod, len);   // reuse a precomputed ATR (computeNulloddsPoint) — the null's synthetic re-races compute their own
  let targetFirstN = 0, stopFirstN = 0, ambiguousN = 0, neitherN = 0, firstBar = -1, censoredN = 0;
  const seq = [];                                                     // per-entry category (entry order) — the bootstrap + IAT axis
  const lastEntry = lastBar - h;                                      // a full forward window needs i + h ≤ lastBar
  for (let i = atrPeriod; i <= lastBar; i++) {                        // include i = lastBar: it is a windowless entry (censored), so the disclosed count is EXACT (h recent bars, not h−1)
    if (i > lastEntry) { if (atr[i] > 0 && C[i] > 0) censoredN++; continue; }   // recent entries lack a full window → censored (disclosed)
    const r = raceOne(H, L, C, atr, i, side, sUnits, tUnits, h);
    if (r < 0) continue;
    if (firstBar < 0) firstBar = i;
    if (r === 1) targetFirstN++; else if (r === 0) stopFirstN++; else if (r === 2) ambiguousN++; else neitherN++;
    seq.push(r);
  }
  const n = seq.length;
  if (n === 0) return null;                                           // no replayable entry at all → null (invariant 1, never a fabricated share)
  return { catSeq: Float64Array.from(seq), targetFirstN, stopFirstN, ambiguousN, neitherN, n, censoredN, firstBar };
}

// ── (2) THE MEASURED DRIFTLESS NULL (« cote nulle ») ─────────────────────────────────────────────────────

/**
 * The honest no-edge base rate: race the SAME (side,sUnits,tUnits,h) barriers over K DRIFTLESS SURROGATES built by
 * IID-resampling (block = 1) the asset's OWN de-meaned (log-return, intrabar hi/lo offset) tuples — drift AND every
 * serial structure (momentum, vol clustering) destroyed, only the per-bar MARGINAL (return + intrabar range) kept;
 * mulberry32-seeded. Captures overshoot + fat tails + the finite-H neither mass — the closed-form s/(s+t) misses all
 * three. Returns the averaged target-first share over the FULL race count (ambiguous bars sit in the denominator,
 * identically to the historical share — apples-to-apples), AND its Monte-Carlo SE (the SD of the K control shares /√K).
 * @param {{bars:{h,l,c}}} series @returns {{share:number, se:number}} the null target-first share ∈ [0,1] (NaN if not estimable) + its point SE
 */
export function nullBaseRate(series: BarSeries, lastBar: number, atrPeriod: number, side: number, sUnits: number, tUnits: number, h: number, seed: number): NullBase {
  const H = series.bars.h, L = series.bars.l, C = series.bars.c;
  // build the per-bar tuples (log close-return + log intrabar offsets) over finite-positive OHLC, i ∈ [1, lastBar].
  const ret: number[] = [], hiOff: number[] = [], loOff: number[] = [];
  for (let i = 1; i <= lastBar; i++) {
    const c0 = C[i - 1], c1 = C[i], hi = H[i], lo = L[i];
    if (!(c0 > 0) || !(c1 > 0) || !(hi > 0) || !(lo > 0)) continue;
    ret.push(Math.log(c1 / c0)); hiOff.push(Math.log(hi / c1)); loOff.push(Math.log(lo / c1));
  }
  const m = ret.length;
  if (m < Math.max(atrPeriod + h + 5, IAT_MIN_N)) return { share: NaN, se: NaN };   // too little history to simulate a comparable path
  let mean = 0; for (let i = 0; i < m; i++) mean += ret[i]; mean /= m;
  // IID resample of WHOLE de-meaned bar tuples (block = 1): a pure « driftless random walk » — de-meaning kills the
  // DRIFT, the iid order kills the MOMENTUM (return autocorrelation, which a block-resample would PRESERVE and so leak
  // a real trend edge into the null — measured, the central bug pass-1 caught). The per-bar (return, hi/lo offset)
  // PAIRING is kept (the marginal return + intrabar-range distributions ⇒ the right overshoot + fat tails + ambiguous
  // geometry); only the serial ORDER (drift, momentum, vol clustering) is destroyed — exactly the textbook null the
  // « cote nulle » teaches. Clustering loss is second-order on the target/stop SPLIT (a directional, not magnitude, outcome).
  const rng = mulberry32(seed >>> 0);
  const sh = new Float64Array(NULL_K);
  const sH = new Float64Array(m), sL = new Float64Array(m), sC = new Float64Array(m);   // reusable synthetic OHLC, one driftless path per control
  for (let kk = 0; kk < NULL_K; kk++) {
    let price = 1;
    for (let j = 0; j < m; j++) {
      const s = Math.min(m - 1, (rng() * m) | 0);                      // iid draw (no serial structure)
      price *= Math.exp(ret[s] - mean);                               // de-meaned ⇒ driftless; iid ⇒ memoryless
      sC[j] = price; sH[j] = price * Math.exp(hiOff[s]); sL[j] = price * Math.exp(loOff[s]);
    }
    const r = runRace({ bars: { h: sH, l: sL, c: sC } }, m - 1, atrPeriod, side, sUnits, tUnits, h);
    sh[kk] = r && r.n > 0 ? r.targetFirstN / r.n : NaN;
  }
  let sum = 0, ok = 0; for (let i = 0; i < NULL_K; i++) if (Number.isFinite(sh[i])) { sum += sh[i]; ok++; }
  if (ok === 0) return { share: NaN, se: NaN };
  const share = sum / ok;
  // the SE of the null POINT (the mean of the K controls) — history-dependent, NOT a constant; the verdict carries it
  // so a near-boundary call cannot flip from the RNG seed alone (a one-bar nudge to a short history moves the point by
  // ~0.02, comparable to the share CI — the no-edge bracket widens by 2·SE to absorb exactly this, DESIGN §8).
  let v = 0; for (let i = 0; i < NULL_K; i++) if (Number.isFinite(sh[i])) { const d = sh[i] - share; v += d * d; }
  const se = ok > 1 ? Math.sqrt(v / (ok - 1)) / Math.sqrt(ok) : NaN;
  return { share, se };
}

// ── (3) effective-N + the per-share CI band ──────────────────────────────────────────────────────────────

/** The level-IAT effective-N of the 0/1 target-first indicator (a share is a mean of 0/1 → the level/indicator
 *  distinction collapses, DESIGN §5.1/§13 — the same inversion-proof scalar #95/#96 display). @returns {number} ≥ 1 */
export function nulloddsEffN(catSeq: ArrayLike<number>): number {
  const n = catSeq.length;
  if (!n) return 1;
  const ind = new Float64Array(n);
  for (let i = 0; i < n; i++) ind[i] = catSeq[i] === 1 ? 1 : 0;
  const tau = integratedAutocorrTime(ind);
  return Math.max(1, tau >= 1 ? Math.floor(n / tau) : n);
}

/**
 * Per-SHARE moving-block bootstrap CI. Adjacent replays have OVERLAPPING forward windows ⇒ the outcome series is
 * strongly serially dependent (measured lag-1 ≈ 0.5–0.7, up to ~0.8 for wide barriers) — so the block must span the
 * overlap: block = max(politisWhite, 2·H).
 * Measured coverage on a strongly-dependent DGP is ~88 % at block≈n/10 and falls to ~82 % as the block grows toward the
 * n/3 ceiling (the block*3>n refusal in computeNulloddsPoint stops it there) at nominal 90 % — intrinsic to the moving-
 * block bootstrap on this overlap (no block fixes it; widening makes it WORSE). The « ≲ nEff indép. » on-screen disclosure
 * + the conservative null±2·SE verdict are the honesty mitigations (read the band as indicative). Shared floor with #95/#96.
 * Resamples the per-entry CATEGORY series (circular block) → recomputes the two displayed shares → percentile CI each.
 * Only target-first + stop-first CIs are produced: the card shows the neither POINT but no neither CI (a third interval
 * would clutter without teaching — the two racing barriers carry the verdict), so no neither accumulator is built.
 * @param {Float64Array} catSeq @param {{block:number, seed:number}} opts
 * @returns {{ ci:{ targetFirst:[number,number], stopFirst:[number,number] } } | null}
 */
export function nulloddsBandsBootstrap(catSeq: Float64Array, opts: { block: number; seed: number }): { ci: NulloddsCi } | null {
  const n = catSeq.length;
  if (n < IAT_MIN_N) return null;
  const block = Math.max(1, Math.min(n, opts.block | 0 || 1)), seed = opts.seed >>> 0;
  const rng = mulberry32(seed);
  const tgt = new Float64Array(BOOT_B), stp = new Float64Array(BOOT_B);
  for (let b = 0; b < BOOT_B; b++) {
    const idx = circularBlockResample(n, block, rng);
    let t = 0, s = 0;
    for (let j = 0; j < n; j++) { const o = catSeq[idx[j]]; if (o === 1) t++; else if (o === 0) s++; }
    tgt[b] = t / n; stp[b] = s / n;
  }
  const aLo = (1 - CI) / 2, aHi = 1 - aLo;
  const band = (arr: Float64Array): [number, number] => { const so = sortedClone(arr); return [quantile(so, aLo), quantile(so, aHi)]; };
  return { ci: { targetFirst: band(tgt), stopFirst: band(stp) } };
}

// ── (4) the point / null+band / finalize / sync / geom ───────────────────────────────────────────────────

const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

/**
 * The CHEAP synchronous half: validate the 3-level draw, classify the side + the ATR-normalised barriers, run the race
 * census, and return the leaf + status with the `_boot` inputs the Worker needs (the category series for the CI + the
 * OHLC slices for the null). `env = { asset, tf, lastBar, atrPeriod? }`. Shares ride the result; the render reads them.
 * @returns {(Object & { status:'below-floor'|'ok'|'pending'|'no-edge', _boot?:Object }) | null}  null ONLY for an invalid draw
 */
export function computeNulloddsPoint(series: NulloddsSeries | null | undefined, line: NulloddsLine | null | undefined, env: NulloddsEnv | null | undefined): NulloddsPoint | null {
  if (!series || !series.bars || !series.bars.h || !series.bars.l || !series.bars.c || typeof series.timeAt !== 'function') return null;
  if (!line || !line.p1 || !line.p2 || !Number.isFinite(line.stop)) return null;
  if (!env || !(env.lastBar >= 1)) return null;                        // lastBar must be a present number ≥ 1 → its presence proves env is too (the #96 measure-rank guard)
  const lastBar = env.lastBar;
  const atrPeriod = env.atrPeriod || DEFAULT_ATR_PERIOD;
  const entry = line.p1.price, target = line.p2.price, stop = line.stop;
  if (!(entry > 0) || !(target > 0) || !(stop > 0)) return null;       // 3 finite positive levels (mirror position render guard)
  if (entry === target || entry === stop) return null;                 // a degenerate setup (zero-width risk or reward) has no race
  const side = target > entry ? 1 : -1;
  const sideLabel: 'long' | 'short' = side > 0 ? 'long' : 'short';     // the displayed side label (typed so the literal survives into the result union)
  const h = horizonOf(line);
  // a WRONG-SIDE stop (stop on the SAME side as the target — the « upside-down » setup the Position kind flags) would
  // be silently mirrored to the opposite side and race a PHANTOM setup whose card contradicts the drawn stop line.
  // Refuse it explicitly (the card prints « stop du mauvais côté »), never a confident verdict on a setup nobody drew.
  if (side * (stop - entry) > 0) {
    return { side: sideLabel, sUnits: NaN, tUnits: NaN, horizon: h, targetFirst: 0, stopFirst: 0, neither: 0,
      ambiguous: { worst: 0, best: 0 }, n: 0, nEff: 0, resolvedN: 0, censoredN: 0, ambiguousN: 0, ci: null, nullShare: NaN,
      scope: 'sampled-period', stampEpoch: series.timeAt(lastBar), spanSec: 0, version: VERSION, geom: nulloddsGeom(line), status: 'below-floor', provisional: false, degenerate: true };
  }
  // the drawn distances are normalised by the CURRENT ATR, then replayed at each historical bar's own ATR (computed ONCE)
  const atr = wilderAtr(series.bars.h, series.bars.l, series.bars.c, atrPeriod, lastBar + 1);
  const atrNow = atr[lastBar];
  if (!(atrNow > 0)) return null;                                      // no current ATR (too little history) → nothing to normalise
  const sUnits = Math.abs(entry - stop) / atrNow, tUnits = Math.abs(target - entry) / atrNow;
  if (!(sUnits > 0) || !(tUnits > 0)) return null;

  const race = runRace(series, lastBar, atrPeriod, side, sUnits, tUnits, h, atr);
  const n = race ? race.n : 0;
  const targetFirstN = race ? race.targetFirstN : 0, stopFirstN = race ? race.stopFirstN : 0;
  const ambiguousN = race ? race.ambiguousN : 0, neitherN = race ? race.neitherN : 0;
  const catSeq = race ? race.catSeq : EMPTY_F64;
  const nEff = n > 0 ? nulloddsEffN(catSeq) : 0;
  const resolvedN = targetFirstN + stopFirstN + ambiguousN;
  const spanSec = race ? Math.max(0, series.timeAt(lastBar) - series.timeAt(race.firstBar)) : 0;
  const tf = targetFirstN / (n || 1), sf = stopFirstN / (n || 1), nf = neitherN / (n || 1), af = ambiguousN / (n || 1);
  const base = {
    side: sideLabel, sUnits, tUnits, horizon: h,
    targetFirst: n > 0 ? tf : 0, stopFirst: n > 0 ? sf : 0, neither: n > 0 ? nf : 0,
    ambiguous: { worst: n > 0 ? tf : 0, best: n > 0 ? clamp01(tf + af) : 0 },   // target-first share BOUNDS (ambiguous → stop vs → target); equal when ambiguousN = 0
    n, nEff, resolvedN, censoredN: race ? race.censoredN : 0, ambiguousN,
    ci: null, nullShare: NaN, scope: 'sampled-period', stampEpoch: series.timeAt(lastBar), spanSec,
    version: VERSION, geom: nulloddsGeom(line),
  };
  // when the drawn horizon dominates the census (more recent bars censored than raced), the SAME oversized-horizon action
  // is what starved the sample — flag it so the refusal card names the actionable cause (shrink the box), not just « too few ».
  if (n < N_MIN || nEff < NEFF_MIN) return { ...base, status: 'below-floor', provisional: false, wideHorizon: !!(race && race.censoredN > n) };   // too few / too dependent → undraw shares (the card explains)
  const seed = ((Math.round(line.p1.bar) * 73856093) ^ (Math.round(line.p2.bar) * 19349663) ^ (Math.round(stop * 100) * 83492791) ^ (side > 0 ? 0x1 : 0x2)) >>> 0;
  if (n < BAND_MIN_N) return { ...base, status: 'ok', provisional: true };   // thin: too few replays for a band — shares shown, no CI + no verdict (honest « ? »)
  const block = Math.max(politisWhiteBlockLen(catSeq), 2 * h);        // span the forward-window overlap (lag-1 ≈ 0.8) — DESIGN §5.1 coverage
  // a CIRCULAR block ≥ n is a single full rotation: every resample reproduces the point share, so the CI would COLLAPSE
  // to a fake-precise [share, share] line. This happens whenever the drawn horizon is large vs the history (2·H·3 > n,
  // i.e. fewer than ~3 independent forward windows). Refuse the band honestly — but flag the TRUE cause (the horizon, NOT
  // an independence shortfall: nEff is healthy here) so the card states it accurately instead of borrowing the thin reason.
  if (block * 3 > n) return { ...base, status: 'ok', provisional: true, wideHorizon: true };   // horizon-too-long: shares shown, no CI + no verdict
  // slices for the Worker null (closed bars only)
  const sl = (a: Float64Array): Float64Array => a.slice(0, lastBar + 1);
  return { ...base, status: 'pending', provisional: false,
    _boot: { catSeq, block, seed, h: sl(series.bars.h), l: sl(series.bars.l), c: sl(series.bars.c), side, sUnits, tUnits, horizon: h, atrPeriod } };
}

/** Compute the per-share CI + the measured null from the `_boot` inputs (the off-thread payload + the sync fallback). */
export function nulloddsBands(boot: NulloddsBoot): NulloddsBands | null {
  const band = nulloddsBandsBootstrap(boot.catSeq, { block: boot.block, seed: boot.seed });
  const series = { bars: { h: boot.h, l: boot.l, c: boot.c } };
  const nb = nullBaseRate(series, boot.h.length - 1, boot.atrPeriod, boot.side, boot.sUnits, boot.tUnits, boot.horizon, boot.seed ^ 0x5bd1e995);
  return band ? { ci: band.ci, nullShare: nb.share, nullSE: nb.se } : null;
}

/** Merge a 'pending' point + its computed band/null into a FINAL result. A pending point is ALWAYS a healthy sample
 *  (n ≥ BAND_MIN_N), so a null band degrades to PROVISIONAL (shares shown, no CI), NEVER to below-floor (the qfib
 *  finalizeQfib lesson — a false « échantillon insuffisant » on a 50+ sample). The no-edge verdict (DESIGN §8): the
 *  target-first share's CI OVERLAPS the measured null ± 2·SE ⇒ 'no-edge' (« aucun avantage mesuré », confident first-class). */
export function finalizeNullodds(point: NulloddsPoint | null, band: NulloddsBands | null): NulloddsPoint | null {
  if (!point || point.status !== 'pending') return point;
  // no CI band, OR a non-finite measured null (too little history to simulate the surrogate) ⇒ PROVISIONAL: the shares
  // show, but no CI + no verdict (a NaN null must NEVER reach the card as « cote nulle NaN % », and never a false
  // « sous la cote nulle »). Never below-floor (the qfib lesson: a 50+ pending sample isn't « insuffisant »).
  if (!band || !band.ci || !Number.isFinite(band.nullShare)) { const o = { ...point, ci: band ? band.ci : null, nullShare: NaN, status: ('ok' as const), provisional: true }; delete o._boot; return o; }
  const ci = band.ci, nul = band.nullShare, se = Number.isFinite(band.nullSE) ? band.nullSE : 0;
  // no-edge ⇔ the historical target-first CI OVERLAPS the null's own interval [nul ± 2·SE] (DESIGN §8). The 2·SE term
  // carries the MEASURED null's Monte-Carlo uncertainty — on a long history SE≈0.005 (≈ the old point-bracket) but on a
  // short one SE reaches ~0.03, where a fixed-point bracket would let the verdict flip from the RNG seed alone. Widening
  // resolves every near-boundary call to the CONSERVATIVE « no edge » (we refuse to claim an edge we cannot separate).
  const noEdge = (nul - 2 * se) <= ci.targetFirst[1] && (nul + 2 * se) >= ci.targetFirst[0];
  const out = { ...point, ci, nullShare: nul, status: noEdge ? ('no-edge' as const) : ('ok' as const), provisional: false };
  delete out._boot;
  return out;
}

/** The fully-SYNCHRONOUS result (shares + CI + null + verdict) — tests + the no-Worker fallback. Never 'pending'. */
export function computeNullodds(series: NulloddsSeries | null | undefined, line: NulloddsLine | null | undefined, env: NulloddsEnv | null | undefined): NulloddsPoint | null {
  const pt = computeNulloddsPoint(series, line, env);
  if (!pt || pt.status !== 'pending') return pt;
  // INVARIANT: computeNulloddsPoint emits status:'pending' on EXACTLY one path, which always sets _boot (the only
  // status carrying the bootstrap inputs). The typedef declares _boot? independently of status (not a discriminated
  // union), so the status!=='pending' guard above cannot narrow it structurally — assert the guaranteed presence.
  const boot = pt._boot as NulloddsBoot;
  return finalizeNullodds(pt, nulloddsBands(boot));
}

/** The geometry fingerprint render-side validation compares against (must include the STOP — a 3rd geometry input,
 *  unlike qfib's 2 anchors). The side + barriers are pure functions of the three prices + the two bars. */
export function nulloddsGeom(line: NulloddsLine): string {
  return Math.round(line.p1.bar) + ',' + line.p1.price + ',' + Math.round(line.p2.bar) + ',' + line.p2.price + ',' + line.stop;
}
