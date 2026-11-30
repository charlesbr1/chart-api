// src/indicators/lib/ma.ts — Moyennes mobiles.
//
// Port FIDÈLE de charting-view-rust/charting-engine/src/indicator_cpu_ref.rs
// (code natif lourdement revu pour perf + exactitude — source de vérité).
// Discipline commune à toute la lib indicateurs :
//   • calcul en f64 (accumulateur / carry de récurrence),
//   • stockage en f32 (Float32Array) — l'écriture typée arrondit toute seule,
//   • warm-up NaN (les indices avant la fenêtre de chauffe restent NaN),
//   • les consommateurs filtrent sur Number.isFinite.
//
// IMPORTANT (le piège corrigé vs l'ancienne precompute.js) : le carry des
// récurrences (EMA…) est gardé dans une variable f64 `prev` — on ne relit
// JAMAIS la sortie f32 `out[i-1]`, sinon on ré-arrondit en f32 à chaque pas
// (perte de précision cumulée). Conforme à indicator_cpu_ref.rs.

import { fmax } from './util.ts';
import { rollingSum, rollingPosWeighted } from './window.ts';
import { detExpArray, detCosArray, detPow } from './det-math.ts';

/** SMA — Simple Moving Average. Port de `indicator_cpu_ref.rs::sma`. */
export function sma(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  // O(n) : somme glissante ré-ancrée (byte-identique à la re-sommation par fenêtre). cf. window.ts::rollingSum.
  const sum = rollingSum(input, period);
  for (let i = period - 1; i < n; i++) {
    if (Number.isNaN(sum[i])) continue;
    out[i] = sum[i] / period;
  }
  return out;
}

/**
 * EMA — Exponential Moving Average. Port de `indicator_cpu_ref.rs::ema`.
 * Seed = SMA des `period` premières valeurs CONSÉCUTIVES finies ; carry f64 ;
 * les valeurs non-finies en cours de série sont sautées (carry conservé).
 */
export function ema(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  const k = 2 / (period + 1);
  // Premier index où `period` valeurs finies consécutives sont disponibles.
  let seedEnd = -1;
  let finiteCount = 0;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(input[i])) {
      if (++finiteCount >= period) { seedEnd = i; break; }
    } else {
      finiteCount = 0;
    }
  }
  if (seedEnd < 0) return out;
  const seedStart = seedEnd + 1 - period;
  let sum = 0;
  for (let i = seedStart; i <= seedEnd; i++) sum += input[i];
  let prev = sum / period; // carry f64 — JAMAIS relu depuis out[]
  out[seedEnd] = prev;
  for (let i = seedEnd + 1; i < n; i++) {
    if (!Number.isFinite(input[i])) continue;
    prev = input[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/**
 * WMA — Weighted Moving Average (poids linéaires 1..period).
 * Port de `indicator_cpu_ref.rs::wma` (accumulateur en f64, ≥ précision Rust f32).
 */
export function wma(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  const wTotal = (period * (period + 1)) / 2;
  // O(n) : Σ(j+1)·x = posw + sum (poids linéaires télescopés, byte-identique). cf. window.ts::rollingPosWeighted.
  const { sum, posw } = rollingPosWeighted(input, period);
  for (let i = period - 1; i < n; i++) {
    if (Number.isNaN(sum[i])) continue;
    out[i] = (posw[i] + sum[i]) / wTotal;
  }
  return out;
}

/**
 * SMMA — Smoothed (Wilder) Moving Average. Port de `indicator_cpu_ref.rs::smma`, DURCI à la
 * NaN comme ema : seed sur le 1er bloc de `period` valeurs FINIES consécutives, saute les
 * non-finies en cours (carry conservé). Byte-identique au seed naïf sur données propres ; mais
 * un préfixe/gap NaN (asset à courte histoire, UT re-agrégée, trou de live) n'empoisonne plus
 * TOUTE la série — l'ATR de Wilder (= smma(trueRange)) et ses dérivés keltner/supertrend/
 * chandeKroll en dépendaient. Subsume l'ancien `smma_skip_nan` (ADX). Carry f64.
 */
export function smma(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  let seedEnd = -1, finiteCount = 0;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(input[i])) { if (++finiteCount >= period) { seedEnd = i; break; } }
    else finiteCount = 0;
  }
  if (seedEnd < 0) return out;
  let sum = 0;
  for (let i = seedEnd + 1 - period; i <= seedEnd; i++) sum += input[i];
  let prev = sum / period; // carry f64 — jamais relu depuis out[]
  out[seedEnd] = prev;
  for (let i = seedEnd + 1; i < n; i++) {
    if (!Number.isFinite(input[i])) continue; // saute le gap, conserve le carry
    prev = (prev * (period - 1) + input[i]) / period;
    out[i] = prev;
  }
  return out;
}

