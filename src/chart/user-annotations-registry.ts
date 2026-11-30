// user-annotations-registry.ts — the seam that lets the tier-locked chart lib reach the UserAnnotations app.
//
// The user-drawing/annotations app (src/user-annotations/index.ts, T3 — the events/reducer/history/render
// subsystem over the virtualized drawing surface, itself a TIER_A entry) is read by the chart lib
// (src/chart/, T3): index.ts (the drawings-host gate) + drawings-host.ts (createDrawingsHost /
// createGameDrawingsHost). Although both are T3 (a direct same-tier import would NOT cycle — the app imports
// nothing under src/chart/), the chart lib's read is PAGE-CONDITIONAL: chart/index.ts runs on editor.html
// where the annotations app is ABSENT, and it uses the app's presence as the P5b standalone-lib degrade probe
// (`!getUserAnnotations() ? noopDrawingsHost()`). A direct import would eager-load the whole stateful
// annotation app (+ its lazy stats Worker + chart-render/drawings graph) onto editor.html and make the probe
// truthy → defeating the degrade + bloating the standalone lib.
//
// So the chart lib reaches the app through this null-when-absent accessor. This module is T3 (the lowest reader
// tier) and imports NOTHING, so every reader imports it legally: the T3 chart lib same-tier, the T3 provider +
// the T4 app readers (training / game modes / mini-htf-interactions) downward. The provider self-registers at
// module load (user-annotations/index.ts is a TIER_A entry on chart.html + training.html); esbuild `splitting`
// folds this module into ONE shared chunk → a SINGLE instance. Same shape as indicators-registry.ts /
// data-layer-registry.ts — stored `any` (a precise type would duplicate the app's 23-member surface; each
// reader keeps its own narrow view).

let _userAnnotations: any = null;

/** Register the UserAnnotations app (called by src/user-annotations/index.ts at module load). */
export function setUserAnnotations(x: any): void { _userAnnotations = x; }
/** The registered UserAnnotations app, or null on a chart with no annotations subsystem (standalone-lib degrade). */
export function getUserAnnotations(): any { return _userAnnotations; }
