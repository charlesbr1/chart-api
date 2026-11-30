// src/chart-render/m4-buckets.ts — the LINE series' M4 decimation sidecar (P4.2 · DESIGN-display §14 D1).
//
// At lodK>1 the line does NOT draw one representative point per bucket (the 2D pane-line mip) and does
// NOT draw a 2-value h/l envelope (the shape D1 explicitly rejects — it loses inter-bucket connectivity
// and h/l ORDER). It draws TRUE M4: per absolute-anchored bucket, the FIRST bar, the min and max bars in
// INDEX order, and the LAST bar — deduplicated, ascending — so the polyline preserves the shape of the
// data at any zoom and buckets connect naturally (last index of bucket b and first of b+1 are adjacent).
//
// This module caches the SELECTED BAR INDICES per (store, K) — positions only, never values: the store's
// live tail mutates in place (o=h=l=c on the derived close-store), so values are read fresh at pack time.
//   ⚠ That last sentence is true of THIS module and no longer true of its consumers. Since scale-optim
//   S3, lod-cache's deriveCloseColumnar builds a VALUE level out of this index set, so a selection that
//   went stale is no longer healed by re-reading values downstream — see the open residual in
//   docs/HANDOFF-scale-optim.md §0 (p5 MED-2), which is exactly this seam.
// Cache discipline mirrors lod-cache.ts: a WeakMap keyed on the BarStore (dropping a store GC's its
// levels — the REASSIGN liveness model a fresh derived store rides automatically), an insertion-ordered
// inner Map as the per-store LRU over MAX_LEVELS, an n-scaled bucket BUDGET (`lodMaxBuckets`, whose
// floor is M4_MAX_BUCKETS), and a TAIL REFRESH that recomputes only the trailing bucket(s) on a
// same-shape live tick (length grew / last close moved), re-collecting that range's gap breaks in the
// same read so the level and the gap index never disagree.
//
// THE PYRAMID (S3, DESIGN-display §7.4). A full build is ONE fused scan — M4 selection and gap breaks
// collected in a single pass, two-tier so the finite bulk streams. A miss above a cached level does NOT
// rescan: `mergeLevel` folds level K into 2K in O(buckets), and `m4Level`'s ancestor walk sources from
// the nearest usable ancestor while TOUCHING every one it passes (deepest last), so the one O(N)
// artifact — the base — is the last thing the LRU ever evicts. A tail-drifted ancestor is repaired,
// not rebuilt. `prewarmM4Base` warms that base off the hot path for huge BYO series; `dropM4Cache` is
// the invalidation door lod-cache calls from both of its own; `m4Stats` reports which paths ran.
//
// GAP SIDECAR (D1 test j — "NaN/gap splits the run"): selection alone CANNOT carry a hole — scanBucket
// filters non-finite closes, so `idx` never contains a NaN index and an emitter walking `idx` would
// bridge the gap that the K=1 per-bar walk breaks (a topology POP across the LOD threshold, violating
// D1 test d). `gapBreaks(store)` therefore caches the ascending non-finite-close indices ONCE PER STORE
// (K-independent — gaps are a property of the data, not of the level), same stamps discipline as the
// levels; the emitter breaks a segment whenever a cached break falls BETWEEN two consecutive selected
// indices — exact K=1 run topology, valid precisely BECAUSE D1's emission is index-ordered.
//
// Tier: T0 (chart-render) — imports only sibling T0 leaves. Pure + node-testable.

import { isBarStore, type BarStore } from './bar-store.ts';
import { lodMaxBuckets } from './geometry.ts';   // the ONE bucket-budget formula (shared with lod-cache — scale-optim S1)

