// src/chart-3d/webgpu/text/text-metric.ts — [TextMetric]: the ONE pinned text measure
// (TEXT-UNIFY S-A). The design law (HANDOFF-dp5-catalog §0 ①): "[TextMetric] stays the
// ONE pinned measure; tokens stay the ONE typographic source."
//
// Two measures, one surface:
//   · estimateWidthPx — the DETERMINISTIC estimate (pure, node-testable, cross-machine
//     bit-identical): per-code-point advance classes. UI_ADVANCE_EM imports from
//     radial-chrome (the chrome's shared value — one source, unchanged); the full-width
//     class carries the ordinal-axis 1.72 weighting (bar-lot p1 LOW-5). Layout fns
//     (thinning, ellipsize, gutter sizing) stay on THIS measure — it feeds geometry
//     that must be identical on every machine.
//   · atlasMeasure — the EXACT measure via the RUN strata of a GlyphAtlas (native
//     shaping, device-px-rounded advance). DISPLAY-ONLY by the determinism firewall:
//     it may position pixels, it must never decide an authoritative value.
//
// S-D [TextMetric] consolidation DONE: the em constants + advanceUnits live in ONE home —
// src/chart-render/radial-chrome.ts (the direction UI_ADVANCE_EM always flowed) — and this
// module re-exports them for its engine consumers. ordinal-axis.ts + radial.ts import the
// same home; the duplicates are gone.

import { UI_ADVANCE_EM, MONO_ADVANCE_EM, FULLWIDTH_UNITS, advanceUnits } from '../../../chart-render/radial-chrome.ts';
import type { GlyphAtlas, TextFace } from './glyph-atlas.ts';

export { UI_ADVANCE_EM, MONO_ADVANCE_EM, FULLWIDTH_UNITS, advanceUnits };

/** deterministic width estimate in logical px. `advanceEm` defaults to the UI stack;
 * pass MONO_ADVANCE_EM for the numeric mono voice. */
export function estimateWidthPx(text: string, sizePx: number, advanceEm: number = UI_ADVANCE_EM): number {
  return advanceUnits(text) * sizePx * advanceEm;
}

/** exact width in logical px via the atlas RUN strata (native shaping; bakes on miss).
 * Display-only — never feeds an authoritative value. Returns the FACE'S estimate when the
 * atlas cannot place the run (page saturation — same fallback direction as layout).
 * ③: the face selects both the atlas voice and the estimate's em, so a sans label never
 * falls back to a mono width. */
export function atlasMeasure(atlas: GlyphAtlas, text: string, sizePx: number, dprQ: number, weight = 400, face: TextFace = 'num'): number {
  const slot = atlas.run(text, sizePx, dprQ, weight, face);
  return slot ? slot.advance : estimateWidthPx(text, sizePx, face === 'num' ? MONO_ADVANCE_EM : UI_ADVANCE_EM);
}
