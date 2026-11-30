// src/indicators/lib/volatility.ts — Volatilité & canaux.
// Ports du Rust (indicator_cpu_ref.rs), avec corrections au CANON (lot D) là où le
// Rust simplifiait : keltner = EMA+ATR ; stdErrorBands lissé SMA(3) ; choppiness
// démarre à period-1 ; historicalVolatility en écart-type ÉCHANTILLON (ddof=1).
// Les variances de fenêtre (stddev/bollinger) restent population (ddof=0) = canon.
// Calcul f64, stockage f32.

import { smma, ema, sma } from './ma.ts';
import { trueRange } from './price.ts';
import { roc } from './oscillators.ts';
import { rollingMax, rollingMin, rollingMeanVar, rollingSum, rollingPosWeighted } from './window.ts';
import { detLog, detLogArray } from './det-math.ts';

/** Bandes upper / middle / lower (Float32Array, warm-up NaN) — bollinger/donchian/keltner/stdErrorBands/envelopes. */
type Bands = { upper: Float32Array; middle: Float32Array; lower: Float32Array };

/**
 * StdDev (population) sur une fenêtre glissante. Port de `stddev`.
 */
export function stddev(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  // O(n) shift-stable ré-ancré (byte-identique au 2-passes O(n·period) : 0 ULP fuzz, NaN inclus).
  const { varr } = rollingMeanVar(input, period);
  for (let i = period - 1; i < n; i++) {
    if (Number.isNaN(varr[i])) continue;
    out[i] = Math.sqrt(varr[i] / period);
  }
  return out;
}

/**
 * Bollinger Bands (upper, middle, lower) = SMA ± mult·StdDev. Port de `bollinger`.
 */
export function bollinger(input: ArrayLike<number>, period: number, mult: number): Bands {
  const n = input.length;
  const upper = new Float32Array(n).fill(NaN);
  const middle = new Float32Array(n).fill(NaN);
  const lower = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return { upper, middle, lower };
  // O(n) : moyenne (Sx plain ré-ancré) + variance (shift-stable) ; byte-identique au 2-passes
  // sur les 3 bandes (middle = SMA inclus). cf. window.ts::rollingMeanVar.
  const { mean, varr } = rollingMeanVar(input, period);
  for (let i = period - 1; i < n; i++) {
    if (Number.isNaN(varr[i])) continue;
    const dev = mult * Math.sqrt(varr[i] / period);
    upper[i] = mean[i] + dev;
    middle[i] = mean[i];
    lower[i] = mean[i] - dev;
  }
  return { upper, middle, lower };
}

/**
 * ATR — Average True Range = SMMA(TrueRange, period). Port de `atr`.
 */
export function atr(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number): Float32Array {
  return smma(trueRange(high, low, close), period);
}

/**
 * Donchian Channels (upper, middle, lower) = plus haut / médian / plus bas
 * sur `period`. Port de `donchian`.
 */
export function donchian(high: ArrayLike<number>, low: ArrayLike<number>, period: number): Bands {
  const n = Math.min(high.length, low.length);
  const upper = new Float32Array(n).fill(NaN);
  const middle = new Float32Array(n).fill(NaN);
  const lower = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return { upper, middle, lower };
  // max/min glissants O(n) (deque). emptyFill=NaN reproduit le post-test `!(hi>=lo)` :
  // fenêtre tout-NaN → hi=lo=NaN → NaN>=NaN faux → continue (garde NaN). Sinon hi/lo
  // finis → hi>=lo toujours vrai. Byte-identique.
  const hiW = rollingMax(high, period, new Float64Array(n), NaN);
  const loW = rollingMin(low, period, new Float64Array(n), NaN);
  for (let i = period - 1; i < n; i++) {
    const hi = hiW[i], lo = loW[i];
    if (!(hi >= lo)) continue; // fenêtre tout-NaN → garde NaN (≠ ±Infinity ; parité chandeKroll/52w)
    upper[i] = hi;
    middle[i] = (hi + lo) / 2;
    lower[i] = lo;
  }
  return { upper, middle, lower };
}

