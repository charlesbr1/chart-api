// src/indicators/lib/price.ts — Transformations de prix per-élément + True Range.
// Port FIDÈLE de indicator_cpu_ref.rs (catégorie C). Ces séries n'ont PAS de
// warm-up NaN : chaque barre est définie indépendamment.

import { fmax } from './util.ts';

/** TypicalPrice = (H + L + C) / 3. Port de `typical_price`. */
export function typicalPrice(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>): Float32Array {
  const n = Math.min(high.length, low.length, close.length);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (high[i] + low[i] + close[i]) / 3;
  return out;
}

/** AveragePrice = (O + H + L + C) / 4. Port de `average_price`. */
export function averagePrice(open: ArrayLike<number>, high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>): Float32Array {
  const n = Math.min(open.length, high.length, low.length, close.length);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (open[i] + high[i] + low[i] + close[i]) / 4;
  return out;
}

/** MedianPrice = (H + L) / 2. Port de `median_price`. */
export function medianPrice(high: ArrayLike<number>, low: ArrayLike<number>): Float32Array {
  const n = Math.min(high.length, low.length);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = (high[i] + low[i]) / 2;
  return out;
}

/** BalanceOfPower = (C - O) / (H - L), 0 si range < 1e-9. Port de `balance_of_power`. */
export function balanceOfPower(open: ArrayLike<number>, high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>): Float32Array {
  const n = Math.min(open.length, high.length, low.length, close.length);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const range = high[i] - low[i];
    out[i] = range < 1e-9 ? 0 : (close[i] - open[i]) / range;
  }
  return out;
}

/**
 * True Range per-élément. Port de `true_range`.
 * tr[0] = H[0]-L[0] ; tr[i] = max(H-L, |H-Cprev|, |L-Cprev|).
 */
export function trueRange(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>): Float32Array {
  const n = Math.min(high.length, low.length, close.length);
  const out = new Float32Array(n);
  if (n === 0) return out;
  out[0] = high[0] - low[0];
  for (let i = 1; i < n; i++) {
    const hl = high[i] - low[i];
    const hc = Math.abs(high[i] - close[i - 1]);
    const lc = Math.abs(low[i] - close[i - 1]);
    out[i] = fmax(fmax(hl, hc), lc); // NaN-ignorant (≡ f32::max ; sinon un NaN empoisonne ATR/etc.)
  }
  return out;
}
