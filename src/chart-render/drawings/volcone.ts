// src/chart-render/drawings/volcone.ts — #97 « Cône de volatilité » (volcone): the FOURTH consumer of S-STATS. The user
// draws a 2-anchor projection (p1 = the cone anchor: a base price at a bar; p2 = the horizon, |p2.bar−p1.bar|, AND a
// reference level p2.price). The tool scans EVERY closed historical bar forward over a sparse horizon grid and reports,
// per horizon, the EMPIRICAL QUANTILES (P10…P90) of three rails — endpoint (where price CLOSED), exUp (how far it
// REACHED up, wicks included) and exDown (how far it reached down) — fanning out from the anchor as a cone. A leaf
// engine (no cycle): pure, DOM-free, imported by makeDataHost (the commit-time seam) AND chart/stats-worker.js (the
// off-thread band). Printed by the `volcone` kind (types.js). Reference pattern: nullodds.js (#94, the cacheable:false
// own-pass shape) + qfib.js (#95) + measure-rank.js (#96). DESIGN: docs/DESIGN-s-stats.md §4 (#97 row) / §5.1 / §5.4.
//
// THE THESIS (the « anti-numerology »): an eyeballed price projection ignores how far price ACTUALLY travels over a
// horizon. The cone is the measured distribution of forward moves — so a drawn target is contextualised, never asserted.
// The rails are DESCRIPTIVE quantiles (uniform stroke weights, never an « objectif » — DESIGN §4/§8); the tool emits no
// edge/verdict (it is purely descriptive — §8). The user's reference level (p2.price) is ranked against the REACH (the
// excursion) distribution at the drawn horizon — « atteint dans X % des fenêtres de H barres » — a descriptive FREQUENCY
// (the empirical rank of the level among historical maxima), never a forecast of THIS path (the doctrine, §9).
//
// THE STATISTICS (SOTA, no debt — DESIGN §5.1/§5.4):
//   · ENDPOINT rail   r_end(i,h) = log(C[i+h] / C[i])                            — the terminal log-return after h bars
//   · EXUP rail       r_up (i,h) = log( max(H[i+1..i+h]) / C[i] )                — the up-excursion (MFE, wicks in)
//   · EXDOWN rail     r_dn (i,h) = log( min(L[i+1..i+h]) / C[i] )               — the down-excursion (MAE, wicks in)
//   Raw log-returns (scale-free; the cone is drawn at anchor·exp(quantile)). Full forward windows only (i+h ≤ last) so
//   the recent h bars are CENSORED per horizon (disclosed). Bar-indexed → gap-immune (inv 14). Closed bars only (inv 10a).
//
// THE BAND = A BAR-LEVEL MOVING-BLOCK BOOTSTRAP, **the SUP-T SIMULTANEOUS band** (DESIGN §5.1/§5.4 — the KEYSTONE):
//   §5.1 mandates resampling the BARS (not the already-overlapping outcome excursions — that is ANTI-CONSERVATIVE, the
//   v2 bug §14 caught): IID-block-resample the asset's OWN (log-return, hi-offset, lo-offset) bar tuples (block =
//   politisWhite of the return series — captures vol clustering), reconstruct a synthetic price path, and RECOMPUTE the
//   whole cone per resample so the forward-window overlap regenerates inside each resample (never double-counted). Unlike
//   #94's null we do NOT de-mean — the cone is descriptive, drift included.
//   §5.4 mandates « bands widened for SIMULTANEOUS coverage » (the user reads many rails×horizons at once → a pointwise
//   band would under-cover the family). The SOTA correction is a bootstrap **sup-t band** (studentise each displayed cell
//   by its bootstrap SD, take the MAX |dev|/SD across the whole displayed family per resample, the (1−α)-quantile of that
//   max is ONE uniform critical c*; band = θ̂ ± c*·SD_j) — far tighter than Bonferroni under the heavy cross-horizon
//   dependence, with EXACT (asymptotic) family-wise coverage. The reference-reach frequency rides the same bootstrap.
//
// HONESTY (the 14 invariants): per-cell n AND the level-IAT effective-N (≲ N indép.); a rail-horizon below the floor OR
// with an over-wide / collapsed band is NOT drawn (never a fabricated rail); the reference reach is a descriptive
// frequency with its own n/≲nEff/CI; never « objectif »/« probabilité »; closed bars only + a disclosed sampled span;
// refuse under the floor. cacheable:false (DESIGN §6: a cone × per-cell CI would dwarf the byte budget) — own-pass,
// Worker-transient, re-run every stamp.
//
// THE SPLIT (async offload, mirrors #94): computeVolconePoint is the CHEAP synchronous half (the rail quantiles show
// instantly, carrying the bootstrap inputs). volconeBands (the sup-t simultaneous bands + the reach CI) is the EXPENSIVE
// half — run off the main thread in stats-worker.js, or sync via computeVolcone (tests + the no-Worker fallback).
// finalizeVolcone merges the pending point + its bands.

import { slidingExtremum, sortedClone, quantile, politisWhiteBlockLen, mulberry32, integratedAutocorrTime, IAT_MIN_N } from '../../core/stats-core.ts';

type RailName = 'endpoint' | 'exUp' | 'exDown';   // the three rails per horizon (DESIGN §4 #97 RailSet)
interface Anchor { bar: number; price: number; }  // one drawn anchor (a price at a bar)
interface VolconeLine { p1: Anchor; p2: Anchor; } // the 2-anchor projection (p1 = the cone base, p2 = horizon + reference level)
// the bar store the scan reads (DOM-free, gap-immune via timeAt)
interface VolconeSeries {
  bars: { h: ArrayLike<number>, l: ArrayLike<number>, c: ArrayLike<number> };
  timeAt: (idx: number) => number;
}
interface VolconeEnv { asset?: string; tf?: string; lastBar: number; }  // the per-stamp environment (id tuple + the last closed bar)

// a per-rail Dist1D leaf (sorted sample + counts, optional band)
interface RailLeaf {
  sorted: Float64Array;
  n: number;
  nEff: number;
  ci?: { lo: Float64Array, hi: Float64Array, qs: number[] };
}
type RailSet = Record<RailName, RailLeaf>;  // the {endpoint,exUp,exDown} cell for one horizon
// the reference-reach descriptive frequency at the drawn horizon
interface VolconeReach {
  reachFrac: number;
  n: number;
  nEff: number;
  dir: ('up' | 'down');
  ci: (number[] | null);
}

