// Indicator-series mip cache — per-bucket series values at LOD level K (OPT-1a).
// The indicator twin of lod-cache.js: same WeakMap-keyed, LRU-capped, fail-soft design.
//
// THE PROBLEM IT SOLVES
// At LOD (K>1) every indicator line is decimated to ONE point per bucket: the consumer reads
// the series at the bucket's REPRESENTATIVE INDEX — Math.round(bucket centre) — for every
// bucket of every series on every structural rebuild (the indicators-host registry renderer
// at N-series scale). Those reads stride K bars apart across the
// whole series array (cache-hostile) and re-derive the same representative indices for every
// series and every rebuild. Bucket boundaries are pan-stable (power-of-two K, absolute-index
// alignment — see geometry.js), so the per-bucket value of a series at level K is a STABLE MIP:
// build it once into a dense typed array, then every rebuild is a sequential slice read.
//
// BYTE-IDENTITY CONTRACT (the reason this module is safe to wire into the indicators-host LOD reads)
// values(arr, K)[b] is Object.is-identical to arr[bucketReadIndex(b, K, n)] — the exact read
// the LOD decimation performs (`arr[Math.round((bk.lo + bk.hi) / 2)]`): lodBuckets'
// bk.lo/bk.hi are aggregateBarsColumnar's loIdx = max(0, b·K) / hiIdx = min(n−1, b·K+K−1), and
// bucketCentre below reproduces that formula. The mip stores into a SAME-CONSTRUCTOR typed array,
// so reads round-trip bit-exact (incl. NaN warm-up prefixes — Object.is(NaN, NaN) holds).
// Consumers map a read index back to its bucket with (ri / K) | 0 — exact, because the
// representative index always lies inside its own bucket (round(b·K + (K−1)/2) ≤ b·K+K−1 for K≥2).
//
// DESIGN INVARIANTS (mirrors lod-cache.js)
//   • No leak      — WeakMap<series array, Map<K, level>>; dropping a series GCs its levels.
//                    Indicator arrays are REASSIGNED wholesale by precomputeIndicators (never
//                    mutated in place), so identity keying needs no freshness stamp; a defensive
//                    length check catches hypothetical in-place growth.
//   • Bounded mem  — a level is cached only if ceil(n/K) ≤ the bucket budget (an explicit
//                    maxBucketsPerLevel option, else the shared n-scaled lodMaxBuckets(n));
//                    per-series LRU caps retained levels. Zoomed-in levels fall back to direct
//                    reads (cheap).
//   • Fail-soft    — ANY precondition miss returns null; the caller keeps its direct-read path.
//                    Only typed-array series are accelerated (the production shape — Float32Array
//                    from indicators/lib; plain Arrays, e.g. test fixtures with null holes, would
//                    coerce null→0 in typed storage and BREAK Number.isFinite gates → null).
//
// CONSUMERS: the indicators-host registry-driven N-series renderer (import this module directly)
// via the shared render-singletons `indicatorMips` cache (indicators-host.ts → indicatorMips.values);
// the perf harness (.scratch_review/bench/svg-harness.html) mirrors that
// consumption so PART-2 bench cells measure the production shape.

import { lodMaxBuckets } from './geometry.ts';   // the ONE n-scaled level budget (scale-optim S1 review p1 LOW-1 — a third cache stuck on the absolute cap would drop indicators to uncached O(window) rescans at intermediate zooms on >33.5M-bar series while the candle/M4 levels ride theirs)

export const DEFAULT_MAX_LEVELS_PER_SERIES = 6;
// (The default bucket budget is the shared lodMaxBuckets(n) — identical to the candle LOD cache
// + the M4 sidecar, byte-identical below ~33.5M bars; an explicit maxBucketsPerLevel option pins
// exact boundaries for tests. The old DEFAULT_MAX_BUCKETS_PER_LEVEL constant is gone — S1 p3-L1.)

type NumericTypedArray = Float64Array | Float32Array | Int32Array | Uint32Array | Int16Array | Uint16Array | Int8Array | Uint8Array | Uint8ClampedArray;

/**
 * The production indicator-series shape: a numeric typed array (Float32Array from
 * indicators/lib). DataView is a view but not an indexable series → excluded.
 */
function isNumericTypedArray(a: unknown): a is NumericTypedArray {
  return ArrayBuffer.isView(a) && !(a instanceof DataView);
}

