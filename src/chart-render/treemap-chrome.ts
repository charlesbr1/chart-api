// src/chart-render/treemap-chrome.ts — the pure color/geometry helpers the TREEMAP container
// needs between the layout core (treemap-layout.ts) and the GPU stream + SVG label chrome
// (DESIGN-chart-types-general §6.1 / D6):
//
//   depthShade     — the hierarchical depth ramp: the sunburst's depthColor semantic
//                    (deeper = quieter, mixed toward the raised surface, SAME 0.18-per-level /
//                    0.55-cap constants so the two hierarchical types read as one family)
//                    re-expressed in OKLab. The design doc prescribes "depth-shading" for the
//                    treemap (§9.3) without a method — this is the documented pick: OKLab
//                    interpolation (the §9.5 perceptual stance — even steps to the eye, where
//                    the sunburst's sRGB mix compresses dark steps), base color VERBATIM at
//                    step 0 (a depth-2 leaf shows the exact categorical token byte).
//   labelTextColor — the inside-label ink: WCAG-contrast argmax between the theme's two inks
//                    (SITE_TOKENS.text on dark fills, SITE_TOKENS.bg on light fills). The
//                    funnel hardcodes bg-ink (its fills are always the bright categorical
//                    tokens); treemap fills get DARKER with depth, so the pick must be
//                    computed. No tuned threshold: the choice IS the contrast comparison
//                    (deterministic, oracle-able); the exact tie keeps the light ink
//                    (dark-first theme).
//   gapInsetRect   — the display-only cell inset that turns the layout's EXACT tiling into
//                    gap-separated fills (gaps ARE the separation — the pie precedent; NO cell
//                    strokes). Clamped per axis at the rect midlines so a cell thinner than
//                    the gap collapses to a zero-extent rect at its own center (defined,
//                    never negative) while the AUTHORITATIVE rect — hits, proportionality —
//                    stays the layout's.
//
// DETERMINISM (§4): pure fns of their inputs. Math.pow appears only inside the sRGB↔linear
// transfer (here and via chart-theme's OKLab pipeline) — DISPLAY-ONLY color derivation, the
// same sanctioned stance as chart-theme.ts's header; nothing here is value-authoritative.
//
// Tier T0 (chart-render): no DOM, no Date/random. Node-tested in treemap-chrome.test.mjs.

import { hexToRgb, rgbToOklab, oklabToRgb, SITE_TOKENS, CHART_TOKENS, type Rgb8 } from './chart-theme.ts';

/** Per-level mix fraction toward the raised surface — the sunburst depthColor constants
 *  (radial.ts), kept so treemap depth-3 and sunburst ring-3 sit at the same quietness. */
const DEPTH_MIX_PER_STEP = 0.18;
const DEPTH_MIX_CAP = 0.55;

/**
 * The depth ramp: `steps` levels below the branch color → the base mixed toward
 * CHART_TOKENS.surfaceRaised by min(0.55, 0.18·steps), interpolated in OKLab. steps = 0
 * returns the input hex BYTE-VERBATIM (no round-trip — the categorical token must appear
 * exactly at its anchor, the sampleColormap knot-snap stance). Config invalidity (malformed
 * hex via hexToRgb, non-integer or negative steps) THROWS — the family style.
 */
export function depthShade(hex: string, steps: number): string {
  const base = hexToRgb(hex);                                // throws on a malformed hex
  if (!Number.isInteger(steps) || steps < 0) throw new Error(`treemap-chrome: depthShade steps must be an integer ≥ 0 (got ${steps})`);
  if (steps === 0) return hex;
  const k = Math.min(DEPTH_MIX_CAP, DEPTH_MIX_PER_STEP * steps);
  const a = rgbToOklab(base);
  const b = rgbToOklab(hexToRgb(CHART_TOKENS.surfaceRaised));
  return rgbToHex(oklabToRgb({ L: a.L + (b.L - a.L) * k, a: a.a + (b.a - a.a) * k, b: a.b + (b.b - a.b) * k }));
}

function rgbToHex(c: Rgb8): string {
  return `#${((1 << 24) | (c.r << 16) | (c.g << 8) | c.b).toString(16).slice(1)}`;
}

/** WCAG 2.x relative luminance (the ITU-R BT.709 coefficients over linearized sRGB) — the
 *  contrast arbiter for labelTextColor. Display-only (see the header Math.pow note). */
function relativeLuminance(c: Rgb8): number {
  const lin = (v: number): number => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/** WCAG contrast ratio between two colors, ≥ 1. */
function contrastRatio(a: Rgb8, b: Rgb8): number {
  const la = relativeLuminance(a), lb = relativeLuminance(b);
  const hi = la > lb ? la : lb, lo = la > lb ? lb : la;
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * The label ink for text drawn INSIDE a cell of fill `fillHex`: whichever of the theme's two
 * inks (SITE_TOKENS.text / SITE_TOKENS.bg) has the higher WCAG contrast against the fill;
 * the exact tie keeps the light ink (dark-first theme). Malformed hex THROWS (hexToRgb).
 */
export function labelTextColor(fillHex: string): string {
  const fill = hexToRgb(fillHex);
  const light = contrastRatio(fill, hexToRgb(SITE_TOKENS.text));
  const dark = contrastRatio(fill, hexToRgb(SITE_TOKENS.bg));
  return dark > light ? SITE_TOKENS.bg : SITE_TOKENS.text;
}

export interface InsetRect { x: number; y: number; w: number; h: number }

/**
 * Inset a layout rect by `halfGap` px per side for DISPLAY (two adjacent cells then sit
 * 2·halfGap apart — the inter-cell gap). Per-axis clamp at the midline: an extent ≤ 2·halfGap
 * collapses to 0 AT THE RECT CENTER (the center is preserved exactly, clamped or not — a
 * later grow animation has a stable anchor). Non-finite rect fields or a negative/non-finite
 * halfGap THROW — the family style.
 */
export function gapInsetRect(rect: InsetRect, halfGap: number): InsetRect {
  if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) {
    throw new Error(`treemap-chrome: gapInsetRect rect must be finite (got ${rect.x}, ${rect.y}, ${rect.w}, ${rect.h})`);
  }
  if (!Number.isFinite(halfGap) || halfGap < 0) throw new Error(`treemap-chrome: halfGap must be finite ≥ 0 (got ${halfGap})`);
  const gx = Math.min(halfGap, rect.w / 2);
  const gy = Math.min(halfGap, rect.h / 2);
  return { x: rect.x + gx, y: rect.y + gy, w: rect.w - 2 * gx, h: rect.h - 2 * gy };
}