/** LRU ceiling per store — matches lod-cache's DEFAULT_MAX_LEVELS_PER_SERIES. */
export const M4_MAX_LEVELS = 6;
/** The ABSOLUTE FLOOR of the level budget (the working budget is `lodMaxBuckets(n)` — n-scaled
 *  above ~33.5M bars so a fit-all level at bench scale stays cacheable; beyond the budget,
 *  callers fall back uncached). Exported as the floor half of the formula; a test pins it EQUAL to
 *  `lodMaxBuckets` below the n-scaling knee, so this constant and geometry's cannot drift apart. */
export const M4_MAX_BUCKETS = 32768;
/** Below this the base scan is already sub-frame, so warming it off the hot path buys nothing —
 *  the arming gate in chart/index and `prewarmM4Base`'s own belt read the SAME number (review p4
 *  LOW-3: they used to be two independent literals, so changing one half-changed the policy). */
export const M4_PREWARM_MIN_BARS = 2_000_000;

interface M4Level {
  len: number;          // store length at (re)build — length changes drive the tail refresh
  firstC: number;       // identity stamp: a different series reusing the same store shape rebuilds
  lastC: number;        // the forming bar's close at the last build — a live tick moves it
  idx: Int32Array;      // ascending, deduped selected bar indices over the WHOLE series
  bucketOf: Int32Array; // per bucket b: the offset into idx where bucket b's points start (len B+1, prefix table)
}

let weak = new WeakMap<BarStore, Map<number, M4Level>>();
const stats = { builds: 0, merges: 0, tailRefreshes: 0, gapScans: 0 };
/** Observability (tests/ops — the lod-cache stats idiom): full fused scans vs O(B) pyramid
 *  merges vs O(tail) refreshes since the last reset, plus the STANDALONE gap scans a build's
 *  seeding was supposed to make unnecessary (a build followed by gapBreaks must leave it at 0 —
 *  that is what pins the seeding, which is otherwise invisible in the returned value). */
export function m4Stats(): { builds: number; merges: number; tailRefreshes: number; gapScans: number } { return { ...stats }; }

interface GapIndex {
  len: number;          // store length at (re)build
  firstC: number;       // identity stamp (a different series on the same shape rebuilds)
  lastC: number;        // the forming bar's close at the last build (a live tick moves it)
  breaks: Int32Array;   // ascending indices of every NON-FINITE close over the whole series
}

let weakGaps = new WeakMap<BarStore, GapIndex>();
const NO_BREAKS = new Int32Array(0);

/** Scan ONE bucket [lo..hi] of the close column → the deduped ascending M4 indices, pushed onto out,
 *  AND (review p3) the bucket's non-finite indices pushed onto `breaks` — the same fusion the full
 *  build does, for the same reason: the level and the gap index must be recomputed from ONE read of
 *  the same range, or they end up asserting different staleness windows (see refreshTail). */
function scanBucket(c: Float64Array, lo: number, hi: number, out: number[], breaks: number[]): void {
  let minI = -1, maxI = -1, minV = Infinity, maxV = -Infinity;
  let firstI = -1, lastI = -1;
  for (let i = lo; i <= hi; i++) {
    const v = c[i];
    if (!Number.isFinite(v)) { breaks.push(i); continue; }   // NaN/±Inf bars never become points — the HOLE itself rides the gapBreaks sidecar (selection cannot carry it)
    if (firstI < 0) firstI = i;
    lastI = i;
    if (v < minV) { minV = v; minI = i; }
    if (v > maxV) { maxV = v; maxI = i; }
  }
  if (firstI < 0) return;                              // an all-NaN bucket emits nothing
  // first → min/max INDEX-ORDERED → last, deduped ascending (D1's exact point set)
  const a = Math.min(minI, maxI), b = Math.max(minI, maxI);
  let prev = -1;
  for (const i of [firstI, a, b, lastI]) {
    if (i > prev) { out.push(i); prev = i; }
  }
}

