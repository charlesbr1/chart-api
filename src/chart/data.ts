// src/chart/data.ts — the chart's binding onto the SHARED data layers (asset-series.js +
// data-provider.js), reached via their globals AT CALL TIME (never re-imported: the
// session caches — derived-TF FIFO, IndexedDB chunk LRU, manifest SWR — live in those
// singletons; a direct import would fork them; see docs/CHART-V1-PLAN.md import strategy).
//
// Pure helpers (priceCtx) are exported separately so node tests cover them without globals.

import { getAssetSeries, getDataProvider } from '../chart-ui/data-layer-registry.ts';   // the tier-safe data-layer seam (was window.AssetSeries / window.DataProvider — read at call time)


type AssetInfo = {id:string, label:string, class:string, sc:number, tfs:string[]};

/** Every asset the manifest offers (provider caches the manifest; cheap after first call). */
export function listAssets(): Promise<AssetInfo[]> {
  return getDataProvider().assets();
}

/** Manifest metadata for one asset (label/class/sc/tf map), or null if unknown. */
export async function assetMeta(asset: string) {
  const m = await getDataProvider().manifest();
  const a = m && m.assets && m.assets[asset];
  return a ? { id: asset, label: a.label, class: a.class, sc: a.sc, tfs: Object.keys(a.tf || {}) } : null;
}

/** Resolve (asset, tf) → Series, fetching the stored base + deriving as needed.
 * Series.bars is the cols-only BarStore (chart-render/bar-store.js). */
export function loadSeries(asset: string, tf: string) {
  return getAssetSeries().ensure(asset, tf);
}

/** SYNC cache probe: a cache hit / derive-from-cached-base, else null (no fetch).
 * Used by the reflow morph and the tf-slider preview. */
export function resolve(asset: string, tf: string) {
  return getAssetSeries().resolve(asset, tf);
}

/** Candle duration of a timeframe token, in seconds (0 if unparseable). */
export function stepSec(tf: string) {
  return getAssetSeries().stepSec(tf);
}

/** Canonical timeframe stops the UI can offer for an asset's STORED tfs — every stored one
 * + every derived one whose base is stored, in asset-series' largest→smallest order. */
export function availableTfs(storedTfs: string[]): string[] {
  return getAssetSeries().availableTfs(storedTfs);
}

/** Display label for a timeframe token — uppercases it ('1h30' → '1H30'), nothing richer. */
export function formatTf(tf: string): string {
  return getAssetSeries().formatTf(tf);
}

/**
 * formatPrice context for an asset (chart-render/price-scale.js formatPrice 2nd arg):
 * forex quotes as a rate (no $) at pip precision; decimals derive from the series'
 * price scale (Series.priceDecimals = log10(sc), same derivation as the editor).
 */
export function priceCtx(series: {priceDecimals?: number}|null, meta: {class?: string}|null): {isFx: boolean, decimals: number} {
  return {
    isFx: !!(meta && meta.class === 'forex'),
    // Number.isFinite(undefined) is false, so the true branch is a finite number (same cast as buildSeries' priceDecimals).
    decimals: (series && Number.isFinite(series.priceDecimals)) ? (series.priceDecimals as number) : 0,
  };
}

/** Manifest metadata for one asset, as resolved by {@link assetMeta}. */
type AssetMetaInfo = {id:string, label:string, class:string, sc:number, tfs:string[]};

/** A loaded price series — the exact shape the engine reads off a provider's `loadSeries`.
 * (Matches asset-series.js / data-provider.js construction sites.) */
interface ChartSeries {
  asset: string;
  tf: string;
  sc: number;       // price scale (10^decimals)
  t0: number;       // first-bar epoch seconds
  st: number;       // step seconds per bar
  length: number;
  bars: any;          // cols-only BarStore: { o,h,l,c: Float64Array, vol: Float64Array|null, length, __barStore: true } — the __barStore tag is required (the renderer gates on it)
  vol: Float64Array|null;
  priceDecimals: number;
  timeAt: (idx: number) => number;
  idxAt: (timeSec: number) => number;
}

/**
 * The chart's data-source contract — the seam that lets the engine run as a standalone library
 * instead of pulling a hard-wired global. The default implementation ({@link createWindowDataProvider})
 * binds to window.AssetSeries / window.DataProvider; an embedder passes its own via
 * `createChart(el, { dataProvider })` to feed the chart from any source. The whole engine load path
 * routes through it — committed load (`loadSeries`), sync reflow/preview probe (`resolve`), and the
 * MTF-lock TF chrome (`stepSec`/`availableTfs`/`formatTf`). The optional members degrade gracefully:
 * a provider that omits `resolve` simply skips the morph/preview fast paths; omitting the TF helpers
 * disables the MTF-lock TF dropdown. `loadSeries`/`assetMeta` are the only hard requirements.
 */