// the transient bootstrap inputs the band rebuilds paths from
interface VolconeBoot {
  C: Float64Array;
  Hf: Float64Array;
  Lf: Float64Array;
  last: number;
  horizons: Int32Array;
  qs: number[];
  point: Float64Array;
  refLogDist: number;
  refDir: ('up' | 'down' | null);
  seed: number;
}
interface RailBand { lo: Float64Array; hi: Float64Array; }  // one rail's per-quantile [lo,hi] band edges
// the sup-t simultaneous bands (per horizon × rail) + the reach CI
interface VolconeBands {
  ci: Record<RailName, RailBand>[];
  reachCi: (number[] | null);
  cStar: number;
}

// the stamped point result (every variant of the leaf object)
interface VolconePoint {
  keys: Int32Array;
  leaf: RailSet[];
  qs: number[];
  horizon: number;
  frame: { kind: string, anchorPrice: number };
  refLevel: number;
  reach: (VolconeReach | null);
  scope: string;
  stampEpoch: number;
  spanSec: number;
  version: string;
  geom: string;
  status: ('below-floor' | 'ok' | 'pending');
  provisional: boolean;
  _boot?: VolconeBoot;
}

// ── tuning + the displayed contract ──────────────────────────────────────────────────────────────────────
export const VERSION = 'volcone-1';                  // bumped if the rails / grid / band scheme changes (displayed + cache-bust)
export const QS = [0.10, 0.25, 0.50, 0.75, 0.90];    // the displayed empirical quantiles (P10..P90), UNIFORM weight (never « objectif »)
export const RAILS = (['endpoint', 'exUp', 'exDown'] as readonly RailName[]);  // the three rails per horizon (DESIGN §4 #97 RailSet)
export const N_MIN = 30;                             // per (rail,horizon) raw-entry floor: below this → that cell is undrawn (DESIGN §4)
export const NEFF_MIN = 10;                          // below this effective-N a cell is undrawn (too few INDEPENDENT forward windows — overlap)
export const BAND_MIN_N = Math.max(50, IAT_MIN_N);   // ≥ this many entries (the shortest displayed horizon) to draw CI bands; below ⇒ rails PROVISIONAL (no band)
export const GRID_K = 6;                             // sparse-grid target size (DESIGN §4 « sparse horizon grid »; D3 density resolved here = geometric, ~6 points)
export const H_MIN = 2, H_MAX = 1000;               // the drawn horizon (box width) is clamped to this sane range (need ≥2 bars for a cone)
const BOOT_B = 200;                                  // bootstrap resamples (matches #94/#95/#96)
const BOOT_CAP = 2000;                               // cap the bar history used (point AND band, coherent) — bounds the per-resample path-reconstruct+scan cost; span disclosed (matches #96)
const CI = 0.90;                                     // SIMULTANEOUS coverage of the sup-t band family
const SD_FLOOR_REL = 1e-4;                           // a cell whose bootstrap SD is below this (× a robust scale) is excluded from the sup-t MAX (a near-degenerate cell must not blow up the studentised max)
const WIDE_REACH = 0.5;                              // the reach cell's [0,1] FREQUENCY-scale over-wide cap: suppress only a half-width spanning >½ of [0,1] (truly useless). RAILS have NO over-wide gate — a wide rail band is HONEST uncertainty (drawn provisional « ? »); the old pooled-scale gate wrongly dropped the long-horizon bands (the review's HIGH).
const EMPTY_F64 = new Float64Array(0);

/** The drawn horizon from the box width (anti-cherry-pick: the user can't tune it independent of the geometry).
 *  integer ∈ [H_MIN, H_MAX] */
export function horizonOf(line: VolconeLine): number {
  const w = Math.abs(Math.round(line.p2.bar) - Math.round(line.p1.bar));
  return Math.max(H_MIN, Math.min(H_MAX, w || H_MIN));
}

/**
 * The sparse, GEOMETRICALLY-spaced horizon grid up to H: ~GRID_K strictly-increasing integer horizons in [1, H]
 * (vol scales ~√h, so a multiplicative grid samples the cone evenly in shape). When H < GRID_K every integer 1..H
 * is used. Deterministic (no RNG). Returns an increasing Int32Array, last === H.
 */
export function volconeGrid(H: number): Int32Array {
  const h = Math.max(1, Math.round(H));
  if (h <= GRID_K) { const a = new Int32Array(h); for (let i = 0; i < h; i++) a[i] = i + 1; return a; }
  const seen = new Set<number>();
  for (let k = 0; k < GRID_K; k++) {
    const v = Math.round(Math.pow(h, k / (GRID_K - 1)));   // 1 … h, geometric
    seen.add(Math.max(1, Math.min(h, v)));
  }
  seen.add(h);                                              // always include the drawn horizon as the last point
  return Int32Array.from([...seen].sort((a, b) => a - b));
}

// ── (1) THE FORWARD-WINDOW RAIL SCAN (one horizon) ───────────────────────────────────────────────────────

/**
 * Scan every full forward window of width `h` over closed bars [0, last] and return the three rail outcome series
 * in ENTRY order (the autocorrelation axis). Excursions use a sliding window-extremum over (i, i+h] (the wick
 * max/min, intrabar reach). Bar-indexed (gap-immune). `Hf`/`Lf` MUST be NaN-prefilled for the extremum direction
 * (−Inf for the max, +Inf for the min — slidingExtremum's contract); `C` keeps its raw values (a NaN entry/exit
 * bar is skipped).
 */