/**
 * Chaikin Volatility = ROC(EMA(H-L, period), period). Port de `indicator_all.rs::chaikin_volatility`.
 */
export function chaikinVolatility(high: ArrayLike<number>, low: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(high.length, low.length);
  const hl = new Float32Array(n);
  for (let i = 0; i < n; i++) hl[i] = high[i] - low[i];
  return roc(ema(hl, period), period);
}

/**
 * Keltner Channels CANONIQUES — EMA(close, period) ± mult·ATR(atrPeriod).
 * Correction canon (lot D) : le Rust faisait SMA(close) + mult·moyenne-TR ([APPROX]) ;
 * la version moderne (popularisée par Linda Raschke) centre sur l'EMA et mesure la
 * largeur avec l'ATR de Wilder (SMMA du True Range). CANON TradingView/StockCharts (20, 2.0, 10) :
 * longueur ATR SÉPARÉE de la base EMA — `atrPeriod` (défaut = period si absent, rétro-compat).
 * @param period   longueur de l'EMA-centre
 * @param [atrPeriod] longueur de l'ATR (défaut = period)
 */
export function keltner(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number, mult: number, atrPeriod?: number): Bands {
  const n = Math.min(high.length, low.length, close.length);
  const middle = ema(close, period); // centre = EMA (close.length === n pour des OHLC alignés)
  const atrVals = atr(high, low, close, atrPeriod != null ? atrPeriod : period); // ATR = SMMA(trueRange), longueur séparée
  const upper = new Float32Array(n).fill(NaN);
  const lower = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(middle[i]) || Number.isNaN(atrVals[i])) continue;
    upper[i] = middle[i] + mult * atrVals[i];
    lower[i] = middle[i] - mult * atrVals[i];
  }
  return { upper, middle, lower };
}

/**
 * Standard Error Bands CANONIQUES (Jon Andersen) — régression linéaire ± mult·SE,
 * le tout LISSÉ par une SMA(3). Correction canon (lot D) : le Rust ne lissait pas.
 * Ligne = SMA(endpoint de régression, 3) ; SE = √(Σ(close − (ic + sl·j))² / (period − 2)),
 * lissé SMA(3) aussi (SMA linéaire → lisser bande = lisser ligne ± mult·lisser SE).
 * Warm-up = (period−1) + 2 (le lissage SMA3). period < 2 → tout NaN.
 */
export function stdErrorBands(close: ArrayLike<number>, period: number, mult: number): Bands {
  const n = close.length;
  const upper = new Float32Array(n).fill(NaN);
  const middle = new Float32Array(n).fill(NaN);
  const lower = new Float32Array(n).fill(NaN);
  if (period < 2 || period > n) return { upper, middle, lower };
  const fp = period;
  const sx = (fp * (fp - 1)) / 2;
  const sx2 = (fp * (fp - 1) * (2 * fp - 1)) / 6;
  const rawMid = new Float32Array(n).fill(NaN); // endpoint de régression, non lissé
  const rawSE = new Float32Array(n).fill(NaN);  // erreur-standard, non lissée
  const d = fp * sx2 - sx * sx; // invariant (ne dépend pas de la fenêtre)
  // O(n) sur la régression : sy = Σclose, sxy = Σj·close (poids linéaires télescopés, byte-identique).
  // La SSE = Σ(close − (ic+sl·j))² (résidus d'un ajustement qui BOUGE) reste O(period) : non
  // réordonnable byte-id, et la forme par moments Σy²−… cancellerait. cf. window.ts::rollingPosWeighted.
  const { sum: syW, posw: sxyW } = rollingPosWeighted(close, period);
  for (let i = period - 1; i < n; i++) {
    if (Number.isNaN(syW[i]) || Math.abs(d) < 1e-10) continue;
    const start = i + 1 - period;
    const sy = syW[i], sxy = sxyW[i];
    const sl = (fp * sxy - sx * sy) / d;
    const ic = (sy - sl * sx) / fp;
    rawMid[i] = ic + sl * (fp - 1);
    let sse = 0;
    for (let j = 0; j < period; j++) { const diff = close[start + j] - (ic + sl * j); sse += diff * diff; }
    rawSE[i] = Math.sqrt(sse / (fp - 2));
  }
  const midS = sma(rawMid, 3);
  const seS = sma(rawSE, 3);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(midS[i]) || Number.isNaN(seS[i])) continue;
    middle[i] = midS[i];
    upper[i] = midS[i] + mult * seS[i];
    lower[i] = midS[i] - mult * seS[i];
  }
  return { upper, middle, lower };
}

