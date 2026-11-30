// src/chart-3d/viewport.ts — the PER-PANE data→pixel viewport affine for the WebGPU chart. PURE, node-tested.
//
// WHY (docs/HANDOFF-gpu-viewport-transform.md). Today the candle instance buffer bakes PIXEL coordinates
// (xCenter = legacyPixelX(bar), y* = priceToY(price)) — so every pan / zoom-X / autoscale-Y re-bakes the
// WHOLE buffer. The fix: store the candles in DATA space (x = bar index, y = value = price | ln price)
// ONCE, GPU-resident, and express pan / zoom / autoscale as a per-frame AFFINE folded into the camera
// (a uniform change → 0 re-pack). This module builds that affine and is the SSOT-faithful bridge:
//   • X ≡ legacyPixelX / computeTransform (chart-render/geometry.ts): x_px = padX + (bar − viewStart + 0.5)·slot.
//        slot is the stamped px/bar (= chartW/nBars = BAR_WIDTH_DATA·sx, the SAME affine computeTransform emits
//        for the 2D SVG). We do NOT re-implement a new X mapping — viewport.test.mjs PINS the Viewport's X to
//        BOTH legacyPixelX AND computeTransform so a convention change in either breaks the test.
//   • Y reuses makeYTransform (chart-render/y-transform.ts): the value→pixel scale that already reproduces
//        priceToY AND already owns the f32 deep-zoom rebase (`origin`). We don't duplicate it — we adapt its
//        {sy, ty} to the GPU sign convention (below) and the byte-exactness is pinned in the test.
//
// THE f32 RELATIVE-ORIGIN RULE (the GPU precision trap n°1 — BOTH axes). The instance attributes upload as
// f32; the folded matrix entries are f32 too. So every coordinate the GPU touches must stay in an f32-exact
// range — which the ABSOLUTE data coordinate is NOT:
//   • X — a bar index past 2^24 (16 777 216) loses integer precision in f32 → candles snap/jitter. Store
//        xRel = bar − packOrigin; the pack covers only view+overscan (a few k bars) → xRel small → exact.
//   • Y — an un-rebased ln(price) ≈ 11 has an f32 ULP ≈ 1e-6, LARGER than a deep-zoom band's whole span
//        (a 0.0001% window ≈ 1e-6 in log space) → the band collapses to a staircase. Store vRel = value −
//        vOrigin (|vRel| ≤ span/2 → exact). Same trap, same fix y-transform.ts documents for the 2D rasterizer.
//   packOrigin / vOrigin live in the affine TRANSLATE (txX / tyY), so the GPU never sees the absolute
//   coordinate. WHEN TO RE-BASE them is the CALLER's call (steps 2–3), NOT this module's: re-base only on a
//   re-pack (LOD / dataset / append), governed for Y by y-transform.ts driftExceeds (the centre-drift gate —
//   the relevant one here, since the f32 vRel quantum is RELATIVE, so the SVG's absolute-quantum span-ratio
//   gate matters less for the GPU buffer). NOT on pan / zoom / autoscale. viewport.test.mjs proves rebasing is
//   BOTH necessary (negative controls jitter) AND sufficient.
//
// COMPOSITION. matrix() maps the REBASED data point (xRel, vRel, z, 1) → (x_px, y_px, z, 1) — an affine
// (w = 1, no perspective; z passes through untouched, it is already the indicator-depth in px). The renderer
// folds it into the camera: MVP = Camera · Viewport, so `pos = MVP · vec4(dataPos, 1)` reproduces today's
// `Camera · pixelPos` to ≤ 1 ULP. Generic per-pane (own rect + own value band) so the oscillator sub-panes
// (RSI / MACD / a signed PnL band) reuse the SAME machinery — the other half of the drop-SVG.

import * as mat4 from './mat4.ts';
import { makeYTransform } from '../chart-render/y-transform.ts';