export function scanRails(C: ArrayLike<number>, Hf: ArrayLike<number>, Lf: ArrayLike<number>, last: number, h: number): { endpoint: Float64Array, exUp: Float64Array, exDown: Float64Array, n: number, firstBar: number } {
  const sHi = slidingExtremum(Hf, h, last, false);          // sHi[k] = max(Hf[k-h+1 .. k]) ⇒ sHi[i+h] = max(H[i+1 .. i+h])
  const sLo = slidingExtremum(Lf, h, last, true);
  const ep = [], up = [], dn = [];
  let firstBar = -1;
  const lastEntry = last - h;                               // a full forward window needs i + h ≤ last
  for (let i = 0; i <= lastEntry; i++) {
    const c0 = C[i];
    if (!(c0 > 0)) continue;                                // need a positive entry close (log safe)
    const cN = C[i + h];
    const mh = sHi[i + h], ml = sLo[i + h];
    if (!(cN > 0) || !Number.isFinite(mh) || !Number.isFinite(ml) || !(mh > 0) || !(ml > 0)) continue;   // a corrupt window is transparent (no fabricated rail)
    if (firstBar < 0) firstBar = i;
    ep.push(Math.log(cN / c0)); up.push(Math.log(mh / c0)); dn.push(Math.log(ml / c0));
  }
  return { endpoint: Float64Array.from(ep), exUp: Float64Array.from(up), exDown: Float64Array.from(dn), n: ep.length, firstBar };
}

/** NaN-prefill OHLC for the extremum scans (−Inf so a corrupt bar never wins a max; +Inf for a min). Returns the
 *  recent BOOT_CAP-bar slice [first, last] coherently for the point AND the band (cost bound; span disclosed). */
function prepBars(series: VolconeSeries, lastBar: number): { C: Float64Array, Hf: Float64Array, Lf: Float64Array, last: number, first: number } {
  const Hs = series.bars.h, Ls = series.bars.l, Cs = series.bars.c;
  const first = Math.max(0, lastBar - BOOT_CAP + 1);
  const m = lastBar - first + 1;
  const C = new Float64Array(m), Hf = new Float64Array(m), Lf = new Float64Array(m);
  for (let k = 0; k < m; k++) {
    const j = first + k, h = Hs[j], l = Ls[j], c = Cs[j];
    C[k] = Number.isFinite(c) ? c : NaN;
    Hf[k] = Number.isFinite(h) ? h : -Infinity;
    Lf[k] = Number.isFinite(l) ? l : Infinity;
  }
  return { C, Hf, Lf, last: m - 1, first };
}

// ── (2) effective-N (per cell) ───────────────────────────────────────────────────────────────────────────

/** The rank-INDEPENDENT effective sample size of a rail's entry-ordered outcome series at horizon `h`: floor(n/τ),
 *  τ = the integrated autocorrelation time. Adjacent forward windows overlap by h−1 bars ⇒ τ grows with h ⇒ nEff ≈
 *  n/h — the honest deflation (a long horizon over a short history holds few INDEPENDENT windows). The displayed
 *  « ≲ N indép. » (the same inversion-proof scalar #94/#95/#96 show — a quantile/value series, not a ceiling-bounded
 *  rank). When τ is NOT estimable (n < IAT_MIN_N or near-constant) the OVERLAP still holds, so we fall back to the
 *  CONSERVATIVE non-overlapping-block count max(1, floor(n/h)) — NEVER the full n (which would overstate independence
 *  by ~h× exactly in the thin-sample regime, and break the nEff-monotone-in-h contract the prefix render relies on:
 *  a longest horizon with n<50 would escape deflation and get drawn across a suppressed interior — the review's
 *  fabricated-rail bug). Returns ≥ 1. */
export function volconeEffN(seq: Float64Array, h: number): number {
  const n = seq.length;
  if (!n) return 1;
  const hh = Math.max(1, h | 0);
  // forward windows of width h overlap by h−1 bars, so AT MOST floor(n/h) of them are independent. CAP every nEff by
  // this overlap ceiling: the level/indicator IAT can UNDER-estimate τ for a large-h / small-n cell (integratedAutocorr
  // caps its lag sum at n/2, and a sparse 0/1 reach indicator « looks independent » — the pass-2 inversion), which would
  // OVER-state independence ~h×. For healthy cells floor(n/h) is large and the IAT binds tighter (no change to the MC);
  // only the overlap-dominated tail is capped — uniform across rails AND the reach, the honest independent-window count.
  const overlapCap = Math.max(1, Math.floor(n / hh));
  const tau = integratedAutocorrTime(seq);
  const iatN = tau >= 1 ? Math.floor(n / tau) : overlapCap;   // τ unestimable ⇒ the overlap cap directly
  return Math.max(1, Math.min(iatN, overlapCap));
}

// ── (3) THE SUP-T SIMULTANEOUS BAND (the bar-level moving-block bootstrap) ────────────────────────────────

/** Place buf[k] = the k-th order statistic of buf[lo..hi], in place (iterative quickselect, median-of-3 pivot +
 *  Lomuto partition). After the call buf[lo..k-1] ≤ buf[k] ≤ buf[k+1..hi]. O(n) average. */
function quickselectKth(a: Float64Array, lo: number, hi: number, k: number): void {
  while (lo < hi) {
    const mid = (lo + hi) >> 1;                                        // median-of-3 → a robust pivot (avoids the sorted-input O(n²))
    if (a[mid] < a[lo]) { const t = a[lo]; a[lo] = a[mid]; a[mid] = t; }
    if (a[hi] < a[lo]) { const t = a[lo]; a[lo] = a[hi]; a[hi] = t; }
    if (a[hi] < a[mid]) { const t = a[mid]; a[mid] = a[hi]; a[hi] = t; }
    const pivot = a[mid]; { const t = a[mid]; a[mid] = a[hi]; a[hi] = t; }   // park the pivot at hi
    let store = lo;
    for (let i = lo; i < hi; i++) { if (a[i] < pivot) { const t = a[i]; a[i] = a[store]; a[store] = t; store++; } }
    { const t = a[store]; a[store] = a[hi]; a[hi] = t; }                // restore the pivot to its rank
    if (k === store) return;
    if (k < store) hi = store - 1; else lo = store + 1;
  }
}

/**
 * The QS quantiles of buf[0..len) by MULTI-quickselect (DESIGN §5.2: O(len) per quantile, not the O(len log len)
 * full sort that dominated the band — the bootstrap runs this 3·K·B times). Linear-interpolation convention
 * IDENTICAL to quantile() on a sorted array (verified by fuzz vs quantile(sortedClone) in volcone.test.mjs). Selects
 * the needed order stats in ASCENDING order over a shrinking [loRange, len) range so each placed stat is the global
 * order statistic and earlier-placed stats are never disturbed. Mutates buf (it is reused scratch).
 */
