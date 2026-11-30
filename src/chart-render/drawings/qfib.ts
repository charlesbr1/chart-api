// src/chart-render/drawings/qfib.ts — #95 Échelle de retracement empirique (« l'anti-fib »): the SECOND consumer
// of S-STATS. Same 2-click gesture as the shipped `fib`, but the levels are NOT golden ratios — they are the
// EMPIRICAL QUANTILES of where comparable historical pullbacks ACTUALLY ended: « P50 · 41 % · N=216 ». A leaf
// engine (no cycle): pure, DOM-free, imported by makeDataHost (the commit-time stamp seam) AND by
// chart/stats-worker.js (the async band). Printed by the `qfib` kind (types.js) + the stat-chip (chart-ui).
// DESIGN: docs/DESIGN-s-stats.md §4 (#95 row) / §5. Reference pattern: chart-render/drawings/measure-rank.js (#96).
//
// HONESTY (the doctrine, the product thesis): the whole point of the anti-fib is that NO ratio is magic. Levels
// are a DESCRIPTIVE distribution of measured reality, never a forecast or a privileged level — so the render
// uses UNIFORM stroke weights (no golden 0.618), refuses under a sample floor, and shows n AND the effective-N.
// Closed bars only: the leg census reads detectSwingPivots(..., confirmed===true) — pivots ≤ lastBar−w, the
// no-lookahead recensement (invariant 10b). Bar-indexed throughout (invariant 14: gap-immune on FX/metals).
//
// THE TERMINATION RULE IS THE TOOL (D7, user-confirmed, displayed + versioned): a retracement ends at the
// « prochain pivot confirmé opposé ». A leg whose counter-move has not yet made a CONFIRMED opposite pivot by
// lastClosedBar is RIGHT-CENSORED: counted in n, EXCLUDED from the depth quantiles (« sur retracements
// terminés »), its share surfaced. There is NO Kaplan-Meier here — a retracement DEPTH FRACTION ∈ [0,1] is not
// a time-to-event, so there is no survivor curve to estimate; censored legs are simply excluded + disclosed.
//
// THE STATISTICS: the drawn impulse picks a cell (direction × a FIXED magnitude band — anti-cherry-pick: the
// user cannot filter, the drawn move auto-selects). A counter-move that REACHES OR BREAKS the impulse origin
// (retrace ≥ impulse) is a REVERSAL, not a retracement — counted + disclosed, but EXCLUDED from the depth
// quantiles (a « retracement » by definition held inside the impulse; conflating it with a 250 % reversal would
// destroy the quantity the tool measures, and on the honest null — a random walk — ~half of counter-moves break
// the origin, which would otherwise pile a degenerate mass at 100 %). The depth quantiles are over the CLEAN
// retracements (frac ∈ [0,1)). The uncertainty (BAND) is a MOVING-BLOCK BOOTSTRAP of that fraction subsequence
// in entry order (the LEG-TO-LEG serial dependence of retracement depth — regime/momentum — carried by a block
// over legs; the legs TILE the bar axis and do NOT overlap, so this is serial correlation, not window overlap).
// The displayed effective-N is qfibEffN = floor(n/τ), the rank-INDEPENDENT level-series IAT — NOT the bootstrap
// variance-ratio (a quantile of a depth distribution with a soft upper edge can collapse the upper-quantile
// resample variance and the ratio would INVERT — the bounded-statistic failure the doctrine forbids, same as
// #96's rank). So we pass `bandOnly` to skip the discarded variance-ratio run.
//
// THE SPLIT (async offload, mirrors #96): computeQfibPoint is the CHEAP synchronous half (the cached
// distribution + the quantile levels + status, carrying the bootstrap INPUTS) so the levels show instantly.
// qfibBandsBootstrap is the EXPENSIVE half (the per-level band) — run off the main thread in stats-worker.js, or
// synchronously via computeQfib (tests + the no-Worker fallback). finalizeQfib merges a pending point + its band.

