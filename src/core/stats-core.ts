// src/core/stats-core.ts — S-STATS Layer 0: the metric-agnostic statistics primitives every Wave-2 tool
// (#96 #95 #94 #97 #98 #92) shares. Two groups:
//   (A) LIFTED VERBATIM from chart/noise-floor.js (the #93 donor) — sortedClone, slidingExtremum,
//       wilderAtr, percentileRank, quantile. Behaviour is byte-identical (noise-floor.test.mjs is the gate);
//       noise-floor.js now imports them from here so there is ONE copy (no legacy duplication).
//   (B) NEW, the honesty rigor the donor flagged as a v1 debt and Wave 2 ships in full (no deferral):
//       integratedAutocorrTime (Geyer IPS) · indicatorEffN (the CORRECT per-quantile effective sample size,
//       from the indicator process — NOT the level-series IAT, which bounds a MEAN, not the QUANTILES we
//       draw) · politisWhiteBlockLen + circularBlockResample + blockBootstrapCI (the moving-block bootstrap
//       that IS the displayed uncertainty) · kaplanMeier (censored first-passage survival).
//
// DESIGN: docs/DESIGN-s-stats.md (v3). HONESTY: a confidently-wrong number teaches the wrong lesson, so the
// effective-N is the statistically correct object, the band is real (bootstrap, not a deflated point), and a
// regime break WIDENS the band rather than blanking a large dataset. PURE / DI — no clock, no window, no
// global; the caller injects everything. Determinism is load-bearing (seeded RNG) so tests + goldens are stable.

// ── (A) LIFTED PRIMITIVES (verbatim from noise-floor.js — keep byte-identical) ───────────────────────────

/** Ascending sorted Float64 copy. */
export function sortedClone(arr: ArrayLike<number>): Float64Array { const a = Float64Array.from(arr); a.sort(); return a; }

/**
 * Size-`win` sliding extremum over a[0..last] (out[k] = extremum of a[k-win+1 .. k], NaN before the window
 * fills). O(n) monotonic deque of indices. `a` MUST be NaN-free in the relevant direction (caller pre-fills
 * NaN with +Inf for a min / −Inf for a max so corrupt bars can never win the extremum).
 */
export function slidingExtremum(a: ArrayLike<number>, win: number, last: number, isMin: boolean): Float64Array {
  const n = last + 1, out = new Float64Array(n).fill(NaN), dq = new Int32Array(n);
  let head = 0, tail = 0;
  for (let k = 0; k < n; k++) {
    const v = a[k];
    if (isMin) { while (tail > head && a[dq[tail - 1]] >= v) tail--; }
    else { while (tail > head && a[dq[tail - 1]] <= v) tail--; }
    dq[tail++] = k;
    if (dq[head] <= k - win) head++;                         // evict the front once it leaves [k-win+1, k]
    if (k >= win - 1) out[k] = a[dq[head]];
  }
  return out;
}

/**
 * Wilder ATR (SMMA of true range) in f64 — self-contained (no indicators/lib coupling), the canonical
 * formula, used only to NORMALISE a metric into ATR multiples. NaN-safe seed (a corrupt seed window → all-NaN
 * ATR); a lone-NaN TR carries the prior (avoids poisoning).
 */
export function wilderAtr(H: ArrayLike<number>, L: ArrayLike<number>, C: ArrayLike<number>, period: number, n: number): Float64Array {
  const tr = new Float64Array(n);
  tr[0] = Number.isFinite(H[0]) && Number.isFinite(L[0]) ? H[0] - L[0] : NaN;
  for (let i = 1; i < n; i++) {
    const h = H[i], l = L[i], pc = C[i - 1];
    tr[i] = (Number.isFinite(h) && Number.isFinite(l) && Number.isFinite(pc))
      ? Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)) : NaN;
  }
  const atr = new Float64Array(n).fill(NaN);
  if (period < 1 || n < period) return atr;
  let sum = 0, ok = true;                                   // seed = simple mean of the first `period` TRs
  for (let i = 0; i < period; i++) { if (!Number.isFinite(tr[i])) { ok = false; break; } sum += tr[i]; }
  if (!ok) return atr;                                       // a corrupt seed window → no ATR (degrade safely)
  let prev = sum / period; atr[period - 1] = prev;
  for (let i = period; i < n; i++) {                         // Wilder smoothing: (prev·(p−1) + TR)/p
    const t = Number.isFinite(tr[i]) ? tr[i] : prev;         // a lone NaN TR carries the prior
    prev = (prev * (period - 1) + t) / period; atr[i] = prev;
  }
  return atr;
}