export function quantilesInPlace(buf: Float64Array, len: number, qs: ArrayLike<number>, out: Float64Array, off: number): Float64Array {
  if (len <= 0) { for (let i = 0; i < qs.length; i++) out[off + i] = NaN; return out; }
  if (len === 1) { for (let i = 0; i < qs.length; i++) out[off + i] = buf[0]; return out; }
  // the distinct order-stat indices the interpolation needs (lo and lo+1 per quantile), ascending
  const need = [];
  for (let i = 0; i < qs.length; i++) { const t = Math.min(1, Math.max(0, qs[i])) * (len - 1), lo = Math.floor(t); need.push(lo); if (lo + 1 < len) need.push(lo + 1); }
  need.sort((a, b) => a - b);
  let loRange = 0, prev = -1;
  for (let i = 0; i < need.length; i++) { const idx = need[i]; if (idx === prev) continue; prev = idx; quickselectKth(buf, loRange, len - 1, idx); loRange = idx + 1; }   // +1: keep the just-placed stat untouched by later selects
  for (let i = 0; i < qs.length; i++) { const t = Math.min(1, Math.max(0, qs[i])) * (len - 1), lo = Math.floor(t), frac = t - lo; out[off + i] = lo + 1 < len ? buf[lo] + frac * (buf[lo + 1] - buf[lo]) : buf[lo]; }
  return out;
}

/** Forward-window extremum out[k] = extremum of a[k-win+1 .. k] (NaN before the window fills) — the slidingExtremum
 *  logic writing into CALLER-OWNED scratch (out, dq) so the bootstrap hot path reuses buffers across B·K calls instead
 *  of allocating ~2400 fresh typed arrays per band (DESIGN §5.2 perf). `a` MUST be NaN-prefilled (±Inf) per direction. */
function fwdExtremaInto(a: ArrayLike<number>, win: number, last: number, isMin: boolean, out: Float64Array, dq: Int32Array): void {
  const n = last + 1; let head = 0, tail = 0;
  for (let k = 0; k < n; k++) {
    const v = a[k];
    if (isMin) { while (tail > head && a[dq[tail - 1]] >= v) tail--; }
    else { while (tail > head && a[dq[tail - 1]] <= v) tail--; }
    dq[tail++] = k;
    if (dq[head] <= k - win) head++;
    out[k] = k >= win - 1 ? a[dq[head]] : NaN;
  }
}

// the reusable scratch buffers coneCells reads/writes (allocated ONCE per band, reused across B resamples)
interface ConeScratch {
  lC: Float64Array;
  lH: Float64Array;
  lL: Float64Array;
  sHi: Float64Array;
  sLo: Float64Array;
  dq: Int32Array;
  ep: Float64Array;
  up: Float64Array;
  dn: Float64Array;
}

/** Reusable scratch for coneCells (allocated ONCE per band, reused across B resamples). All length m = last+1. */
function makeConeScratch(m: number): ConeScratch {
  return { lC: new Float64Array(m), lH: new Float64Array(m), lL: new Float64Array(m), sHi: new Float64Array(m), sLo: new Float64Array(m), dq: new Int32Array(m), ep: new Float64Array(m), up: new Float64Array(m), dn: new Float64Array(m) };
}

/**
 * Recompute the full cone (every horizon × rail, the QS quantiles) AND the reference reach frequency from ONE bar
 * series, as a FLAT cell vector — the per-resample statistic the sup-t bootstrap maxes over. Cell order is frozen:
 * [ for each horizon: endpoint[QS], exUp[QS], exDown[QS] ] then the reach frequency as the final cell. Fills `cells`
 * (caller-owned, length K·3·nq+1) in place. Uses `scratch` (caller-owned) — no per-call allocation; the rail buffers
 * are filled then SORTED IN PLACE (byte-identical to sortedClone+quantile; the reach count is order-independent).
 * Returns `cells` (NaN where a window has no usable sample).
 */
function coneCells(C: Float64Array, Hf: Float64Array, Lf: Float64Array, last: number, horizons: Int32Array, qs: ArrayLike<number>, refLogDist: number, refDir: ('up' | 'down' | null), scratch: ConeScratch, cells: Float64Array): Float64Array {
  const nq = qs.length, K = horizons.length;
  const { lC, lH, lL, sHi, sLo, dq, ep, up, dn } = scratch;
  // log ONCE per resample (coneCells only ever sees a SYNTHETIC finite-positive path), then take the forward extrema
  // on LOG-prices: max(log H) = log(max H) (log monotone), so the per-entry rail values are SUBTRACTIONS, not 3 logs
  // each per horizon (~6× fewer Math.log + the endpoint becomes an exact sum-of-returns). Byte-stable + more accurate.
  for (let j = 0; j <= last; j++) { lC[j] = Math.log(C[j]); lH[j] = Math.log(Hf[j]); lL[j] = Math.log(Lf[j]); }
  let c = 0, reachHit = 0, reachTot = 0;
  for (let k = 0; k < K; k++) {
    const h = horizons[k];
    fwdExtremaInto(lH, h, last, false, sHi, dq);                       // sHi[i+h] = log max(H[i+1 .. i+h])
    fwdExtremaInto(lL, h, last, true, sLo, dq);
    let cnt = 0;
    const lastEntry = last - h;
    for (let i = 0; i <= lastEntry; i++) {
      const l0 = lC[i]; if (!Number.isFinite(l0)) continue;
      const lN = lC[i + h], mh = sHi[i + h], ml = sLo[i + h];
      if (!Number.isFinite(lN) || !Number.isFinite(mh) || !Number.isFinite(ml)) continue;
      ep[cnt] = lN - l0; up[cnt] = mh - l0; dn[cnt] = ml - l0; cnt++;
    }
    // the reach COUNT must read the rail BEFORE quickselect reorders it (count is order-independent, but quickselect
    // only partially orders, so just do it first on the unordered buffer).
    if (h === horizons[K - 1] && Number.isFinite(refLogDist)) {        // reach frequency at the DRAWN (max) horizon
      const exc = refDir === 'up' ? up : dn;
      for (let j = 0; j < cnt; j++) { reachTot++; if (refDir === 'up' ? exc[j] >= refLogDist : exc[j] <= refLogDist) reachHit++; }
    }
    const rails = [ep, up, dn];
    for (let ri = 0; ri < 3; ri++) { if (cnt) quantilesInPlace(rails[ri], cnt, qs, cells, c); else for (let qi = 0; qi < nq; qi++) cells[c + qi] = NaN; c += nq; }
  }
  cells[c] = reachTot > 0 ? reachHit / reachTot : NaN;                 // the reference-reach cell (last)
  return cells;
}


