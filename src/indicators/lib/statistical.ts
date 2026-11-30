// src/indicators/lib/statistical.ts — Indicateurs statistiques.
// Port FIDÈLE de indicator_all.rs / indicator_cpu_ref.rs. Calcul f64, stockage f32.

import { rollingPosWeighted } from './window.ts';

/**
 * Correlation Coefficient (Pearson) glissant entre deux séries x et y sur `period`.
 * Port de `indicator_all.rs::correlation_coefficient`.
 * num = p·Σxy − Σx·Σy ; den = √((p·Σx² − (Σx)²)(p·Σy² − (Σy)²)) ; den < 1e-15 → 0.
 * period < 2 → tout NaN. Pour corr(série, série) = 1.
 */
export function correlationCoefficient(x: ArrayLike<number>, y: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(x.length, y.length);
  const out = new Float32Array(n).fill(NaN);
  if (period < 2 || period > n) return out;
  const fp = period;
  for (let i = period - 1; i < n; i++) {
    const start = i + 1 - period;
    let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
    for (let j = start; j <= i; j++) {
      const xv = x[j], yv = y[j];
      sx += xv;
      sy += yv;
      sxx += xv * xv;
      syy += yv * yv;
      sxy += xv * yv;
    }
    const num = fp * sxy - sx * sy;
    const den = Math.sqrt((fp * sxx - sx * sx) * (fp * syy - sy * sy));
    out[i] = den < 1e-15 ? 0 : num / den;
  }
  return out;
}

/**
 * Linear Regression Slope — pente de la régression linéaire glissante.
 * Port de `indicator_all.rs::linear_regression_slope`. period < 2 → tout NaN.
 * (La "Linear Regression Curve" = lsma, dans ma.ts.)
 */
export function linearRegressionSlope(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period < 2 || period > n) return out;
  const fp = period;
  const sumX = (fp * (fp - 1)) / 2;
  const sumX2 = (fp * (fp - 1) * (2 * fp - 1)) / 6;
  const denom = fp * sumX2 - sumX * sumX;
  // O(n) : sumY = Σx, sumXY = Σj·x (poids linéaires télescopés, byte-identique). cf. window.ts::rollingPosWeighted.
  const { sum, posw } = rollingPosWeighted(input, period);
  for (let i = period - 1; i < n; i++) {
    if (Number.isNaN(sum[i])) continue;
    out[i] = (fp * posw[i] - sumX * sum[i]) / denom;
  }
  return out;
}
