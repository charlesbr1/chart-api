// src/indicators/lib/volume.ts — Indicateurs de volume / flux.
// Port FIDÈLE de indicator_cpu_ref.rs / indicator_all.rs. Les cumulatifs
// gardent leur somme courante en f64 (carry) — plus précis que le f32 du Rust
// (qui relit out[i-1]) et conforme à la référence numpy f64, sans dérive sur de
// longues séries. Calcul f64, stockage f32.

import { sma, ema } from './ma.ts';
import { priceOscillator } from './oscillators.ts';

/**
 * OBV — On-Balance Volume. Port de `indicator_cpu_ref.rs::obv`.
 * out[0] = 0 ; out[i] = out[i-1] + sign(C[i]-C[i-1]) · V[i].
 */
export function obv(close: ArrayLike<number>, volume: ArrayLike<number>): Float32Array {
  const n = Math.min(close.length, volume.length);
  const out = new Float32Array(n);
  if (n === 0) return out;
  let cum = 0; // carry f64
  for (let i = 1; i < n; i++) {
    const sign = close[i] > close[i - 1] ? 1 : (close[i] < close[i - 1] ? -1 : 0);
    if (Number.isFinite(volume[i])) cum += sign * volume[i]; // volume NaN → carry conservé (parité famille hardenée)
    out[i] = cum;
  }
  return out;
}

/**
 * Net Volume — volume signé PAR BARRE (≠ OBV cumulatif). Implémentation RÉELLE
 * (le Rust aliase net_volume sur OBV = [APPROX], on fait le vrai).
 * nv[i] = +V si close↑, −V si close↓, 0 si inchangé. nv[0] = 0.
 */
export function netVolume(close: ArrayLike<number>, volume: ArrayLike<number>): Float32Array {
  const n = Math.min(close.length, volume.length);
  const out = new Float32Array(n);
  for (let i = 1; i < n; i++) {
    out[i] = close[i] > close[i - 1] ? volume[i] : (close[i] < close[i - 1] ? -volume[i] : 0);
  }
  return out;
}

/**
 * PVT — Price Volume Trend. Port de `indicator_all.rs::pvt`.
 * out[0] = 0 ; pct = (C[i]-C[i-1])/C[i-1] (|C[i-1]| < 1e-9 → 0) ; out[i] = out[i-1] + pct·V[i].
 */
export function pvt(close: ArrayLike<number>, volume: ArrayLike<number>): Float32Array {
  const n = Math.min(close.length, volume.length);
  const out = new Float32Array(n);
  let cum = 0; // carry f64
  for (let i = 1; i < n; i++) {
    const pct = Math.abs(close[i - 1]) < 1e-9 ? 0 : (close[i] - close[i - 1]) / close[i - 1];
    if (Number.isFinite(pct) && Number.isFinite(volume[i])) cum += pct * volume[i]; // trou → carry conservé
    out[i] = cum;
  }
  return out;
}

/**
 * Accumulation/Distribution Line. Port de `indicator_all.rs::accumulation_distribution`.
 * CLV = ((C-L)-(H-C))/(H-L) (range < 1e-9 → 0) ; cumul de CLV·V (out[0] inclus).
 */
export function accumulationDistribution(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, volume: ArrayLike<number>): Float32Array {
  const n = Math.min(high.length, low.length, close.length, volume.length);
  const out = new Float32Array(n);
  let cum = 0; // carry f64
  for (let i = 0; i < n; i++) {
    const range = high[i] - low[i];
    const clv = range < 1e-9 ? 0 : ((close[i] - low[i]) - (high[i] - close[i])) / range;
    if (Number.isFinite(clv) && Number.isFinite(volume[i])) cum += clv * volume[i]; // trou → carry conservé
    out[i] = cum;
  }
  return out;
}

/**
 * CMF — Chaikin Money Flow sur `period`. Port de `indicator_all.rs::cmf`.
 * Σ(CLV·V) / Σ(V) sur la fenêtre (Σ V < 1e-15 → 0). Accumulateurs f64.
 */