// Imports kept DOM-free + minimal (this module is loaded INSIDE chart/stats-worker.js, so its whole graph must
// be Worker-safe): structure.js → lifecycle.js are both pure (no window/document); import ONLY the named
// detectSwingPivots; stats-core + stats-cache are pure.
import { detectSwingPivots } from '../../core/structure.ts';
import { sortedClone, quantile, politisWhiteBlockLen, quantileBootstrap, integratedAutocorrTime, IAT_MIN_N } from '../../core/stats-core.ts';
import { statsCacheKey } from '../../core/stats-cache.ts';

/** a bar-ordered pivot the zigzag reads (structurally a detectSwingPivots SwingPivot minus its `confirmed`). */
interface Pivot { bar: number; price: number; kind: 'H' | 'L'; }
/** one drawn anchor (a price at a bar). */
interface Anchor { bar: number; price: number; }
/** the #95 drawn impulse's two anchors. */
interface QfibLine { p1: Anchor; p2: Anchor; }
/** the bar store the census reads (DOM-free, gap-immune via timeAt); detectSwingPivots needs h+l. */
interface QfibSeries {
  bars: { h: ArrayLike<number>; l: ArrayLike<number> };
  timeAt: (idx: number) => number;
}
/** the per-call identity + closed-bar boundary + (optional) distribution LRU + fractal width. */
interface QfibEnv {
  asset?: string;  // symbol, into the cache key
  tf?: string;     // timeframe, into the cache key
  lastBar: number;  // the closed / reveal-clamped last bar (≥ 1)
  cache?: { get: (key: string, build: () => QfibDist | null) => QfibDist | null } | null | undefined;  // statsCache (or absent → recompute)
  w?: number;      // the fractal width override (defaults to DEFAULT_W)
}
/** the one direction×band cell over the full confirmed-leg history (buildQfibDist's payload). */
interface QfibDist {
  fracSorted: Float64Array;   // SORTED clean-retracement fractions (frac ∈ [0,1)) — the depth-quantile sample
  fracSeq: Float64Array;      // the SAME fractions in ENTRY order (the autocorrelation axis)
  block: number;              // the moving-block length (politisWhite of fracSeq)
  reachedN: number;           // clean retracements (the quantile sample size)
  censoredN: number;          // counter-moves not yet terminated
  reversedN: number;          // terminated but reached/broke the origin (a reversal, excluded from the quantiles)
  n: number;                  // reachedN + censoredN + reversedN (all legs in the cell)
  firstBar: number;           // the earliest cell-leg bar (for the disclosed span)
}
/** the band's transient bootstrap inputs (the `_boot` payload carried by a 'pending' point). */
interface QfibBoot {
  fracSeq: Float64Array;
  qs: number[];
  block: number;
  seed: number;
}
/** qfibBandsBootstrap's per-quantile band (lo/hi may carry NaN where a quantile's support collapsed). */
interface QfibBands {
  ci: { lo: Float64Array; hi: Float64Array; qs: number[] };
}
/** the geometry frame the render places the levels in (price(frac) is LOG-placed at render). */
interface QfibFrame { kind: 'frac'; anchor: number; extent: number; }
/** the stamped point result (every variant of the leaf object). `_boot` rides ONLY a 'pending' point. */
interface QfibPoint {
  dir: 'up' | 'down';
  band: string;
  sorted: Float64Array;       // the displayed clean-retracement quantile sample (EMPTY below the floor)
  qs: number[];               // the displayed percentiles (read with `sorted` at render)
  n: number;
  reachedN: number;
  censoredN: number;
  reversedN: number;
  nEff: number;               // rank-INDEPENDENT effective sample size (≥ 1, or 0 with no sample)
  ci: { lo: Float64Array; hi: Float64Array; qs: number[] } | null;  // the band (null until finalized / when none)
  frame: QfibFrame;
  scope: string;
  stampEpoch: number;
  spanSec: number;
  version: string;
  geom: string;
  status: 'below-floor' | 'ok' | 'pending';
  provisional: boolean;
  _boot?: QfibBoot;           // present only on a 'pending' point
}