/**
 * Fraction of `sorted` STRICTLY less than `value`, in [0,1] (lower-bound binary search).
 * @param sorted ascending
 */
export function percentileRank(sorted: ArrayLike<number>, value: number): number {
  const n = sorted ? sorted.length : 0;
  if (!n || !Number.isFinite(value)) return 0;
  let lo = 0, hi = n;                                        // first index with sorted[idx] >= value
  while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < value) lo = m + 1; else hi = m; }
  return lo / n;
}

/**
 * Value at quantile `q` ∈ [0,1] (linear interpolation between order statistics). NaN when empty.
 * @param sorted ascending
 */
export function quantile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted ? sorted.length : 0;
  if (!n) return NaN;
  const t = Math.min(1, Math.max(0, q)) * (n - 1), lo = Math.floor(t), frac = t - lo;
  return lo + 1 < n ? sorted[lo] + frac * (sorted[lo + 1] - sorted[lo]) : sorted[lo];
}

// ── (B.0) DETERMINISTIC RNG (seeded — bootstrap reproducibility; Date/Math.random would break goldens) ───

/**
 * mulberry32: a tiny, fast, well-distributed 32-bit PRNG. Pure function of the seed → deterministic streams
 * for the bootstrap (so a band is byte-stable across runs and a unit test can assert exact endpoints).
 * @returns a () → [0,1) generator
 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ── (B.1) INTEGRATED AUTOCORRELATION TIME (Geyer initial-positive-sequence) ──────────────────────────────

export const IAT_MIN_N = 50;   // below this the IAT estimate is dominated by its own variance → skip it. Exported so the bootstrap-gated consumers (measure-rank.js's BAND_MIN_N) bind their floor to it — one source of truth, no drift.
const TAU_NAN = NaN;           // sentinel: variance-zero / not estimable → caller uses a fixed fallback

/**
 * τ = 1 + 2·Σ_{k≥1} ρ_k, estimated by Geyer's initial monotone POSITIVE sequence (the MCMC-standard honest
 * truncation: pair Γ_m = ρ_{2m}+ρ_{2m+1}, sum while positive, enforce monotone decrease). τ is the factor by
 * which the variance of the mean of an autocorrelated series inflates over the iid case; nEff = n/τ.
 *
 * GUARDS (the degenerate inputs this engine hits at the floor — all return a usable value, never NaN-poison):
 *   · variance ≤ 0 (all-equal series) → TAU_NAN (caller falls back to a fixed conservative nEff).
 *   · n < IAT_MIN_N → TAU_NAN (too few lags to monotonise; the estimate would be noise).
 *   · τ is clamped to [1, n/2] (a series cannot carry MORE than n independent obs, nor be summed past n/2 lags).
 * Operates on the ENTRY-ORDERED series (NOT sorted) — autocorrelation is an order statistic.
 * @param x entry-ordered
 * @returns τ ≥ 1, or NaN
 */
