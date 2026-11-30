// src/core/stats-cache.ts — S-STATS Layer 2: a byte-budgeted LRU that wraps the PURE Layer-1 distribution
// builders so two drawings (or six tools) of the same (symbol, TF, metric, params) at the same closed-bar
// boundary don't each rebuild the same distribution. It borrows ONLY the ordered-Map-LRU idiom from
// chart-render/lod-cache.js (insertion-ordered Map = recency list; touch = delete+set; evict the oldest) —
// NOT its WeakMap keying or tail-refresh (those are geometry-specific).
//
// THE FROZEN KEY (sign-off contract, docs/DESIGN-s-stats.md §6) — statsCacheKey({...}):
//   (symbol, TF, metricId, params, scaleMode?, lastClosedBar)
// `lastClosedBar` is the invalidation trigger: a closed-bar append grows it → a fresh key → a miss → rebuild;
// a still-forming bar leaves it unchanged → repeated ticks within one bar HIT. `params` carries the per-tool
// payload (horizon, atrPeriod, the #92 user level price, the #95 terminationRuleId, …) so anchored tools key
// correctly. `scaleMode` enters ONLY for axis-sensitive metrics (most stats metrics are axis-intrinsic).
//
// PURE / DI: the cache reads NO clock. The caller computes `lastClosedBar` from the injected `nowSec` and puts
// it in the key — so the engine's closed-bars-only / deterministic-test contract is never broken by a
// Date.now() hidden in the cache. Only the LIGHT sliding distributions are cached here; #97 cone + #94 race
// are own-pass/drag-settle/Worker (cacheable:false) and never enter this map (one cone entry would dwarf the
// whole budget).

export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;   // 16 MB: a 1D leaf is ~8·n + a small ci ⇒ kilobytes, so this holds hundreds of (symbol,TF,H) entries
export const DEFAULT_MAX_ENTRIES = 256;              // secondary bound (entry count), independent of byte size

/**
 * Recursively estimate the retained bytes of a result value: the Float64Array/Int32Array payloads dominate
 * (counted exactly via byteLength); scalars/strings/headers are small fixed estimates. A depth cap is a
 * backstop against a pathological/cyclic input (result objects are acyclic pure-data trees).
 */
export function measureBytes(v: any, depth = 0): number {
  if (v == null || depth > 12) return 0;
  if (ArrayBuffer.isView(v)) return v.byteLength;          // typed arrays — the heavy payload, counted exactly
  const t = typeof v;
  if (t === 'number' || t === 'boolean') return 8;
  if (t === 'string') return v.length * 2 + 16;
  if (t !== 'object') return 8;
  let total = 32;                                          // object/array header estimate
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) total += measureBytes(v[i], depth + 1); return total; }
  for (const k of Object.keys(v)) total += k.length * 2 + measureBytes(v[k], depth + 1);
  return total;
}

// Deterministic stringification of a params payload (sorted keys, so {a,b} and {b,a} collide correctly).
function stableStringify(o: any): string {
  if (o == null || typeof o !== 'object') return JSON.stringify(o);
  if (Array.isArray(o)) return '[' + o.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(o).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(o[k])).join(',') + '}';
}

const SEP = '\x1f';   // unit separator — cannot appear in a symbol/tf/metricId token

/**
 * The FROZEN cache key. A pure function of the identity tuple; no clock, no global.
 */
export function statsCacheKey(p: {
  symbol: string; tf: string; metricId: string; params?: object; scaleMode?: (string | null);
  lastClosedBar: number;
}): string {
  return [p.symbol, p.tf, p.metricId, p.params ? stableStringify(p.params) : '', p.scaleMode || '', p.lastClosedBar].join(SEP);
}

interface StatsCache {
  get(key: string, build: () => any): any;
  peek(key: string): any;
  invalidate(pred: (key: string) => boolean): number;
  clear(): void;
  size: number;
  bytes: number;
  stats(): object;
}

/**
 * A byte-budgeted LRU over distribution results. `get(key, build)` returns the cached value or builds + caches
 * it; a `null`/`undefined` build result is NOT cached (no usable sample → recompute stays cheap and the
 * null-policy is never pinned under a key that may have data once more bars close). Eviction is oldest-first
 * until under BOTH the byte budget and the entry cap.
 */
export function makeStatsCache(opts: { maxBytes?: number; maxEntries?: number } = {}): StatsCache {
  const maxBytes = Math.max(0, opts.maxBytes ?? DEFAULT_MAX_BYTES);
  const maxEntries = Math.max(1, opts.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const map = new Map<string, { value: any; bytes: number }>();   // insertion-ordered ⇒ the LRU recency list (oldest key first)
  let bytes = 0;
  const counters = { hits: 0, misses: 0, evictions: 0, uncached: 0 };

  function evict() {                                       // drop oldest until under BOTH caps (a lone over-budget entry evicts itself → uncached, never blows the budget)
    while ((bytes > maxBytes || map.size > maxEntries) && map.size > 0) {
      const oldest = map.keys().next().value!;             // guarded by map.size > 0 → the oldest key is defined
      bytes -= map.get(oldest)!.bytes;                     // …and was just iterated from the map → its entry is present
      map.delete(oldest);
      counters.evictions++;
    }
  }

  return {
    get(key, build) {
      const hit = map.get(key);
      if (hit !== undefined) { map.delete(key); map.set(key, hit); counters.hits++; return hit.value; }   // touch = move to MRU
      counters.misses++;
      const value = build();
      if (value == null) { counters.uncached++; return value; }   // no usable sample → don't cache
      const b = measureBytes(value);
      map.set(key, { value, bytes: b }); bytes += b;
      evict();
      return value;
    },
    peek(key) { const e = map.get(key); return e ? e.value : undefined; },   // no touch, no build (tests/ops)
    invalidate(pred) {
      let n = 0;
      for (const k of [...map.keys()]) { if (pred(k)) { bytes -= map.get(k)!.bytes; map.delete(k); n++; } }   // k iterated from the map → entry present
      return n;
    },
    clear() { map.clear(); bytes = 0; },
    get size() { return map.size; },
    get bytes() { return bytes; },
    stats() { return { ...counters, size: map.size, bytes }; },
  };
}
