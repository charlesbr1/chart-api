// src/chart-render/percent-scale.ts — the RATIO-SPACE ⇄ PERCENT-DISPLAY algebra (DESIGN-compare-series
// §4, the "key design move"; L2 of the compare-series campaign).
//
// Percent mode shows every series as `% vs its own value at a SHARED anchor time`. The naive design packs
// display values `100·(p/a − 1)` and must RE-PACK every series whenever the anchor `a` moves — which would
// kill the sealed zero-repack pan/zoom/autoscale fast paths (a rolling "visible-left" anchor would re-pack
// every pan). Instead:
//
//   • the pack bakes  value = p / a₀   (a₀ = a per-series INTERNAL base fixed at pack time — any stable
//     value; here the series' close at the pack's first bar). This never changes as the anchor moves.
//   • the USER anchor `a` enters ONLY through the per-draw viewport Y-affine:
//         display = 100·(p/a − 1) = (100·a₀/a)·value − 100
//     — AFFINE in the packed value, i.e. exactly a vp.Y rebuild (syY / vOrigin / offset), the same machinery
//     the sealed autoscale-Y fast path already runs. So an anchor change — including a per-pan rolling
//     anchor — is a uniform viewport update, ZERO bytes re-packed.
//
// f32 correctness for free: ratios cluster around ~1.0 regardless of magnitude, so BTC at 60 000 and a
// micro-cap at 0.000001 share one f32 pipeline at full precision — unlike the absolute-value alternative,
// catastrophic in f32. This module is PURE (no engine imports) so the algebra is node-testable in isolation;
// the engine (mode3d pack + viewport) consumes `percentAffine`, the SVG axis/crosshair consume
// `priceToPercent`/`percentToPrice`.

/** The packed ratio value for a raw price under a per-series internal base `a₀`: `p / a₀`. A named seam so
 * the pack site and the tests agree on the one definition (the ratio the GPU stores, ~1.0 → f32-exact). */
export function packRatio(price: number, base: number): number {
  return price / base;
}

/** The viewport Y-affine that maps a packed ratio value (`p/a₀`) to its percent display:
 * `display = scale·value + offset`, with `scale = 100·a₀/a`, `offset = −100`  ⇒  `display = 100·(p/a − 1)`.
 * The ONLY place the user anchor `a` enters — an anchor move rebuilds this affine and re-packs nothing.
 * Precondition: `anchor > 0` (a real close at the anchor time); a degenerate anchor yields a non-finite
 * scale, which surfaces downstream as NaN (a broken line), never a silently wrong position. */
export function percentAffine(base: number, anchor: number): { scale: number; offset: number } {
  return { scale: 100 * base / anchor, offset: -100 };
}

/** Percent display of a PACKED ratio value under `(base a₀, anchor a)` — the GPU affine's arithmetic on the
 * CPU side: `100·(value·a₀/a − 1)`. Equals {@link priceToPercent}`(value·base, anchor)` up to float rounding
 * (the metamorphic invariance below). */
export function ratioToPercent(value: number, base: number, anchor: number): number {
  const { scale, offset } = percentAffine(base, anchor);
  return scale * value + offset;
}

/** Percent display of a raw PRICE under anchor `a`: `100·(price/a − 1)`. The base-INDEPENDENT truth — the
 * axis ticks, the crosshair % read-out and the autoscale display range all compute from this (no a₀), so
 * they can never disagree with each other about what "%" means. */
export function priceToPercent(price: number, anchor: number): number {
  return 100 * (price / anchor - 1);
}

/** Inverse of {@link priceToPercent}: the raw price that displays as `pct` percent under anchor `a`:
 * `a·(pct/100 + 1)`. For the crosshair/axis read-out (percent cursor → absolute price in the tooltip). */
export function percentToPrice(pct: number, anchor: number): number {
  return anchor * (pct / 100 + 1);
}

/** The packed ratio VALUE (`p/a₀`) that displays as `pct` percent under `(base a₀, anchor a)` — the inverse
 * of {@link ratioToPercent} in its first argument: `(pct/100 + 1)·a/a₀`. (Equals {@link percentToPrice}`(pct,
 * a)/a₀`, i.e. the price that shows `pct` %, packed with base a₀.) The bridge from the percent AXIS/autoscale
 * (which live in display % space) back to the ratio band the viewport needs. */