export function integratedAutocorrTime(x: ArrayLike<number>, len?: number): number {
  const avail = x ? x.length : 0;
  const n = Math.min(avail, len == null ? avail : (len | 0));   // never read past the array (a caller len>length cannot fabricate samples)
  if (!(n >= IAT_MIN_N)) return TAU_NAN;
  let mean = 0; for (let i = 0; i < n; i++) mean += x[i]; mean /= n;
  // γ0 (biased, /n — the standard for spectral/IAT estimators)
  let g0 = 0; for (let i = 0; i < n; i++) { const d = x[i] - mean; g0 += d * d; } g0 /= n;
  if (!(g0 > 1e-20 * mean * mean)) return TAU_NAN;            // (near-)constant series — a float-residual γ0 would make ρ̂≈1 and τ explode; treat as not estimable
  const maxLag = Math.floor(n / 2);
  // autocovariance γ_k for k = 1..maxLag, normalised to ρ_k = γ_k/γ0 on the fly
  let sumGamma = 0;                                           // Σ Γ_m over the initial positive monotone sequence
  let prevGamma = Infinity;                                   // for the monotone (non-increasing) constraint
  for (let m = 0; ; m++) {
    const k0 = 2 * m, k1 = 2 * m + 1;
    if (k0 > maxLag) break;
    const r0 = k0 === 0 ? 1 : autocov(x, mean, n, k0) / g0;
    const r1 = k1 > maxLag ? 0 : autocov(x, mean, n, k1) / g0;
    let gamma = r0 + r1;                                      // Γ_m = ρ_{2m} + ρ_{2m+1}
    if (gamma <= 0) break;                                    // initial POSITIVE sequence: stop at the first non-positive pair
    if (gamma > prevGamma) gamma = prevGamma;                 // initial MONOTONE sequence: never let Γ rise
    prevGamma = gamma;
    sumGamma += gamma;
  }
  // Σ Γ_m = Σ_{k≥0} ρ_k = 1 + Σ_{k≥1} ρ_k  ⇒  τ = -1 + 2·Σ Γ_m
  let tau = -1 + 2 * sumGamma;
  if (!(tau >= 1)) tau = 1;                                   // ρ all ≤ 0 (anti-persistent) ⇒ no inflation; floor at 1
  const cap = Math.max(1, maxLag);
  if (tau > cap) tau = cap;
  return tau;
}

function autocov(x: ArrayLike<number>, mean: number, n: number, k: number): number {                             // γ_k = (1/n) Σ_{i} (x_i-μ)(x_{i+k}-μ)
  let s = 0; for (let i = 0; i + k < n; i++) s += (x[i] - mean) * (x[i + k] - mean); return s / n;
}

// ── (B.2) PER-QUANTILE EFFECTIVE-N — the bootstrap VARIANCE-RATIO, not an indicator-IAT ──────────────────
// The effective sample size BEHIND a drawn quantile is nEff = n·Var_iid/Var_dep, computed inside
// quantileBootstrap (B.3): ≈ n when blocking does not inflate the resample variance (no dependence), and
// smaller wherever blocking inflates it (clustering) — correct at EVERY q, including the deep tail.
// An indicator-IAT (τ of 1{x ≤ q_p}) was REJECTED: for an extreme q that indicator is a near-iid Bernoulli
// (mean ≈ p), so its autocorrelation cannot see tail clustering and nEff would INVERT (largest at the tail —
// anti-conservative, the exact failure the doctrine forbids). The level-series IAT (integratedAutocorrTime,
// B.1) is the right effective-N only for a MEAN/FREQUENCY (e.g. #94's share), never a quantile.

// ── (B.3) MOVING-BLOCK BOOTSTRAP (the displayed uncertainty AND the variance-ratio effective-N) ──────────

const SEED0 = 0x9e3779b1;   // default bootstrap seed (deterministic bands/goldens; never Date/Math.random)

/**
 * Politis–White (2004) automatic block length for the dependent (circular) block bootstrap, with the Patton
 * flat-top correlogram cutoff. Returns an integer ℓ ≥ 1, ~n^{1/3} in scale, growing with dependence.
 * Falls back to ⌈n^{1/3}⌉ when the correlogram is uninformative. Pure f64, O(n·m̂).
 * @param x entry-ordered
 */
