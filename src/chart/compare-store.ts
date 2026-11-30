// src/chart/compare-store.ts — the COMPARE lane's pure data core (P1 / L1 of DESIGN-compare-series).
//
// A "compare" overlays another asset's close-line on the main chart (the TradingView Compare feature).
// The X axis stays the MAIN series' bar-index space; every compare materializes an ALIGNED CLOSE COLUMN
// in that space via an as-of / LOCF time join (DESIGN §3). This module is that join plus its identity
// cache — deliberately PURE (no globals, no engine imports) so the whole correctness core is node-testable
// with synthetic series. The scale/packing (§4), the render lane (§5) and the facade (§6) build on top in
// later lots; nothing here reaches the renderer.
//
// Why an aligned column and not index↔index: different assets disagree on existence (ETH starts 2015),
// sessions (stocks close, crypto doesn't) and holes. Index-based overlay is silently wrong across those;
// the honest join is time as-of. See DESIGN §9 (rejected alternatives).

/**
 * The structural subset of `ChartSeries` (src/chart/data.ts) the alignment core reads. Kept LOCAL so L1
 * stays hermetic (no engine-file edits): the facade lot binds real `ChartSeries` objects, which are
 * structurally assignable to this. `bars.c` is the cols-only BarStore close column (Float64Array at
 * runtime; `number[]` accepted so tests can hand-build cells).
 */
export interface SeriesRef {
  length: number;                       // bar count
  st: number;                           // step seconds per bar (0/unknown → per-step term drops; the wall-clock floor still cuts)
  timeAt: (idx: number) => number;      // epoch seconds at bar index; ASCENDING (the series contract)
  bars: { c: Float64Array | number[] }; // close column, index-aligned with timeAt
}

/**
 * A first-class compare instance (DESIGN §2) — NOT an indicator (wrong Y contract) and NOT a full
 * N-series rework (foundation-scale); the lane reuses the indicator lifecycle/legend/persist *patterns*
 * only. `series`/`aligned`/`anchorVal` are populated as the async load lands and the scale resolves;
 * `key` is MONOTONIC ('cmp#N', never reused — the sealed residency doctrine, DP-4).
 */
export interface CompareInstance {
  key: string;                    // 'cmp#N' — monotonic; keys are never reused (residency doctrine)
  asset: string;                  // provider asset id (same DataProvider namespace as setAsset)
  color: string;                  // auto-assigned from the colorblind-safe palette; user-overridable
  visible: boolean;
  series: SeriesRef | null;       // loaded at the CHART's tf through the shared (LRU) DataProvider
  aligned: Float64Array | null;   // the as-of close column in MAIN-INDEX space (§3); NaN = no data here
  anchorVal: number | null;       // this series' close AT the shared anchor time (§4); null until aligned
  loadedTf?: string;              // L3b — the tf `series` was loaded at; a main TF switch reloads compares whose loadedTf ≠ the chart's tf (else a daily compare draws in steps on an hourly main). Absent until the first load.
}

/**
 * The LOCF horizon is `max(MAX_STALE_STEPS × cmp.st, SESSION_CARRY_SEC)` — an as-of match OLDER than that
 * is stale → `NaN` (the line breaks) instead of carried forward forever. Two terms, because "carry across
 * a market session" is not expressible as a bar count alone:
 *
 * - MAX_STALE_STEPS × cmp.st — the per-STEP floor: a single missing bar (and a sub-step grid offset) is
 *   always carried so the line never breaks on the routine 1-bar holes real feeds have; on a coarse tf a
 *   missing bar carries proportionally (a weekly compare carries a missing week).
 * - SESSION_CARRY_SEC — the WALL-CLOCK floor: carry across a weekend/holiday closure regardless of tf. A
 *   step count can't (a weekend is ~2 steps on a daily chart but ~64 on an hourly one); wall-clock can.
 *
 * Beyond the horizon (a genuine multi-day outage, a delisted / short-history compare) → NaN. This is the
 * owner-ratified "session carry" policy (2026-07-15); tune either term in one line. Same-grid crypto/crypto
 * is contiguous (age 0 everywhere) so the horizon never triggers — exact.
 */
export const MAX_STALE_STEPS = 1;

/**
 * Wall-clock LOCF floor (seconds): a compare's line is carried across a gap at least this long, so a
 * SESSION-calendar asset (a stock — nights, weekends, holidays) doesn't break its overlay across a normal
 * market closure on ANY chart tf. ~4 days covers a weekend plus a holiday Monday (Fri→Tue close); a longer
 * halt breaks. See {@link MAX_STALE_STEPS} for how it composes with the per-step floor. Tunable for markets
 * with longer closures.
 */
export const SESSION_CARRY_SEC = 4 * 86400;