/** The FULL-series build — ONE fused scan (S3, DESIGN-display §7.4/§14 D1): M4 selection + the
 *  gap-break collection in a single read of the column (was a scanBucket walk PLUS a second
 *  full-column gapBreaks pass), writing into an EXACT-capacity Int32Array (≤4/bucket, ≤n total —
 *  no number[] churn). Also SEEDS the gap cache with the same stamps, so the emitter's
 *  gapBreaks() right after is a cache hit, never a second O(N) scan.
 *
 *  TWO-TIER inner loop (the ~0.8 ns/elem shape — a naive per-element Number.isFinite+state loop
 *  measured ~5× slower than the tight compare chain at 200M): the FAST tier selects with raw
 *  comparisons only — a NaN self-compares false, so it is excluded from first/last (`v !== v`
 *  branch, which also collects the gap index in the same read) AND loses every min/max compare
 *  naturally. ±Infinity is the one value the fast tier mis-selects (it always surfaces as the
 *  bucket min or max by construction) — the per-bucket finite CHECK catches exactly that and
 *  reruns the bucket through the old exact isFinite selection (breaks for that bucket truncated
 *  + re-collected, so ±Inf lands in the gap index too). Byte-parity with the old scanBucket on
 *  every input, at streaming speed on the NaN-free/finite bulk. */
function buildLevel(bars: BarStore, K: number): M4Level {
  const n = bars.length, c = bars.c;
  const B = Math.ceil(n / K);
  // EXACT capacity, never a clamp: a bucket emits ≤4 indices AND ≤ its own finite-cell count, and the
  // buckets partition [0,n) — so w ≤ min(4B, n) is a theorem, not a hope (m4Level refuses n ≤ 0).
  const idx = new Int32Array(Math.min(4 * B, n));
  const bucketOf = new Int32Array(B + 1);
  const breaks: number[] = [];                       // non-finite indices — rare in practice (the old gapBreaks acc shape)
  let w = 0;
  for (let b = 0; b < B; b++) {
    bucketOf[b] = w;
    const start = b * K, end = Math.min(n, start + K);
    const bucketBreaks = breaks.length;                // rewind point for the ±Inf slow redo
    let firstI = -1, lastI = -1, minI = -1, maxI = -1, minV = Infinity, maxV = -Infinity;
    // first: advance to the bucket's first self-equal cell (NaN prefix → gaps), so the HOT loop
    // below carries no per-element first/last bookkeeping — min/max compares only.
    let i = start;
    for (; i < end; i++) { const v = c[i]; if (v === v) break; breaks.push(i); }
    if (i < end) {
      firstI = i; minI = i; maxI = i; minV = c[i]; maxV = c[i];
      for (i++; i < end; i++) {
        const v = c[i];
        if (v !== v) { breaks.push(i); continue; }     // NaN: a gap — excluded from selection in the same read
        if (v < minV) { minV = v; minI = i; }
        if (v > maxV) { maxV = v; maxI = i; }
      }
      let j = end - 1;                                 // last: walk back to the last self-equal cell (its trailing NaNs were collected forward)
      while (c[j] !== c[j]) j--;
      lastI = j;
    }
    if (firstI >= 0 && !(minV > -Infinity && maxV < Infinity)) {
      // a ±Inf reached min or max (it always does when present) → exact slow redo of THIS bucket
      breaks.length = bucketBreaks;
      firstI = -1; lastI = -1; minI = -1; maxI = -1; minV = Infinity; maxV = -Infinity;
      for (let i = start; i < end; i++) {
        const v = c[i];
        if (!Number.isFinite(v)) { breaks.push(i); continue; }
        if (firstI < 0) firstI = i;
        lastI = i;
        if (v < minV) { minV = v; minI = i; }
        if (v > maxV) { maxV = v; maxI = i; }
      }
    }
    if (firstI >= 0) {                                 // flush: first → min/max index-ordered → last, dedup ascending
      const a = minI < maxI ? minI : maxI, z = minI < maxI ? maxI : minI;
      let prev = firstI;
      idx[w++] = firstI;
      if (a > prev) { idx[w++] = a; prev = a; }
      if (z > prev) { idx[w++] = z; prev = z; }
      if (lastI > prev) idx[w++] = lastI;
    }
  }
  bucketOf[B] = w;
  weakGaps.set(bars, { len: n, firstC: c[0], lastC: c[n - 1], breaks: breaks.length ? Int32Array.from(breaks) : NO_BREAKS });
  return { len: n, firstC: c[0], lastC: c[n - 1], idx: idx.slice(0, w), bucketOf };
}