export function politisWhiteBlockLen(x: ArrayLike<number>, len?: number): number {
  const n = len == null ? (x ? x.length : 0) : len;
  const fallback = Math.max(1, Math.ceil(Math.cbrt(Math.max(1, n))));
  if (!(n >= IAT_MIN_N)) return fallback;
  let mean = 0; for (let i = 0; i < n; i++) mean += x[i]; mean /= n;
  let g0 = 0; for (let i = 0; i < n; i++) { const d = x[i] - mean; g0 += d * d; } g0 /= n;
  if (!(g0 > 1e-20 * mean * mean)) return fallback;          // (near-)constant series — a float-residual γ0 spuriously reads as persistent → block would explode
  const Kn = Math.max(5, Math.ceil(Math.log10(n)));            // length of the insignificant-lag run that declares the cutoff
  const thr = 1.959964 * Math.sqrt(Math.log10(n) / n);        // c·sqrt(log10 n / n), c = Φ⁻¹(0.975) ≈ 1.96 (PW footnote c)
  const maxLag = Math.min(Math.floor(n / 2), Math.ceil(Math.sqrt(n)) + Kn);
  const rho = new Float64Array(maxLag + 1); rho[0] = 1;
  for (let k = 1; k <= maxLag; k++) rho[k] = autocov(x, mean, n, k) / g0;
  // m̂ = smallest m whose NEXT FULL run of Kn lags are all insignificant (a partial tail run does NOT qualify —
  // np::b.star); if no such run exists (strong persistence) m̂ = the largest significant lag, else 1.
  let mHat = 0;
  for (let m = 1; m + Kn <= maxLag; m++) {
    let allSmall = true;
    for (let k = 1; k <= Kn; k++) { if (Math.abs(rho[m + k]) >= thr) { allSmall = false; break; } }
    if (allSmall) { mHat = m; break; }
  }
  if (mHat === 0) { for (let k = maxLag; k >= 1; k--) { if (Math.abs(rho[k]) >= thr) { mHat = k; break; } } if (mHat === 0) mHat = 1; }
  const M = Math.min(maxLag, 2 * mHat);
  // flat-top lag window w(k/M): 1 for |t|≤1/2, 2(1-|t|) for 1/2<|t|<1, else 0
  let gHat = 0, Ghat = 0;                                      // ĝ = Σ w·|k|·ρ_k ; Ĝ = (1 + 2 Σ w·ρ_k)  (the long-run var / γ0)
  for (let k = 1; k <= M; k++) { const w = flatTop(k / M); gHat += w * k * rho[k]; Ghat += w * rho[k]; }
  gHat = 2 * gHat; const G = 1 + 2 * Ghat;
  if (!(G > 0) || !(Math.abs(gHat) > 0)) return fallback;
  const Dcb = (4 / 3) * G * G;                                 // circular-block D̂ = (4/3) Ĝ²
  const bOpt = Math.cbrt((2 * gHat * gHat) / Dcb) * Math.cbrt(n);
  const b = Math.round(bOpt);
  const bMax = Math.ceil(Math.min(3 * Math.sqrt(n), n / 3));   // PW circular-block cap Bmax = ⌈min(3√n, n/3)⌉ (np::b.star) — tames the G→0 anti-persistent blowup
  return Math.max(1, Math.min(bMax, Number.isFinite(b) && b >= 1 ? b : fallback));
}

function flatTop(t: number): number { const a = Math.abs(t); return a <= 0.5 ? 1 : (a < 1 ? 2 * (1 - a) : 0); }

/**
 * Circular block bootstrap index stream: concatenate random length-`block` runs of consecutive indices (mod
 * n, so every observation is equally likely — Politis–Romano) until length n. O(n).
 * @returns length n
 */
export function circularBlockResample(n: number, block: number, rng: () => number): Int32Array {
  const b = Math.max(1, Math.min(n, Math.floor(block))), out = new Int32Array(n);
  let w = 0;
  while (w < n) {
    const s = Math.floor(rng() * n);   // rng()∈[0,1) ⇒ s∈[0,n−1] for any bar count (n < 2^31) — no guard needed
    for (let j = 0; j < b && w < n; j++) out[w++] = (s + j) % n;
  }
  return out;
}

/**
 * Per-resample bootstrap statistics for each quantile of a recomputed statistic. Drops non-finite resample
 * values (a degenerate resample) but TRACKS how many survived (`used`) so the caller never silently narrows a
 * band whose Monte-Carlo support collapsed. Internal.
 * @returns one per q
 */