export function percentToRatioValue(pct: number, base: number, anchor: number): number {
  return (pct / 100 + 1) * anchor / base;
}

/** The RATIO-space value band `{vMin, vMax}` that frames a percent DISPLAY range `[dispMin, dispMax]` under
 * `(base a₀, anchor a)` — feed straight to the viewport (makeViewport): with the pack in ratio space, this
 * makes `value → pixel` reflect the % display, so `dispMax` sits at the top and `dispMin` at the bottom.
 * The load-bearing zero-repack move: a re-anchor (or a rolling visible-left anchor) recomputes the display
 * range and hence THIS band, but the packed ratios never move — the sealed pan/zoom vp-rebuild fast path
 * carries it. (`vMin/vMax` may invert if a<0; the caller supplies a real anchor > 0 and dispMax ≥ dispMin.) */
export function percentBand(dispMin: number, dispMax: number, base: number, anchor: number): { vMin: number; vMax: number } {
  return {
    vMin: percentToRatioValue(dispMin, base, anchor),
    vMax: percentToRatioValue(dispMax, base, anchor),
  };
}

/** Percent axis/read-out label: an EXPLICIT-SIGN percentage — `+12.40 %` / `-3.00 %` / `0.00 %`. The sign
 * makes the anchor-relative direction unambiguous (TV parity). `-0` collapses to `0` (rounding a tiny
 * negative to zero never shows `-0.00`). Non-finite → `—` (a corrupt value never throws on `.toFixed`).
 * `decimals` lets the axis compact for coarse ranges (a ±200 % view) while the crosshair stays precise.
 * The U+202F (narrow no-break space) before `%` matches the house French read-out voice (formatPriceFull). */
export function formatPercent(pct: number, decimals = 2): string {
  if (!Number.isFinite(pct)) return '—';
  const v = Number(pct.toFixed(decimals));                 // round once; folds -0 / -0.00x into 0
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${sign}${Math.abs(v).toFixed(decimals)}\u202F%`;
}

/**
 * widen-consumers FACTORIZATION - the ONE compare-widen union. Given the MARGINED main band
 * (price space), the main anchor, and each compare's display %-range, returns the widened
 * price band, or null when nothing can widen. The 2D axis (chart-frame widenAxis) and the 3D
 * lane (compare-lane compareWidenedBand) both delegate HERE - one implementation, zero drift
 * by construction (the divergence pin now guards the two wrappers' input plumbing only).
 * Semantics (canonical): a WITHIN-range compare still returns the round-tripped margined band
 * (the adjudicated LOW-4 stance - the GPU packs at the union whenever a compare is active);
 * NaN range edges self-skip (verbatim the 2D fold); +/-Inf flows to the sanity null; a
 * degenerate main band (non-finite percents) never widens (the defensive 2D stance,
 * canonicalized - unreachable in practice on the 3D side whose band is the stamped one).
 * EMPTY ranges = the round-tripped margined band (an ACTIVE lane with no contributing
 * range - the sealed compare-lane semantic); lane-ACTIVITY gating is the CALLERS' job
 * (the 2D axis passes through before calling; the 3D wrapper keeps its visible-gate).
 */
export function unionDisplayBand(
  marginedLo: number, marginedHi: number, aMain: number,
  ranges: ReadonlyArray<{ min: number; max: number }> | null,
): { priceMin: number; priceMax: number } | null {
  if (!(aMain > 0) || !ranges) return null;
  const dLo0 = priceToPercent(marginedLo, aMain), dHi0 = priceToPercent(marginedHi, aMain);
  if (!Number.isFinite(dLo0) || !Number.isFinite(dHi0)) return null;
  let dMin = dLo0, dMax = dHi0;
  for (const r of ranges) { if (r.min < dMin) dMin = r.min; if (r.max > dMax) dMax = r.max; }
  const priceMin = percentToPrice(dMin, aMain), priceMax = percentToPrice(dMax, aMain);
  return (priceMax > priceMin && Number.isFinite(priceMin) && Number.isFinite(priceMax)) ? { priceMin, priceMax } : null;
}
