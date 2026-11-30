// src/chart-render/render-singletons.ts — the process-wide SHARED render state (P4).
//
// Holds the singletons the render path needs across surfaces: the LOD bucket cache + its indicator-mip
// twin (both keyed WEAKLY by their source array, so the main chart, the editor and any preview pane
// transparently SHARE a series' levels and a series swap GCs them), and the localStorage-persisted
// price-scale-mode DEFAULT used as the start value for a new createChart instance (each instance then
// owns its own per-chart mode — #3).
//
// Imported directly by every consumer (chart-frame / chart/render / chart/index / training / editor) —
// no window bridge. esbuild code-splitting hoists this into ONE shared chunk, so all importers get the
// SAME instances — ONE definition each, so the render paths can't drift to separate caches / defaults.
import { createLodBucketCache } from './lod-cache.ts';
import { createIndicatorMipCache } from './indicator-mips.ts';

// One process-wide LOD cache. `buckets` is a closure over its private state (no `this`), so exporting
// the bound method directly preserves its full typed signature. lodBuckets() is a drop-in for
// aggregateBars at K>1 that slices a cached mip level instead of re-scanning the whole series.
const _lodCache = createLodBucketCache();
export const lodBuckets = _lodCache.buckets;
// The exact visible-band query on the SAME cache (scale-optim S1): serves the price-band min/max
// from the cached level (interior whole buckets + raw edge partials — byte-identical to a raw
// per-bar scan) so the band stops being an O(visible bars) wall at K>1. Null → caller raw-scans.
export const lodVisibleBand = _lodCache.visibleBand;
// Observability (tests/ops — the cache's own stats seam, shared instance): builds / tail
// refreshes / hits / fallbacks of the process-wide LOD cache.
export const lodCacheStats = _lodCache.stats;

// Its indicator twin (OPT-1a): per-bucket SERIES values at LOD level K, keyed weakly by the indicator
// array (precomputeIndicators reassigns arrays wholesale → identity keying is the invalidation).
export const indicatorMips = createIndicatorMipCache();

// Scale MODE default ('log' | 'linear') — the DEFAULT for new createChart instances. The bridge injects it
// into logBand/priceToY/yToPrice/makePriceToY when a CLASSIC caller (training/editor) omits the trailing
// `mode`; an ESM createChart instance passes its OWN per-chart mode and only reads this for the initial
// default + writes it on a user toggle. The default is a PURE in-memory value here — its localStorage
// PERSISTENCE is injected by an impure boot (chart/index calls bindScaleModePersistence at load), so this
// T0 render module stays side-effect-free (invariant 4: the pure tier never reaches storage). Behaviour is
// byte-identical to the former in-module read/write: same 'log' fallback, same key, same persist-on-change.
let _scaleMode: 'log' | 'linear' = 'log';
let _persistScaleMode: ((m: 'log' | 'linear') => void) | null = null;

export const getDefaultScaleMode = (): 'log' | 'linear' => _scaleMode;
export const setDefaultScaleMode = (m: string): 'log' | 'linear' => {
  const next: 'log' | 'linear' = m === 'linear' ? 'linear' : 'log';
  if (next !== _scaleMode) { _scaleMode = next; _persistScaleMode?.(next); }
  return _scaleMode;
};

// Wire the persisted default into this pure module from an IMPURE caller (chart/index, at lib load, before
// any createChart reads the default). `initial` seeds the stored value WITHOUT firing the saver (a restore,
// not a user change); `save` runs on every later user toggle. Keeps localStorage — the impurity — in T3.
export function bindScaleModePersistence(initial: 'log' | 'linear' | null, save: (m: 'log' | 'linear') => void): void {
  if (initial === 'log' || initial === 'linear') _scaleMode = initial;
  _persistScaleMode = save;
}