// ── tuning + the displayed contract ──────────────────────────────────────────────────────────────────────
export const DEFAULT_W = 3;                          // the w=3 fractal (matches detectSwingPivots + the platform pivot convention)
export const RULE_ID = 'next-opp-confirmed';         // the ONE committed termination rule (D7) — in the cache key so a future rule cache-busts; the DISPLAYED accented text lives once in the engine card (types.js, which cannot import this leaf — a module cycle), keyed to this VERSION
export const VERSION = 'qfib-1';                      // bumped if the harvester / rule / band scheme changes (cache-bust + displayed)
// FIXED magnitude bands on the impulse log-extent (anti-forking-paths: stable across redraws, frozen in VERSION).
// Edges in log space ≈ +15 % and +30 % moves; the DRAWN impulse's own magnitude auto-selects its band (no user filter).
export const BAND_EDGES = [Math.log(1.15), Math.log(1.30)];   // [≈0.1398, ≈0.2624]
export const BAND_LABELS = ['< 15 %', '15-30 %', '> 30 %'];
export const QS = [0.10, 0.25, 0.50, 0.75, 0.90];    // the displayed empirical quantiles (P10..P90), UNIFORM weight
export const N_MIN = 30;                             // event-metric floor (DESIGN §9 inv. 5): below this many TERMINATED retraces → below-floor, no levels. Exported so the engine card's « < 30 » display literal can be test-pinned to it (types.js cannot import this leaf — the module cycle)
export const BAND_MIN_N = Math.max(50, IAT_MIN_N);   // ≥ this many terminated retraces to draw a BAND (quantileBootstrap returns null below IAT_MIN_N). 30..BAND_MIN_N ⇒ levels shown PROVISIONAL (no band) — honest, never a crisp bandless line (§5.1). Exported to test-pin the card's « < 50 »
const BOOT_B = 200;                                  // bootstrap resamples (matches #96)
const EMPTY_F64 = new Float64Array(0);               // the below-floor result carries no usable levels → render/hitTest/priceExtent draw nothing; this is its (frozen-by-convention) zero-length sample

/** The fixed magnitude band index of an impulse log-extent. */
export function bandOf(logExtent: number): 0 | 1 | 2 {
  if (logExtent < BAND_EDGES[0]) return 0;
  if (logExtent < BAND_EDGES[1]) return 1;
  return 2;
}

/** One adjacent-impulse leg of the confirmed zigzag. A TERMINATED leg (`censored: false`) carries finite
 *  retrace fields; a right-CENSORED leg (`censored: true`, counter-move not yet terminated by lastClosedBar)
 *  carries them all null. A discriminated union makes that lockstep compiler-enforced (harvestSwings' single
 *  construction site pushes the matching arm): `censored === false` ⇔ the retrace fields are finite numbers.
 *  `retraceFrac` = the RAW retrace/impulse ratio (≥1 ⇒ a reversal that reached/broke the origin; <1 ⇒ a clean
 *  retracement). (buildQfibDist classifies clean vs reversed; nothing is clamped.) */
interface LegBase {
  dir: 'up' | 'down';
  aBar: number;
  hiBar: number;
  loBar: number;
  impulseLogExtent: number;
}
type Leg =
  | (LegBase & { censored: true;  retraceLogExtent: null;   retraceFrac: null;   terminationBar: null })
  | (LegBase & { censored: false; retraceLogExtent: number; retraceFrac: number; terminationBar: number });

// ── (1) THE HARVESTER (net-new) ──────────────────────────────────────────────────────────────────────────

/**
 * Collapse a bar-ordered pivot list into a strictly-alternating H/L zigzag of CONFIRMED, log-safe pivots.
 * detectSwingPivots can emit an H and an L on one outside bar, and consecutive same-kind pivots near plateaus;
 * we keep the EXTREME of each same-kind run (highest H / lowest L; ties keep the earlier, established one) and
 * never let two pivots share a bar (a zero-width leg). The result alternates so every adjacent pair is an
 * opposite-kind impulse.
 */