/**
 * The bar-level moving-block bootstrap → the SUP-T SIMULTANEOUS confidence band over the WHOLE displayed family
 * (every horizon × rail × quantile cell + the reach frequency). DESIGN §5.1 (resample bars, recompute windows) +
 * §5.4 (simultaneous coverage). Pure / DOM-free / no clock — runs in the Worker or the sync fallback.
 *   1. build the per-bar tuples (log close-return, log hi/lo offset) over finite-positive OHLC;
 *   2. block = politisWhite of the return series (captures vol clustering — the bar-level dependence; the
 *      window-overlap dependence is REGENERATED by recomputing the windows on the synthetic path);
 *   3. B resamples: circular-block index stream → reconstruct synthetic C/H/L (NO de-mean: descriptive, drift in) →
 *      recompute every cell (coneCells);
 *   4. per cell: bootstrap mean m_j + SD s_j over finite resamples; the studentised max per resample
 *      T_b = max_j |θ*_{b,j} − m_j| / s_j (cells with collapsed support / near-zero SD excluded from the MAX);
 *   5. c* = the (1−α)-quantile of {T_b}; band_j = θ̂_j ± c*·s_j (θ̂ = the real-bar estimate, passed in `point`),
 *      suppressed (NaN) only where support collapsed (used < minUsed) — a wide rail band is HONEST, drawn provisional.
 * Returns VolconeBands | null — ci[k] = {endpoint,exUp,exDown}, each {lo,hi}.
 */
