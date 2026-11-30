// src/chart-render/bar-store.ts — the typed accessor for the runtime bar store (Tier 1.4, post-DROP).
//
// The runtime series' bars are a COLS-ONLY Structure-of-Arrays store: parallel `Float64Array`
// columns `o/h/l/c` (+ a `vol` column or null), a `length`, and the explicit `__barStore` tag.
// Producers (candle-codec decode, asset-series aggregate, data-provider stitch, the editor
// live-overlay) all emit this shape directly — there are NO per-bar `[o,h,l,c]` tuples anywhere
// in the runtime. Motivation (measured, .scratch_review/bench/bars-soa.bench.mjs + the DROP S6
// review): 3.3× less RSS (412→124 MB holding 30×100k-bar stores) and ~2.3× faster decode, by
// killing the per-bar tuple GC churn that dominated at 100k–1M bars.
//
// This module is the single source for the store PREDICATE + the tuple-view helper. HOT
// single-column scans must bind the column locally (`const { l, h } = store; … l[i]`) and NOT call
// through here — a non-inlined per-element call in a 1M-iter autoscale / LOD-build / precompute
// loop would deopt the locality win (the Tier 1.4 audit's LOW invariant).
//
// Pure, framework-free, node-testable. Imported directly by every consumer (editor.ts's barInto/
// isBarStore sites + chart-render/*) — no window bridge. Eventual home: src/chart/core/ (moves with geometry.ts).
//
// TEST fixtures glue columns onto plain tuple Arrays via tests/bar-store-fixture.mjs `attachBarCols`
// (tag + cols on an Array) — readers only touch `.o/.h/.l/.c/.vol/.length`, so both carriers satisfy
// every reader and the tag predicate.

/**
 * The store's series kind (F5 representation contract): `'ohlc'` native/derived TIME bars vs
 * `'column'` price-event re-binned units (Renko / P&F / Kagi — one entry per committed column).
 * Drives the LOD gate (Break #1): min/max bucketing (`aggregateBarsColumnar`) is the
 * information-preserving reduction for TIME BARS ONLY — blind-bucketing a column store would
 * collapse an X/O alternation into one fat, false-direction body off the box grid
 * (DESIGN-price-representations.md §3).
 */
export type SeriesKind = 'ohlc' | 'column';

/**
 * The runtime bar store: cols-only — no per-bar tuples.
 * INVARIANT: o.length === h.length === l.length === c.length === length (vol too when non-null) —
 * the editor live-overlay's `o.set(hist.o)` and the data-provider stitch `.set`s depend on it.
 */
export interface BarStore {
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  vol: (Float64Array | null);
  length: number;
  __barStore: true;
  /**
   * Series kind — ABSENT on every legacy/time-bar producer (== `'ohlc'`); only a Class-B
   * `transform` sets `'column'` on its derived store. Read via `barsKind` (the one place the
   * default lives), never the raw field.
   */
  kind?: SeriesKind;
}

/**
 * The store's series kind with the legacy default applied — the single source of
 * "absent = ohlc". Once-per-frame callers only (the hot per-bar loops never need it).
 * @param store the runtime bar store.
 * @returns `store.kind`, defaulting to `'ohlc'` when the producer never set it.
 */
export function barsKind(store: BarStore): SeriesKind {
  return store.kind ?? 'ohlc';
}

// Tagged predicate — deliberately NOT a duck-type. A `.c instanceof Float64Array` check would
// FALSE-ACCEPT the LOD columnar result `{B,lo,hi,o,h,l,c,v}` (geometry.js aggregateBarsColumnar),
// which also carries a Float64Array `c`. Only a real bar store sets the explicit tag.
/**
 * @param x candidate value (any runtime input being
 *   tested for the tag; only its optional `__barStore` property is read).
 * @returns true iff `x` carries the explicit `__barStore` tag.
 */
export function isBarStore(x: { __barStore?: unknown } | null | undefined): x is BarStore {
  return x != null && x.__barStore === true;
}

// Tuple view for the genuine tuple-wanters (the editor live pipeline's updateLastBar /
// livePriceGeom / live-reconcile boundary — they consume `[o,h,l,c]` synchronously). Fills `out`
// (a length-≥4 array; pass `[]` for a fresh tuple, or a reused scratch for the per-tick hot paths)
// and returns it. Reserve for COLD / boundary readers — hot per-bar loops bind the columns directly.
/**
 * @param store the cols-only bar store to read column `i` from.
 * @param i bar index into the parallel `o/h/l/c` columns.
 * @param out length-≥4 array filled at indices 0..3 with [o,h,l,c]; returned for chaining.
 * @returns the same `out` array, now holding the `[o,h,l,c]` tuple at index `i`.
 */
export function barInto(store: BarStore, i: number, out: number[]): number[] {
  out[0] = store.o[i]; out[1] = store.h[i]; out[2] = store.l[i]; out[3] = store.c[i];
  return out;
}
