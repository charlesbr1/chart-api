// src/indicators/lib/live/cols.ts — single-step derived-column helpers (Phase 5, Step A).
//
// The LIVE/resumable counterpart of the batch derived columns (price.ts). A batch fn
// materializes a whole column (e.g. trueRange(high,low,close) → Float32Array); the live
// engine needs the SAME value for ONE bar `i` from resident OHLCV, with ZERO allocation.
// These are the F4 "shared derived columns" (TR / hl2 / tp) at single-bar granularity —
// reused by atr / choppiness / vortex / supertrend / CKS so TR is computed once per bar.
//
// BIT-IDENTITY is the contract: each helper reproduces the batch element formula exactly
// (same operands, same order, same fmax NaN-semantics). The caller sources `closePrev`
// from the RESIDENT close column (close[i-1]); for the first bar (i === 0) it passes NaN
// (or anything non-finite) — `trueRange1` then collapses to high − low, byte-identical to
// `trueRange`'s explicit `out[0] = high[0] − low[0]` (price.ts:79), because fmax IGNORES a
// NaN operand: fmax(fmax(h−l, |h−NaN|), |l−NaN|) = fmax(fmax(h−l, NaN), NaN) = h−l.

import { fmax } from '../util.ts';

/**
 * True Range of ONE bar. Reproduces `price.ts::trueRange` element-for-element:
 *   tr = max(H−L, |H−Cprev|, |L−Cprev|)   (fmax = NaN-ignorant, ≡ f32::max).
 * For the first bar pass a non-finite `closePrev` → collapses to H−L (= trueRange's tr[0]).
 * A gap (close[i−1] = NaN) likewise collapses to H−L, exactly as the batch fmax does.
 * @param closePrev close of the previous bar (NaN for the first bar / a gap)
 */
export function trueRange1(high: number, low: number, closePrev: number): number {
  return fmax(fmax(high - low, Math.abs(high - closePrev)), Math.abs(low - closePrev));
}

/** hl2 of ONE bar = (H + L) / 2. Reproduces `price.ts::medianPrice` element formula. */
export function hl2_1(high: number, low: number): number {
  return (high + low) / 2;
}

/** Typical price of ONE bar = (H + L + C) / 3. Reproduces `price.ts::typicalPrice` element formula. */
export function tp_1(high: number, low: number, close: number): number {
  return (high + low + close) / 3;
}