export interface DataProvider {
  loadSeries: (asset: string, tf: string) => (ChartSeries|Promise<ChartSeries>);
  assetMeta: (asset: string) => Promise<AssetMetaInfo|null>;
  resolve?: (asset: string, tf: string) => (ChartSeries|null);
  stepSec?: (tf: string) => number;
  availableTfs?: (storedTfs: string[]) => string[];
  formatTf?: (tf: string) => string;
  // L4 (compare): the asset catalogue for the add-compare picker. Optional — the default window provider
  // omits it (the chart falls back to the global data.listAssets()); an INJECTED provider (tests / an
  // embedder with its own universe) supplies it so the picker lists the assets IT can actually load.
  assets?: () => Promise<Array<{ id: string; label?: string }>>;
}

/**
 * The default data provider: binds to window.AssetSeries / window.DataProvider at call time (so the
 * session caches in those singletons are shared, never forked). Omitting `config.dataProvider` uses
 * this — behaviour-identical to calling the module functions directly.
 */
export function createWindowDataProvider(): DataProvider {
  const p: DataProvider = { loadSeries, assetMeta };
  // The OPTIONAL members are presence-gated on the window layer: if asset-series.js is absent
  // (a standalone embed that brought no provider) they are simply omitted, so the engine's
  // `if (!provider.resolve)` / `if (!provider.stepSec…)` guards degrade gracefully instead of
  // throwing a TypeError deep in a chrome read. With the global present this is byte-identical.
  if (getAssetSeries()) { p.resolve = resolve; p.stepSec = stepSec; p.availableTfs = availableTfs; p.formatTf = formatTf; }
  return p;
}

/**
 * Build a {@link ChartSeries} from caller-supplied OHLC bars — the pure constructor behind
 * `ChartApi.setData` (bring-your-own-data, no provider/global involved). Bars must be ascending by
 * `time` (epoch seconds). A uniform step yields O(1) index↔time; an irregular spacing falls back to a
 * binary-search `idxAt` over the retained timestamps.
 */
export function buildSeries(bars: Array<{time:number, open:number, high:number, low:number, close:number, volume?:number}>, opts: {asset?:string, tf?:string, priceDecimals?:number, st?:number} = {}): ChartSeries {
  const src = Array.isArray(bars) ? bars : [];
  const n = src.length;
  const o = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n);
  const t = new Float64Array(n);
  let hasVol = false;
  for (let i = 0; i < n; i++) { const b = src[i]; if (b && b.volume != null) { hasVol = true; break; } }
  const v = hasVol ? new Float64Array(n) : null;
  // Forward-fill any non-finite OHLC (missing/NaN field) from the prior close so a malformed bar
  // never poisons the price autoscale with NaN; volume coalesces to 0. The first bad bar falls back
  // to 0. (BarInput types OHLC as required — this is defensive for imperfect bring-your-own data.)
  let pc = 0;
  for (let i = 0; i < n; i++) {
    const b = src[i] || ({} as any);
    const oo = +b.open, hh = +b.high, ll = +b.low, cc = +b.close;
    const co = Number.isFinite(oo) ? oo : pc;
    const cc2 = Number.isFinite(cc) ? cc : co;
    o[i] = co; c[i] = cc2;
    h[i] = Number.isFinite(hh) ? hh : Math.max(co, cc2);
    l[i] = Number.isFinite(ll) ? ll : Math.min(co, cc2);
    t[i] = +b.time;
    if (v) v[i] = +(b.volume || 0);
    pc = cc2;
  }
  return finishSeries({ o, h, l, c, t, v }, opts);
}

/**
 * Assemble a {@link ChartSeries} from FINISHED columns — the one home of the uniform/gapped time
 * semantics, shared by `buildSeries` (rows → columns) and `appendToSeries` (extend columns): the
 * two constructors can never drift.
 */