function buildZigzag(pivots: Pivot[]): Pivot[] {
  const zz: Pivot[] = [];
  for (let i = 0; i < pivots.length; i++) {
    let p = pivots[i];
    if (!Number.isFinite(p.price) || p.price <= 0) continue;          // log needs a finite positive price
    // An OUTSIDE bar emits an H AND an L on the SAME bar (detectSwingPivots, H before L). It is genuinely BOTH
    // extremes, so collapse the pair to the one that ALTERNATES with the surrounding swings (a turning point
    // continues the zigzag) — NOT to detection order. Always keeping the first-emitted H would silently sacrifice
    // the L every time and erase a V at an outside bar (a real down+up pair). Pick the kind opposite the last
    // committed pivot; at the stream start, the kind opposite the NEXT distinct-bar pivot (a leading outside V opens its up-leg).
    const nx = pivots[i + 1];
    if (nx && nx.bar === p.bar && nx.kind !== p.kind && Number.isFinite(nx.price) && nx.price > 0) {
      let ref = zz[zz.length - 1];
      if (!ref) { for (let k = i + 2; k < pivots.length; k++) { if (pivots[k].bar !== p.bar) { ref = pivots[k]; break; } } }   // leading pair → look past it for the direction
      if (ref && ref.kind === p.kind) p = nx;                           // keeping p would merge with ref (no turn) → take its opposite-kind sibling
      i++;                                                              // consume BOTH pivots of the pair → never a within-bar (zero-width) leg
    }
    const last = zz[zz.length - 1];
    if (!last) { zz.push(p); continue; }
    if (p.bar === last.bar) continue;                                  // (defensive) still never two pivots on one bar
    if (p.kind !== last.kind) { zz.push(p); continue; }               // alternation continues
    if ((p.kind === 'H' && p.price > last.price) || (p.kind === 'L' && p.price < last.price)) zz[zz.length - 1] = p;   // same kind → keep the more extreme
  }
  return zz;
}

/**
 * The confirmed-pivot leg census. Reads detectSwingPivots over [0, lastBar], keeps ONLY confirmed pivots (the
 * no-lookahead recensement — confirmed ⇒ bar ≤ lastBar−w), zigzags them, and emits one Leg per adjacent impulse.
 * Each leg's retracement TERMINATES at the next confirmed opposite pivot (the displayed rule); the trailing
 * impulse whose counter-move has no confirmed opposite pivot yet is right-CENSORED (retrace fields null). Depth
 * is measured pivot-to-pivot at termination — which IS the deepest counter-move before termination by
 * construction (the terminating pivot is the counter-move's extremum), so no separate intrabar scan is needed
 * (a wick deeper than the confirmed pivot is not a confirmed termination and would over-count). Bar-indexed →
 * gap-immune.
 */
export function harvestSwings(series: QfibSeries, lastBar: number, w: number = DEFAULT_W): Leg[] {
  const confirmed = detectSwingPivots(series, lastBar, w).filter((p) => p.confirmed === true);
  const zz = buildZigzag(confirmed);
  const legs: Leg[] = [];
  for (let k = 0; k + 1 < zz.length; k++) {
    const a = zz[k], b = zz[k + 1];
    const impulseLogExtent = Math.abs(Math.log(b.price / a.price));
    if (!(impulseLogExtent > 0)) continue;                            // equal-price pivots (shouldn't happen post-zigzag) → degenerate, skip
    const dir: 'up' | 'down' = b.kind === 'H' ? 'up' : 'down';        // an up-impulse ends at a High
    const c = zz[k + 2];                                              // termination = the next confirmed opposite pivot
    const aBar = a.bar, hiBar = dir === 'up' ? b.bar : a.bar, loBar = dir === 'up' ? a.bar : b.bar;
    // A termination is SETTLED only once a further pivot (zz[k+3]) confirms c is the counter-run's true extreme:
    // the zigzag's LAST element is provisional (a later, more-extreme same-kind pivot would replace it, DEEPENING
    // the retracement), so a leg whose termination IS that last element is NOT yet terminated — it is censored.
    // This is what makes the census no-lookahead-stable (a truncated census never contradicts the full one).
    if (c && k + 3 < zz.length) {
      // retraceFrac = RAW ratio (NOT clamped): ≥1 ⇒ the counter-move reached/broke the origin = a REVERSAL (classified out of the depth quantiles in buildQfibDist); <1 ⇒ a clean retracement
      const retraceLogExtent = Math.abs(Math.log(c.price / b.price));
      legs.push({ dir, aBar, hiBar, loBar, impulseLogExtent, retraceLogExtent, retraceFrac: retraceLogExtent / impulseLogExtent, terminationBar: c.bar, censored: false });
    } else {
      legs.push({ dir, aBar, hiBar, loBar, impulseLogExtent, retraceLogExtent: null, retraceFrac: null, terminationBar: null, censored: true });
    }
  }
  return legs;
}