/** The X side: bar-index → pixel. `packOrigin` = the instance rebase origin (the GPU stores bar − packOrigin). */
export interface ViewportX {
  /** first visible bar index (the 2D chart's viewStart) */ viewStart: number;
  /** px per bar (the stamped `slot` = chartW/nBars = BAR_WIDTH_DATA·sx) */ slot: number;
  /** left plot pad (px) */ padX: number;
  /** the rebase origin (renderStart in production) — re-based only on a re-pack, NOT on pan/zoom */ packOrigin: number;
}

/** The Y side: value (price | ln price) → pixel, over the value band [vMin, vMax]. `vOrigin` = the rebase origin. */
export interface ViewportY {
  /** band minimum in VALUE space (log-price in log mode, price in linear; may be negative for a signed pane) */ vMin: number;
  /** band maximum in VALUE space (> vMin) */ vMax: number;
  /** top plot pad (px) */ padT: number;
  /** plot height (px, > 0) */ chartH: number;
  /** the rebase origin (use the band centre at pack time — see {@link bandCentre}) */ vOrigin: number;
}

/** A pane's data→pixel viewport affine: the scalars, the rebase origins, the toPixel projections, and the fold matrix. */
export interface Viewport {
  /** px per bar (= slot) — the X scale; step 2's shader also needs it to map the bar-unit body half-width AND
   *  the 0.6 CSS-px MIN-VISIBLE-WICK floor into/out of bar space (the floor is a PIXEL quantity → divide by sxX
   *  if applied to bar-unit geometry, or keep it as a post-matrix pixel clamp). The bar→px width contract is
   *  pinned in viewport.test.mjs. */
  sxX: number;
  /** X translate (px) — folds padX, viewStart, the +0.5 bar-centre, AND packOrigin */
  txX: number;
  /** px per value-unit — NEGATIVE (screen y is down: a larger value sits higher) */
  syY: number;
  /** Y translate (px) — folds padT, chartH, the band, AND vOrigin */
  tyY: number;
  /** the X rebase origin (the caller bakes xRel = bar − packOrigin into the instance) */
  packOrigin: number;
  /** the Y rebase origin (the caller bakes vRel = value − vOrigin into the instance) */
  vOrigin: number;
  /** rebased bar (xRel = bar − packOrigin) → pixel x */
  toPixelXFromRel(xRel: number): number;
  /** absolute bar index → pixel x (pinned ≈ legacyPixelX, ≤ 1 ULP at packOrigin=viewStart) — delegates to toPixelXFromRel */
  toPixelX(bar: number): number;
  /** rebased value (vRel = value − vOrigin) → pixel y */
  toPixelValueFromRel(vRel: number): number;
  /** absolute value (price | ln price) → pixel y (≈ priceToY; reuses makeYTransform exactly) — delegates to toPixelValueFromRel */
  toPixelValue(value: number): number;
  /** column-major 4×4 affine on (xRel, vRel, z, 1) → (x_px, y_px, z, 1); fold into the camera MVP */
  matrix(): number[];
}

/**
 * Build a pane's viewport affine, or `null` on degenerate geometry — slot ≤ 0, an empty/inverted band
 * (vMax ≤ vMin), chartH ≤ 0, any non-finite input, OR a finite-but-degenerate combination whose derived
 * affine scalars overflow to ±Infinity/NaN (e.g. an underflowing band span → an infinite Y scale). The
 * returned Viewport is GUARANTEED to carry finite affine scalars; the caller falls back to a full re-pack /
 * skips the frame, exactly as the existing 3D paths do on bad coords. (packOrigin/vOrigin are expected to be
 * real coordinates — bar indices and band values — not astronomical magnitudes; the guard is finiteness, not
 * a defense against absurd-but-finite origins the caller never produces.)
 */
