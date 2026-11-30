// settings-popup-registry.ts — the seam that lets tier-locked readers reach the T4 SettingsPopup factory.
//
// SettingsPopup (src/ui/settings-popup.ts, T4) is the shared draggable-popup FACTORY: shell build/wire, drag,
// close-on-outside, ESC, viewport clamp, and the colour HELPERS ({build,parse}Rgba). Its consumers span tiers
// the provider sits ABOVE: chart-ui widgets (T2 — indicator-param-popup), the chart-3d backend (T2 — mode3d's
// colour-var probe), and the chart lib (T3 — indicators-host's buildRgba, chart/index's param-popup guard).
// A T2/T3 module cannot `import` a T4 module without a layering inversion (the old `window.SettingsPopup`
// global hid exactly that edge; the layer-linter only sees import edges, and even an `import type` from T4
// would trip the tier check). This module is T2 (the lowest reader tier) and imports NOTHING, so every reader
// can import it legally: T2 widgets/backend same-tier, the T3 chart-lib downward, the T4 provider downward to
// self-register.
//
// The T4 provider calls setSettingsPopup() at module top-level; whenever a page's popups load (chart-boot /
// training import line/text/position/convict/indicators-settings, which import the provider), the seam is
// populated. esbuild `splitting` (Pass B) folds this module into ONE shared chunk across the chart-lib + boot
// graphs, so there is a SINGLE instance. The stored type stays opaque (`any`) — a precise interface would
// duplicate the per-popup ctx shapes (each consumer already narrows the factory through the old `any` global),
// so each reader keeps its own local view. Same shape as data-layer-registry.ts / arcade-manager-registry.ts.

let _settingsPopup: any = null;

/** Register the SettingsPopup factory (called by src/ui/settings-popup.ts at module load). */
export function setSettingsPopup(x: any): void { _settingsPopup = x; }
/** The registered SettingsPopup factory, or null on a page/graph that never loaded a popup. */
export function getSettingsPopup(): any { return _settingsPopup; }