// ── (2) THE CELL the drawn move queries (cached) ─────────────────────────────────────────────────────────

/**
 * The one direction×band cell, over the full confirmed-leg history: the SORTED + entry-ordered TERMINATED
 * CLEAN-retracement fractions (frac ∈ [0,1)), the censored + reversed counts, the block length, the earliest
 * clean-leg bar (for the disclosed span). Pure; null ONLY when the cell holds NO leg at all (n === 0 — invariant 1:
 * never a fabricated level). A reachedN-0 cell that still has reversals/censored is a COUNT-bearing cell (empty
 * fracSorted, real counts) so the card discloses them rather than falsely reading « aucun repli comparable ». A cell
 * leg is one of three, all counted in `n`:
 *   · CENSORED — counter-move not yet terminated (excluded from quantiles, disclosed);
 *   · REVERSED — terminated but the counter-move reached/broke the impulse origin (retrace ≥ impulse): a reversal,
 *     not a retracement → excluded from the depth quantiles, disclosed (on the honest null ~half of counter-moves
 *     reverse; including them would pile a meaningless mass at 100 %);
 *   · CLEAN — terminated and held inside the impulse (frac ∈ [0,1)) → the depth-quantile sample.
 * NOTE perf (the no-cap decision): `fracSeq` is one value per CLEAN leg — far sparser than #96's one-per-bar
 * magSeq, so there is no BOOT_CAP here. Worst case (a multi-year intraday cell, ~thousands of clean retraces) the
 * off-thread band is ~hundreds of ms; if the shared Worker serialization ever bites, cap the most-recent N here
 * (block-preserving), `n`/span already disclose the true sample. @returns {{ fracSorted:Float64Array,
 *   fracSeq:Float64Array, block:number, reachedN:number, censoredN:number, reversedN:number, n:number,
 *   firstBar:number } | null}
 */
export function buildQfibDist(series: QfibSeries, lastBar: number, w: number, dir: 'up' | 'down', bandIdx: 0 | 1 | 2): QfibDist | null {
  const legs = harvestSwings(series, lastBar, w);
  const seq: number[] = [];
  let censoredN = 0, reversedN = 0, firstBar = Infinity;
  for (const L of legs) {
    if (L.dir !== dir || bandOf(L.impulseLogExtent) !== bandIdx) continue;
    if (L.aBar < firstBar) firstBar = L.aBar;                          // span covers ALL cell legs (clean + censored + reversed)
    if (L.censored) { censoredN++; continue; }                        // counter-move not yet terminated
    if (L.retraceFrac >= 1 - 1e-9) { reversedN++; continue; }         // (L.censored is false here → retraceFrac is a finite number). reached/broke the origin → a REVERSAL (D7), excluded from the depth quantiles. The 1-1e-9 tolerance is exact-boundary armour: a counter-move landing EXACTLY on the origin price has retraceFrac float just above/below 1 (|log(c/b)| and |log(b/a)| aren't exact reciprocals — they differ in the last bit), so a strict « >= 1 » would mis-keep a reached-origin leg as a degenerate ~100 % « clean » retrace, exactly the mass the design excludes
    seq.push(L.retraceFrac);                                          // a clean retracement that held inside the impulse (frac ∈ [0,1))
  }
  const reachedN = seq.length, n = reachedN + censoredN + reversedN;
  if (n === 0) return null;                                             // a GENUINELY empty cell (no comparable counter-move at all) → null (invariant 1). A cell with reversals/censored but 0 clean is NOT erased: those counts ARE the honest-null story and the card discloses them (else reachedN 0 would falsely read « aucun repli comparable »)
  const fracSeq = Float64Array.from(seq);                              // entry order (the autocorrelation axis); EMPTY when reachedN === 0 (only reversals/censored) — there is no depth quantile, but the counts ride the cell
  const fracSorted = sortedClone(fracSeq);
  return { fracSorted, fracSeq, block: politisWhiteBlockLen(fracSeq), reachedN, censoredN, reversedN, n, firstBar: Number.isFinite(firstBar) ? firstBar : lastBar };
}