function bootstrapStats(n: number, qs: number[], recompute: (idx: Int32Array) => (ArrayLike<number> | null | undefined), block: number, B: number, rng: () => number): Array<{ used: number, mean: number, varr: number, sorted: Float64Array }> {
  const cols = qs.map(() => ([] as number[]));
  for (let b = 0; b < B; b++) {
    const idx = circularBlockResample(n, block, rng);
    const vals = recompute(idx);
    for (let j = 0; j < qs.length; j++) { const v = vals ? vals[j] : NaN; if (Number.isFinite(v)) cols[j].push(v); }
  }
  return cols.map((c) => {
    const m = c.length; if (!m) return { used: 0, mean: NaN, varr: NaN, sorted: new Float64Array(0) };
    let mean = 0; for (let i = 0; i < m; i++) mean += c[i]; mean /= m;
    let varr = 0; for (let i = 0; i < m; i++) { const d = c[i] - mean; varr += d * d; }
    varr = m > 1 ? varr / (m - 1) : 0;
    return { used: m, mean, varr, sorted: sortedClone(c) };
  });
}

/**
 * Moving-block bootstrap for one or more quantiles of a statistic the caller RECOMPUTES per resample — the
 * load-bearing uncertainty object. `recompute(indices) → number[]` (one per `qs`) must re-derive the statistic
 * from the resampled BARS so dependence regenerates inside each resample (resampling already-overlapping
 * samples shatters dependence at block joins → anti-conservative). Per quantile it returns:
 *   · a percentile band [lo,hi] at `ciLevel` (from the dependent block bootstrap), and
 *   · nEff = the VARIANCE-RATIO effective sample size n·Var_iid/Var_dep — the statistically correct, all-q
 *     effective-N: ≈ n when blocking does not inflate the resample variance, and smaller wherever it does
 *     (clustering), INCLUDING the deep tail where a count or an indicator-IAT would mislead. Same machinery as
 *     the band; the band IS the uncertainty, nEff its honest scalar.
 *   · usedB = # finite resamples behind each quantile (support < 90 %·B ⇒ lo/hi/nEff = NaN, so the caller
 *     renders that rail provisional/below-floor rather than a silently-narrowed band).
 * Deterministic given `seed`. null when n is too small to bootstrap.
 *
 * `bandOnly` skips the iid-reference run entirely (nEff stays NaN): a BOUNDED-rank caller (#96) wants only the
 * band — the variance-ratio nEff would tail-invert there, so it owns a rank-independent level-IAT instead — and
 * the iid reference is ~half the cost for a number it discards. The dependent run uses mulberry32(seed) and the
 * iid run a disjoint stream (seed ^ const), so dropping the iid run leaves lo/hi BYTE-IDENTICAL.
 */
export function quantileBootstrap(o: { n: number, qs: number[], recompute: (idx: Int32Array) => number[], block?: number,
           B?: number, ciLevel?: number, seed?: number, bandOnly?: boolean }): { lo: Float64Array, hi: Float64Array, nEff: Float64Array, usedB: Int32Array, qs: number[],
             B: number, block: number } | null {
  const n = o.n | 0, qs = o.qs || [];
  if (!(n >= IAT_MIN_N) || !qs.length || typeof o.recompute !== 'function') return null;
  const B = Math.max(50, ((o.B ?? 0) | 0) || 300);
  const block = Math.max(1, Math.min(n, ((o.block ?? 0) | 0) || Math.ceil(Math.cbrt(n))));
  const ci = Math.min(0.999, Math.max(0.5, o.ciLevel || 0.9));
  const aLo = (1 - ci) / 2, aHi = 1 - aLo, seed = (o.seed === undefined ? SEED0 : (o.seed | 0));   // honor an explicit seed 0 (don't alias to SEED0)
  const dep = bootstrapStats(n, qs, o.recompute, block, B, mulberry32(seed));
  // the iid reference (block=1) shares the SAME recompute so the ratio is a clean dependence-vs-independence
  // contrast; when block===1 the dependent run IS the reference (ratio ≡ 1 ⇒ nEff ≈ n). bandOnly ⇒ skip it
  // (the disjoint seed stream means lo/hi are unchanged whether or not the reference runs).
  const iid = o.bandOnly ? null : (block === 1 ? dep : bootstrapStats(n, qs, o.recompute, 1, B, mulberry32(seed ^ 0x5bd1e995)));
  const minUsed = Math.ceil(0.9 * B);
  const lo = new Float64Array(qs.length).fill(NaN), hi = new Float64Array(qs.length).fill(NaN);
  const nEff = new Float64Array(qs.length).fill(NaN), usedB = new Int32Array(qs.length);
  for (let j = 0; j < qs.length; j++) {
    const d = dep[j]; usedB[j] = d.used;
    if (d.used < minUsed) continue;                            // support collapsed → NaN (provisional), never a narrowed band
    lo[j] = quantile(d.sorted, aLo); hi[j] = quantile(d.sorted, aHi);
    if (iid) { const vi = iid[j].varr, vd = d.varr; nEff[j] = (vd > 0 && Number.isFinite(vi)) ? Math.max(1, Math.min(n, Math.round(n * vi / vd))) : n; }   // bandOnly ⇒ nEff stays NaN (the caller owns the level-IAT)
  }
  return { lo, hi, nEff, usedB, qs: qs.slice(), B, block };
}