export function cmf(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, volume: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(high.length, low.length, close.length, volume.length);
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  for (let i = period - 1; i < n; i++) {
    const start = i + 1 - period;
    let mfvSum = 0, volSum = 0;
    for (let j = start; j <= i; j++) {
      const range = high[j] - low[j];
      const clv = range < 1e-9 ? 0 : ((close[j] - low[j]) - (high[j] - close[j])) / range;
      mfvSum += clv * volume[j];
      volSum += volume[j];
    }
    out[i] = volSum < 1e-15 ? 0 : mfvSum / volSum;
  }
  return out;
}

/**
 * VWAP — Volume Weighted Average Price (cumulatif, sans reset de session).
 * Port de `indicator_all.rs::vwap`. TP = (H+L+C)/3 ; Σ(TP·V)/Σ(V) ; ΣV < 1e-15 → NaN.
 * Accumulateurs f64.
 */
export function vwap(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, volume: ArrayLike<number>): Float32Array {
  const n = Math.min(high.length, low.length, close.length, volume.length);
  const out = new Float32Array(n).fill(NaN);
  let cumTpv = 0, cumVol = 0;
  for (let i = 0; i < n; i++) {
    const tp = (high[i] + low[i] + close[i]) / 3;
    if (Number.isFinite(tp) && Number.isFinite(volume[i])) { cumTpv += tp * volume[i]; cumVol += volume[i]; } // trou → carry conservé
    out[i] = cumVol < 1e-15 ? NaN : cumTpv / cumVol;
  }
  return out;
}

/**
 * Volume Oscillator = (SMA(fast) - SMA(slow)) / SMA(slow) · 100.
 * Port de `indicator_all.rs::volume_oscillator` (|SMA(slow)| < 1e-9 → skip).
 */
export function volumeOscillator(volume: ArrayLike<number>, fast: number, slow: number): Float32Array {
  const sf = sma(volume, fast);
  const ss = sma(volume, slow);
  const n = volume.length;
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(sf[i]) || Number.isNaN(ss[i]) || Math.abs(ss[i]) < 1e-9) continue;
    out[i] = ((sf[i] - ss[i]) / ss[i]) * 100;
  }
  return out;
}

/**
 * EOM — Ease of Movement CANONIQUE (Richard Arms). 1-period EMV = échelle·Δmid·(H−L)/V, puis SMA(period).
 * Correction canon (lot D) : le Rust renvoyait le 1-period EMV BRUT sans échelle ni lissage.
 * Δmid = mid[i]−mid[i-1] (mid = (H+L)/2) ; box ratio = (V/échelle)/(H−L) → EMV = Δmid/boxRatio
 * = échelle·Δmid·(H−L)/V (V ≈ 0 → 0). échelle = 10000 (divisor par défaut TradingView).
 * @param [scale=10000] échelle volume (divisor)
 */
export function eom(high: ArrayLike<number>, low: ArrayLike<number>, volume: ArrayLike<number>, period = 14, scale = 10000): Float32Array {
  const n = Math.min(high.length, low.length, volume.length);
  const raw = new Float64Array(n).fill(NaN); // 1-period EMV, scratch f64 (raw[0] = NaN → warm-up SMA)
  for (let i = 1; i < n; i++) {
    const dm = ((high[i] + low[i]) / 2) - ((high[i - 1] + low[i - 1]) / 2);
    const hl = high[i] - low[i];
    raw[i] = volume[i] < 1e-9 ? 0 : (dm * hl * scale) / volume[i]; // hl≈0 → dm·hl=0 → 0 naturellement
  }
  return sma(raw, period);
}

/**
 * MFI — Money Flow Index (« RSI du volume »). Port de `indicator_all.rs::mfi`.
 * TP=(H+L+C)/3, MF=TP·V (f64) ; sur la fenêtre, pos/neg selon TP↑/↓ ; 100−100/(1+pos/neg) ; neg<1e-15→100.
 * NB : démarre à `period` ; `period` comparaisons TP[j] vs TP[j-1] sur `[start .. i]`
 *   — correction canon (lot D) : `period` flux monétaires, pas `period-1` (le Rust en sommait un de moins).
 */