// ── (3) effective-N + the band ───────────────────────────────────────────────────────────────────────────

/**
 * The rank-INDEPENDENT effective sample size: floor(n / τ) where τ is the integrated autocorrelation time of the
 * entry-ordered terminated-fraction subsequence. The honest « ≲ N indép. »: a property of the SAMPLE's serial
 * dependence, independent of where the quantiles land, so it CANNOT invert at the [0,1]-clamped tail (the
 * bootstrap variance-ratio DOES — a ceiling mass at frac=1 collapses both resample variances). τ not estimable
 * (n<50 / near-constant) → no deflation. Returns ≥ 1.
 */
export function qfibEffN(fracSeq: Float64Array): number {
  const tau = integratedAutocorrTime(fracSeq);
  return Math.max(1, tau >= 1 ? Math.floor(fracSeq.length / tau) : fracSeq.length);   // ≥ 1 always (an empty/degenerate fracSeq → 1, honoring the contract; the live pipeline never feeds an empty seq)
}

/**
 * The per-quantile BAND by moving-block bootstrap of the clean-retracement subsequence (block over legs so the
 * leg-to-leg serial dependence of retracement depth regenerates inside each resample). The piece run off the main thread
 * (stats-worker.js) — pure, no DOM, no clock. `bandOnly` skips the iid-reference run (~half the cost; the
 * variance-ratio nEff would tail-invert here and is discarded — qfibEffN supplies the displayed effective-N).
 * Returns null when n is too small to bootstrap.
 */
export function qfibBandsBootstrap(fracSeq: Float64Array, qs: number[], opts: { block: number; seed: number }): QfibBands | null {
  const bs = quantileBootstrap({
    n: fracSeq.length, qs, block: opts.block, B: BOOT_B, ciLevel: 0.9, seed: opts.seed, bandOnly: true,
    recompute: (idx) => { const rs = sortedClone(Array.from(idx, (k) => fracSeq[k])); return qs.map((q) => quantile(rs, q)); },
  });
  if (!bs) return null;
  return { ci: { lo: bs.lo, hi: bs.hi, qs: bs.qs } };   // lo/hi may carry NaN where a quantile's support collapsed → render skips that band edge
}

// ── (4) the point / finalize / sync / geom (mirror measure-rank.js) ──────────────────────────────────────

/**
 * The CHEAP synchronous half: classify the drawn impulse (direction + magnitude band), pull the cached cell, and
 * return the leaf + status, plus the `_boot` inputs the band needs. Status is FINAL for 'below-floor' (reachedN<30
 * → « échantillon insuffisant », INCLUDING the no-comparable-history case where the cell is empty — a valid draw
 * always gets an explaining card, never a silent bare line) or the thin 'ok' (30 ≤ reachedN < 50 → levels
 * PROVISIONAL, no band), or 'pending' for the band-needed case. Returns null ONLY for an INVALID draw (bad series /
 * line / lastBar / non-positive or flat or same-bar anchors) → the render shows bare anchors. `env = { asset, tf,
 * lastBar, cache, w? }`. The displayed fractions are read at render via quantile(sorted, q) — not stored.
 */
