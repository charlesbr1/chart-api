// src/chart/representation-a2.ts — the APP-LAYER cache for A2 derived display series (P4.2).
//
// The descriptor's `transform` is PURE (chart-render/line-representation.ts) — this module owns the
// per-instance CACHING discipline around it: ONE derived Series wrapper per (raw store, type:params)
// whose IDENTITY is stable across same-shape live ticks (render.ts `_lastGeom.series !== series` and
// the lod-cache WeakMap key on it) and CHANGES exactly when the underlying raw store identity changes
// (asset/tf switch, live shape-change combine, setData/appendBars — each mints a new raw store
// upstream, so raw-store identity IS the rebuild signal). An ALIASING transform (line/area/columns —
// derived o=h=l=c ALIAS the raw close column) needs no liveGen mirroring: its columns follow every
// in-place tick by construction. A COMPUTED transform (a descriptor with `refreshDerived` — Heikin's
// recurrence forbids aliasing) does NOT follow the mutation, so on an in-place tick (stable raw.bars
// identity, bumped `__liveGen`) the cache RE-RUNS the refresh IN PLACE (same wrapper + column identity,
// fresh values) once per generation — the aliased-store live contract, reconstructed for computed columns.
//
// Cache discipline = WeakMap keyed on the RAW BarStore (the m4-buckets/lod-cache idiom): dropping a
// store GC's its wrappers with it, two chart instances can NEVER evict each other (different stores
// are different keys — the asset-series string-FIFO precedent does not bind here because asset-series
// has no object identity to key on), and an ACTIVE key can never be evicted by cap pressure. The
// inner per-store map (type:params variant → wrapper) is tiny and insertion-order-LRU'd under a
// defensive cap — a runaway params cycler stays bounded, the hot variant self-touches and survives.
//
// Tier: T2 (chart/) importing T0 (chart-render) — the legal direction.

import { pickRepresentation } from '../chart-render/representations.ts';
import type { SeriesCore } from '../chart-render/representation.ts';

/** One cached derived wrapper + the raw live-generation it was last (re)computed at (the refresh gate
 *  for a COMPUTED transform; an aliasing transform never reads `gen`). */
interface CachedVariant { series: SeriesCore; gen: number; }
let weak = new WeakMap<object, Map<string, CachedVariant>>();
/** Defensive per-store variant ceiling (type:params combinations actually cycled on ONE store). */
const TYPE_VARIANTS_CAP = 8;

/** The raw store's live mutation generation — live.ts bumps `__liveGen` on each in-place same-shape tick.
 *  -1 when absent (a non-live/static store never mutates in place, so a computed derived store never refreshes). */
function liveGenOf(bars: object): number {
  const g = (bars as { __liveGen?: number }).__liveGen;
  return g !== undefined ? g : -1;
}

/** Stable, order-independent params fingerprint. Strings are JSON-quoted (a value containing the
 *  separators can never collide with a two-key shape); numbers/booleans ride String() unquoted —
 *  String(NaN)='NaN' keeps NaN stable AND distinct from Infinity (JSON would fold both to null),
 *  and a number can never spoof a quoted string ('1' vs '"1"'). Keys are JSON-quoted too.
 *  Exported: the mode3d type-coherence stamp folds it in (a params-only setType must invalidate
 *  the GPU pack cache STRUCTURALLY once a params-bearing type ships — pass-C suspicion 1). */
export function paramsKey(p: Readonly<Record<string, number | string | boolean>>): string {
  const ks = Object.keys(p);
  if (!ks.length) return '';
  ks.sort();
  let out = '';
  for (const key of ks) {
    const v = p[key];
    out += `${JSON.stringify(key)}:${typeof v === 'string' ? JSON.stringify(v) : String(v)},`;
  }
  return out;
}

/**
 * The derived DISPLAY series for `raw` under representation `type` — cached per (raw store,
 * `type:params`): the store identity IS the rebuild signal (it subsumes asset/tf — one store is
 * one series), and params ENTER the variant key (the d.ts contract: a params-only setType mints a
 * fresh wrapper so a params-dependent transform can never serve stale output). 'candle' (or an
 * unregistered id — pickRepresentation's candle fallback has an identity transform) returns `raw`
 * ITSELF: the byte-identity contract (type absent/'candle' ⇒ the exact same reference every
 * consumer held before P4).
 */
export function derivedDisplaySeries<S extends SeriesCore & { asset?: string; tf?: string }>(
  raw: S, type: string, typeParams: Readonly<Record<string, number | string | boolean>>,
): S {
  const rep = pickRepresentation(type);
  if (rep.id === 'candle') return raw;                 // A1 identity — never wrap, never cache
  let variants = weak.get(raw.bars as object);
  if (!variants) { variants = new Map(); weak.set(raw.bars as object, variants); }
  const k = `${rep.id}:${paramsKey(typeParams)}`;
  const rawGen = liveGenOf(raw.bars as object);
  const hit = variants.get(k);
  if (hit) {
    variants.delete(k); variants.set(k, hit);          // LRU touch (insertion order = recency)
    // A COMPUTED transform (`refreshDerived` present — Heikin) does NOT alias the raw columns, so an in-place
    // live tick (raw.bars identity stable, `__liveGen` bumped) leaves the cached store STALE. Recompute it in
    // place (stable wrapper + column identity) exactly ONCE per generation — idempotent across the several
    // displaySeries() reads per tick. An aliasing transform (absent) skips this: its columns follow the raw
    // mutation for free, so the fast paths stay byte-identical to before this branch existed.
    if (rep.refreshDerived && hit.gen !== rawGen) { rep.refreshDerived(hit.series, raw, typeParams); hit.gen = rawGen; }
    return hit.series as S;
  }
  const wrapper = rep.transform(raw, typeParams) as S;
  variants.set(k, { series: wrapper, gen: rawGen });
  while (variants.size > TYPE_VARIANTS_CAP) { const oldest = variants.keys().next().value as string; variants.delete(oldest); }
  return wrapper;
}

/**
 * Whether `type` feeds the INDICATOR engine the DISPLAYED (transformed) store rather than the RAW
 * instrument OHLC (chart/index.ts precompute). Only a value-changing type whose derived OHLC is REAL
 * declares `indicatorSource:'displayed'` (Heikin-Ashi — MAs/ATR on HA closes); everything else (candle
 * identity, the close-fit line/area/columns family whose o=h=l=c would degenerate ATR/stoch) feeds RAW (D3).
 */
export function feedsDisplayedIndicators(type: string): boolean {
  return pickRepresentation(type).capabilities.indicatorSource === 'displayed';
}

/** Test seam: drop every cached wrapper (a fresh WeakMap — the m4-buckets reset idiom). */
export function resetDerivedCache(): void { weak = new WeakMap(); }