// ── (B.4) KAPLAN–MEIER (censored first-passage survival) ─────────────────────────────────────────────────

/**
 * KMCurve: the right-continuous survivor S(t) at the distinct integer event times t,
 * with the unconditional median (min t : S(t) ≤ 0.5) or null when right-censored within the window.
 */
export interface KMCurve { t: Float64Array, s: Float64Array, reachedN: number, censoredN: number, median: (number | null), horizon: number }

/**
 * Kaplan–Meier survivor estimate for first-passage TIMES with right-censoring at the horizon. Reached times
 * are integer bar-counts in [1,H]; `censoredN` windows never reached θ within H (censored at H). Tied integer
 * times use the product-limit grouped form S(k) = Π_{j≤k}(1 − d_j/n_j). The MEDIAN is min{ t : S(t) ≤ 0.5 };
 * it is SUPPRESSED (null) when S(H) ≥ 0.5 (the median is not strictly identified inside the observed window —
 * never print a downward-biased reached-only median). With no censoring this reduces to the empirical survivor.
 *
 * @param reached integer bar-counts (any order)
 * @param horizon H
 * @returns null when there is no sample at all
 */
export function kaplanMeier(reached: ArrayLike<number>, censoredN: number, horizon: number): KMCurve | null {
  const rN = reached ? reached.length : 0, cN = Math.max(0, censoredN | 0);
  const total = rN + cN;
  if (total <= 0) return null;
  const r = sortedClone(reached);                              // ascending event times
  const tArr = [], sArr = [];
  let atRisk = total, S = 1;
  for (let i = 0; i < rN;) {
    const k = r[i]; let d = 0;
    while (i < rN && r[i] === k) { d++; i++; }                 // group ties at time k
    if (atRisk > 0) S *= (1 - d / atRisk);
    atRisk -= d;                                               // events leave the risk set
    tArr.push(k); sArr.push(S);
  }
  const t = Float64Array.from(tArr), s = Float64Array.from(sArr);
  // median via the SAME read-off as kmQuantile (ONE code path): min{ t : S(t) ≤ 0.5 }, suppressed (null) when
  // S(H) ≥ 0.5. The product-limit accumulates an exact-0.5 step to 0.50000…01, so the read-off tolerates KM_EPS.
  const median = kmQuantile({ s, t }, 0.5);
  return { t, s, reachedN: rN, censoredN: cN, median, horizon: horizon | 0 };
}

const KM_EPS = 1e-9;   // tolerance for an exact-rational survivor step (k/N) that floats to k/N + ε through the product-limit

/**
 * Read a quantile off a KM survivor: min{ t : S(t) ≤ 1−p }, or null when the survivor does not drop below the
 * level within the observed window (S(H) ≥ 1−p ⇒ right-censored ⇒ not identified). Same suppression rule as
 * the KM median (km.median IS this with p=0.5), so the two never disagree at the boundary. The S(H)≥level check is
 * KM_EPS-tolerant — SYMMETRIC with the +KM_EPS interior crossing scan: a true exact-level final step (S(H)===level)
 * floats EITHER side of `level` through the product-limit (e.g. it lands at level−ε in ~22% of multi-factor configs),
 * so an eps-free guard would suppress-or-PRINT the same mathematical S(H)=level by float noise alone (two datasets with
 * identical true S(H) getting opposite treatment); |S(H)−level| ≤ KM_EPS is treated as ≥ level and suppressed uniformly.
 * @param km  (a full KMCurve, or just its {s,t})
 */