export function computeQfibPoint(series: QfibSeries | null | undefined, line: QfibLine | null | undefined, env: QfibEnv | null | undefined): QfibPoint | null {
  if (!series || !series.bars || !series.bars.h || !series.bars.l || typeof series.timeAt !== 'function') return null;
  if (!line || !line.p1 || !line.p2) return null;
  if (!env || !(env.lastBar >= 1)) return null;                       // lastBar must be a present number ≥ 1 → its presence proves env is too (the #96 measure-rank guard; narrows env non-null for the env.* reads below)
  const lastBar = env.lastBar;
  const w = (env && env.w) || DEFAULT_W;
  const b1 = Math.round(line.p1.bar), b2 = Math.round(line.p2.bar);
  const p1 = line.p1.price, p2 = line.p2.price;
  if (!(p1 > 0) || !(p2 > 0)) return null;
  if (!(Math.abs(b2 - b1) >= 1)) return null;                          // a zero-width (same-bar) draw is not an impulse (mirror measure-rank's H≥1 guard)
  const v = Math.log(p2 / p1), drawnMag = Math.abs(v);
  if (!(drawnMag > 0)) return null;                                    // a flat drawn move has no impulse direction
  const dir: 'up' | 'down' = v < 0 ? 'down' : 'up';                    // p2 below p1 ⇒ a drawn down-impulse (retrace up)
  const bandIdx = bandOf(drawnMag);
  const cache = env && env.cache;
  const key = statsCacheKey({ symbol: env.asset ?? '', tf: env.tf ?? '', metricId: 'legretrace', params: { dir, band: BAND_LABELS[bandIdx], w, rule: RULE_ID }, lastClosedBar: lastBar });   // asset/tf optional; statsCacheKey joins absent === '' (Array.join coerces undefined → '') — coerce to keep that exact key (the #96/#98 sibling pattern)
  const dist = cache ? cache.get(key, () => buildQfibDist(series, lastBar, w, dir, bandIdx)) : buildQfibDist(series, lastBar, w, dir, bandIdx);
  // A VALID drawn impulse with NO comparable history (the dir×band cell holds no clean retracement → dist null) is a
  // REFUSAL we EXPLAIN with a « échantillon insuffisant » card — never a silent bare line (the worst case must not
  // show the LEAST; below the floor at reachedN 1..29 already explains itself, so the 0 tier must too). Only an
  // INVALID draw (the guards above) returns null → bare anchors. So synthesize zero counts when dist is null.
  const reachedN = dist ? dist.reachedN : 0;
  const fracSeq = dist ? dist.fracSeq : EMPTY_F64;
  const nEff = reachedN > 0 ? qfibEffN(fracSeq) : 0;                   // rank-INDEPENDENT (sync) → shown with the levels, even while the band computes. 0 when there is no sample (no-data refusal): nEff ≤ n must hold (invariant 2), and nEff is not displayed below the floor
  const spanSec = dist ? Math.max(0, series.timeAt(lastBar) - series.timeAt(dist.firstBar)) : 0;
  const frame: QfibFrame = { kind: 'frac', anchor: p2, extent: p1 - p2 };   // price(frac) is LOG-placed at render (types.js qfibPriceAt): anchor=p2 (extreme, frac 0), anchor+extent=p1 (origin, frac 1)
  const base: Omit<QfibPoint, 'status' | 'provisional' | '_boot'> = { dir, band: BAND_LABELS[bandIdx], sorted: dist ? dist.fracSorted : EMPTY_F64, qs: QS.slice(), n: dist ? dist.n : 0, reachedN, censoredN: dist ? dist.censoredN : 0, reversedN: dist ? dist.reversedN : 0,
    nEff, ci: null, frame, scope: 'sampled-period', stampEpoch: series.timeAt(lastBar), spanSec, version: VERSION, geom: qfibGeom(line) };
  // `qs` (the displayed percentiles) rides the result so the render reads the levels off `sorted`+`qs` without
  // importing qfib.js into the engine (which would pull structure.js → lifecycle.js → a module cycle). 'qs' is allowlisted.
  if (!dist || reachedN < N_MIN) return { ...base, sorted: EMPTY_F64, qs: [], status: 'below-floor', provisional: false };   // too few (or ZERO — no comparable history) terminated retraces → a « échantillon insuffisant » refusal card, NO levels: zero the quantile arrays (the card shows only reachedN; render/hitTest/priceExtent draw nothing, so carrying phantom levels would be dead data the cull bbox needlessly spans)
  if (reachedN < BAND_MIN_N) return { ...base, status: 'ok', provisional: true };                 // thin (30..49): levels shown PROVISIONAL — dashed + « ? » + « intervalle indisponible (N < 50) », never a crisp bandless line. This is invariant-6 « provisional is data » (the analog of #96's « indicatif » point below its own BAND_MIN_N), NOT a §5.1 breach: §5.1's « every quantile renders as a band » governs the ESTABLISHED regime (N ≥ 50); below it the honest move is a visibly-uncertain provisional level, not refusal of a real-if-imprecise estimate
  const seed = ((b1 * 73856093) ^ (b2 * 19349663) ^ (bandIdx * 83492791) ^ (dir === 'down' ? 0x1 : 0x2)) >>> 0;
  return { ...base, status: 'pending', provisional: false, _boot: { fracSeq: dist.fracSeq, qs: QS.slice(), block: dist.block, seed } };   // dist narrowed non-null by the `!dist` guard above (a null dist ⇒ reachedN 0 < N_MIN ⇒ below-floor return)
}