export function volconeBands(boot: VolconeBoot): VolconeBands | null {
  const { Hf, Lf, last, horizons, qs, point } = boot;
  const Cb = boot.C, K = horizons.length, nq = qs.length, NCELL = K * 3 * nq + 1;
  // (1) per-bar tuples over finite-positive OHLC
  const ret = [], hiOff = [], loOff = [];
  for (let i = 1; i <= last; i++) {
    const c0 = Cb[i - 1], c1 = Cb[i], hi = Hf[i], lo = Lf[i];
    if (!(c0 > 0) || !(c1 > 0) || !Number.isFinite(hi) || !Number.isFinite(lo) || !(hi > 0) || !(lo > 0)) continue;
    ret.push(Math.log(c1 / c0)); hiOff.push(Math.log(hi / c1)); loOff.push(Math.log(lo / c1));
  }
  const m = ret.length;
  if (m < IAT_MIN_N) return null;                                      // too little history to bootstrap at all (politisWhite needs ≥ IAT_MIN_N). A drawn horizon that outruns the history does NOT bail here — its long-horizon cells come back empty (NaN) and are suppressed per-cell, while the SHORT horizons still get bands.
  const retArr = Float64Array.from(ret);
  // The block must span the dependence that drives the QUANTILE'S sampling variance. The window-overlap dependence
  // is regenerated by recomputing the windows on each synthetic path (block-independent); what the block must
  // preserve is the BAR-level dependence — and for asset returns that is VOLATILITY CLUSTERING, which lives in the
  // |return| (or return²) autocorrelation, NOT the signed-return autocorrelation (returns are ~serially uncorrelated;
  // only their magnitude is persistent). Driving the block off the signed series alone picks block≈1 on a GARCH DGP
  // and the bootstrap shreds the clustering ⇒ bands too narrow ⇒ coverage collapses (measured 61% → the §10 failure).
  // So the block = max(PW(return), PW(|return|)): the vol-proxy term lifts it to span the clustering.
  const absArr = Float64Array.from(ret, (x) => Math.abs(x));
  const block = Math.max(1, Math.min(m, Math.max(politisWhiteBlockLen(retArr), politisWhiteBlockLen(absArr))));   // a multiplier on this was swept (1/1.5/2/3) and is COUNTERPRODUCTIVE: a longer block leaves fewer distinct circular blocks ⇒ noisier/narrower bands ⇒ LOWER GARCH coverage (65% at ×3). PW (×1) is best.
  // MEASURED simultaneous coverage of the WHOLE displayed family (endpoint+exUp+exDown × all horizons, ALL cells
  // drawn — no suppression artifact) vs the UNCONDITIONAL truth (Monte-Carlo R=200, n = the 2000-bar cap, the
  // θ̂-centred pivot below; c* ≈ 2.8 > the 1.645 pointwise, < the ~3.26 Bonferroni for 90 cells — tighter, as sup-t is meant to be):
  //   · iid returns           ~93 % family (truth-path/seed dependent ~91-93 %; per-CELL ≥99 %);
  //   · GARCH(0.95) clustered ~82 % family (per-cell ≥97 %) — the realistic-asset persistence;
  //   · GARCH(0.98) clustered ~73 % family (truth-path dependent ~60-74 %) — near-IGARCH, the documented hard case.
  // CRUCIAL: PER-CELL coverage stays at/above the pointwise nominal (≥93 %; worst-cell ~93.5 % in a deep-tail
  // short-horizon excursion cell at 0.98 — NOT anti-conservative vs the 90 % nominal); the full-FAMILY shortfall is the
  // cost of the SIMULTANEOUS (all ~90 cells at once) guarantee under heavy persistence, NOT a per-band defect.
  // (0.98 is extreme; real assets ~0.95 → ~82 % family / ≥97 % per cell.) The θ̂-centred pivot (canonical MOP) sits
  // ~3 pts above the bootstrap-mean centring it replaced (the pass-4 fix), self-consistent with band = θ̂ ± c*·sd.
  // The residual heavy-clustering shortfall is FUNDAMENTAL to any IN-SAMPLE bootstrap, not a block-length bug (the
  // vol-proxy block above lifted it 61 %→74 %; a LONGER block makes it WORSE — 65 % at ×3 — fewer distinct blocks):
  // a finite window cannot represent vol regimes ABSENT from it, so coverage of the UNCONDITIONAL law degrades exactly
  // when the sample is unrepresentative. The tool describes « la période échantillonnée », NOT the unconditional law,
  // and discloses the residual honestly on-card — « ≲ nEff indép. », « cône indicatif · vs la période échantillonnée »
  // (the actual rendered posture — types.js volconeCardLines, same disclosed posture as #94). Pinned by the §10 GARCH coverage test.
  const rng = mulberry32((boot.seed >>> 0) || 1);
  // accumulate the FULL per-resample cell vector (a B×NCELL matrix, NaN where a cell had no usable window) — the
  // sup-t max is taken across cells WITHIN a resample, so the columns must stay row-aligned (compacting per cell
  // would misalign resample indices across cells — the studentised max would pair unrelated draws).
  const samp = new Array(BOOT_B);
  const sC = new Float64Array(m), sH = new Float64Array(m), sL = new Float64Array(m), idxBuf = new Int32Array(m);
  const scratch = makeConeScratch(m);                                  // scratch + idxBuf reused across all B resamples (the only per-resample alloc is the NCELL cell-vector, needed for the B×NCELL matrix — DESIGN §5.2)
  const blk = Math.max(1, Math.min(m, Math.floor(block)));
  for (let b = 0; b < BOOT_B; b++) {
    let w = 0; while (w < m) { const s = Math.floor(rng() * m); for (let j = 0; j < blk && w < m; j++) idxBuf[w++] = (s + j) % m; }   // circular-block resample into the reused idxBuf (== circularBlockResample, same rng order ⇒ byte-identical)
    let price = 1;
    for (let j = 0; j < m; j++) { const s = idxBuf[j]; price *= Math.exp(ret[s]); sC[j] = price; sH[j] = price * Math.exp(hiOff[s]); sL[j] = price * Math.exp(loOff[s]); }
    samp[b] = coneCells(sC, sH, sL, m - 1, horizons, qs, boot.refLogDist, boot.refDir, scratch, new Float64Array(NCELL));
  }
  const minUsed = Math.ceil(0.9 * BOOT_B);
  const sd = new Float64Array(NCELL).fill(NaN);
  const used = new Int32Array(NCELL);
  // a cell is in the SIMULTANEOUS family iff it is DISPLAYED: point[cI] is finite (drawn rail-horizon / the reach).
  // A below-floor cell (NaN point) is NOT shown, so it must not enter the sup-t MAX (it would inflate c* and widen
  // every drawn band for a cell nobody sees) nor the robust scale. The band assignment already gates on the point.
  const shown = (cI: number) => Number.isFinite(point[cI]);
  let scaleAcc = 0, scaleN = 0;                                        // a robust scale = the mean bootstrap SD across DISPLAYED live cells (for the SD floor + over-wide test)
  for (let cI = 0; cI < NCELL; cI++) {
    let mu = 0, u = 0;
    for (let b = 0; b < BOOT_B; b++) { const v = samp[b][cI]; if (Number.isFinite(v)) { mu += v; u++; } }
    used[cI] = u; if (u < minUsed) continue;
    mu /= u;   // bootstrap mean — used only for the SD; the sup-t pivot below centres on θ̂ (point), not the mean
    let vv = 0; for (let b = 0; b < BOOT_B; b++) { const v = samp[b][cI]; if (Number.isFinite(v)) { const d = v - mu; vv += d * d; } }
    sd[cI] = u > 1 ? Math.sqrt(vv / (u - 1)) : 0;
    if (sd[cI] > 0 && shown(cI) && cI !== NCELL - 1) { scaleAcc += sd[cI]; scaleN++; }   // RAIL cells only — the reach cell's [0,1]-scale SD (~27× a rail's) would pollute the rail sdFloor (the review's HIGH)
  }
  const scale = scaleN > 0 ? scaleAcc / scaleN : 1;
  const sdFloor = SD_FLOOR_REL * scale;   // floors only the studentised-MAX exclusion of near-degenerate cells (NOT an over-wide gate — see below)
  // (4) the studentised-max per resample, over the DISPLAYED live cells (excluding non-shown / collapsed-support /
  // near-zero-SD cells — a degenerate or invisible cell must not blow up the max and inflate c*).
  const Ts = [];
  for (let b = 0; b < BOOT_B; b++) {
    let mx = 0, any = false;
    for (let cI = 0; cI < NCELL; cI++) {
      if (!shown(cI) || used[cI] < minUsed || !(sd[cI] > sdFloor)) continue;
      const v = samp[b][cI]; if (!Number.isFinite(v)) continue;       // this resample dropped this cell (no usable window) → skip (conservative)
      const t = Math.abs(v - point[cI]) / sd[cI]; if (t > mx) mx = t; any = true;   // pivot centred on θ̂ (the real-bar estimate the band is built around) — the canonical MOP sup-t, self-consistent with band = θ̂ ± c*·sd (centring on the bootstrap mean ran ~3 pts under-coverage)
    }
    if (any) Ts.push(mx);
  }
  if (!Ts.length) return null;
  const cStar = quantile(sortedClone(Ts), CI);
  // (5) assemble the simultaneous band per cell, θ̂ ± c*·s_j (θ̂ from the real bars). A RAIL band is drawn for every
  // non-collapsed cell — a WIDE band is HONEST (it conveys real long-horizon uncertainty) and must NOT be suppressed:
  // the earlier WIDE_REL gate pooled SD across horizons (rail SD ~√h) so it dropped the legitimately-larger LONG-horizon
  // bands — including the user's DRAWN horizon, the cone's whole point — in 100 % of healthy draws (the review's HIGH;
  // the long-horizon bands are valid, ≥95.9 % per-cell GARCH coverage). Suppression is now ONLY: collapsed support
  // (used < minUsed ⇒ NaN ⇒ the render marks that rail provisional « ? »). The REACH keeps a [0,1] cap: a half-width
  // spanning >½ of [0,1] is genuinely useless (and the reach is clamped to [0,1]).
  const lo = new Float64Array(NCELL).fill(NaN), hi = new Float64Array(NCELL).fill(NaN);
  for (let cI = 0; cI < NCELL; cI++) {
    if (used[cI] < minUsed || !Number.isFinite(sd[cI]) || !Number.isFinite(point[cI])) continue;
    const hw = cStar * sd[cI];
    if (cI === NCELL - 1 && hw > WIDE_REACH) continue;                 // the reach's [0,1] over-wide cap only
    lo[cI] = point[cI] - hw; hi[cI] = point[cI] + hw;
  }
  // unflatten: per horizon a RailSet {endpoint:[lo,hi], exUp:[lo,hi], exDown:[lo,hi]} of QS-length arrays
  const ci: Record<RailName, RailBand>[] = [];
  let c = 0;
  for (let k = 0; k < K; k++) {
    const cell = ({} as Record<RailName, { lo: Float64Array, hi: Float64Array }>);
    for (let ri = 0; ri < 3; ri++) {
      const cl = new Float64Array(nq), ch = new Float64Array(nq);
      for (let qi = 0; qi < nq; qi++) { cl[qi] = lo[c]; ch[qi] = hi[c]; c++; }
      cell[RAILS[ri]] = { lo: cl, hi: ch };
    }
    ci.push(cell);
  }
  const reachCi = (used[NCELL - 1] >= minUsed && Number.isFinite(lo[NCELL - 1])) ? [Math.max(0, lo[NCELL - 1]), Math.min(1, hi[NCELL - 1])] : null;
  return { ci, reachCi, cStar };
}