/** Derive level 2K by MERGING the fresh level K (S3 — §7.4 "built as a pyramid, level 2K merged
 *  from K, O(N/K) total per level instead of O(N)"): each parent bucket folds its two children's
 *  ≤4 selected indices, values read fresh off the close column. Iterating child 0 then child 1 in
 *  ascending index order with STRICT </> comparisons reproduces the raw scan's first-occurrence
 *  rule exactly (a child selects ITS first occurrence of its min; the parent's first occurrence
 *  of the global min is therefore among the selected — byte-identical to a direct build, pinned
 *  metamorphically incl. NaN shapes). */
function mergeLevel(child: M4Level, bars: BarStore, K2: number): M4Level {
  const n = bars.length, c = bars.c;
  const B2 = Math.ceil(n / K2);
  const cIdx = child.idx, cOf = child.bucketOf;
  const childB = cOf.length - 1;
  const idx = new Int32Array(Math.min(4 * B2, n));   // exact — same theorem as buildLevel's
  const bucketOf = new Int32Array(B2 + 1);
  let w = 0;
  for (let b = 0; b < B2; b++) {
    bucketOf[b] = w;
    const l1 = 2 * b + 1;
    const s0 = cOf[2 * b], e0 = cOf[2 * b + 1];
    const s1 = l1 < childB ? cOf[l1] : 0, e1 = l1 < childB ? cOf[l1 + 1] : 0;
    let firstI = -1, lastI = -1, minI = -1, maxI = -1, minV = Infinity, maxV = -Infinity;
    for (let j = s0; j < e0; j++) {
      const i = cIdx[j], v = c[i];
      if (firstI < 0) firstI = i;
      lastI = i;
      if (v < minV) { minV = v; minI = i; }
      if (v > maxV) { maxV = v; maxI = i; }
    }
    for (let j = s1; j < e1; j++) {
      const i = cIdx[j], v = c[i];
      if (firstI < 0) firstI = i;
      lastI = i;
      if (v < minV) { minV = v; minI = i; }
      if (v > maxV) { maxV = v; maxI = i; }
    }
    if (firstI >= 0) {
      const a = minI < maxI ? minI : maxI, z = minI < maxI ? maxI : minI;
      let prev = firstI;
      idx[w++] = firstI;
      if (a > prev) { idx[w++] = a; prev = a; }
      if (z > prev) { idx[w++] = z; prev = z; }
      if (lastI > prev) idx[w++] = lastI;
    }
  }
  bucketOf[B2] = w;
  return { len: n, firstC: c[0], lastC: c[n - 1], idx: idx.slice(0, w), bucketOf };
}

/** Same-shape tail refresh: rescan from the OLD last bucket onward — a live tick moves only the forming
 *  bucket, but a burst append can COMPLETE the old last bucket and mint new ones behind it (the multi-new-
 *  bucket append hazard); everything strictly BEFORE the old last bucket is immutable.
 *
 *  That window is WIDER than gapBreaks' own ([len−1, n)), and review p3 showed what the difference
 *  costs: a close inside the level's tail window flipping non-finite left a level that correctly
 *  dropped the point paired with a gap index that had never heard of it — and the emitter then bridged
 *  a hole the K=1 walk breaks (wrong pixels), while deriveCloseColumnar, which reads the gap index to
 *  decide whether a bucket needs the canonical rerun, served numbers where the canonical scan says NaN.
 *  Uniform staleness is the module's documented deal; INCOHERENCE is not. So the refresh now recomputes
 *  the gap index over exactly the range it rescans, collected in the SAME read (scanBucket's `breaks`
 *  out-param) — zero extra passes, and the two artifacts assert one window. */