/**
 * DEMA — Double EMA : 2·EMA(p) − EMA(EMA(p)). Port de `indicator_cpu_ref.rs::dema`.
 * NB : chaîne des EMA stockées f32 (le Rust `ema()` renvoie Vec<f32>) — choix
 * fidèle au Rust ET à l'app actuelle ; valide le golden à la tolérance composite.
 */
export function dema(input: ArrayLike<number>, period: number): Float32Array {
  const e1 = ema(input, period);
  const e2 = ema(e1, period);
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(e1[i]) || Number.isNaN(e2[i])) continue;
    out[i] = 2 * e1[i] - e2[i];
  }
  return out;
}

/** TEMA — Triple EMA : 3·E1 − 3·E2 + E3. Port de `indicator_cpu_ref.rs::tema`. */
export function tema(input: ArrayLike<number>, period: number): Float32Array {
  const e1 = ema(input, period);
  const e2 = ema(e1, period);
  const e3 = ema(e2, period);
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(e1[i]) || Number.isNaN(e2[i]) || Number.isNaN(e3[i])) continue;
    out[i] = 3 * e1[i] - 3 * e2[i] + e3[i];
  }
  return out;
}

/**
 * HMA — Hull Moving Average. Port de `indicator_all.rs::hma`.
 * WMA(2·WMA(p/2) − WMA(p), round(√p)). Chaîne des WMA stockées f32 (fidèle Rust).
 */
export function hma(input: ArrayLike<number>, period: number): Float32Array {
  const half = Math.max(Math.floor(period / 2), 1);
  const sqrtP = Math.max(Math.round(Math.sqrt(period)), 1);
  const wHalf = wma(input, half);
  const wFull = wma(input, period);
  const n = input.length;
  const diff = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(wHalf[i]) || Number.isNaN(wFull[i])) continue;
    diff[i] = 2 * wHalf[i] - wFull[i];
  }
  return wma(diff, sqrtP);
}

/**
 * ALMA — Arnaud Legoux MA (fenêtre gaussienne). Port de `indicator_all.rs::alma`.
 * Poids calculés en f64 (vs f32 Rust → ≥ précis ; cos/exp = parité transcendante
 * impossible, écart sous-pixel). m = offset·(period-1), s = period/sigma.
 * @param offset décalage du pic gaussien dans [0,1]
 * @param sigma largeur de la gaussienne
 */
export function alma(input: ArrayLike<number>, period: number, offset: number, sigma: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  const m = offset * (period - 1);
  const s = period / sigma;
  // exp DÉTERMINISTE cross-machine (WASM) sur les poids gaussiens (calculés une fois). cf. det-math.ts
  const weights = new Float64Array(period);
  for (let j = 0; j < period; j++) weights[j] = -((j - m) * (j - m)) / (2 * s * s);
  detExpArray(weights); // exp en place → poids gaussiens
  let wSum = 0;
  for (let j = 0; j < period; j++) wSum += weights[j];
  for (let i = period - 1; i < n; i++) {
    const start = i + 1 - period;
    let val = 0;
    for (let j = 0; j < period; j++) val += weights[j] * input[start + j];
    out[i] = val / wSum;
  }
  return out;
}

/**
 * LSMA — Least Squares MA (endpoint de régression linéaire). Port de `indicator_all.rs::lsma`.
 * (= "Linear Regression Curve".) period < 2 → tout NaN.
 */
export function lsma(input: ArrayLike<number>, period: number): Float32Array {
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
    const slope = (fp * posw[i] - sumX * sum[i]) / denom;
    const intercept = (sum[i] - slope * sumX) / fp;
    out[i] = intercept + slope * (fp - 1);
  }
  return out;
}

/**
 * GMMA — Guppy Multiple MA : 12 EMA (3,5,8,10,12,15 court + 30,35,40,45,50,60 long).
 * Port de `indicator_all.rs::gmma`. Clés `ma{période}` (≠ Array → for…in du precompute sûr).
 */