// ── (4) the point / finalize / sync / geom ───────────────────────────────────────────────────────────────

/**
 * The CHEAP synchronous half: validate the draw, build the grid, scan every horizon's rails over the (capped) closed
 * history, and return the leaf (DistFamily<horizon, RailSet>: `keys` = the grid, `leaf` = per-horizon RailSet of
 * Dist1D rails) + status, with the `_boot` inputs the Worker needs. `env = { asset, tf, lastBar }`. The displayed
 * quantiles are read at render via quantile(rail.sorted, q). Returns null ONLY for an invalid draw.
 */
export function computeVolconePoint(series: VolconeSeries, line: VolconeLine, env: VolconeEnv): VolconePoint | null {
  if (!series || !series.bars || !series.bars.h || !series.bars.l || !series.bars.c || typeof series.timeAt !== 'function') return null;
  if (!line || !line.p1 || !line.p2) return null;
  let lastBar = env && env.lastBar;
  if (!(lastBar >= 1)) return null;
  lastBar = Math.min((series.bars.c.length | 0) - 1, lastBar | 0);     // defensive: never read past the series end (an over-large lastBar would poison stampEpoch/timeAt) — prepBars already caps `first` at 0
  if (lastBar < 1) return null;
  const b1 = Math.round(line.p1.bar), b2 = Math.round(line.p2.bar);
  const anchorPrice = line.p1.price, refPrice = line.p2.price;
  if (!(anchorPrice > 0)) return null;                                 // the cone base must be a positive price (log/anchor safe)
  if (!(Math.abs(b2 - b1) >= 1)) return null;                          // a zero-width (same-bar) draw is not a horizon
  const H = horizonOf(line);
  const horizons = volconeGrid(H);
  const { C, Hf, Lf, last, first } = prepBars(series, lastBar);
  const refLogDist = (refPrice > 0 && refPrice !== anchorPrice) ? Math.log(refPrice / anchorPrice) : NaN;
  const refDir = Number.isFinite(refLogDist) ? (refLogDist >= 0 ? 'up' : 'down') : null;

  const K = horizons.length, qs = QS;
  // per-horizon rails (sync) — sorted sample + n + level-IAT nEff, each a Dist1D leaf
  const leaf: RailSet[] = [];
  let drawable = 0, firstBar = -1, maxN = 0;
  // nEff MUST be non-increasing in the horizon (longer h ⇒ fewer, more-overlapping windows). Clamp each rail's nEff
  // to its own shorter-horizon value so the `drawn` gate yields a true PREFIX (the cone runs out, never a fabricated
  // rail across a suppressed interior — the review's fabricated-bridge bug). Per rail (each has its own outcome series).
  const prevNEff = { endpoint: Infinity, exUp: Infinity, exDown: Infinity };
  let lastR: ReturnType<typeof scanRails> | null = null;
  for (let k = 0; k < K; k++) {
    const h = horizons[k], r = scanRails(C, Hf, Lf, last, h);
    if (firstBar < 0 && r.firstBar >= 0) firstBar = r.firstBar;
    if (k === K - 1) lastR = r;                                        // the max-horizon scan (volconeGrid puts H last) — reused for the reach (no second scan)
    const cell = ({} as RailSet);
    for (const railName of RAILS) {
      const seq = r[railName];
      const n = seq.length;
      let nEff = n > 0 ? volconeEffN(seq, h) : 0;
      if (nEff > prevNEff[railName]) nEff = prevNEff[railName];        // enforce monotone-decreasing in h
      prevNEff[railName] = nEff;
      const drawn = n >= N_MIN && nEff >= NEFF_MIN;
      if (drawn) { drawable++; if (n > maxN) maxN = n; }
      cell[railName] = { sorted: drawn ? sortedClone(seq) : EMPTY_F64, n, nEff };   // a below-floor rail carries its counts but no levels (undrawn)
    }
    leaf.push(cell);
  }
  const spanSec = firstBar >= 0 ? Math.max(0, series.timeAt(lastBar) - series.timeAt(first + firstBar)) : 0;
  // the reference reach (a descriptive frequency at H) — built from the SAME max-horizon scan as the rails (no re-scan).
  // Its nEff is the level-IAT BUT CAPPED by the overlap ceiling max(1, floor(n/H)): the reach is a SPARSE 0/1 indicator
  // and its IAT INVERTS on a rare event (a 99 %-zero series « looks independent », τ̂→~1 ⇒ nEff→~n, overstating
  // independence ~H×) — the exact tail-inversion §5.1 forbids. The windows overlap by H−1 exactly like the excursion
  // rails, so floor(n/H) is the honest independent-window count; min() takes the more conservative of the two. Floor-gated
  // downstream (the card refuses a crisp frequency below NEFF_MIN — so a far reference level whose rail is suppressed
  // can no longer ship a confident « atteint dans 1 % »).
  let reach: VolconeReach | null = null;
  if (refDir && lastR) {
    const exc = refDir === 'up' ? lastR.exUp : lastR.exDown, n = exc.length;
    if (n > 0) {
      const ind = new Float64Array(n); let hit = 0;
      for (let j = 0; j < n; j++) { const v = refDir === 'up' ? exc[j] >= refLogDist : exc[j] <= refLogDist; ind[j] = v ? 1 : 0; if (v) hit++; }
      reach = { reachFrac: hit / n, n, nEff: volconeEffN(ind, H), dir: refDir, ci: null };   // volconeEffN caps by floor(n/H) — the sparse-indicator IAT inversion is handled there
    }
  }
  const frame = { kind: 'logret', anchorPrice };
  const base = {
    keys: Int32Array.from(horizons), leaf, qs: qs.slice(), horizon: H, frame,
    refLevel: Number.isFinite(refLogDist) ? refPrice : NaN, reach,
    scope: 'sampled-period', stampEpoch: series.timeAt(lastBar), spanSec, version: VERSION, geom: volconeGeom(line),
  };
  if (drawable === 0) return { ...base, status: 'below-floor', provisional: false };   // not one rail-horizon clears the floor → a « historique insuffisant » refusal card
  // the shortest DRAWN horizon governs whether bands are issued (the largest n; if even it is < BAND_MIN_N, no band)
  if (maxN < BAND_MIN_N) return { ...base, status: 'ok', provisional: true };          // thin: rails shown PROVISIONAL (dashed + « ? »), no bands
  const seed = ((b1 * 73856093) ^ (b2 * 19349663) ^ (Math.round(anchorPrice * 100) * 83492791) ^ (Math.round((refPrice || 0) * 100) * 2971215073)) >>> 0;   // refPrice gets its OWN prime (≠ b2's 19349663) so no two fields XOR-cancel
  // the real-bar cell vector (θ̂) the sup-t band centres on — DERIVED FROM THE LEAF (not a second scan): a drawn
  // rail-horizon → its displayed quantile; a below-floor cell → NaN (so it is excluded from the sup-t family — the
  // family is exactly the DISPLAYED cells, never inflating c* with invisible cells). The reach point is the last cell.
  const point = new Float64Array(K * 3 * qs.length + 1).fill(NaN);
  let pc = 0;
  for (let k = 0; k < K; k++) for (const railName of RAILS) { const d = leaf[k][railName]; for (let qi = 0; qi < qs.length; qi++) point[pc++] = d.sorted.length ? quantile(d.sorted, qs[qi]) : NaN; }
  point[pc] = (reach && reach.nEff >= NEFF_MIN && reach.n >= N_MIN) ? reach.reachFrac : NaN;   // a BELOW-FLOOR reach is hidden by the card → exclude it from the sup-t family too (else a cell nobody sees inflates c* and widens every visible rail band — the rails' below-floor→NaN rule, applied to the reach)
  return { ...base, status: 'pending', provisional: false,
    _boot: { C, Hf, Lf, last, horizons: Int32Array.from(horizons), qs: qs.slice(), point, refLogDist, refDir, seed } };
}