function refreshTail(level: M4Level, bars: BarStore, K: number): M4Level {
  const n = bars.length;
  const oldLastB = Math.floor((level.len - 1) / K);
  const newB = Math.ceil(n / K);
  const keepUpTo = level.bucketOf[oldLastB];
  const acc: number[] = [];
  const breaks: number[] = [];
  const bucketStarts: number[] = [];
  const from = oldLastB * K;
  for (let b = oldLastB; b < newB; b++) {
    bucketStarts.push(keepUpTo + acc.length);
    scanBucket(bars.c, b * K, Math.min(n - 1, b * K + K - 1), acc, breaks);
  }
  regapFrom(bars, from, n, breaks);
  const idx = new Int32Array(keepUpTo + acc.length);
  idx.set(level.idx.subarray(0, keepUpTo));
  for (let i = 0; i < acc.length; i++) idx[keepUpTo + i] = acc[i];
  const bucketOf = new Int32Array(newB + 1);
  bucketOf.set(level.bucketOf.subarray(0, oldLastB));
  for (let b = oldLastB; b < newB; b++) bucketOf[b] = bucketStarts[b - oldLastB];
  bucketOf[newB] = idx.length;
  return { len: n, firstC: bars.c[0], lastC: bars.c[n - 1], idx, bucketOf };
}

/**
 * The selected M4 bar indices for (store, K) over the WHOLE series (windowing is the caller's — snap the
 * emit range OUT to bucket edges and binary-search `idx`, exactly like the candle pack's absolute buckets).
 * K must be an integer ≥ 2 and the level within budget — else null (caller falls back to a raw scan; the
 * never-throw stance of lod-cache.buckets()).
 */
