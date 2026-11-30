// LOD bucket cache — a transparent accelerator for geometry.js aggregateBars/aggregateBarsColumnar.
// The render path uses it as render-singletons.lodBuckets (one shared instance across importers).
//
// THE PROBLEM IT SOLVES
// aggregateBars(bars, vol, K, rs, re) scans every raw bar in [rs, re] to build K-sized buckets.
// When the render window covers most of a huge low-timeframe series (zoomed all the way out on
// 100k–1M bars), that is an O(N) scan on EVERY structural rebuild (resize, wheel-zoom step,
// full-out pan). Bucket boundaries are pan-stable (power-of-two K + absolute-index alignment,
// see geometry.js), so the full-series aggregation at a given K is a STABLE MIP LEVEL: any
// [rs, re] window is exactly the contiguous slice buckets[floor(rs/K) .. floor(re/K)]. Build each
// level once, slice thereafter — O(visible buckets) instead of O(N).
//
// COMPACT STORAGE
// A retained level is stored COLUMNAR (structure-of-arrays of typed arrays: Int32Array lo/hi +
// Float64Array o/h/l/c/v) — 48 B/bucket vs ~110 B for an object, contiguous, and OFF the GC's
// object graph (no per-bucket GC tracking). The cache never hands out a reference to this storage:
// buckets() materializes throwaway objects for the small VISIBLE window only, so a consumer can
// never mutate the cache (tamper-proof by construction) and the heavy retained data stays compact.
//
// DESIGN INVARIANTS (the cache must never make rendering worse than the uncached path)
//   • No leak       — keyed by WeakMap<bars, …>; dropping a series array GCs its whole cache. No
//                     strong reference to any series array is ever held.
//   • Bounded mem   — a level is cached only if ceil(n/K) ≤ the bucket budget (an explicit
//                     maxBucketsPerLevel option, else geometry's n-scaled lodMaxBuckets(n) —
//                     scale-optim S1: the 32768 floor is byte-identical below ~33.5M bars; above,
//                     the budget grows as ceil(n/1024) so a fit-all level at bench scale caches
//                     instead of degrading to O(N) walks, retaining ≤ ~48 B × n/1024 ≈ 0.047 B/bar
//                     ≈ 1/683 of the raw 4-column store per level). Zoomed-in levels (tiny window,
//                     huge bucket count)
//                     fall back to the already-cheap windowed scan and are never built/stored.
//                     Per-series LRU caps retained zoom levels: retained bytes ≤ maxLevels ×
//                     budget × 48 × liveSeriesCount — bounded RELATIVE to the data it serves.
//                     NOT counted here or by bytesFor(): the M4 level(s) this module's own derive
//                     path creates in m4-buckets, plus that module's gap index, which is
//                     O(#non-finite) and bounded by nothing but the data. MEASURED, not multiplied
//                     out (review p7 corrected a "6 × the finest level" estimate that overstated by
//                     ~3×: on the pow2 ladder the walk actually uses, bucket counts HALVE per level,
//                     so a six-level residency sums to ≈2× the finest, not 6×). At n=2²², six levels,
//                     on a RANDOM WALK — the shape real price data has, which fills all four M4 slots
//                     per bucket: M4 ≈1.2 MB against bytesFor's 2.46 MB, i.e. the sidecar adds ~49 %
//                     on top of what is reported, ≈7.3 MB at the 200M budget. (A first measurement
//                     said 0.77 MB / ~31 %; that was a monotone column, where every bucket dedups to
//                     2 points — the degenerate case a price series never has. Review p8 LOW-4.)
//   • Efficient     — O(visible buckets) materialize per query; O(N) build once per (series,K);
//                     O(affected buckets) incremental tail refresh on live tick / append.
//   • Resilient     — on ANY precondition miss, bad input, or internal error, return the EXACT
//                     uncached aggregate(...) result. The cache can only ever be faster, never
//                     different. Tail refresh computes the new tail BEFORE swapping it in, so a
//                     throw mid-refresh leaves the prior level intact.
//
// LIVENESS MODEL
// Two consumer patterns are supported, both leak-free and correct:
//   1. REASSIGN (what training.js + editor.js do today): a data change swaps in a NEW array
//      (ser.bars / histBars.concat(ext)). The WeakMap keys on identity, so the new array gets a
//      fresh entry and the old one's cache is GC'd. During pan/zoom of a static view the array is
//      stable, so the level is reused (the cache's core win). No staleness logic runs.
//   2. MUTATE-IN-PLACE (a reusable-consumer / future live-append pattern — NOT current prod): the
//      SAME array gets the last bar replaced and/or new bars pushed. A (len, lastClose, firstOpen,
//      vol) stamp detects this and recomputes only the trailing bucket(s) into the typed arrays
//      (the incremental tail-refresh below). This path is exercised by tests; prod doesn't hit it
//      because it reassigns instead. Appending in place (vs concat) would activate it and make live
//      updates O(tail) instead of O(N) — a deliberate forward capability of this reusable module.
// A length shrink or a firstOpen/vol change is a discontinuity → full rebuild. Arbitrary mid-series
// mutation (rewriting historical bars in place) is NOT auto-detected; such a caller must invalidate()
// — which since S3 also drops the M4 index sidecar this module's derived-close level is built FROM
// (review p1 F1: dropping only the value cache would rebuild the level off a pre-edit selection, and
// "never different" would silently stop holding for the whole line family).

