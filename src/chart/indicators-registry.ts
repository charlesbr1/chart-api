// indicators-registry.ts — the seam that lets the tier-locked chart lib reach the T4 Indicators bridge.
//
// The indicators bridge (src/indicators/index.ts, T4 — the registry/keys/precompute/theming facade over the
// pure T0 engine) is read by the chart lib (src/chart/, T3): index.ts, indicators-host.ts, arcade-host.ts. A
// T3 module cannot `import` a T4 module without a layering inversion (the old `window.Indicators` global hid
// exactly that edge). This module is T3 (the lowest reader tier) and imports NOTHING, so every reader can
// import it legally: the T3 chart lib same-tier, the T4 provider + T4 app readers (training/chart-boot/game
// modes) downward.
//
// The chart lib's reads are PAGE-CONDITIONAL — a standalone createChart instance with no indicators bridge
// (P5b graceful degrade: `if (!getIndicators()) return []`) renders no panes/overlays. So the chart lib MUST
// reach the bridge through this null-when-absent accessor, NOT a direct import that would force the whole
// indicators graph onto every chart. The T4 provider self-registers at module load (indicators/index.ts is a
// TIER_A entry loaded on chart.html + training.html); esbuild `splitting` folds this module into ONE shared
// chunk so there is a SINGLE instance. Same shape as arcade-manager-registry.ts / data-layer-registry.ts —
// stored `any` (a precise type would duplicate the T4 facade shape; each reader keeps its own narrow view).

let _indicators: any = null;

/** Register the Indicators bridge (called by src/indicators/index.ts at module load). */
export function setIndicators(x: any): void { _indicators = x; }
/** The registered Indicators bridge, or null on a chart with no indicators subsystem (standalone-lib degrade). */
export function getIndicators(): any { return _indicators; }