/** Merge a 'pending' point + its computed band into a FINAL result. Idempotent on a non-pending point. `band` is
 *  qfibBandsBootstrap's output, or null ⇒ the precision band could not be established. A 'pending' point is ALWAYS
 *  a healthy sample (reachedN ≥ BAND_MIN_N by construction — only the band-needed branch returns 'pending'), so a
 *  null band degrades to the PROVISIONAL state (levels shown, no band, dashed « ? »), NEVER to 'below-floor'. The
 *  latter would print « échantillon insuffisant (N <reachedN> retracements < 30) » — a literal falsehood for a 50+
 *  sample, the M1-class lie this tool exists to avoid. (The null path is the Worker degrade route: stats-worker.js
 *  posts band:null on a throw; #96's finalizeMeasureRank collapses to below-floor too, but its below-floor is a SOFT
 *  « indicatif » that still shows the rank — benign there, destructive here, where below-floor is a HARD refusal.) */
export function finalizeQfib(point: QfibPoint | null, band: QfibBands | null): QfibPoint | null {
  if (!point || point.status !== 'pending') return point;
  const out = ({ ...point, ci: band ? band.ci : null, status: 'ok', provisional: !band } as QfibPoint);   // nEff already final (sync, on the point); no band ⇒ provisional, not a false refusal
  delete out._boot;
  return out;
}

/** The fully-SYNCHRONOUS result (levels + band) — used by tests + as the no-Worker fallback. Never 'pending'. */
export function computeQfib(series: QfibSeries | null | undefined, line: QfibLine | null | undefined, env: QfibEnv | null | undefined): QfibPoint | null {
  const pt = computeQfibPoint(series, line, env);
  if (!pt || pt.status !== 'pending') return pt;
  // 'pending' ⇒ _boot is present (set in computeQfibPoint). The typedef declares _boot? independently of status
  // (not a discriminated union), so the status!=='pending' guard cannot narrow it structurally — cast per access so
  // the emitted JS is identical (the #96/#98 sibling pattern, no new binding).
  return finalizeQfib(pt, qfibBandsBootstrap((pt._boot as QfibBoot).fracSeq, (pt._boot as QfibBoot).qs, { block: (pt._boot as QfibBoot).block, seed: (pt._boot as QfibBoot).seed }));
}

/** The geometry fingerprint render-side validation compares against (must match the stamped result's `geom`).
 *  The direction + magnitude band are pure functions of the anchor prices, so the anchors alone fix the cell. */
export function qfibGeom(line: QfibLine): string {
  return Math.round(line.p1.bar) + ',' + line.p1.price + ',' + Math.round(line.p2.bar) + ',' + line.p2.price;
}
