// Y-in-transform helpers (L3) — chart-v1's N-series renderer.
//
// IDEA. Today every path bakes the price→pixel mapping into its `d` (py(v)), so ANY Y-band
// change (the autoscale that fires constantly while panning a trending market) forces a full
// string rebuild of every series. Emitting geometry in a VALUE-LINEAR local space instead —
// yLocal = origin − value — and carrying the band in the GROUP transform (scale sy, translate
// ty) makes an autoscale a transform-only update: with the composited layer (OPT-2) and the
// full-level range (L1), a pan never rebuilds anything, band moves included.
//
// SPACES. `value` is the SCALE-AGNOSTIC vertical axis: log(price) in log mode, price in
// linear (the caller owns the mode, exactly like price-scale.js). The local emission is
// yLocal = origin − value (origin REBASED, see below; negation so larger values sit higher
// on screen after a POSITIVE sy — keeps sy>0, friendlier to layer raster heuristics).
// Screen mapping: y = ty + sy·yLocal with
//     sy = chartH / (vMax − vMin)
//     ty = padT + (vMax − origin) · sy
// (derivation: y = padT + (vMax − v)·chartH/span = ty + sy·(origin − v)).
//
// THE f32 TRAP (the reason `origin` exists — measured, see the anti-test). Rasterizers
// quantize path vertices to f32 internally. Un-rebased log-prices sit at magnitude ~11 where
// f32's absolute epsilon is ~9.5e-7 — LARGER than a deep-zoom band's whole span (a 0.0001%
// price window ≈ 1e-6 in log space): every line collapses to quantized garbage. Rebasing to
// the BUILD-TIME band centre keeps |yLocal| ≤ span/2, where f32 granularity is ~1e-13 of the
// screen — invisible at any zoom. Re-emit (new origin) only when the band leaves the build
// band's neighbourhood (driftExceeds below); transform-only updates cover everything else.
//
// STROKES. The group transform is ANISOTROPIC (sx ≠ sy by orders of magnitude) — line WIDTH
// stays correct ONLY under `vector-effect: non-scaling-stroke` (global on .chart-pan content
// in production training.css/editor.html — any NEW surface adopting this module must carry the
// same rule; the bench harness does since the L3 review). Anything that is not a stroke-drawn
// line (text, circles, dash patterns) must NOT live under this transform — chart-v1 keeps
// those in pixel-space layers.
//
// INTEGRATOR NOTE (chart-v1): padT/chartH fed here MUST be the exact values the candle axis
// bakes its pixels with — a divergence shifts overlays vertically off the candles.

/** The Y side of the group transform: screen y = ty + sy·yLocal. */
export interface YTransform {
  sy: number;
  ty: number;
}

/**
 * Build the Y side of the group transform for a value band.
 * @param vMin band minimum (value space: log-price in log mode)
 * @param vMax band maximum (> vMin)
 * @param padT top padding px
 * @param chartH chart height px (> 0)
 * @param origin the REBASE origin yLocal was emitted with (use the build-time band
 *               centre: (vMin+vMax)/2 at emission time)
 * @returns null on degenerate input (caller falls back to a rebuild)
 */
export function makeYTransform(vMin: number, vMax: number, padT: number, chartH: number, origin: number): YTransform | null {
  if (!Number.isFinite(vMin) || !Number.isFinite(vMax) || !(vMax > vMin)) return null;
  if (!Number.isFinite(padT) || !Number.isFinite(chartH) || !(chartH > 0)) return null;
  if (!Number.isFinite(origin)) return null;
  const sy = chartH / (vMax - vMin);
  return { sy, ty: padT + (vMax - origin) * sy };
}

/**
 * The local-space Y a path emits for a value (pair with makeYTransform's same `origin`).
 * @param value value-space coordinate (log-price in log mode, price in linear)
 * @param origin the REBASE origin (same one fed to makeYTransform)
 * @returns yLocal = origin − value
 */
export function yLocalOf(value: number, origin: number): number {
  return origin - value;
}

/**
 * The combined chart-pan transform attr for x-pan (tx,sx — the existing computeTransform
 * output) + y-band (ty,sy). FULL PRECISION like transformAttrString (geometry.js): the
 * browser reparses the exact f64s, so consumers reading the typed stash stay bit-identical.
 * @param tx x-pan translate (px)
 * @param sx x scale
 * @param ty y-band translate (px)
 * @param sy y scale
 * @returns SVG transform attr `translate(tx ty) scale(sx sy)`
 */
export function xyTransformAttrString(tx: number, sx: number, ty: number, sy: number): string {
  return `translate(${tx} ${ty}) scale(${sx} ${sy})`;
}

/**
 * Should the consumer RE-EMIT (new origin/quanta) instead of riding the transform? TWO gates,
 * both required (review L3):
 *  • CENTRE drift > frac × span — keeps f32 headroom (~1e5 × under the visible threshold —
 *    a TRANSLATION-regime margin only, it says nothing about the quantum below).
 *  • SPAN ratio outside [1/r, r] vs the EMISSION span — the emitted coordinates carry a fixed
 *    quantum baked at build scale (0.1 px if encoded toFixed(1)); a band NARROWING stretches
 *    it on screen by spanBuild/span → staircasing (measured: ÷10 zoom = 1.0 px steps with the
 *    centre gate silent). r=4 bounds the worst on-screen quantum at 0.4 px (sub-pixel).
 * Omitting spanBuild skips the ratio gate — ONLY valid for consumers whose span is pinned.
 * @param origin emission-time origin
 * @param vMin current band minimum
 * @param vMax current band maximum
 * @param frac re-emit when |centre − origin| > frac × span (default 4)
 * @param spanBuild emission-time span (vMax−vMin at build); null skips the ratio gate
 * @param r allowed span ratio band [1/r, r] (default 4)
 */
export function driftExceeds(origin: number, vMin: number, vMax: number, frac: number = 4, spanBuild: number | null = null, r: number = 4): boolean {
  if (!Number.isFinite(origin) || !Number.isFinite(vMin) || !Number.isFinite(vMax) || !(vMax > vMin)) return true;
  const span = vMax - vMin;
  if (Math.abs((vMin + vMax) / 2 - origin) > frac * span) return true;
  if (spanBuild != null) {
    if (!Number.isFinite(spanBuild) || !(spanBuild > 0)) return true;
    const ratio = spanBuild / span;
    if (ratio > r || ratio < 1 / r) return true;
  }
  return false;
}