import { aggregateBars as defaultAggregate, aggregateBarsColumnar as defaultAggregateColumnar, lodMaxBuckets } from './geometry.ts';
import { isBarStore } from './bar-store.ts';   // the tagged store predicate (DROP S1 guards)
import { m4Level, gapBreaks, dropM4Cache } from './m4-buckets.ts';   // S3: the derived-close columnar rides the M4 selection (one fused scan for the whole first paint) — so invalidation must reach BOTH caches

type BarStore = import('./bar-store.ts').BarStore;
type ColumnarBars = import('./geometry.ts').ColumnarBars;   // canonical columnar shape (columns null only for the empty sentinel)

/**
 * A retained LOD level, stored COLUMNAR (structure-of-arrays). `B` is the bucket count; `lo`/`hi`
 * are the absolute first/last raw-bar index per bucket; `o`/`h`/`l`/`c` are first-open/max-high/
 * min-low/last-close; `v` is summed volume per bucket, or `null` for a vol-null series. This mirrors
 * the non-empty result of geometry.js `aggregateBarsColumnar`.
 */
export interface LodCol {
  B: number;
  lo: Int32Array;
  hi: Int32Array;
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  v: (Float64Array | null);
}

/**
 * A cached level entry: the columnar storage plus the freshness stamp used to detect tail moves
 * (append / replace-last) vs. discontinuities (shrink / firstOpen / vol change).
 */
export interface LodEntry {
  vol: (Float64Array | null);
  len: number;
  lastO: number;
  lastH: number;
  lastL: number;
  lastC: number;
  lastV: number;
  firstO: number;
  col: LodCol;
}

/**
 * A materialized bucket (throwaway object handed to consumers for the visible window only).
 */