export function gmma(input: ArrayLike<number>): { ma3: Float32Array; ma5: Float32Array; ma8: Float32Array; ma10: Float32Array; ma12: Float32Array; ma15: Float32Array; ma30: Float32Array; ma35: Float32Array; ma40: Float32Array; ma45: Float32Array; ma50: Float32Array; ma60: Float32Array } {
  return {
    ma3: ema(input, 3), ma5: ema(input, 5), ma8: ema(input, 8),
    ma10: ema(input, 10), ma12: ema(input, 12), ma15: ema(input, 15),
    ma30: ema(input, 30), ma35: ema(input, 35), ma40: ema(input, 40),
    ma45: ema(input, 45), ma50: ema(input, 50), ma60: ema(input, 60),
  };
}

/**
 * McGinley Dynamic. Port de `indicator_all.rs::mcginley_dynamic`.
 * Seed = SMA(period)[period-1] ; out[i] = prev + (price-prev)/max(period·(price/prev)^4, 1e-15).
 * Carry f32 re-lu depuis la sortie (fidèle au Rust, seule validation = oracle Rust).
 */
export function mcginleyDynamic(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  out[period - 1] = sma(input, period)[period - 1];
  if (Number.isNaN(out[period - 1])) return out;
  const fp = period;
  let lastIdx = period - 1; // dernier out FINI : carry f32 re-lu (= i-1 sur données propres → parité oracle)
  for (let i = period; i < n; i++) {
    const price = input[i];
    // gap : prix non-fini OU ≤ 0. Le ratio price/prev exploserait (price=0 → denom=1e-15 →
    // ±1e17 puis ±Infinity). On saute (NaN local) en CONSERVANT le carry → reprise après le trou.
    if (!(price > 0)) { out[i] = NaN; continue; }
    const prev = out[lastIdx]; // carry f32 (≡ Rust `out[i-1] as f64`)
    const ratio = price / prev;
    const denom = fmax(fp * detPow(ratio, 4), 1e-15); // pow DÉTERMINISTE (WASM ; `**4`=libm pow, non-déterministe sinon)
    const candidate = prev + (price - prev) / denom;
    // un gap EXTRÊME (krach ~90 % en 1 barre) rend denom ≪ 1 → la correction sur-tire le carry dans
    // le négatif, qui explose ensuite en ±Infinity (ratio⁴ d'un prev<0). Le McGinley d'un prix POSITIF
    // reste positif : un candidat non-fini ou ≤ 0 = instabilité → NaN local, carry positif conservé,
    // reprise dès que le prix se stabilise. Données propres : candidate toujours >0 fini → inchangé.
    if (!Number.isFinite(candidate) || candidate <= 0) { out[i] = NaN; continue; }
    out[i] = candidate;
    lastIdx = i;
  }
  return out;
}

/**
 * KAMA — Kaufman Adaptive MA. ER corrigé au CANON Kaufman/TA-Lib (≠ port Rust : fenêtre volatilité).
 * Seed = prix[period-1] ; ER = |Δ sur period| / Σ|Δ_bar| sur LA MÊME fenêtre period ; SC = (ER·(2/3 − 2/31) + 2/31)².
 * Carry f32 re-lu. period < 2 → tout NaN. Validé par fixture hand-computée (retiré de l'oracle Rust).
 */
export function kama(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period < 2 || period > n) return out;
  const fastSc = 2 / 3, slowSc = 2 / 31;
  // CANON Kaufman/TA-Lib : la volatilité somme les `period` deltas SUR LA MÊME fenêtre [i-period..i] que
  // la direction. O(n) : on pré-calcule |Δ| puis une somme glissante ré-ancrée → volSum[i-1] = Σ_{k=i-period}^{i-1}|Δ|
  // (byte-identique au cumul naïf, carry inclus — le ré-ancrage resynchronise. cf. window.ts::rollingSum).
  const absDelta = new Float64Array(n > 0 ? n - 1 : 0);
  for (let k = 0; k < absDelta.length; k++) absDelta[k] = Math.abs(input[k + 1] - input[k]);
  const volSum = rollingSum(absDelta, period);
  out[period - 1] = input[period - 1];
  let lastIdx = period - 1; // dernier out FINI : carry f32 re-lu (= i-1 sur données propres → parité oracle)
  for (let i = period; i < n; i++) {
    if (!Number.isFinite(input[i])) { out[i] = NaN; continue; } // gap d'entrée → carry conservé
    const direction = Math.abs(input[i] - input[i - period]);
    const volatility = volSum[i - 1];
    // trou DANS la fenêtre de lookback (direction/volatilité NaN) → NaN local, carry conservé
    if (!Number.isFinite(direction) || !Number.isFinite(volatility)) { out[i] = NaN; continue; }
    const er = volatility < 1e-15 ? 1 : direction / volatility;
    const scBase = er * (fastSc - slowSc) + slowSc;
    const sc = scBase * scBase; // ≡ `** 2` byte-identique (x**2 === x*x sur V8) MAIS déterministe cross-machine (mult IEEE-754, vs `**` "implementation-approximated")
    const prev = out[lastIdx]; // carry f32 (≡ Rust)
    out[i] = prev + sc * (input[i] - prev);
    lastIdx = i;
  }
  return out;
}

