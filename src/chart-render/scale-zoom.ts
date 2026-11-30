// src/chart-render/scale-zoom.ts — the manual Y-scale + box-zoom band MATH (DESIGN-chart-types
// §8: axis-drag rescale · independent Y wheel-zoom · box-zoom). Pure T0: every function maps an
// input band/rect to a new RAW [lo,hi] price band (the setPriceScaleOverride contract) or a bar
// window — the DOM binder (chart-ui/widgets/xy-scale.ts) owns events, this owns the numbers.
//
// All band arithmetic runs in the axis's SCALE SPACE u = priceToValue(price, mode) (ln for log,
// identity for linear/percent — percent is linear by the DESIGN-axes §8 pin), so a log-axis zoom
// multiplies price RATIOS and a linear-axis zoom price DELTAS — the same geometry the ticks and
// candles use. Anchored zooms keep the anchor price EXACTLY fixed (u-space lerp about u(anchor)).
//
// Drag gains: a full-gutter-height Y drag ≈ ×e^2.2 ≈ 9× band change; a full-plot-width X drag
// likewise — the TradingView-feel constant, pinned by tests as "monotone + anchor-fixed", not as
// a magic ratio. Node-tested in scale-zoom.test.mjs (matrix over modes, metamorphic inversions).

import { priceToValue, valueToPrice, yToPrice, type ScaleMode } from './price-scale.ts';

export interface RawBand { lo: number; hi: number }

/** Span guards: a band can neither collapse below ~1e-9 of its scale-space span nor blow past
 *  the f64 comfort zone (valueToPrice(709+, 'log') overflows to Infinity). */
const MIN_U_SPAN = 1e-9;
const MAX_U_ABS = 700;               // ln-space |u| cap (e^700 ≈ 1e304, still finite)
export const Y_DRAG_GAIN = 2.2;      // full-gutter drag ⇒ exp(±2.2) band factor
export const X_DRAG_GAIN = 2.2;      // full-plot drag ⇒ exp(±2.2) span factor
export const Y_WHEEL_K = 0.0015;     // exp zoom per wheel px (~20% per 120-unit notch — pan-zoom parity)

const validBand = (b: RawBand, mode: ScaleMode): boolean =>
  Number.isFinite(b.lo) && Number.isFinite(b.hi) && b.hi > b.lo && (mode !== 'log' || b.lo > 0);

/**
 * Re-span a raw price band by `factor` about `anchorPrice`, in scale space (factor > 1 widens —
 * zoom out). Returns null when the input is degenerate, the factor is a no-op/invalid, or the
 * result would leave the representable window (caller keeps the previous band).
 */
export function zoomedBand(band: RawBand, anchorPrice: number, factor: number, mode: ScaleMode): RawBand | null {
  if (!validBand(band, mode) || !Number.isFinite(factor) || factor <= 0 || factor === 1) return null;
  if (!Number.isFinite(anchorPrice) || (mode === 'log' && anchorPrice <= 0)) return null;
  const uLo = priceToValue(band.lo, mode), uHi = priceToValue(band.hi, mode);
  const uA = priceToValue(anchorPrice, mode);
  let nLo = uA + (uLo - uA) * factor;
  let nHi = uA + (uHi - uA) * factor;
  if (!(nHi - nLo >= MIN_U_SPAN)) return null;                       // collapsed past the floor
  if (mode === 'log' && (Math.abs(nLo) > MAX_U_ABS || Math.abs(nHi) > MAX_U_ABS)) return null;
  const lo = valueToPrice(nLo, mode), hi = valueToPrice(nHi, mode);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo)) return null;
  return { lo, hi };
}

/** The band-center price in SCALE space (the tilt-time drag anchor, where no cursor price exists). */
export function bandCenterPrice(band: RawBand, mode: ScaleMode): number {
  return valueToPrice((priceToValue(band.lo, mode) + priceToValue(band.hi, mode)) / 2, mode);
}

/**
 * Axis-drag Y rescale: the band at PRESS time re-spanned by the drag's total dy (down = widen —
 * candles flatten, the TradingView convention), anchored at the price under the press point.
 * Total-delta based (never incremental) so the mapping is stateless per move and reversible:
 * returning the cursor to the press point returns the exact press band.
 */
export function draggedBandY(pressBand: RawBand, dyPx: number, gutterH: number, anchorPrice: number, mode: ScaleMode): RawBand | null {
  if (!(gutterH > 0) || !Number.isFinite(dyPx)) return null;
  return zoomedBand(pressBand, anchorPrice, Math.exp((dyPx / gutterH) * Y_DRAG_GAIN), mode);
}

/** Axis-drag X rescale factor: drag right = stretch (span shrinks — zoom in), anchored by the
 *  CALLER at the right-edge bar (the trading convention). Total-delta based, like Y. */
export function draggedSpanFactorX(dxPx: number, plotW: number): number {
  if (!(plotW > 0) || !Number.isFinite(dxPx)) return 1;
  return Math.exp((-dxPx / plotW) * X_DRAG_GAIN);
}

export interface BoxGeom {
  padX: number; padR: number; padT: number; chartH: number; slot: number;
  viewStart: number; viewEnd: number; cw: number;
  /** The MARGINED projection band the pixels are packed at (geom.priceMin/priceMax). */
  priceMin: number; priceMax: number;
}

/**
 * A drag rectangle → the bar window + RAW price band it selects. Pixel corners come in any
 * order; the rect is clamped to the plot. Returns null for a degenerate rect (< 2px either
 * way — a click, not a box). The Y band is read off the CURRENT margined projection
 * (yToPrice), returned RAW — the override re-adds the ±3% margin, so the selection lands with
 * a small breathing border (deliberate: an exact-edge crop reads as clipped).
 * The bar window is inclusive and ≥ minSpan is the CALLER's clamp (view dispatch owns it).
 */
export function boxSelection(x0: number, y0: number, x1: number, y1: number, g: BoxGeom, mode: ScaleMode): { start: number; end: number; band: RawBand } | null {
  const plotL = g.padX, plotR = g.cw - g.padR, plotT = g.padT, plotB = g.padT + g.chartH;
  const xa = Math.max(plotL, Math.min(plotR, Math.min(x0, x1)));
  const xb = Math.max(plotL, Math.min(plotR, Math.max(x0, x1)));
  const ya = Math.max(plotT, Math.min(plotB, Math.min(y0, y1)));
  const yb = Math.max(plotT, Math.min(plotB, Math.max(y0, y1)));
  if (xb - xa < 2 || yb - ya < 2) return null;
  if (!(g.slot > 0)) return null;
  // the canonical inverse (pixelToBarLegacy): column CENTERS sit at +0.5 slot
  const start = Math.round((xa - g.padX) / g.slot + g.viewStart - 0.5);
  // the right plot edge is the viewEnd column's EXCLUSIVE edge — half-up rounding there would
  // admit a bar the user never boxed (§8 review pass-1) → clamp into the boxed window
  const end = Math.min(g.viewEnd, Math.round((xb - g.padX) / g.slot + g.viewStart - 0.5));
  // top pixel = high price, bottom = low
  const hi = yToPrice(ya, g.priceMin, g.priceMax, g.padT, g.chartH, mode);
  const lo = yToPrice(yb, g.priceMin, g.priceMax, g.padT, g.chartH, mode);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo)) return null;
  return { start, end: Math.max(end, start + 1), band: { lo, hi } };
}