function finishSeries(
  cols: { o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array; t: Float64Array; v: Float64Array | null },
  opts: { asset?: string, tf?: string, priceDecimals?: number, st?: number },
): ChartSeries {
  const { o, h, l, c, t, v } = cols;
  const length = o.length;
  const t0 = length ? t[0] : 0;
  const st = (opts.st && opts.st > 0) ? opts.st : (length > 1 ? (t[1] - t[0]) : 86400);
  let uniform = st > 0;
  for (let i = 1; uniform && i < length; i++) if (t[i] - t[i - 1] !== st) uniform = false;
  // Gapped helpers read the timestamp array `t` directly: they are only ever selected on the
  // !uniform branches below, so the array is always present (no nullable alias to narrow).
  const idxAtGapped = (sec: number) => {
    if (!length) return 0;
    if (sec <= t[0]) return 0; if (sec >= t[length - 1]) return length - 1;
    let lo = 0, hi = length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (t[m] < sec) lo = m + 1; else hi = m; }
    return (lo > 0 && Math.abs(t[lo - 1] - sec) <= Math.abs(t[lo] - sec)) ? lo - 1 : lo;
  };
  const priceDecimals = Number.isFinite(opts.priceDecimals) ? (opts.priceDecimals as number) : 2;
  return {
    asset: opts.asset || 'custom', tf: opts.tf || '1d', sc: Math.pow(10, priceDecimals),
    t0, st, length, bars: { o, h, l, c, vol: v, length, __barStore: true }, vol: v,
    timeAt: uniform ? (i) => t0 + i * st : (i) => t[i],
    idxAt: uniform
      ? (sec) => { if (!length) return 0; const i = Math.round((sec - t0) / st); return Number.isNaN(i) ? 0 : (i <= 0 ? 0 : (i >= length ? length - 1 : i)); }
      : idxAtGapped,
    priceDecimals,
  };
}

/**
 * Extend a built series with NEW trailing bars (`ChartApi.appendBars` — §7.9 BYO-streaming):
 * columns are re-allocated at n+m and the new rows run the SAME forward-fill as `buildSeries`
 * (pc seeds from the OLD last close, so a malformed first appended bar heals identically to a
 * malformed mid-batch row). Time monotonicity is the CALLER's contract (the api validates and
 * throws — a producer bug, never smoothed over). The old timestamps are recovered via
 * `ser.timeAt` (a uniform series retains no t array). Capacity is exact — the §7.9
 * amortized-doubling store (stable identity, no full-prefix copy) is a deferred data-layer
 * optimization, NOT this seam's concern; identity changes per append and every consumer
 * re-reads through `adapter.setSeries`.
 */
export function appendToSeries(ser: ChartSeries, bars: Array<{time:number, open:number, high:number, low:number, close:number, volume?:number}>): ChartSeries {
  const src = Array.isArray(bars) ? bars : [];
  const n = ser.length, m = src.length, total = n + m;
  const ob = ser.bars;
  const o = new Float64Array(total), h = new Float64Array(total), l = new Float64Array(total), c = new Float64Array(total);
  const t = new Float64Array(total);
  o.set(ob.o as Float64Array); h.set(ob.h as Float64Array); l.set(ob.l as Float64Array); c.set(ob.c as Float64Array);
  for (let i = 0; i < n; i++) t[i] = ser.timeAt(i);
  let hasVol = ser.vol != null;
  for (let i = 0; !hasVol && i < m; i++) { const b = src[i]; if (b && b.volume != null) hasVol = true; }
  const v = hasVol ? new Float64Array(total) : null;
  if (v && ser.vol) v.set(ser.vol);
  let pc = n ? c[n - 1] : 0;                                 // forward-fill seeds from the OLD last close
  for (let i = 0; i < m; i++) {
    const b = src[i] || ({} as any);
    const oo = +b.open, hh = +b.high, ll = +b.low, cc = +b.close;
    const co = Number.isFinite(oo) ? oo : pc;
    const cc2 = Number.isFinite(cc) ? cc : co;
    const k = n + i;
    o[k] = co; c[k] = cc2;
    h[k] = Number.isFinite(hh) ? hh : Math.max(co, cc2);
    l[k] = Number.isFinite(ll) ? ll : Math.min(co, cc2);
    t[k] = +b.time;
    if (v) v[k] = +(b.volume || 0);
    pc = cc2;
  }
  // st is RE-DERIVED from the merged timestamps (not pinned to ser.st): the result is byte-identical
  // to buildSeries(oldRows ⧺ newRows) — the invariant the node suite pins. (setData never passes an
  // explicit st either, so there is no caller-supplied step to preserve.)
  return finishSeries({ o, h, l, c, t, v }, { asset: ser.asset, tf: ser.tf, priceDecimals: ser.priceDecimals });
}