/**
 * Hamming MA — moyenne pondérée par fenêtre de Hamming. Port de `indicator_all.rs::hamming_ma`.
 * w[j] = 0.54 − 0.46·cos(2π·j/(period-1)). Poids f64 (vs f32 Rust ; cos = parité transcendante impossible).
 */
export function hammingMa(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period < 2 || period > n) return out; // fenêtre de Hamming indéfinie à period=1 (cos sur (period-1)=÷0)
  // cos DÉTERMINISTE cross-machine (WASM) sur les angles de la fenêtre de Hamming (calculés une fois).
  const weights = new Float64Array(period);
  for (let j = 0; j < period; j++) weights[j] = (2 * Math.PI * j) / (period - 1);
  detCosArray(weights); // cos en place
  let wSum = 0;
  for (let j = 0; j < period; j++) { weights[j] = 0.54 - 0.46 * weights[j]; wSum += weights[j]; }
  for (let i = period - 1; i < n; i++) {
    const start = i + 1 - period;
    let val = 0;
    for (let j = 0; j < period; j++) val += weights[j] * input[start + j];
    out[i] = val / wSum;
  }
  return out;
}

/**
 * MA Channel — SMA(period) ± offset. Port de `indicator_all.rs::ma_channel`.
 * @param offsetPct fraction directe (0.02 = ±2 %) — cf. `envelopes` qui prend un pourcentage
 */
export function maChannel(input: ArrayLike<number>, period: number, offsetPct: number): { upper: Float32Array; middle: Float32Array; lower: Float32Array } {
  const mid = sma(input, period);
  const n = input.length;
  const upper = new Float32Array(n).fill(NaN);
  const lower = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(mid[i])) continue;
    upper[i] = mid[i] * (1 + offsetPct);
    lower[i] = mid[i] * (1 - offsetPct);
  }
  return { upper, middle: mid, lower };
}

/** MA Cross — deux SMA (rapide / lente). Port de `indicator_all.rs::ma_cross`. */
export function maCross(input: ArrayLike<number>, fast: number, slow: number): { fast: Float32Array; slow: Float32Array } {
  return { fast: sma(input, fast), slow: sma(input, slow) };
}

/** EMA Cross — deux EMA (rapide / lente). Port de `indicator_all.rs::ema_cross`. */
export function emaCross(input: ArrayLike<number>, fast: number, slow: number): { fast: Float32Array; slow: Float32Array } {
  return { fast: ema(input, fast), slow: ema(input, slow) };
}

/**
 * Triple EMA Cross — trois EMA indépendantes (rapide / moyenne / lente).
 * Port de `indicator_all.rs::triple_ema_cross`.
 */
export function tripleEmaCross(input: ArrayLike<number>, p1: number, p2: number, p3: number): { fast: Float32Array; mid: Float32Array; slow: Float32Array } {
  return { fast: ema(input, p1), mid: ema(input, p2), slow: ema(input, p3) };
}

/**
 * VWMA — Volume Weighted MA. Port de `indicator_cpu_ref.rs::vwma` (accumulateurs f64).
 * Σ(close·vol)/Σ(vol) sur la fenêtre ; Σvol < 1e-6 → close[i].
 */
export function vwma(close: ArrayLike<number>, volume: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(close.length, volume.length);
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  // O(n) : deux sommes glissantes ré-ancrées Σ(close·vol) et Σvol (byte-identique, flip
  // de seuil vs<1e-6 et NaN mixte close/volume validés). cf. window.ts::rollingSum.
  const cv = new Float64Array(n);
  for (let i = 0; i < n; i++) cv[i] = close[i] * volume[i];
  const pv = rollingSum(cv, period);
  const vs = rollingSum(volume, period);
  for (let i = period - 1; i < n; i++) {
    out[i] = vs[i] < 1e-6 ? close[i] : pv[i] / vs[i];
  }
  return out;
}