export function m4Level(bars: BarStore, K: number): { idx: Int32Array; bucketOf: Int32Array } | null {
  if (!isBarStore(bars) || !Number.isInteger(K) || K < 2) return null;
  const n = bars.length;
  if (n <= 0 || Math.ceil(n / K) > lodMaxBuckets(n)) return null;
  let lru = weak.get(bars);
  if (!lru) { lru = new Map(); weak.set(bars, lru); }
  let level = lru.get(K);
  if (level) {
    const sameSeries = Object.is(level.firstC, bars.c[0]);       // Object.is: a NaN stamp must MATCH a NaN close (=== would rebuild every pack)
    if (sameSeries && level.len === n && Object.is(level.lastC, bars.c[n - 1])) {
      lru.delete(K); lru.set(K, level);                // LRU touch (insertion order = recency)
      return level;
    }
    if (sameSeries && n >= level.len) {
      level = refreshTail(level, bars, K);             // append / last-bar move → last-bucket recompute only
      stats.tailRefreshes++;
      lru.delete(K); lru.set(K, level);
      return level;
    }
  }
  // S3 pyramid: a MISS derives from a cached pow2-related ANCESTOR by an O(B·levels) merge cascade
  // (§7.4's "level 2K merged from K") instead of re-scanning the whole column; else the fused full
  // scan. Intermediate cascade levels are TRANSIENT — an O(B) recompute on demand, so losing one
  // costs microseconds.
  // Three properties, each bought by a review finding:
  //  • SOURCE nearest, TOUCH all (p2 MED-2). The nearest usable ancestor is the cheapest cascade, but
  //    touching only IT let the base — the one O(N) artifact — age out: a zoom-out sweep longer than
  //    the 6-slot LRU evicted it, so zooming back in paid the full rescan again (the W4 hitch, ~25 ms
  //    @10M). The walk now re-touches EVERY usable ancestor it passes, deepest last, so recency runs
  //    coarse→fine and the victim is the COARSEST resident level — the cheapest to re-derive, since
  //    re-deriving level K from its resident half folds O(n/K) buckets, smallest at the coarse end.
  //    (Exception, review p3: a tail REPAIR stores its source back afterwards, promoting it, so on a
  //    ticking sweep the victim is the second-coarsest. The base is still protected — it stays ahead
  //    of every level the repair did not touch — and both candidates are coarse, so this is a naming
  //    nuance, not a policy hole.) Two alternatives were measured at 100M rather than argued:
  //    re-sourcing from the DEEPEST re-folds the whole chain per request (~9× the transient bytes on
  //    a 200M sweep, ~33 MB vs ~3.7 MB); touching source+deepest only is ~15× cheaper on wheel jitter
  //    (0.017 vs 0.252 ms/step) but ~23× dearer on a full in/out sweep (1.71 vs 0.073 ms/step). We
  //    optimise the TAIL, not the mean — W4 was a max-latency wall — and this policy's worst step
  //    (0.252 ms) beats that alternative's worst (1.71 ms) by ~7×. Both are far under a frame; the
  //    thing neither must ever do is fall back to a BUILD, and only touch-all provably never does.
  //  • USABLE, not byte-fresh (p1 F4). A same-series ancestor whose only drift is the TAIL (a forming
  //    tick moved lastC, or bars were appended in place) is repaired by the SAME refreshTail the hit
  //    path uses — O(K) plus one idx copy — and stored back. Demanding an exact stamp match made the
  //    pyramid disengage after a SINGLE live tick and pay the O(N) rescan inside the gesture frame.
  //  • BUDGETED (p2 LOW-2). An ancestor finer than the level budget is refused, exactly as m4Level
  //    refuses to BUILD one: a store grown in place past its cached base's budget could otherwise
  //    resurrect a 61×-over-budget level and cascade from it — byte-identical, but measured 10×
  //    slower than the direct build and retaining ~24 MB the memory bound says is not there.
  //    ceil(n/k2) only grows as the walk descends, so the first refusal ends the walk.
  // The base-protection guarantee is CONDITIONAL ON A POW2 K LADDER (which `geometry.lodStep` is, and
  // is the only prod source of K): an odd K walks no ancestors at all, so six odd requests in a row
  // would flush the base like any other entry (review p3 LOW). A future non-pow2 K source has to
  // revisit this walk, not just this comment.
  let srcK = 0, srcLevel: M4Level | undefined, srcStale = false;
  const budget = lodMaxBuckets(n);
  for (let k2 = K; k2 % 2 === 0 && k2 >= 4; ) {
    k2 >>= 1;
    if (Math.ceil(n / k2) > budget) break;
    const cand = lru.get(k2);
    if (!cand || !Object.is(cand.firstC, bars.c[0])) continue;                        // absent, or a different series — never a source
    const fresh = cand.len === n && Object.is(cand.lastC, bars.c[n - 1]);
    if (!fresh && n < cand.len) continue;                                             // a SHRINK is a discontinuity, not a tail drift
    if (!srcLevel) { srcLevel = cand; srcK = k2; srcStale = !fresh; }                 // nearest = the cheapest cascade
    lru.delete(k2); lru.set(k2, cand);                                                // …but every usable ancestor stays hot, the base last of all
  }
  if (srcLevel) {
    let src = srcLevel;
    if (srcStale) { src = refreshTail(src, bars, srcK); stats.tailRefreshes++; lru.delete(srcK); lru.set(srcK, src); }   // the repair is stored back
    let cur = src, curK = srcK;
    while (curK < K) { cur = mergeLevel(cur, bars, curK * 2); curK *= 2; stats.merges++; }
    level = cur;
  } else {
    level = buildLevel(bars, K); stats.builds++;
  }
  lru.delete(K); lru.set(K, level);
  while (lru.size > M4_MAX_LEVELS) { const oldest = lru.keys().next().value as number; lru.delete(oldest); }
  return level;
}