/**
 * The as-of / LOCF join (DESIGN §3 correctness core): materialize `cmp`'s close in `main`'s bar-index
 * space. `out[i] = cmp.close at the latest cmp-bar time ≤ main.timeAt(i)`, provided that match is no
 * older than the staleness horizon; `NaN` before `cmp`'s first bar and beyond staleness.
 *
 * TWO-POINTER, O(N_main + M_cmp) single pass — `j` only ever advances (never a per-bar binary search).
 * Both series are ascending by time (the series contract). Pure: no identity, no cache (that's
 * {@link getAligned}); safe to call directly in tests.
 *
 * Cost (measured, M-series, this general path): ~7.3 ms at 1M bars — a ONE-OFF per (pair, tf) on an
 * add/reload, LRU-amortized to zero at rest. The same-grid fast-copy (2.3 ms/1M) is a CLOSED no-go
 * (owner ruling 2026-07-16): the ~5 ms/1M saving is a one-off, amortized to zero at rest and mere
 * microseconds at real chart sizes (a few thousand bars) — not worth a `uniform` predicate + a branch
 * (fails "prove each gain / don't complexify"). The general two-pointer path is the single code path.
 *
 * `maxStaleSteps` overrides {@link MAX_STALE_STEPS} per call (the cache keys on it so a changed policy
 * recomputes). NaN semantics downstream are free — the ribbon representation already breaks segments on
 * NaN holes (DP-3 T2.1).
 */
export function alignAsOf(main: SeriesRef, cmp: SeriesRef, maxStaleSteps: number = MAX_STALE_STEPS): Float64Array {
  const N = main.length | 0;
  const out = new Float64Array(N);
  if (N === 0) return out;
  const M = cmp.length | 0;
  if (M === 0) { out.fill(NaN); return out; }                 // no compare data anywhere → all NaN
  // The per-step floor uses the COMPARE's own step (how long one of ITS bars stays valid); a 0/unknown
  // step (never happens for a finishSeries series) simply drops that term, leaving the wall-clock floor.
  // The horizon is the greater of the two (see MAX_STALE_STEPS / SESSION_CARRY_SEC).
  const step = cmp.st > 0 ? cmp.st : (main.st > 0 ? main.st : 0);
  const staleness = Math.max(maxStaleSteps * step, SESSION_CARRY_SEC);
  const cc = cmp.bars.c;
  let j = -1;                                                  // latest cmp bar with time ≤ current main time; -1 = none yet
  for (let i = 0; i < N; i++) {
    const tm = main.timeAt(i);
    while (j + 1 < M && cmp.timeAt(j + 1) <= tm) j++;          // advance-only; total advances ≤ M across the whole loop
    if (j < 0) { out[i] = NaN; continue; }                    // main bar predates cmp's first bar
    out[i] = (tm - cmp.timeAt(j) <= staleness) ? cc[j] : NaN;  // LOCF within the horizon, else break
  }
  return out;
}

// ── Identity cache (DESIGN §3: "cached per (mainSeries identity, compareSeries identity), invalidated
// when either store reloads") ────────────────────────────────────────────────────────────────────────
//
// A reload (refetch / appendBars) produces a NEW series OBJECT (data.ts `appendToSeries` re-allocates and
// returns a fresh identity — "identity changes per append and every consumer re-reads"), so keying on
// object identity gives invalidation FOR FREE: the reloaded pair is a cache miss, and the old entry —
// unreachable once the old series is dropped — is collected (WeakMap, no leak). `staleSteps` is stored
// alongside so a changed policy also misses.

type CacheEntry = { aligned: Float64Array; staleSteps: number };
let alignCache = new WeakMap<object, WeakMap<object, CacheEntry>>();

/**
 * {@link alignAsOf} memoized by (main, cmp) OBJECT IDENTITY. The common case (same pair re-read across
 * redraws) is a WeakMap hit; a reload of either side lands a new identity → automatic recompute. Prefer
 * this over `alignAsOf` on any hot path; use `alignAsOf` directly only when identity caching is undesired
 * (tests, one-shot probes).
 *
 * ⚠ The returned array is CACHE-OWNED and shared across callers — treat it READ-ONLY. Mutating it in place
 * (e.g. an in-place NaN scrub) silently poisons the cache for every later read of this pair. A consumer
 * that must transform the column (the §4 ratio packer writes `p/a₀` into a GPU buffer) copies OUT of it,
 * never into it. Use `alignAsOf` for a fresh owned array.
 */
export function getAligned(main: SeriesRef, cmp: SeriesRef, maxStaleSteps: number = MAX_STALE_STEPS): Float64Array {
  let inner = alignCache.get(main as object);
  if (!inner) { inner = new WeakMap(); alignCache.set(main as object, inner); }
  const hit = inner.get(cmp as object);
  if (hit && hit.staleSteps === maxStaleSteps) return hit.aligned;
  const aligned = alignAsOf(main, cmp, maxStaleSteps);
  inner.set(cmp as object, { aligned, staleSteps: maxStaleSteps });
  return aligned;
}

/**
 * Drop every memoized alignment. Identity keying already invalidates on reload; this is the explicit
 * escape hatch (tests; a defensive full-flush). O(1) — replaces the top-level map.
 */
export function clearAlignCache(): void {
  // WeakMap has no clear(); dropping the sole reference to the old tree lets it be collected wholesale.
  alignCache = new WeakMap();
}