/**
 * Bollinger %B = (prix − bande basse) / (bande haute − bande basse). Port de `indicator_cpu_ref.rs::bb_pct_b`.
 * upper NaN → NaN ; bande nulle (|range| < 1e-6) → 0.5 (convention partagée avec le shader GPU).
 */
export function bbPctB(input: ArrayLike<number>, period: number, mult: number): Float32Array {
  const { upper, lower } = bollinger(input, period, mult);
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(upper[i])) continue;
    const range = upper[i] - lower[i];
    out[i] = Math.abs(range) < 1e-6 ? 0.5 : (input[i] - lower[i]) / range;
  }
  return out;
}

/**
 * Bollinger Band Width = (haute − basse) / médiane · 100. Port de `indicator_cpu_ref.rs::bbw` (|médiane| < 1e-6 → NaN).
 */
export function bbw(input: ArrayLike<number>, period: number, mult: number): Float32Array {
  const { upper, middle, lower } = bollinger(input, period, mult);
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Math.abs(middle[i]) < 1e-6) continue; // warm-up : middle=NaN → NaN<1e-6 faux → tombe dans le else, (NaN-NaN)/NaN=NaN (≡ Rust)
    out[i] = ((upper[i] - lower[i]) / middle[i]) * 100;
  }
  return out;
}

/**
 * MA Envelopes — SMA ± pct%. Port de `indicator_cpu_ref.rs::envelopes`.
 * NB : `pct` est un POURCENTAGE (divisé par 100 ; pct=2.5 → bandes ±2.5%), contrairement
 * à maChannel dont l'offset est une fraction directe.
 * @param pct pourcentage (2.5 = ±2,5 %) — cf. `maChannel` qui prend une fraction
 */
export function envelopes(input: ArrayLike<number>, period: number, pct: number): Bands {
  const mid = sma(input, period);
  const factor = pct / 100;
  const n = input.length;
  const upper = new Float32Array(n).fill(NaN);
  const lower = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(mid[i])) continue;
    upper[i] = mid[i] * (1 + factor);
    lower[i] = mid[i] * (1 - factor);
  }
  return { upper, middle: mid, lower };
}

/**
 * Choppiness Index. Port de `indicator_cpu_ref.rs::choppiness`.
 * 100·ln(ΣTR / (plus haut − plus bas)) / ln(period). range/ΣTR < 1e-6 → NaN.
 * NB : démarre à `period−1` (1ʳᵉ fenêtre pleine) — correction canon (lot D) ; le Rust
 * démarrait à `period` (1 barre trop tard). Le ratio ln/ln est invariant à la base.
 */