/** Prewarm the PYRAMID BASE for a huge series (S3): build the FINEST cacheable level (the
 *  smallest pow2 K whose full-series bucket count fits the budget) off the hot path — an idle
 *  callback after ingest/first paint. Every later zoom level then derives in O(B) merge
 *  cascades (the ancestor walk above, which TOUCHES every usable ancestor it passes, deepest last —
 *  so this base, once warm, stays warm; it SOURCES from the nearest), and no zoom pays the O(N) scan
 *  inside a gesture frame. No-op when the
 *  store is small (the scan is already sub-frame) or invalid. It does NOT check residency — an
 *  already-warm base returns its K, not 0 (review p7).
 *  NOTE this is a SECOND full scan when a level was already built at paint time: decimation only
 *  goes coarser, so a resident fit-all level can never seed a finer base. That is the deliberate
 *  trade — one extra O(N) pass in IDLE time buys every later zoom, in a gesture frame, for O(B).
 *  Returns the K it warmed (0 = no-op) — observability/tests. */
export function prewarmM4Base(bars: BarStore, minN = M4_PREWARM_MIN_BARS): number {
  if (!isBarStore(bars)) return 0;
  const n = bars.length;
  if (n < minN) return 0;
  const budget = lodMaxBuckets(n);
  let K = 2;
  while (Math.ceil(n / K) > budget) K *= 2;
  return m4Level(bars, K) ? K : 0;
}

function scanBreaks(c: Float64Array, from: number, to: number, out: number[]): void {
  stats.gapScans++;
  for (let i = from; i < to; i++) if (!Number.isFinite(c[i])) out.push(i);
}

/** Splice an ALREADY-COLLECTED set of breaks for `[from, n)` into the cached gap index (review p3 —
 *  the tail refresh's half of "one staleness window"). Keeps every break strictly before `from`,
 *  replaces the rest, restamps. A missing / foreign-series index is left alone: gapBreaks rebuilds it
 *  from scratch on demand, which is at least as fresh. No scan happens here — the caller already read
 *  the range.
 *
 *  KEEPING a prefix is only sound if the cached index actually COVERS it (review p4 MED-1): an index
 *  built at a SHORTER length knows nothing about `[hit.len, from)`, so splicing onto it would stamp a
 *  never-scanned range as fresh — and deriveCloseColumnar, which reads this index to decide whether a
 *  bucket needs the canonical rerun, would then take the all-finite branch over a poisoned bucket and
 *  serve numbers where the canonical scan says NaN. Dropping the index is the safe move: gapBreaks
 *  rebuilds it whole on the next call, which is the same fallback the missing-index case already uses. */
function regapFrom(bars: BarStore, from: number, n: number, fresh: number[]): void {
  const hit = weakGaps.get(bars);
  const c = bars.c;
  if (!hit || !Object.is(hit.firstC, c[0])) return;
  if (from > hit.len) { weakGaps.delete(bars); return; }      // the retained prefix was never scanned — refuse to vouch for it
  const keep = lowerBound(hit.breaks, from);
  if (keep === hit.breaks.length && fresh.length === 0) {   // nothing before, nothing after → restamp in place, 0 alloc
    hit.len = n; hit.lastC = c[n - 1];
    return;
  }
  const breaks = new Int32Array(keep + fresh.length);
  breaks.set(hit.breaks.subarray(0, keep));
  for (let i = 0; i < fresh.length; i++) breaks[keep + i] = fresh[i];
  weakGaps.set(bars, { len: n, firstC: c[0], lastC: c[n - 1], breaks });
}