// Absolute bucket b's FRACTIONAL centre at level K over an n-bar series — the x the decimated
// line point lands on (NOT rounded: rounding would shift the line +½ bar off the candle buckets).
// Exactly (bk.lo + bk.hi) / 2 for the aggregateBarsColumnar bucket: lo = max(0, b·K),
// hi = min(n−1, b·K+K−1).
export function bucketCentre(b: number, K: number, n: number): number {
  const lo = Math.max(0, b * K);
  const hi = Math.min(n - 1, b * K + K - 1);
  return (lo + hi) / 2;
}

// The bar a bucket's line point SAMPLES — Math.round of the fractional centre, the exact
// read index the LOD decimation derives from a lodBuckets entry.
export function bucketReadIndex(b: number, K: number, n: number): number {
  return Math.round(bucketCentre(b, K, n));
}

interface IndicatorMipCacheOptions {
  maxLevelsPerSeries?: number;
  maxBucketsPerLevel?: number;
}

/** A cached LOD level: the source length it was built for + the dense per-bucket values. */
interface MipLevel {
  n: number;
  vals: NumericTypedArray;
}

export function createIndicatorMipCache(options: IndicatorMipCacheOptions = {}) {
  const MAX_LEVELS = Math.max(1, options.maxLevelsPerSeries ?? DEFAULT_MAX_LEVELS_PER_SERIES);
  const FIXED_MAX_BUCKETS = options.maxBucketsPerLevel != null ? Math.max(1, options.maxBucketsPerLevel) : null;   // tests pin exact refusal boundaries; the default is the shared n-scaled budget

  // series array → Map<K, { n, vals }>. Insertion-ordered Map doubles as the LRU recency list.
  let weak = new WeakMap<NumericTypedArray, Map<number, MipLevel>>();
  const stats = { builds: 0, hits: 0, fallbacks: 0, evictions: 0 };

  function touch(lru: Map<number, MipLevel>, K: number, level: MipLevel) {
    lru.delete(K);
    lru.set(K, level);
    while (lru.size > MAX_LEVELS) {
      lru.delete(lru.keys().next().value!);                    // in the while(size>MAX) eviction loop the map is non-empty → the oldest key is defined
      stats.evictions++;
    }
  }

  // Dense per-absolute-bucket values of `arr` at level K: a same-constructor typed array of
  // length ceil(n/K), vals[b] = arr[bucketReadIndex(b, K, n)]. Returns null (caller falls back
  // to direct reads) when: K is not an integer ≥2, arr is not a typed array, the series is
  // empty, or the level would exceed the bucket cap (zoomed-in levels — the direct windowed
  // reads are already cheap there).
  function values(arr: unknown, K: number): NumericTypedArray | null {
    if (!Number.isInteger(K) || K < 2) { stats.fallbacks++; return null; }
    if (!isNumericTypedArray(arr)) { stats.fallbacks++; return null; }
    const n = arr.length;
    if (n < 1) { stats.fallbacks++; return null; }
    const B = Math.ceil(n / K);
    if (B > (FIXED_MAX_BUCKETS ?? lodMaxBuckets(n))) { stats.fallbacks++; return null; }
    let lru = weak.get(arr);
    if (!lru) { lru = new Map(); weak.set(arr, lru); }
    const level = lru.get(K);
    if (level && level.n === n) {
      stats.hits++;
      touch(lru, K, level);
      return level.vals;
    }
    const Ctor = arr.constructor as { new (length: number): NumericTypedArray };
    const vals = new Ctor(B);
    const half = (K - 1) / 2;                       // centre offset for the K-aligned buckets
    const lastFull = Math.min(B - 1, Math.floor((n - 1 - (K - 1)) / K)); // last bucket NOT clamped by n−1
    for (let b = 0; b <= lastFull; b++) vals[b] = arr[Math.round(b * K + half)];
    for (let b = Math.max(0, lastFull + 1); b < B; b++) vals[b] = arr[bucketReadIndex(b, K, n)];
    stats.builds++;
    touch(lru, K, { n, vals });
    return vals;
  }

  return {
    values,
    invalidate(arr: NumericTypedArray) { if (arr) weak.delete(arr); },
    invalidateAll() { weak = new WeakMap(); },
    // Retained typed-array bytes cached for a series (0 if none) — tests/ops accounting.
    bytesFor(arr: NumericTypedArray) {
      const lru = weak.get(arr);
      if (!lru) return 0;
      let total = 0;
      for (const level of lru.values()) total += level.vals.byteLength;
      return total;
    },
    stats() { return { ...stats }; },
  };
}