export function makeViewport(x: ViewportX, y: ViewportY): Viewport | null {
  const { viewStart, slot, padX, packOrigin } = x;
  if (!Number.isFinite(viewStart) || !Number.isFinite(slot) || !Number.isFinite(padX) || !Number.isFinite(packOrigin)) return null;
  if (!(slot > 0)) return null;
  // Y SSOT: makeYTransform owns the value→pixel scale (and the priceToY parity + the f32 origin rebase). It
  // returns { sy > 0, ty } for the 2D convention y = ty + sy·(vOrigin − value) (sy kept positive there for the
  // SVG layer's raster heuristics). The GPU stores vRel = value − vOrigin and wants y = syY·vRel + tyY, so:
  //   y = ty + sy·(vOrigin − value) = ty − sy·(value − vOrigin) ⇒ syY = −sy, tyY = ty.
  // Storing vRel (not yLocal = origin − value) keeps the baked instance value MONOTONE-with-price (the natural
  // "this is the value" semantics for the data-space buffer); the single negation lives once, in syY.
  const yt = makeYTransform(y.vMin, y.vMax, y.padT, y.chartH, y.vOrigin);
  if (!yt) return null;

  const sxX = slot;
  // x_px = slot·(bar − packOrigin) + txX must equal legacyPixelX = padX + (bar − viewStart + 0.5)·slot.
  // Solving the constant: txX = padX + (packOrigin − viewStart + 0.5)·slot. (When packOrigin = viewStart this
  // is padX + 0.5·slot.) The +0.5 bar-centre is folded into the translate so the instance carries the bare bar
  // index. Parity vs legacyPixelX is ≤ 1 ULP at packOrigin = viewStart; the error grows ∝ |packOrigin −
  // viewStart|·slot·ε (f64 cancellation in txX), but stays far sub-pixel for any realistic origin (packOrigin =
  // renderStart, within overscan of viewStart). Pinned by viewport.test.mjs against legacyPixelX AND computeTransform.
  const txX = padX + (packOrigin - viewStart + 0.5) * slot;
  const syY = -yt.sy;
  const tyY = yt.ty;
  // Totalize the "degenerate → null" contract: makeYTransform finite-checks its INPUTS but not its derived
  // sy (an underflowing span → sy = Infinity); slot = MAX_VALUE → txX = Infinity. Reject any non-finite scalar
  // here so a returned Viewport never silently maps to Inf/NaN.
  if (!Number.isFinite(sxX) || !Number.isFinite(txX) || !Number.isFinite(syY) || !Number.isFinite(tyY)) return null;

  const vOrigin = y.vOrigin;
  const po = packOrigin;
  const toPixelXFromRel = (xRel: number): number => sxX * xRel + txX;
  const toPixelValueFromRel = (vRel: number): number => syY * vRel + tyY;

  return {
    sxX, txX, syY, tyY, packOrigin: po, vOrigin,
    toPixelXFromRel,
    toPixelX: (bar) => toPixelXFromRel(bar - po),               // delegate → can't desync from the FromRel form
    toPixelValueFromRel,
    toPixelValue: (value) => toPixelValueFromRel(value - vOrigin),
    // Column-major (mat4 storage): operates on the REBASED data point. Row0 scales/translates x, row1 y, row2
    // is identity on z (depth is already px, unchanged), row3 keeps w = 1 (affine — the perspective divide is
    // the camera's job, downstream of this fold). mat4.transform(matrix(), xRel, vRel, z, 1) ≡ the scalars above.
    matrix: () => mat4.fromRowMajor([
      sxX, 0, 0, txX,
      0, syY, 0, tyY,
      0, 0, 1, 0,
      0, 0, 0, 1,
    ]),
  };
}

/**
 * The natural Y rebase origin for a value band: its centre. Matches y-transform.ts's guidance (use the
 * build-time band centre as `origin`) so |vRel| ≤ span/2 and f32 keeps the full deep-zoom band smooth. Uses
 * (vMin+vMax)/2 to stay byte-aligned with that SSOT convention; an absurd band (e.g. ±1e308) overflowing to
 * a non-finite centre is backstopped by makeViewport's finite-scalar guard (→ null), so callers never get a
 * silently-wrong origin.
 */
export function bandCentre(vMin: number, vMax: number): number {
  return (vMin + vMax) / 2;
}
