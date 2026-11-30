// sfx-registry.ts — the seam that lets the tier-locked chart lib + the page-conditional / node-imported
// readers reach the T4 Sfx audio engine (src/audio/sound.ts) without a layering inversion or a node crash.
//
// The Sfx WebAudio engine (src/audio/sound.ts, T4) ships on EXACTLY two pages — editor.html + training.html —
// where a module direct-imports it. It is read by:
//   · src/chart/index.ts (T3, the chart lib's `playSfx` capability) — a T3 module cannot `import` the T4
//     engine (tier firewall; the old `window.Sfx` global hid that edge), and the read is PAGE-CONDITIONAL:
//     a standalone createChart on chart.html has NO Sfx engine, so `playSfx` must no-op there (graceful
//     degrade), never light one up. Same shape as indicators-registry.ts / user-annotations-registry.ts.
//   · src/ui/toast.ts + src/ui/fire-effect.ts (T4) — load on chart/index/blog/etc. where the engine is
//     ABSENT (a direct import would drag the ~4500-line engine onto every page).
//   · the 8 arcade game modules (src/arcade/games/*, T4) — heavily NODE-imported by their unit tests; the
//     engine's module-eval touches window/document (crashes in node), so the games must NOT direct-import it.
//     On chart.html the arcade is playable (loaded via the createChartArcadeManager seam) but SILENT — the
//     engine never loads there, so getSfx() is null and every `s?.play(...)` no-ops, exactly as when
//     `window.Sfx` was undefined.
//
// This module is T3 (the lowest reader tier) and imports NOTHING, so every reader imports it legally: the T3
// chart lib same-tier, the T4 readers + the T4 provider (self-registers) downward. It is import-safe in node
// (no window/document touch) → getSfx() returns null in a unit test, preserving the old undefined-global
// degrade. esbuild `splitting` folds it into ONE shared chunk so there is a SINGLE Sfx instance per page.
// Stored `any` (a precise type would duplicate the engine's ~20-method surface; each reader keeps its own
// narrow view, as the ex-`window.Sfx: any` global carried).

let _sfx: any = null;

/** Register the Sfx engine (called by src/audio/sound.ts at module load, on editor.html + training.html). */
export function setSfx(x: any): void { _sfx = x; }
/** The registered Sfx engine, or null on a page with no audio engine (chart/index/blog/…, and node). */
export function getSfx(): any { return _sfx; }
