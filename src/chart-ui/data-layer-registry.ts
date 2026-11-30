// data-layer-registry.ts — the single seam that lets tier-locked readers reach the impure T4 data singletons.
//
// AssetSeries (session Series cache + derived-TF FIFO + idle-warm) and DataProvider (IndexedDB chunk LRU +
// manifest SWR) are stateful SINGLETONS that live in src/data/ (T4). They are read by chart-ui widgets (T2)
// and the chart lib (T3) — tiers that CANNOT `import` a T4 module without a layering inversion (the old
// `window.AssetSeries` / `window.DataProvider` globals hid exactly that edge; the layer-linter only sees
// import edges). This module is T2 (the lowest reader tier) and imports NOTHING, so every reader can import
// it legally: T2 widgets same-tier, T3 chart-lib downward, the T4 providers downward to self-register.
//
// The T4 providers call setAssetSeries()/setDataProvider() at module top-level; whenever a page's T4 boot
// imports asset-series (chart-boot / training / editor), the seam is populated. esbuild `splitting` (Pass B)
// folds this module into ONE shared chunk across the chart-lib + boot graphs, so there is a SINGLE instance
// (no cache fork). Same shape as src/chart/arcade-manager-registry.ts — the stored types stay opaque (`any`):
// a precise interface would duplicate the T4 shapes and a `import type` from T4 would itself trip the tier
// check (type-only edges still count for the tier law), so each reader narrows getX() to its own local type.

let _assetSeries: any = null;
let _dataProvider: any = null;

/** Register the AssetSeries singleton (called by src/data/asset-series.ts at module load). */
export function setAssetSeries(x: any): void { _assetSeries = x; }
/** The registered AssetSeries singleton, or null on a page/graph that never loaded the data layer. */
export function getAssetSeries(): any { return _assetSeries; }

/** Register the DataProvider singleton (called by src/data/data-provider.ts at module load). */
export function setDataProvider(x: any): void { _dataProvider = x; }
/** The registered DataProvider singleton, or null on a page/graph that never loaded the data layer. */
export function getDataProvider(): any { return _dataProvider; }