export interface LodBucket {
  lo: number;
  hi: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

/**
 * Per-series level map: bucket-size K → entry. Insertion-ordered, so it doubles as the LRU recency list.
 */
export type LodLru = Map<number, LodEntry>;

export interface LodCacheOptions {
  /**
   * object-array aggregate (resilience fallback); defaults to geometry.js aggregateBars.
   */
  aggregate?: (bars: BarStore, vol: (Float64Array | null), K: number, renderStart: number, renderEnd: number) => LodBucket[];
  /**
   * compact columnar aggregate (retained storage); defaults to geometry.js aggregateBarsColumnar.
   */
  aggregateColumnar?: (bars: BarStore, vol: (Float64Array | null), K: number, renderStart: number, renderEnd: number) => LodCol;
  /** per-series retained-level LRU cap. */
  maxLevelsPerSeries?: number;
  /** only levels with ≤ this many buckets are cached. */
  maxBucketsPerLevel?: number;
}

export const DEFAULT_MAX_LEVELS_PER_SERIES = 6;
// (The default bucket budget is geometry's lodMaxBuckets(n) — S1 seal chore p3-L1: the old
// DEFAULT_MAX_BUCKETS_PER_LEVEL constant no longer governed anything and is gone; an explicit
// maxBucketsPerLevel option still pins exact boundaries for tests.)
const BYTES_PER_BUCKET = 2 * 4 + 5 * 8; // MAX: Int32 lo/hi + Float64 o/h/l/c/v (48). A vol-null
                                        // series (e.g. the editor) omits the v column → 40/bucket.
                                        // bytesFor() reports the exact retained bytes per series.

/**
 * Sum the retained byte length across all typed columns of a level.
 */
function colBytes(col: LodCol | null | undefined): number {
  if (!col) return 0;
  let b = 0;
  for (const a of [col.lo, col.hi, col.o, col.h, col.l, col.c, col.v]) if (a) b += a.byteLength;
  return b;
}

/** S3: the full-series columnar level of a DERIVED-CLOSE store (o/h/l alias c — the line
 *  family), DERIVED from the M4 sidecar in O(buckets) instead of a second O(N) aggregate scan
 *  (at fit-all the M4 level is built anyway for the ribbon emit, so the whole first paint costs
 *  ONE fused column scan). Byte-identical to aggregateBarsColumnar by construction: o/c read
 *  the bucket's first/last RAW cells verbatim (NaN included — the canonical seed semantics);
 *  a bucket with NO non-finite cell takes h/l = the M4 selection's max/min values (all-finite ⇒
 *  identical to the canonical compare chain); a bucket CONTAINING a non-finite cell (NaN poison
 *  or ±Inf half-poison — the gap sidecar indexes them) reruns the canonical seed+compare loop
 *  verbatim over its raw cells (O(K), rare by construction). A vol-bearing call is refused by the
 *  CALLER (bucket v = sums is not derivable from a selection); this function never sees one, so it
 *  has no such branch — review p7 corrected the claim that it returned null for that reason. Alias-checked, never
 *  guessed; null on any precondition miss (the M4 budget included). */
function deriveCloseColumnar(bars: BarStore, K: number, n: number): LodCol | null {
  if (bars.h !== bars.c || bars.l !== bars.c || bars.o !== bars.c) return null;
  const level = m4Level(bars, K);
  if (!level) return null;
  const c = bars.c as Float64Array;
  const B = Math.ceil(n / K);
  const { idx, bucketOf } = level;
  const breaks = gapBreaks(bars);                      // hot: the fused build seeds it
  const lo = new Int32Array(B), hi = new Int32Array(B);
  const o = new Float64Array(B), h = new Float64Array(B), l = new Float64Array(B), cc = new Float64Array(B);
  let bp = 0;                                          // monotone break pointer (buckets ascend)
  for (let b = 0; b < B; b++) {
    const loI = b * K, hiI = Math.min(n - 1, loI + K - 1);
    lo[b] = loI; hi[b] = hiI;
    o[b] = c[loI]; cc[b] = c[hiI];
    while (bp < breaks.length && breaks[bp] < loI) bp++;
    if (bp < breaks.length && breaks[bp] <= hiI) {
      let H = c[loI], L = c[loI];                      // the canonical aggregate's exact seed+compare chain
      for (let i = loI + 1; i <= hiI; i++) { const v = c[i]; if (v > H) H = v; if (v < L) L = v; }
      h[b] = H; l[b] = L;
      deriveWork.rescans++;
    } else {
      let mn = Infinity, mx = -Infinity;               // all-finite bucket → the M4 selection carries min/max
      for (let j = bucketOf[b]; j < bucketOf[b + 1]; j++) { const v = c[idx[j]]; if (v < mn) mn = v; if (v > mx) mx = v; }
      h[b] = mx; l[b] = mn;
      deriveWork.folds++;
    }
  }
  return { B, lo, hi, o, h, l, c: cc, v: null };
}

/** Which branch the derivation actually took, per bucket, since the last reset (review p9): `folds`
 *  = O(≤4) off the M4 selection — the mechanism this whole lot exists for — vs `rescans` = the O(K)
 *  canonical chain a non-finite bucket falls back to. WITHOUT this counter the headline is untestable:
 *  forcing every bucket down the canonical branch leaves the values byte-identical and the injected
 *  `aggregateColumnar` spy silent, so the entire suite stays green while the O(B) win is gone. */
const deriveWork = { folds: 0, rescans: 0 };
export function deriveStats(): { folds: number; rescans: number } { return { ...deriveWork }; }
export function resetDeriveStats(): void { deriveWork.folds = 0; deriveWork.rescans = 0; }

export function createLodBucketCache(options: LodCacheOptions = {}) {
  const aggregate = options.aggregate || defaultAggregate;                     // object form (resilience fallback)
  const aggregateColumnar: (bars: BarStore, vol: (Float64Array | null), K: number, renderStart: number, renderEnd: number) => ColumnarBars = options.aggregateColumnar || defaultAggregateColumnar; // compact form (retained storage); ColumnarBars unifies the option (LodCol) + the default builder
  const MAX_LEVELS = Math.max(1, options.maxLevelsPerSeries ?? DEFAULT_MAX_LEVELS_PER_SERIES);
  // An explicit option pins an EXACT budget (tests pin refusal boundaries); the default is the
  // n-scaled shared formula (scale-optim S1 — identical to the old 32768 constant below ~33.5M bars).
  const FIXED_MAX_BUCKETS = options.maxBucketsPerLevel != null ? Math.max(1, options.maxBucketsPerLevel) : null;
  const capFor = (n: number) => FIXED_MAX_BUCKETS ?? lodMaxBuckets(n);

  // bars(array) -> Map<K, Entry>. WeakMap so a dropped series array takes its cache with it (no leak).
  // The inner Map is insertion-ordered → it doubles as the LRU recency list (oldest key first).
  let weak: WeakMap<BarStore, LodLru> = new WeakMap();
  const stats = { builds: 0, tailRefreshes: 0, hits: 0, fallbacks: 0, evictions: 0 };

  function lruFor(bars: BarStore): LodLru {
    let lru = weak.get(bars);
    if (!lru) { lru = new Map(); weak.set(bars, lru); }
    return lru;
  }

  function touch(lru: LodLru, K: number, entry: LodEntry): void {            // mark most-recently-used, then evict oldest over cap
    lru.delete(K);
    lru.set(K, entry);
    while (lru.size > MAX_LEVELS) {
      const oldest = lru.keys().next().value!;                 // in the while(size>MAX) eviction loop the map is non-empty → the oldest key is defined
      lru.delete(oldest);
      stats.evictions++;
    }
  }

  // Grow/shrink a typed column to length newB: copy the unchanged prefix [0, fromBucket) from old,
  // place the freshly-computed tail at [fromBucket, newB). Reused for every column.
  function rebuildColumn<T extends Int32Array | Float64Array>(Ctor: new (length: number) => T, old: T | null, fromBucket: number, newB: number, tail: T | null): T {
    const a = new Ctor(newB);
    if (old) a.set(old.subarray(0, Math.min(fromBucket, newB)));
    if (tail) a.set(tail, fromBucket);
    return a;
  }

  /**
   * Return a fresh-or-refreshed cached level for (bars, K) at length n. Tail-refreshes on an
   * append/replace-last, full-rebuilds on a discontinuity or a miss.
   */
  function ensureEntry(bars: BarStore, vol: Float64Array | null, K: number, n: number): LodEntry {
    const lru = lruFor(bars);
    const entry = lru.get(K);
    const O = bars.o, H = bars.h, L = bars.l, C = bars.c;          // Tier 1.4: SoA columns (cold per-render freshness stamp, was bars[n-1][..] / bars[0][0])
    // Full last-bar stamp (O+H+L+C+V), not just close: a live candle often updates high/low/volume
    // (and, when it's alone in its bucket, open) while the close prints flat — keying on close alone
    // would miss that and serve a stale bucket.
    const lastO = O[n - 1], lastH = H[n - 1], lastL = L[n - 1], lastC = C[n - 1], lastV = vol ? (vol[n - 1] || 0) : 0;
    const firstO = O[0];
    if (entry && entry.vol === vol && entry.firstO === firstO && n >= entry.len) {
      if (entry.len === n && entry.lastO === lastO && entry.lastH === lastH && entry.lastL === lastL && entry.lastC === lastC && entry.lastV === lastV) {  // fully fresh
        stats.hits++;
        touch(lru, K, entry);
        return entry;
      }
      // Tail moved (append and/or replace-last). Recompute from the previously-last bucket onward.
      // Compute the new tail FIRST (may throw on bad data) — only then mutate the entry (atomic).
      const fromBucket = Math.floor((entry.len - 1) / K);
      const tail = aggregateColumnar(bars, vol, K, fromBucket * K, n - 1);
      const newB = fromBucket + tail.B;
      const col = entry.col;
      if (newB === col.B) {                                     // same bucket count → in-place overwrite
        // INVARIANT: this branch needs tail.B === col.B − fromBucket ≥ 1 (col.B = fromBucket+1 at build),
        // so tail is the NON-empty result → its lo/hi/o/h/l/c columns are non-null (only the empty
        // sentinel has null columns; a null here would still throw in .set → caught → uncached fallback).
        col.lo.set(tail.lo!, fromBucket); col.hi.set(tail.hi!, fromBucket);
        col.o.set(tail.o!, fromBucket); col.h.set(tail.h!, fromBucket);
        col.l.set(tail.l!, fromBucket); col.c.set(tail.c!, fromBucket);
        if (col.v && tail.v) col.v.set(tail.v, fromBucket);
      } else {                                                  // bucket count grew → reallocate columns
        entry.col = {
          B: newB,
          lo: rebuildColumn(Int32Array, col.lo, fromBucket, newB, tail.lo),
          hi: rebuildColumn(Int32Array, col.hi, fromBucket, newB, tail.hi),
          o: rebuildColumn(Float64Array, col.o, fromBucket, newB, tail.o),
          h: rebuildColumn(Float64Array, col.h, fromBucket, newB, tail.h),
          l: rebuildColumn(Float64Array, col.l, fromBucket, newB, tail.l),
          c: rebuildColumn(Float64Array, col.c, fromBucket, newB, tail.c),
          v: col.v ? rebuildColumn(Float64Array, col.v, fromBucket, newB, tail.v) : null,
        };
      }
      entry.len = n;
      entry.lastO = lastO; entry.lastH = lastH; entry.lastL = lastL; entry.lastC = lastC; entry.lastV = lastV;
      stats.tailRefreshes++;
      touch(lru, K, entry);
      return entry;
    }
    // No entry, or a discontinuity (shrink / firstOpen / vol change) → full (re)build. A
    // vol-less DERIVED-CLOSE store derives from the M4 selection (S3 — O(buckets) off the scan
    // the ribbon emit needs anyway); everything else runs the canonical aggregate scan.
    const col = (vol === null && deriveCloseColumnar(bars, K, n)) || aggregateColumnar(bars, vol, K, 0, n - 1);
    stats.builds++;
    // INVARIANT: bars is a validated store, K ≥ 2, n ≥ 1, range [0, n−1] is in-bounds → the builder
    // returns the NON-empty result, whose columns are non-null (that is exactly LodCol; the empty
    // sentinel with null columns is returned only for a non-store / invalid-K / invalid-range input).
    const fresh = { vol, len: n, lastO, lastH, lastL, lastC, lastV, firstO, col: col as LodCol };
    touch(lru, K, fresh);
    return fresh;
  }

  function materialize(col: LodCol, b0: number, bEnd: number): LodBucket[] {       // throwaway objects for the visible window only
    const out = new Array(Math.max(0, bEnd - b0 + 1));
    for (let j = b0, k = 0; j <= bEnd; j++, k++) {
      out[k] = { lo: col.lo[j], hi: col.hi[j], o: col.o[j], h: col.h[j], l: col.l[j], c: col.c[j], v: col.v ? col.v[j] : 0 };
    }
    return out;
  }

  // scale-optim S1: the EXACT visible price band served from the cached level. Interior WHOLE
  // buckets read the columnar h/l; the ≤2 PARTIAL edge buckets (a view edge off a bucket edge)
  // rescan their visible raw bars; a NaN-poisoned bucket (the aggregate seeds h/l from the
  // bucket's FIRST bar — a NaN first bar poisons the whole bucket, while the raw band scan skips
  // NaNs bar-by-bar) is rescued by rescanning ITS raw range. Net: byte-identical lo/hi to the
  // callers' raw per-bar scan MODULO THE SIGN OF ZERO (review p4 LOW: interior whole buckets are
  // taken before the raw edge partials, so a +0/−0 tie can settle on the other signed zero than a
  // strict left-to-right scan would — 4 cases in 23 860 fuzz samples, all `===`-equal; unreachable
  // with price data, where logBand already requires lo > 0),
  // at O(visible buckets + 2K + K·NaNbuckets) instead of O(visible
  // bars) — the fit-all/gesture band stops being the O(N) wall. Returns a REUSED scratch
  // (valid until the next call — consume immediately, never retain: 0 alloc on the gesture
  // path). An all-NaN view returns {lo:∞, hi:−∞} exactly like the raw scan (the callers' own
  // degeneracy checks fire); null = "not served" (precondition/budget/internal miss) and the
  // caller runs its raw scan — the same never-worse stance as buckets(). Same LIVENESS contract
  // as buckets() too: the stamps detect TAIL moves only — arbitrary mid-series in-place mutation
  // requires invalidate(), else interior whole buckets serve the pre-edit values (the raw scan
  // the callers ran before this existed read live columns; the drawn candles were already stale
  // via the same entry, so the served band now simply matches what is drawn).
  const bandScratch = { lo: Infinity, hi: -Infinity };
  function visibleBand(bars: BarStore, vol: Float64Array | null, K: number, viewStart: number, viewEnd: number): { lo: number; hi: number } | null {
    if (!isBarStore(bars) || !Number.isInteger(K) || K < 2) return null;
    const n = bars.length;
    if (n < 1 || !Number.isFinite(viewStart) || !Number.isFinite(viewEnd)) return null;
    if (Math.ceil(n / K) > capFor(n)) return null;
    let s = Math.trunc(viewStart), e = Math.trunc(viewEnd);
    if (s < 0) s = 0;
    if (e > n - 1) e = n - 1;
    if (s > e) return null;
    try {
      const entry = ensureEntry(bars, vol, K, n);
      const col = entry.col;
      const lC = bars.l, hC = bars.h;
      let lo = Infinity, hi = -Infinity;
      const b0 = Math.floor(s / K), b1 = Math.floor(e / K);
      const b0Whole = s === b0 * K;
      const b1Whole = e === Math.min(n - 1, b1 * K + K - 1);
      if (b0 === b1 && !(b0Whole && b1Whole)) {
        for (let i = s; i <= e; i++) { if (lC[i] < lo) lo = lC[i]; if (hC[i] > hi) hi = hC[i]; }   // one partial bucket = the raw window itself
      } else {
        // entry columns are FULL-SERIES (ensureEntry aggregates [0, n−1]) → bucket b IS column index b
        const iw0 = b0Whole ? b0 : b0 + 1, iw1 = b1Whole ? b1 : b1 - 1;
        for (let b = iw0; b <= iw1; b++) {
          const bl = col.l[b], bh = col.h[b];
          if (Number.isNaN(bl) || Number.isNaN(bh)) {
            const lim = Math.min(n - 1, b * K + K - 1);   // NaN-first poisoned bucket → bar-by-bar rescue (raw-scan semantics)
            for (let i = b * K; i <= lim; i++) { if (lC[i] < lo) lo = lC[i]; if (hC[i] > hi) hi = hC[i]; }
          } else {
            if (bl < lo) lo = bl;
            if (bh > hi) hi = bh;
          }
        }
        if (!b0Whole) { const lim = b0 * K + K - 1; for (let i = s; i <= lim; i++) { if (lC[i] < lo) lo = lC[i]; if (hC[i] > hi) hi = hC[i]; } }
        if (!b1Whole) { for (let i = b1 * K; i <= e; i++) { if (lC[i] < lo) lo = lC[i]; if (hC[i] > hi) hi = hC[i]; } }
      }
      bandScratch.lo = lo; bandScratch.hi = hi;
      return bandScratch;
    } catch (_err) {
      stats.fallbacks++;   // a cache-layer bug must never break rendering — the caller's raw scan serves
      return null;
    }
  }

  // Drop-in for aggregateBars(bars, vol, K, renderStart, renderEnd). Returns the windowed buckets
  // as the legacy object array (consumers unchanged); the heavy retained level stays columnar.
  function buckets(bars: BarStore, vol: Float64Array | null, K: number, renderStart: number, renderEnd: number): LodBucket[] {
    // --- guards: anything we don't accelerate degrades to the exact uncached result ---
    if (!isBarStore(bars) || !Number.isInteger(K) || K < 2) { stats.fallbacks++; return aggregate(bars, vol, K, renderStart, renderEnd); }   // DROP S1: store-tag guard (was Array.isArray) — non-stores degrade to the aggregate's own guard → EMPTY, fail-soft as before
    const n = bars.length;
    if (n < 1) return [];
    if (!Number.isFinite(renderStart) || !Number.isFinite(renderEnd)) { stats.fallbacks++; return aggregate(bars, vol, K, renderStart, renderEnd); }
    // Zoomed-in levels (many small buckets) aren't worth a full-series cache — the window is tiny so
    // the windowed scan is already O(window). Never build them; cap keeps cached levels bounded.
    if (Math.ceil(n / K) > capFor(n)) { stats.fallbacks++; return aggregate(bars, vol, K, renderStart, renderEnd); }
    let s = Math.trunc(renderStart), e = Math.trunc(renderEnd);
    if (s < 0) s = 0;
    if (e > n - 1) e = n - 1;
    if (s > e) return [];
    try {
      const entry = ensureEntry(bars, vol, K, n);
      return materialize(entry.col, Math.floor(s / K), Math.floor(e / K));
    } catch (_err) {
      // A cache-layer bug must never break rendering: serve the uncached result.
      stats.fallbacks++;
      return aggregate(bars, vol, K, renderStart, renderEnd);
    }
  }

  return {
    buckets,
    visibleBand,
    // Both doors drop the M4 sidecar too (review p1 F1): since S3 a derived-close columnar level is
    // built FROM the cached M4 selection, so dropping only the value cache would rebuild it off a
    // stale index set — "never different" must hold across BOTH caches or it holds across neither.
    // The M4 cache is module-global (shared with the line emitter and every other cache instance), so
    // this reaches wider than one instance ON PURPOSE: invalidate() is a correctness door, not a hint.
    invalidate(bars?: BarStore) { if (bars) { weak.delete(bars); dropM4Cache(bars); } },
    invalidateAll() { weak = new WeakMap(); dropM4Cache(); },
    // Retained typed-array bytes cached for a series (0 if none) — for tests/ops memory accounting.
    bytesFor(bars: BarStore): number {
      const lru = weak.get(bars);
      if (!lru) return 0;
      let total = 0;
      for (const entry of lru.values()) total += colBytes(entry.col);
      return total;
    },
    bytesPerBucket: BYTES_PER_BUCKET,
    stats() { return { ...stats }; },
  };
}