export function choppiness(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(high.length, low.length, close.length);
  const out = new Float32Array(n).fill(NaN);
  const tr = trueRange(high, low, close);
  if (period <= 0 || period > n) return out;
  // max/min glissants O(n) (deque). emptyFill = seeds ±Infinity : fenêtre tout-NaN →
  // range=−Inf<1e-6 → continue (NaN), byte-identique. trSum = somme glissante ré-ancrée du
  // trueRange : le ré-ancrage (recompute exact tous les `period` pas) la rend byte-identique au
  // cumul naïf — le seuil trSum<1e-6 (≫ résidu f64) ne flippe pas. cf. window.ts::rollingSum.
  const hiW = rollingMax(high, period, new Float64Array(n), -Infinity);
  const loW = rollingMin(low, period, new Float64Array(n), Infinity);
  const trSumW = rollingSum(tr, period);
  // ln DÉTERMINISTE cross-machine (WASM) : lp = ln(period) scalaire + ln(trSum/range) en batch. cf. det-math.ts
  const lp = detLog(period);
  if (lp < 1e-6) return out; // period≈1 → l'ancien `if(lp<1e-6)continue` sautait tout i
  const args = new Float64Array(n).fill(NaN);
  for (let i = period - 1; i < n; i++) {
    const trSum = trSumW[i];
    const hi = hiW[i], lo = loW[i];
    const range = hi - lo;
    if (range < 1e-6 || trSum < 1e-6) continue;
    args[i] = trSum / range;
  }
  detLogArray(args); // ln en place
  for (let i = period - 1; i < n; i++) {
    if (!Number.isNaN(args[i])) out[i] = (100 * args[i]) / lp;
  }
  return out;
}

/**
 * Historical Volatility CANONIQUE = écart-type ÉCHANTILLON (ddof=1) des log-returns · √252.
 * Correction canon (lot D) : le Rust divisait la variance par `period` (ddof=0, population) ;
 * la HV standard estime sur un échantillon → division par `period−1`. period < 2 → tout NaN.
 */
export function historicalVolatility(close: ArrayLike<number>, period: number): Float32Array {
  const n = close.length;
  const logRet = new Float32Array(n).fill(NaN);
  // ln DÉTERMINISTE cross-machine (WASM) : ratios en f64 → ln en batch (1 frontière) → stockage f32.
  // Identique au ln natif du ratio puis troncature f32 (l'écart ULP libm-vs-moteur est absorbé par le f32).
  const ratio = new Float64Array(n).fill(NaN);
  for (let i = 1; i < n; i++) {
    if (close[i - 1] > 0 && close[i] > 0) ratio[i] = close[i] / close[i - 1];
  }
  detLogArray(ratio); // ln en place ; ln(NaN)=NaN (préfixe/trous conservés)
  for (let i = 1; i < n; i++) logRet[i] = ratio[i];
  const out = new Float32Array(n).fill(NaN);
  if (period < 2 || period > n) return out;
  const annualize = Math.sqrt(252);
  // O(n) shift-stable ; le finiteCount du helper ≡ l'ancien garde ok/break (logRet[0]=NaN inclus).
  const { varr } = rollingMeanVar(logRet, period);
  for (let i = period - 1; i < n; i++) {
    if (Number.isNaN(varr[i])) continue;
    out[i] = Math.sqrt(varr[i] / (period - 1)) * annualize; // ddof=1 (variance échantillon)
  }
  return out;
}

/**
 * Mass Index = Σ(EMA(H-L) / EMA(EMA(H-L))) sur `sumPeriod`. Port de `indicator_all.rs::mass_index`.
 * Un ratio NaN dans la fenêtre → sortie NaN.
 */
export function massIndex(high: ArrayLike<number>, low: ArrayLike<number>, emaPeriod: number, sumPeriod: number): Float32Array {
  const n = Math.min(high.length, low.length);
  const hl = new Float32Array(n);
  for (let i = 0; i < n; i++) hl[i] = high[i] - low[i];
  const e1 = ema(hl, emaPeriod);
  const e2 = ema(e1, emaPeriod);
  const ratio = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(e1[i]) || Number.isNaN(e2[i]) || Math.abs(e2[i]) < 1e-9) continue;
    ratio[i] = e1[i] / e2[i];
  }
  const out = new Float32Array(n).fill(NaN);
  // O(n) : somme glissante ré-ancrée ; le finiteCount ≡ l'ancien garde valid/break (un ratio NaN
  // dans la fenêtre → NaN). Sortie = la somme brute (f32) → byte-identique. cf. window.ts::rollingSum.
  const sumW = rollingSum(ratio, sumPeriod);
  for (let i = sumPeriod - 1; i < n; i++) {
    if (!Number.isNaN(sumW[i])) out[i] = sumW[i];
  }
  return out;
}