export function mfi(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, volume: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(high.length, low.length, close.length, volume.length);
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period >= n) return out;
  const tp = new Float64Array(n);
  const mf = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    tp[i] = (high[i] + low[i] + close[i]) / 3;
    mf[i] = tp[i] * volume[i];
  }
  for (let i = period; i < n; i++) {
    const start = i + 1 - period;
    let pos = 0, neg = 0;
    for (let j = start; j <= i; j++) { // `period` comparaisons (canon), pas period-1
      if (tp[j] > tp[j - 1]) pos += mf[j]; else if (tp[j] < tp[j - 1]) neg += mf[j]; // TP inchangé EXCLU (canon)
    }
    out[i] = (pos + neg) < 1e-15 ? 50 : (neg < 1e-15 ? 100 : 100 - 100 / (1 + pos / neg)); // plat/sans flux → 50
  }
  return out;
}

/**
 * Chaikin Oscillator = PriceOscillator(EMA fast/slow) de la ligne A/D.
 * Port de `indicator_all.rs::chaikin_oscillator`.
 */
export function chaikinOscillator(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, volume: ArrayLike<number>, fast: number, slow: number): Float32Array {
  const ad = accumulationDistribution(high, low, close, volume);
  return priceOscillator(ad, fast, slow);
}

/**
 * Klinger Volume Oscillator CANONIQUE (Stephen Klinger). KVO = EMA(VF, fast) − EMA(VF, slow).
 * Correction canon (lot D) : le Rust faisait VF = V·dir ([APPROX]) ; la vraie « Volume Force »
 * utilise une mesure cumulative `cm` :
 *   dm = H−L ; trend = +1 si (H+L+C) > (H+L+C)[-1] sinon −1 ;
 *   cm = (trend == trend[-1]) ? cm[-1] + dm : dm[-1] + dm ;
 *   VF = V · |2·(dm/cm − 1)| · trend · 100 (cm == 0 → facteur 2 : le facteur est une magnitude |·| donc ≥ 0). VF[0] = 0 (init ; cohérent : cm₀=dm₀ → dm/cm=1).
 * fast/slow standard = 34/55. Carrys d'état (cm/dm/trend) en f64.
 */
export function klingerOscillator(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, volume: ArrayLike<number>, fast: number, slow: number): Float32Array {
  const n = Math.min(high.length, low.length, close.length, volume.length);
  const vf = new Float64Array(n); // Volume Force, scratch f64 (vf reste 0 sur les barres trouées)
  // graine sur la 1ʳᵉ barre FINIE (parité ema/smma/fisher) : un préfixe NaN figerait sinon cm/prevHlc
  // (cm = NaN sur les DEUX branches) → vf tout-NaN → KVO + signal entièrement NaN. Sur données propres
  // j = 0 → comportement byte-identique (graine barre 0, boucle dès i=1).
  let j = 0;
  while (j < n && !(Number.isFinite(high[j]) && Number.isFinite(low[j]) && Number.isFinite(close[j]))) j++;
  if (j < n) {
    let cm = high[j] - low[j]; // cm = dm à la graine
    let prevDm = cm;
    let prevTrend = 1;
    let prevHlc = high[j] + low[j] + close[j];
    for (let i = j + 1; i < n; i++) {
      if (!(Number.isFinite(high[i]) && Number.isFinite(low[i]) && Number.isFinite(close[i]))) continue; // trou → vf[i]=0, carry conservé
      const dm = high[i] - low[i];
      const hlc = high[i] + low[i] + close[i];
      const trend = hlc > prevHlc ? 1 : -1;
      cm = trend === prevTrend ? cm + dm : prevDm + dm;
      const temp = cm === 0 ? 2 : Math.abs(2 * (dm / cm - 1)); // cm==0 dégénéré : magnitude ABSOLUE (≥0), pas −2 (le facteur est un |·|)
      vf[i] = volume[i] * temp * trend * 100;
      prevDm = dm; prevTrend = trend; prevHlc = hlc;
    }
  }
  return priceOscillator(vf, fast, slow);
}

/**
 * Elder's Force Index = EMA((C[i]−C[i-1])·V[i], period). Port de `indicator_all.rs::elders_force_index`.
 */
export function eldersForceIndex(close: ArrayLike<number>, volume: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(close.length, volume.length);
  const raw = new Float32Array(n).fill(NaN);
  for (let i = 1; i < n; i++) raw[i] = (close[i] - close[i - 1]) * volume[i];
  return ema(raw, period);
}