/** Merge a 'pending' point + its computed bands into a FINAL result. A pending point is ALWAYS a healthy sample
 *  (maxN ≥ BAND_MIN_N), so null bands degrade to PROVISIONAL (rails shown, no band), NEVER to below-floor (the
 *  qfib/nullodds lesson — a false « insuffisant » on a healthy sample). The tool is descriptive: no verdict. */
export function finalizeVolcone(point: VolconePoint | null, bands: VolconeBands | null): VolconePoint | null {
  if (!point || point.status !== 'pending') return point;
  if (!bands || !bands.ci) { const o = { ...point, status: ('ok' as const), provisional: true }; delete o._boot; return o; }
  // attach each rail's simultaneous band (ci) to its Dist1D leaf; a suppressed (NaN) band edge ⇒ that rail renders
  // its level provisional but never a fabricated band.
  const leaf = point.leaf.map((cell, k) => {
    const out = ({} as RailSet);
    for (const railName of RAILS) {
      const rail = cell[railName], bc = bands.ci[k] && bands.ci[k][railName];
      // attach the band ONLY to a DRAWN rail with a finite band — an undrawn rail (empty sorted) keeps NO ci (it
      // already carries EMPTY_F64 levels; an all-NaN ci object would be a contract smell, never rendered anyway).
      const drawn = rail.sorted.length && bc && Number.isFinite(bc.lo[0]);
      out[railName] = drawn ? { ...rail, ci: { lo: bc.lo, hi: bc.hi, qs: point.qs.slice() } } : rail;
    }
    return out;
  });
  let reach = point.reach;
  if (reach && bands.reachCi) reach = { ...reach, ci: bands.reachCi };
  const out = { ...point, leaf, reach, status: ('ok' as const), provisional: false };
  delete out._boot;
  return out;
}

/** The fully-SYNCHRONOUS result (rails + simultaneous bands + reach CI) — tests + the no-Worker fallback. Never 'pending'. */
export function computeVolcone(series: VolconeSeries, line: VolconeLine, env: VolconeEnv): VolconePoint | null {
  const pt = computeVolconePoint(series, line, env);
  if (!pt || pt.status !== 'pending') return pt;
  // INVARIANT: computeVolconePoint emits status:'pending' on EXACTLY one path, which always sets _boot (the only
  // status carrying the bootstrap inputs). The typedef declares _boot? independently of status (not a discriminated
  // union), so the status!=='pending' guard above cannot narrow it structurally — assert the guaranteed presence.
  return finalizeVolcone(pt, volconeBands((pt._boot as VolconeBoot)));
}

/** The geometry fingerprint render-side validation compares against (the anchors fix the grid + the rails + the
 *  reference level — all pure functions of the 2 anchors). */
export function volconeGeom(line: VolconeLine): string {
  return Math.round(line.p1.bar) + ',' + line.p1.price + ',' + Math.round(line.p2.bar) + ',' + line.p2.price;
}