/**
 * The ascending non-finite-close indices for `bars`, cached per STORE (K-independent). Same stamps
 * discipline as the levels: identical shape reuses; a same-series append/last-move keeps every break
 * strictly before the OLD forming bar (immutable committed prefix) and rescans [oldLen−1, n) — the
 * old forming bar may have flipped finiteness on commit; anything else rebuilds. Never throws; a
 * non-store returns the empty index (the caller's raw scan breaks gaps natively).
 *
 * COUPLING (review p3): a level's tail refresh rescans a WIDER range than this ([oldLastBucket·K, n)),
 * and pushes what it finds back here via regapFrom — so whichever ran last, the index is at least as
 * fresh as every refreshed level and the two can never disagree about the same series.
 *
 * MEMORY: this index is O(#non-finite closes), K-independent, and — unlike the levels — bounded by
 * nothing but the data (20 MB at n=10M with half the closes NaN; the transient `number[]` the fused
 * build accumulates it in peaks several times that). It is NOT covered by lod-cache's documented
 * per-level bound, and NOT counted by its bytesFor(). Real series have a handful of gaps, so this is
 * a stated limit rather than a live problem — but a synthetic gap-heavy series is the shape to watch.
 */
export function gapBreaks(bars: BarStore): Int32Array {
  if (!isBarStore(bars)) return NO_BREAKS;
  const n = bars.length, c = bars.c;
  if (n <= 0) return NO_BREAKS;
  const hit = weakGaps.get(bars);
  if (hit && Object.is(hit.firstC, c[0])) {                      // Object.is: NaN stamps must match (=== would refresh/realloc every pack on a NaN forming bar)
    if (hit.len === n && Object.is(hit.lastC, c[n - 1])) return hit.breaks;
    if (n >= hit.len) {
      const keep = lowerBound(hit.breaks, hit.len - 1);   // breaks < oldLen−1 are committed-immutable
      const acc: number[] = [];
      scanBreaks(c, hit.len - 1, n, acc);
      if (keep === hit.breaks.length && acc.length === 0) {
        // no-change fast path (THE common case: a gap-free live store ticks every bar) — restamp
        // in place, zero alloc (the data-path discipline; the array identity also stays stable
        // for any consumer that keys on it)
        hit.len = n; hit.lastC = c[n - 1];
        return hit.breaks;
      }
      const breaks = new Int32Array(keep + acc.length);
      breaks.set(hit.breaks.subarray(0, keep));
      for (let i = 0; i < acc.length; i++) breaks[keep + i] = acc[i];
      const g = { len: n, firstC: c[0], lastC: c[n - 1], breaks };
      weakGaps.set(bars, g);
      return breaks;
    }
  }
  const acc: number[] = [];
  scanBreaks(c, 0, n, acc);
  const g = { len: n, firstC: c[0], lastC: c[n - 1], breaks: acc.length ? Int32Array.from(acc) : NO_BREAKS };
  weakGaps.set(bars, g);
  return g.breaks;
}

/** First position in ascending `a` whose value is ≥ `v` (a.length when none). */
export function lowerBound(a: Int32Array, v: number): number {
  let lo = 0, hi = a.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < v) lo = m + 1; else hi = m; }
  return lo;
}

/**
 * Drop the cached levels + gap index for ONE store, or (no argument) for every store.
 *
 * This is the M4 half of lod-cache's `invalidate()` (review p1 F1). The levels cache INDICES while
 * the columnar level caches VALUES, and since S3 the derived-close columnar READS the selection —
 * so a caller who rewrites history in place and invalidates the bucket cache must drop this one in
 * the same breath, or the "the cache can only ever be faster, never different" invariant is void
 * (a rebuilt columnar level would take min/max off a pre-edit selection). lod-cache calls this from
 * both invalidate() and invalidateAll(); nothing else should need it.
 * Stats are NOT reset (they measure work done, not residency) — `resetM4Cache` is the test seam.
 */
export function dropM4Cache(bars?: BarStore): void {
  if (bars) { weak.delete(bars); weakGaps.delete(bars); return; }
  weak = new WeakMap(); weakGaps = new WeakMap();
}

/** Test seam: drop every cached level + gap index AND zero the counters. */
export function resetM4Cache(): void { dropM4Cache(); stats.builds = 0; stats.merges = 0; stats.tailRefreshes = 0; stats.gapScans = 0; }