export function kmQuantile(km: { s: ArrayLike<number>, t: ArrayLike<number> }, p: number): number | null {
  if (!km || !km.s || !km.s.length) return null;
  const level = 1 - Math.min(1, Math.max(0, p));
  if (!(km.s[km.s.length - 1] < level - KM_EPS)) return null;   // S(H) ≥ level (KM_EPS-tolerant) ⇒ not strictly identified within the window
  for (let i = 0; i < km.s.length; i++) { if (km.s[i] <= level + KM_EPS) return km.t[i]; }
  return null;
}

// ── (B.5) RESULT CONSTRUCTORS + the null-policy ──────────────────────────────────────────────────────────

/**
 * Build a Dist1D leaf, or null when there is no usable sample (NEVER an empty array / a fabricated 100%·n=0).
 * `nEff`/`ci`/`frame` are attached by the caller (they need the entry-ordered series / the bootstrap); this
 * enforces only the count + null-policy. sorted.length IS the authoritative n.
 * @param sorted ascending
 */
export function dist1D(sorted: Float64Array | null, meta?: { nEff?: number, ci?: any, frame?: any, method?: string }): { sorted: Float64Array, n: number, nEff: number, method: string, ci?: any, frame?: any } | null {
  if (!sorted || !sorted.length) return null;
  const n = sorted.length;
  const out: { sorted: Float64Array, n: number, nEff: number, method: string, ci?: any, frame?: any } = { sorted, n, nEff: meta && meta.nEff != null ? meta.nEff : n, method: (meta && meta.method) || 'fixed' };
  if (meta && meta.ci) out.ci = meta.ci;
  if (meta && meta.frame) out.frame = meta.frame;
  return out;
}

// ── (B.5b) LEDGER FREE FUNCTIONS — column projection + category counts (#92 touchledger) ─────────────────
// A Ledger (DESIGN §3) is a table of records whose numeric fields are pre-projected into Dist1D COLUMNS and
// whose categorical fields are pre-projected into countBy COUNTS at build time. These two pure helpers do that
// projection — metric-agnostic, so any future table tool reuses them. Both walk the rows in ENTRY ORDER (the
// autocorrelation axis a column's effective-N reads), so `project` returns the order-preserving series and the
// caller sortedClone()s it for dist1D while keeping the raw series for the IAT.

/**
 * Extract the FINITE numeric values of `field` across `rows`, in entry order, dropping null / non-finite cells
 * (a censored or unmeasurable record contributes nothing — invariant 13: a null cell is « — », never a 0). The
 * returned length is the column's authoritative n (≤ rows.length); empty ⇒ dist1D(sortedClone(...)) yields null.
 * @returns entry-ordered finite values
 */
export function project(rows: Array<Record<string, any>>, field: string): Float64Array {
  if (!Array.isArray(rows) || !rows.length) return new Float64Array(0);
  const out = [];
  for (let i = 0; i < rows.length; i++) { const v = rows[i] ? rows[i][field] : undefined; if (Number.isFinite(v)) out.push(v); }
  return Float64Array.from(out);
}

/**
 * Count `rows` by the value of a CATEGORICAL `field` (string/boolean) → a plain `{[category]: count}` map. A
 * boolean is keyed by its String() ('true'/'false') so the map is JSON-stable; null/undefined cells are skipped
 * (uncategorisable, never a fabricated bucket). The category labels are DATA (exempt from the field allowlist —
 * `counts` is a DATA_MAP_FIELD), so this never smuggles a disallowed result-field name.
 */
export function countBy(rows: Array<Record<string, any>>, field: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (!Array.isArray(rows)) return out;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]; if (!r) continue;
    const v = r[field];
    if (v == null) continue;                                   // null/undefined → uncategorisable (skip, never a phantom bucket)
    const k = typeof v === 'boolean' ? String(v) : v;          // boolean → 'true'/'false' (stable string key)
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}

// ── (B.6) THE HONESTY ALLOWLIST (invariant 8: every emitted result field name ∈ this frozen Set) ─────────

export const ALLOWED_FIELDS = Object.freeze(new Set([
  // counts / distribution leaves
  'sorted', 'n', 'nEff', 'method', 'ci', 'frame', 'reachedSorted', 'reachedN', 'censoredN', 'km',
  'reversedN',   // #95 qfib: counter-moves that reached/broke the impulse origin — counted + disclosed, excluded from the depth quantiles (a descriptive count, sibling of censoredN)
  // families / dir×base
  'up', 'down', 'wick', 'close', 'endpoint', 'exUp', 'exDown', 'keys', 'leaf', 'regime',
  // #95 qfib: the magnitude-band component of the {dir,band} DistFamily key (a fixed, displayed band label)
  'band',
  // race (#94 nullodds) — three counts, never a quotient; + the setup geometry (descriptive) + the MEASURED driftless
  // « cote nulle » base rate (a teaching-estimate of the no-edge target-first share — never a forecast of THIS trade)
  'targetFirst', 'stopFirst', 'neither', 'ambiguous', 'worst', 'best',
  'side', 'sUnits', 'tUnits', 'resolvedN', 'ambiguousN', 'nullShare', 'degenerate', 'wideHorizon',
  // cone (#97 volcone) — the per-horizon RailSet (endpoint/exUp/exDown already above) + the user's reference level
  // ranked against the REACH (excursion) distribution: `reach` carries `reachFrac` (a descriptive FREQUENCY — the
  // empirical share of windows whose excursion reached the level — never a forecast) + n/nEff/ci/dir; `refLevel` is
  // the drawn reference PRICE (a geometry input, descriptive, like `entry`/`anchorPrice`).
  'reach', 'reachFrac', 'refLevel',
  // ledger (#92) — the container fields + the TouchRecord schema (rows[] elements use these fixed names)
  'rows', 'columns', 'counts',
  'barStamp', 'dir', 'outcome', 'penetrationAtr', 'reactionPct', 'recoveryPct', 'effort', 'pivotGrade',
  // ci band internals
  'lo', 'hi', 'qs', 't', 's', 'horizon', 'median',
  // frame internals
  'kind', 'entry', 'atrNow', 'anchorPrice', 'anchor', 'extent',
  // Meta
  'scope', 'stampEpoch', 'provisional', 'status', 'defn', 'version',
  // render / disclosure plumbing that rides on the stamped result (NOT predictive data): the geometry fingerprint
  // render compares vs live anchors (#95 qfib / #96 measure) + the disclosed sampled-period span in seconds (#95).
  // Allowlisted so findDisallowedField runs against the WHOLE stamped object (one source of truth — the guard need
  // not be told which fields to strip), while staying innocent tokens no « survie/probabilité/objectif » can hide behind.
  'geom', 'spanSec',
]));

// Fields whose VALUE is a map keyed by DATA (column names already covered above; counts category labels e.g.
// « reaction »/« close-break »; Race.ci keyed by share string) — under these, child keys are data, not field
// names, so the allowlist is not applied to them (it would wrongly reject a valid Ledger / Race).
const DATA_MAP_FIELDS = Object.freeze(new Set(['columns', 'counts', 'ci']));

/**
 * Assert (in tests / dev) that an emitted result object uses only allowlisted field names — the structural
 * half of the « descriptive, not predictive » honesty law (no survie/probabilité/objectif fields can creep
 * in). Recurses plain objects/arrays; ignores typed arrays + primitives. Keys under a DATA_MAP field (and
 * everything below it) are data, not field names, so they are exempt. Returns the offending path or null.
 */
export function findDisallowedField(obj: any, path: string = '$', dataKeyed: boolean = false): string | null {
  if (!obj || typeof obj !== 'object' || ArrayBuffer.isView(obj)) return null;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) { const r = findDisallowedField(obj[i], path + '[' + i + ']', dataKeyed); if (r) return r; }
    return null;
  }
  for (const k of Object.keys(obj)) {
    if (!dataKeyed && !ALLOWED_FIELDS.has(k)) return path + '.' + k;
    const r = findDisallowedField(obj[k], path + '.' + k, dataKeyed || DATA_MAP_FIELDS.has(k)); if (r) return r;
  }
  return null;
}
