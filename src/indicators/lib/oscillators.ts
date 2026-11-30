// src/indicators/lib/oscillators.ts — Oscillateurs & momentum.
// Port FIDÈLE de indicator_cpu_ref.rs. Calcul f64 (carrys de récurrence f64),
// stockage f32. Les composites (MACD) chaînent des EMA stockées f32, exactement
// comme le Rust (ema() → Vec<f32>) et l'app actuelle.

import { ema, sma, wma } from './ma.ts';
import { fmax, fmin } from './util.ts';
import { rollingMax, rollingMin, rollingSum } from './window.ts';
import { detLog, detAtanArray } from './det-math.ts';

/**
 * CCI — Commodity Channel Index. Port de `cci` (mad < 1e-6 → 0 ; const 0.015).
 * NB perf : la fenêtre du CCI calcule une moyenne + un écart-absolu-moyen (MAD =
 * Σ|tp − sma|/period), PAS un extrême → la deque monotone de `window.ts` ne s'applique
 * PAS (un MAD « en ligne » approximé changerait la sortie). Volontairement laissé en
 * O(n·period) (cf. item différé #3, `docs/DESIGN-indicators-deferred.md`).
 */
export function cci(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  // Moyenne en O(n) (somme glissante ré-ancrée). La MAD autour de la moyenne MOBILE reste O(period) :
  // non télescopable (|x−μ| change pour tous les j quand μ bouge ; la réordonner par tri casserait les
  // bits). Byte-identique : le seuil mad<1e-6 ≫ le résidu f64 de la somme roulée ⇒ pas de flip (stressé
  // 12 graines × échelles autour du seuil = 0 diff). cf. window.ts::rollingSum.
  const sumW = rollingSum(input, period);
  for (let i = period - 1; i < n; i++) {
    if (Number.isNaN(sumW[i])) continue;
    const start = i + 1 - period;
    const mean = sumW[i] / period;
    let mad = 0;
    for (let j = 0; j < period; j++) mad += Math.abs(input[start + j] - mean);
    mad /= period;
    out[i] = mad < 1e-6 ? 0 : (input[i] - mean) / (0.015 * mad);
  }
  return out;
}

/**
 * ROC — Rate of Change (%). Port de `roc` (|prev| < 1e-6 → 0).
 */
export function roc(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out; // garde fenêtre uniforme (≡ cci/ma/volatility ; period 0 → div triviale)
  for (let i = period; i < n; i++) {
    const prev = input[i - period];
    out[i] = Math.abs(prev) < 1e-6 ? 0 : ((input[i] - prev) / prev) * 100;
  }
  return out;
}

/**
 * Momentum = price[i] - price[i-period]. Port de `momentum`.
 */
export function momentum(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out; // garde fenêtre uniforme (≡ roc/cci/ma)
  for (let i = period; i < n; i++) out[i] = input[i] - input[i - period];
  return out;
}

/**
 * RSI — Wilder. Port de `rsi` (seed = moyenne simple ; carrys avgGain/avgLoss f64 ; avgLoss < 1e-15 → 100).
 */
export function rsi(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period >= n) return out;
  // pas de perte : 100 (sur-achat) SAUF marché STRICTEMENT plat (ni gain ni perte) → 50 neutre
  // (parité TradingView : un actif immobile n'est pas « sur-acheté à 100 »). rsiVal centralise.
  const rsiVal = (g: number, l: number): number => l < 1e-15 ? (g < 1e-15 ? 50 : 100) : 100 - 100 / (1 + g / l);
  // graine = 1ʳᵉ fenêtre de `period` variations finies CONSÉCUTIVES (= period+1 valeurs d'affilée),
  // parité ema/smma : un préfixe/trou NaN ne fige plus la récursion Wilder (avant : tout-NaN à vie).
  let seedEnd = -1, run = 0;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(input[i])) { if (++run > period) { seedEnd = i; break; } } else run = 0;
  }
  if (seedEnd < 0) return out;
  let avgGain = 0, avgLoss = 0;
  for (let i = seedEnd - period + 1; i <= seedEnd; i++) {
    const change = input[i] - input[i - 1];
    if (change > 0) avgGain += change; else avgLoss += -change;
  }
  avgGain /= period;
  avgLoss /= period;
  out[seedEnd] = rsiVal(avgGain, avgLoss); // sur données propres seedEnd=period → byte-identique
  for (let i = seedEnd + 1; i < n; i++) {
    if (!Number.isFinite(input[i]) || !Number.isFinite(input[i - 1])) { out[i] = NaN; continue; } // trou → NaN, carry conservé
    const change = input[i] - input[i - 1];
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = rsiVal(avgGain, avgLoss);
  }
  return out;
}

/**
 * Stochastique %K / %D. Port de `stochastic`.
 * %K = (C - plus bas) / (plus haut - plus bas) · 100 (range < 1e-9 → 50) ; %D = SMA(%K, dPeriod).
 */
export function stochastic(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, kPeriod: number, dPeriod: number): { k: Float32Array; d: Float32Array } {
  const n = Math.min(high.length, low.length, close.length);
  const k = new Float32Array(n).fill(NaN);
  if (kPeriod <= 0 || kPeriod > n) return { k, d: k.slice() };
  // max/min glissants O(n) (deque). emptyFill = seeds ±Infinity de l'ancienne boucle :
  // une fenêtre tout-NaN garde hi=−Inf,lo=+Inf → range=−Inf<1e-9 → k=50 (byte-identique).
  const hiW = rollingMax(high, kPeriod, new Float64Array(n), -Infinity);
  const loW = rollingMin(low, kPeriod, new Float64Array(n), Infinity);
  for (let i = kPeriod - 1; i < n; i++) {
    const hi = hiW[i], lo = loW[i];
    const range = hi - lo;
    k[i] = range < 1e-9 ? 50 : ((close[i] - lo) / range) * 100;
  }
  const d = sma(k, dPeriod);
  return { k, d };
}

/**
 * KDJ — le « stochastique chinois » : RSV lissé RÉCURSIVEMENT (≠ stochastic qui fait %K brut +
 * SMA). RSV = (C − plus-bas(period)) / (plus-haut − plus-bas) · 100 (range < 1e-9 → 50) ;
 * K = (1 − 1/kP)·K₋₁ + (1/kP)·RSV ; D = (1 − 1/dP)·D₋₁ + (1/dP)·K ; J = 3·K − 2·D (J déborde
 * 0-100 = la ligne « rapide »). Seed K=D=50 (convention canon avant le 1er RSV). Robuste à la
 * NaN : une fenêtre trouée → K/D/J NaN à cette barre, carry conservé (reprise). Calcul f64 / f32.
 * @param period RSV (défaut 9) @param kP lissage K (3) @param dP lissage D (3)
 */
export function kdj(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number, kP: number, dP: number): { k: Float32Array; d: Float32Array; j: Float32Array } {
  const n = Math.min(high.length, low.length, close.length);
  const k = new Float32Array(n).fill(NaN);
  const d = new Float32Array(n).fill(NaN);
  const j = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n || kP <= 0 || dP <= 0) return { k, d, j }; // kP/dP=0 → 1/0 empoisonnerait tout
  const aK = 1 / kP, aD = 1 / dP;
  let pk = 50, pd = 50; // seed canon (carry f64)
  // max/min glissants O(n) (deque). La sémantique KDJ est « ok-gatée » : une fenêtre
  // contenant le MOINDRE NaN (high OU low) → barre NaN, carry conservé. Donc quand la
  // barre N'est PAS gatée, la fenêtre est SANS NaN et l'extrême deque == l'extrême naïf
  // (les seeds ±Infinity ne servent qu'aux fenêtres gatées, jamais lues) → byte-identique.
  const hiW = rollingMax(high, period, new Float64Array(n), -Infinity);
  const loW = rollingMin(low, period, new Float64Array(n), Infinity);
  let bad = 0; // nb de barres [i+1-period..i] où high OU low est NaN (le gate ok=false)
  // amorçage : la 1ʳᵉ fenêtre (i=period-1) couvre [0..period-1] ; on compte d'abord ses
  // barres de TÊTE [0..period-2] (la boucle ajoutera high[i]/low[i] à chaque cran).
  for (let m = 0; m < period - 1; m++) if (Number.isNaN(high[m]) || Number.isNaN(low[m])) bad++;
  for (let i = period - 1; i < n; i++) {
    if (Number.isNaN(high[i]) || Number.isNaN(low[i])) bad++;
    const gone = i - period;
    if (gone >= 0 && (Number.isNaN(high[gone]) || Number.isNaN(low[gone]))) bad--;
    const ok = Number.isFinite(close[i]) && bad === 0;
    if (!ok) continue; // fenêtre trouée (ou close non-fini) → barre NaN, carry pk/pd conservé
    const hi = hiW[i], lo = loW[i];
    const range = hi - lo;
    const rsv = range < 1e-9 ? 50 : ((close[i] - lo) / range) * 100;
    pk = (1 - aK) * pk + aK * rsv;
    pd = (1 - aD) * pd + aD * pk;
    k[i] = pk; d[i] = pd; j[i] = 3 * pk - 2 * pd;
  }
  return { k, d, j };
}

/**
 * MACD (line, signal, histogram). Port de `macd`.
 * line = EMA(fast) - EMA(slow) ; signal = EMA(line, signalPeriod) ; hist = line - signal.
 */
export function macd(input: ArrayLike<number>, fast: number, slow: number, signalPeriod: number): { macd: Float32Array; signal: Float32Array; hist: Float32Array } {
  const n = input.length;
  const emaFast = ema(input, fast);
  const emaSlow = ema(input, slow);
  const line = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(emaFast[i]) || Number.isNaN(emaSlow[i])) continue;
    line[i] = emaFast[i] - emaSlow[i];
  }
  const signal = ema(line, signalPeriod);
  const hist = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(line[i]) || Number.isNaN(signal[i])) continue;
    hist[i] = line[i] - signal[i];
  }
  return { macd: line, signal, hist };
}

/**
 * Price Oscillator = EMA(fast) - EMA(slow). Port de `indicator_all.rs::price_oscillator`.
 */
export function priceOscillator(input: ArrayLike<number>, fast: number, slow: number): Float32Array {
  const ef = ema(input, fast);
  const es = ema(input, slow);
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(ef[i]) || Number.isNaN(es[i])) continue;
    out[i] = ef[i] - es[i];
  }
  return out;
}

/**
 * TRIX = ROC(1) d'une triple EMA. Port de `indicator_all.rs::trix` (|E3[i-1]| < 1e-9 → skip).
 */
export function trix(input: ArrayLike<number>, period: number): Float32Array {
  const e1 = ema(input, period);
  const e2 = ema(e1, period);
  const e3 = ema(e2, period);
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  for (let i = 1; i < n; i++) {
    if (Number.isNaN(e3[i]) || Number.isNaN(e3[i - 1]) || Math.abs(e3[i - 1]) < 1e-9) continue;
    out[i] = ((e3[i] - e3[i - 1]) / e3[i - 1]) * 100;
  }
  return out;
}

/**
 * CMO — Chande Momentum Oscillator. Port de `indicator_all.rs::cmo`.
 * Version GLISSANTE incrémentale du Rust : carrys sumUp/sumDown f64, add/remove
 * en fenêtre ; (sumUp-sumDown)/(sumUp+sumDown)·100 (total < 1e-15 → 0).
 */
export function cmo(input: ArrayLike<number>, period: number): Float32Array {
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period >= n) return out;
  // sumUp/sumDown n'accumulent QUE des deltas finis ; `bad` compte les deltas non-finis DANS la fenêtre
  // glissante → fenêtre trouée = out NaN, et les sommes restent saines (≠ carry empoisonné à vie). O(n),
  // byte-identique sur données propres (bad toujours 0). add/remove en miroir d'entrée/sortie de fenêtre.
  let sumUp = 0, sumDown = 0, bad = 0;
  for (let i = 1; i <= period; i++) {
    const d = input[i] - input[i - 1];
    if (Number.isFinite(d)) { if (d > 0) sumUp += d; else sumDown += -d; } else bad++;
  }
  let total = sumUp + sumDown;
  out[period] = bad > 0 ? NaN : (total < 1e-15 ? 0 : ((sumUp - sumDown) / total) * 100);
  for (let i = period + 1; i < n; i++) {
    const oldD = input[i - period] - input[i - period - 1];
    if (Number.isFinite(oldD)) { if (oldD > 0) sumUp -= oldD; else sumDown -= -oldD; } else bad--;
    const newD = input[i] - input[i - 1];
    if (Number.isFinite(newD)) { if (newD > 0) sumUp += newD; else sumDown += -newD; } else bad++;
    total = sumUp + sumDown;
    out[i] = bad > 0 ? NaN : (total < 1e-15 ? 0 : ((sumUp - sumDown) / total) * 100);
  }
  return out;
}

/**
 * DPO — Detrended Price Oscillator CANONIQUE (StockCharts) : `close[i−shift] − SMA(period)[i]`,
 * shift = ⌊period/2⌋ + 1. Correction canon (lot D) : le Rust faisait `close[i] − SMA[i−shift]`
 * (il décalait la SMA au lieu du prix) ; ici on décale le PRIX de shift dans le passé vs la SMA courante.
 */
export function dpo(input: ArrayLike<number>, period: number): Float32Array {
  const smaVals = sma(input, period);
  const shift = Math.floor(period / 2) + 1;
  const n = input.length;
  const out = new Float32Array(n).fill(NaN);
  for (let i = period - 1; i < n; i++) {
    if (i - shift < 0 || Number.isNaN(smaVals[i])) continue;
    out[i] = input[i - shift] - smaVals[i];
  }
  return out;
}

/**
 * Fisher Transform CANONIQUE (Ehlers) — pré-lissage `Value1 = .33·norm + .67·Value1[-1]`
 * (clampé ±0.999) puis Fisher RÉCURSIF `F = 0.5·ln((1+V)/(1−V)) + 0.5·F[-1]` (récursion sur la SORTIE).
 * Correction canon (lot D) : le Rust OMETTAIT le pré-lissage Value1 ET cassait la récursion
 * (il faisait `0.5·fish + 0.5·fish[-1]` avec `fish` déjà demi-log → FIR `0.25·ln`, et reportait
 * le demi-log brut au lieu de la sortie). `norm` = prix médian normalisé [-1,1]. Carrys f64.
 */
export function fisherTransform(high: ArrayLike<number>, low: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(high.length, low.length);
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  let value1 = 0; // pré-lissage Ehlers (carry f64, clampé EN PLACE → réutilisé au pas suivant)
  let prevFish = 0; // carry f64
  // O(n) : max/min glissants (déque, exacts) ; fisher PROPAGE le NaN (≠ déque qui l'ignore) → on
  // exige une fenêtre TOUT-finie via un compte glissant d'un masque 0/1 (cnt===period). Quand
  // tout est fini, la déque == le max/min naïf → byte-identique.
  const hiW = rollingMax(high, period, new Float64Array(n), -Infinity);
  const loW = rollingMin(low, period, new Float64Array(n), Infinity);
  const bothFinite = new Float64Array(n);
  for (let i = 0; i < n; i++) bothFinite[i] = (Number.isFinite(high[i]) && Number.isFinite(low[i])) ? 1 : 0;
  const finiteCnt = rollingSum(bothFinite, period);
  for (let i = period - 1; i < n; i++) {
    if (finiteCnt[i] !== period) continue; // fenêtre trouée → barre NaN, carry value1/prevFish CONSERVÉ (parité kdj : pas d'empoisonnement IIR)
    const hi = hiW[i], lo = loW[i];
    const range = hi - lo;
    const mid = (high[i] + low[i]) / 2;
    const norm = range < 1e-9 ? 0 : (2 * (mid - lo)) / range - 1; // [-1,1]
    value1 = 0.33 * norm + 0.67 * value1;
    if (value1 > 0.99) value1 = 0.999; else if (value1 < -0.99) value1 = -0.999;
    const fish = 0.5 * detLog((1 + value1) / (1 - value1)); // ln DÉTERMINISTE (WASM) — dans la récursion IIR (scalaire)
    out[i] = fish + 0.5 * prevFish; // récursion canonique IIR : F = 0.5·ln(...) + 0.5·F[-1]
    prevFish = out[i]; // reporte la SORTIE (≠ le demi-log brut de l'ancien port)
  }
  return out;
}

/**
 * Awesome Oscillator = SMA(5, HL2) − SMA(34, HL2). Port de `indicator_all.rs::awesome_oscillator`.
 */
export function awesomeOscillator(high: ArrayLike<number>, low: ArrayLike<number>): Float32Array {
  const n = Math.min(high.length, low.length);
  const hl2 = new Float32Array(n);
  for (let i = 0; i < n; i++) hl2[i] = (high[i] + low[i]) / 2;
  const s5 = sma(hl2, 5);
  const s34 = sma(hl2, 34);
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(s5[i]) || Number.isNaN(s34[i])) continue;
    out[i] = s5[i] - s34[i];
  }
  return out;
}

/**
 * Accelerator Oscillator = AO − SMA(5, AO). Port de `indicator_all.rs::accelerator_oscillator`.
 */
export function acceleratorOscillator(high: ArrayLike<number>, low: ArrayLike<number>): Float32Array {
  const ao = awesomeOscillator(high, low);
  const smaAo = sma(ao, 5);
  const n = ao.length;
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(ao[i]) || Number.isNaN(smaAo[i])) continue;
    out[i] = ao[i] - smaAo[i];
  }
  return out;
}

/**
 * Ultimate Oscillator (3 périodes). Port de `indicator_all.rs::ultimate_oscillator`.
 * BP = C − min(L, Cprev) ; TR ; avg(p) = ΣBP/ΣTR (ΣTR < 1e-15 → 0.5) ;
 * out = (4·avg(p1) + 2·avg(p2) + avg(p3)) / 7 · 100.
 */
export function ultimateOscillator(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, p1: number, p2: number, p3: number): Float32Array {
  const n = Math.min(high.length, low.length, close.length);
  const out = new Float32Array(n).fill(NaN);
  if (n < 2) return out;
  const bp = new Float32Array(n);
  const tr = new Float32Array(n);
  for (let i = 1; i < n; i++) {
    const tl = fmin(low[i], close[i - 1]);
    bp[i] = close[i] - tl;
    tr[i] = fmax(fmax(high[i] - low[i], Math.abs(high[i] - close[i - 1])), Math.abs(low[i] - close[i - 1]));
  }
  const maxP = Math.max(p1, p2, p3);
  // 3 sommes glissantes incrémentales (bp/tr par fenêtre) au lieu de re-scanner les 3 fenêtres par barre :
  // O(n) au lieu de O(n·(p1+p2+p3)). Ajout bp[i]/tr[i] puis retrait bp[i-p]/tr[i-p] dès que la fenêtre
  // dépasse p éléments. (Ordre d'accumulation f64 ≠ re-scan → écart ~1e-12, absorbé par la tolérance golden.)
  let b1 = 0, t1 = 0, b2 = 0, t2 = 0, b3 = 0, t3 = 0;
  const av = (b: number, t: number): number => (t < 1e-15 ? 0.5 : b / t);
  for (let i = 1; i < n; i++) {
    b1 += bp[i]; t1 += tr[i]; if (i > p1) { b1 -= bp[i - p1]; t1 -= tr[i - p1]; }
    b2 += bp[i]; t2 += tr[i]; if (i > p2) { b2 -= bp[i - p2]; t2 -= tr[i - p2]; }
    b3 += bp[i]; t3 += tr[i]; if (i > p3) { b3 -= bp[i - p3]; t3 -= tr[i - p3]; }
    if (i >= maxP) out[i] = ((4 * av(b1, t1) + 2 * av(b2, t2) + av(b3, t3)) / 7) * 100;
  }
  return out;
}

/**
 * Stochastic RSI (%K, %D) — CANON TradingView (14, 14, 3, 3). Stochastique appliqué aux valeurs RSI.
 * rawStoch = (RSI − min(RSI,stochP)) / (max − min) · 100 ; %K = SMA(rawStoch, smoothK) ; %D = SMA(%K, smoothD).
 * (L'ancien port omettait l'étage smoothK → %K = rawStoch brut, soit un cran d'avance sur le standard.)
 * Si un RSI de la fenêtre est NaN → rawStoch NaN.
 * @param [smoothK] lissage de %K (défaut 3)
 * @param [smoothD] lissage de %D (défaut 3)
 */
export function stochRsi(input: ArrayLike<number>, rsiPeriod: number, stochPeriod: number, smoothK = 3, smoothD = 3): { k: Float32Array; d: Float32Array } {
  const rsiVals = rsi(input, rsiPeriod);
  const n = rsiVals.length;
  const raw = new Float32Array(n).fill(NaN);
  if (stochPeriod <= 0) return { k: raw, d: raw.slice() };
  // min/max glissants O(n) (deque partagée, ex-qMax/qMin inline → window.ts) + compteur
  // `bad` de RSI NaN dans la fenêtre [i-stochPeriod+1..i] : fenêtre trouée → raw NaN
  // (≡ l'ancien `valid=false`). Quand bad===0 la fenêtre est SANS NaN → l'extrême deque
  // == l'extrême exact lu ici (les emptyFill ±Inf ne servent qu'aux fenêtres NaN, jamais
  // lues car bad>0). min/max = comparaisons pures → byte-identique.
  const hiW = rollingMax(rsiVals, stochPeriod, new Float64Array(n), -Infinity);
  const loW = rollingMin(rsiVals, stochPeriod, new Float64Array(n), Infinity);
  let bad = 0;
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(rsiVals[i])) bad++;
    const gone = i - stochPeriod;
    if (gone >= 0 && Number.isNaN(rsiVals[gone])) bad--; // NaN sortant de la fenêtre
    if (i >= stochPeriod - 1 && bad === 0) {
      const v = rsiVals[i], hi = hiW[i], lo = loW[i], range = hi - lo;
      raw[i] = range < 1e-9 ? 50 : ((v - lo) / range) * 100;
    }
  }
  const k = sma(raw, smoothK); // étage smoothK manquant dans l'ancien port → %K désormais lissé (canon)
  const d = sma(k, smoothD);
  return { k, d };
}

/**
 * Coppock Curve CANONIQUE = WMA(ROC(long) + ROC(short), wmaPeriod). Standard : long=14, short=11, wma=10.
 * Correction canon (lot D) : le Rust lissait avec une EMA ; la définition d'E.S.C. Coppock
 * utilise une WMA (moyenne pondérée linéaire).
 */
export function coppockCurve(close: ArrayLike<number>, long: number, short: number, wmaPeriod: number): Float32Array {
  const rocL = roc(close, long);
  const rocS = roc(close, short);
  const n = close.length;
  const sumRoc = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(rocL[i]) || Number.isNaN(rocS[i])) continue;
    sumRoc[i] = rocL[i] + rocS[i];
  }
  return wma(sumRoc, wmaPeriod);
}

/**
 * KST (Know Sure Thing) + signal. Port de `indicator_all.rs::kst` (périodes fixes).
 * line = SMA(ROC10,10) + 2·SMA(ROC15,10) + 3·SMA(ROC20,10) + 4·SMA(ROC30,15) ; signal = SMA(line, 9).
 */
export function kst(close: ArrayLike<number>): { kst: Float32Array; signal: Float32Array } {
  const r1 = sma(roc(close, 10), 10);
  const r2 = sma(roc(close, 15), 10);
  const r3 = sma(roc(close, 20), 10);
  const r4 = sma(roc(close, 30), 15);
  const n = close.length;
  const line = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(r1[i]) || Number.isNaN(r2[i]) || Number.isNaN(r3[i]) || Number.isNaN(r4[i])) continue;
    line[i] = r1[i] + 2 * r2[i] + 3 * r3[i] + 4 * r4[i];
  }
  const signal = sma(line, 9);
  return { kst: line, signal };
}

/**
 * RVI — Relative Vigor Index CANONIQUE (John Ehlers). Le Rust aliasait sur `RSI(close−open)`
 * ([APPROX]) ; ici la vraie formule à SWMA [1,2,2,1] :
 *   num₄ = (c−o) + 2(c−o)[-1] + 2(c−o)[-2] + (c−o)[-3] ; den₄ = idem sur (h−l) ;
 *   RVI = Σ(num₄, period) / Σ(den₄, period) (|den| ≈ 0 → 0) ;
 *   signal = SWMA(RVI) = (RVI + 2·RVI[-1] + 2·RVI[-2] + RVI[-3]) / 6.
 * Correction canon (lot D) : nouvelle signature (open, high, low, close, period) — le vrai RVI a
 * BESOIN de high/low — et retourne {rvi, signal}. period standard = 10.
 */
export function rvi(open: ArrayLike<number>, high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number): { rvi: Float32Array; signal: Float32Array } {
  const n = Math.min(open.length, high.length, low.length, close.length);
  const line = new Float32Array(n).fill(NaN);
  const signal = new Float32Array(n).fill(NaN);
  if (period <= 0 || n < 4) return { rvi: line, signal };
  const v1 = new Float64Array(n).fill(NaN); // SWMA num (close-open), 4 barres [1,2,2,1] — scratch f64 (alimente Σ)
  const v2 = new Float64Array(n).fill(NaN); // SWMA den (high-low), 4 barres — scratch f64
  for (let i = 3; i < n; i++) {
    v1[i] = (close[i] - open[i]) + 2 * (close[i - 1] - open[i - 1]) + 2 * (close[i - 2] - open[i - 2]) + (close[i - 3] - open[i - 3]);
    v2[i] = (high[i] - low[i]) + 2 * (high[i - 1] - low[i - 1]) + 2 * (high[i - 2] - low[i - 2]) + (high[i - 3] - low[i - 3]);
  }
  for (let i = period + 2; i < n; i++) { // warm-up = 3 + (period-1)
    let num = 0, den = 0;
    for (let k = 0; k < period; k++) { num += v1[i - k]; den += v2[i - k]; }
    line[i] = Math.abs(den) < 1e-12 ? 0 : num / den;
  }
  for (let i = period + 5; i < n; i++) { // 3 + (period-1) + 3 (SWMA du signal)
    signal[i] = (line[i] + 2 * line[i - 1] + 2 * line[i - 2] + line[i - 3]) / 6;
  }
  return { rvi: line, signal };
}

/**
 * TSI — True Strength Index = EMA(EMA(mom)) / EMA(EMA(|mom|)) · 100. Port de `indicator_all.rs::tsi`.
 * mom[i] = close[i] − close[i-1] (mom[0] = NaN).
 */
export function tsi(close: ArrayLike<number>, long: number, short: number): Float32Array {
  const n = close.length;
  const mom = new Float32Array(n).fill(NaN);
  const absMom = new Float32Array(n).fill(NaN);
  for (let i = 1; i < n; i++) {
    mom[i] = close[i] - close[i - 1];
    absMom[i] = Math.abs(close[i] - close[i - 1]);
  }
  const e1 = ema(ema(mom, long), short);
  const e2 = ema(ema(absMom, long), short);
  const out = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(e1[i]) || Number.isNaN(e2[i]) || Math.abs(e2[i]) < 1e-9) continue;
    out[i] = (e1[i] / e2[i]) * 100;
  }
  return out;
}

/**
 * SMI Ergodic = TSI + EMA(TSI, signal). Port de `indicator_all.rs::smi_ergodic`.
 */
export function smiErgodic(close: ArrayLike<number>, long: number, short: number, signal: number): { smi: Float32Array; signal: Float32Array } {
  const tsiLine = tsi(close, long, short);
  const sig = ema(tsiLine, signal);
  return { smi: tsiLine, signal: sig };
}

/**
 * Chop Zone CANONIQUE (TradingView) — ANGLE signé (°) de la pente de l'EMA(period), normalisé.
 * Correction canon (lot D) : le Rust renvoyait juste le SIGNE de la pente (+1/0/−1). Ici l'angle
 * réel : la pente de l'EMA est normalisée par l'amplitude de prix sur CHOP_SPAN=30 barres
 * (span = 25·LL/(HH−LL)) et le niveau (avg = hlc3), puis convertie en degrés via atan.
 * Angle > 0 ⇔ EMA montante (haussier). CANON : EMA sur `period` (=34) MAIS HH/LL sur 30 barres
 * FIXES (le built-in TradingView découple les deux : ema34 + highest/lowest(30)).
 * NB : le découpage en zones de COULEUR (seuils ±0.71/2.14/3.57/5°) est un concern de RENDU
 * (Phase 0.4, comme ichimoku/pivots/vwap) — le compute renvoie l'angle CONTINU.
 * @returns angle signé en degrés
 */
export function chopZone(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(high.length, low.length, close.length);
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  const emaVals = ema(close, period);
  const deg = 180 / Math.PI;
  const CHOP_SPAN = 30; // fenêtre HH/LL FIXE du canon (≠ EMA period) ; clampée au début de série
  // O(n) : max/min glissants (déque) sur CHOP_SPAN. La boucle naïve IGNORE le NaN (`if(h>hi)` faux
  // sur NaN) = exactement la sémantique déque ; seeds ±Infinity → fenêtre tout-NaN → range=−Inf<1e-9
  // → out=0 (byte-identique). Clamp début de série assuré par la déque (indices ≥ 0).
  const hiW = rollingMax(high, CHOP_SPAN, new Float64Array(n), -Infinity);
  const loW = rollingMin(low, CHOP_SPAN, new Float64Array(n), Infinity);
  // atan DÉTERMINISTE cross-machine (WASM) : les pentes sont indépendantes → 1 seul batch. cf. det-math.ts
  const slopes = new Float64Array(n).fill(NaN);
  const isZero = new Uint8Array(n); // barre à sortie 0 (range/avg trop petits)
  for (let i = period; i < n; i++) {
    if (Number.isNaN(emaVals[i]) || Number.isNaN(emaVals[i - 1])) continue;
    const hi = hiW[i], lo = loW[i];
    const range = hi - lo;
    const avg = (high[i] + low[i] + close[i]) / 3; // hlc3
    if (range < 1e-9 || avg < 1e-9) { isZero[i] = 1; continue; }
    const span = (25 / range) * lo;
    slopes[i] = ((emaVals[i] - emaVals[i - 1]) * span) / avg;
  }
  detAtanArray(slopes); // atan en place ; atan(NaN)=NaN
  for (let i = period; i < n; i++) {
    if (isZero[i]) out[i] = 0;
    else if (!Number.isNaN(slopes[i])) out[i] = deg * slopes[i];
  }
  return out;
}

/**
 * Williams %R = (plus haut − close) / (plus haut − plus bas) · −100. Port de `indicator_cpu_ref.rs::williams_r`.
 * range < 1e-9 → −50. Borné [−100, 0].
 */
export function williamsR(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number): Float32Array {
  const n = Math.min(high.length, low.length, close.length);
  const out = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return out;
  // max/min glissants O(n) (deque). emptyFill = seeds ±Infinity : fenêtre tout-NaN →
  // range=−Inf<1e-9 → out=−50 (byte-identique ; hi non lu sur cette branche).
  const hiW = rollingMax(high, period, new Float64Array(n), -Infinity);
  const loW = rollingMin(low, period, new Float64Array(n), Infinity);
  for (let i = period - 1; i < n; i++) {
    const hi = hiW[i], lo = loW[i];
    const range = hi - lo;
    out[i] = range < 1e-9 ? -50 : ((hi - close[i]) / range) * -100; // 1e-9 (parité stoch/stochRsi/kdj, indép. de l'échelle de prix)
  }
  return out;
}

/**
 * Connors RSI (RÉEL) = (RSI(close, pRsi) + RSI(streak, pStreak) + PercentRank(ROC₁, pRank)) / 3.
 * Le Rust aliase sur RSI simple ([APPROX]) — ici la vraie formule à 3 composantes (Connors/Alvarez).
 * - streak : longueur de la série haussière (+) / baissière (−) consécutive (0 si inchangé).
 * - ROC₁ : variation % sur 1 barre. PercentRank = % des `pRank` valeurs précédentes STRICTEMENT < la
 *   courante (conv. Connors/StockCharts « greater than » — strict `<` ; ≠ Pine `ta.percentrank` qui est `<=`).
 * Validé par référence numpy (cross-check langage) — formule canonique, pas d'oracle Rust.
 */
export function connorsRsi(close: ArrayLike<number>, pRsi = 3, pStreak = 2, pRank = 100): Float32Array {
  const n = close.length;
  const out = new Float32Array(n).fill(NaN);
  if (n < 2 || pRank <= 0) return out; // pRank<=0 → division 0/0 dans le percentRank
  const streak = new Float32Array(n); // streak[0] = 0
  for (let i = 1; i < n; i++) {
    if (close[i] > close[i - 1]) streak[i] = streak[i - 1] > 0 ? streak[i - 1] + 1 : 1;
    else if (close[i] < close[i - 1]) streak[i] = streak[i - 1] < 0 ? streak[i - 1] - 1 : -1;
    else streak[i] = 0;
  }
  const rsiClose = rsi(close, pRsi);
  const rsiStreak = rsi(streak, pStreak);
  const roc1 = new Float64Array(n).fill(NaN);
  for (let i = 1; i < n; i++) roc1[i] = close[i - 1] !== 0 ? ((close[i] - close[i - 1]) / close[i - 1]) * 100 : 0;
  // Rang glissant O(n log n) via arbre de Fenwick (coords compressées). cnt = #{ j∈[i−pRank,i−1] :
  // roc1[j] < roc1[i] } est un ENTIER → identique au comptage naïf ⇒ byte-identité GARANTIE (pas
  // d'arithmétique flottante introduite). NaN (trou de close → roc1 NaN) jamais empilé (NaN<x faux) ;
  // roc1[i] NaN → cnt=0. Strict `<` préservé : coords compressées gardent ordre + égalité (ex æquo exclus).
  if (n >= pRank + 2) {
    const vals: number[] = [];
    for (let j = 1; j < n; j++) if (Number.isFinite(roc1[j])) vals.push(roc1[j]);
    vals.sort((a, b) => a - b);
    const uniq: number[] = [];
    for (let k = 0; k < vals.length; k++) if (k === 0 || vals[k] !== vals[k - 1]) uniq.push(vals[k]);
    const m = uniq.length;
    const rankOf = (v: number): number => { let lo = 0, hi = m; while (lo < hi) { const mid = (lo + hi) >> 1; if (uniq[mid] < v) lo = mid + 1; else hi = mid; } return lo; };
    const bit = new Int32Array(m + 1);
    const add = (r: number, d: number): void => { for (r += 1; r <= m; r += r & -r) bit[r] += d; };
    const pre = (r: number): number => { let s = 0; for (r += 1; r > 0; r -= r & -r) s += bit[r]; return s; }; // somme des rangs [0..r]
    for (let j = 1; j <= pRank; j++) if (Number.isFinite(roc1[j])) add(rankOf(roc1[j]), 1); // fenêtre initiale [1, pRank]
    for (let i = pRank + 1; i < n; i++) {
      const fi = Number.isFinite(roc1[i]);
      const ri = fi ? rankOf(roc1[i]) : -1;
      if (!Number.isNaN(rsiClose[i]) && !Number.isNaN(rsiStreak[i])) {
        const cnt = fi ? (ri > 0 ? pre(ri - 1) : 0) : 0; // count des FINIS < roc1[i] (NaN exclus = jamais empilés)
        out[i] = (rsiClose[i] + rsiStreak[i] + (cnt / pRank) * 100) / 3;
      }
      if (fi) add(ri, 1);                                                       // +entrant (fenêtre de i+1)
      if (Number.isFinite(roc1[i - pRank])) add(rankOf(roc1[i - pRank]), -1);   // −sortant
    }
  }
  return out;
}

/**
 * Accumulative Swing Index (Wilder) RÉEL. Le Rust = cumul de momentum(1) ([APPROX]).
 * Formule de Wilder (New Concepts) : N=(C−Cy)+0.5(C−O)+0.25(Cy−Oy), K=max(|H−Cy|,|L−Cy|),
 * R en 3 cas, SI=50·(N/R)·(K/T), ASI=Σ SI. CONFIRMÉE CANONIQUE en revue 0.2j (test directionnel
 * + reproduction Wilder verbatim) — ⚠️ plusieurs docs de plateformes en circulation sont
 * sign-flippées/FAUSSES, ne pas s'y fier. `limitMove` (T) déf. 1 → l'échelle de l'ASI dépend du
 * niveau de prix ; pour comparer inter-actifs, choisir un T représentatif (config registry/rendu).
 * @param [limitMove=1] T (déf. 1)
 */
export function accumulativeSwingIndex(open: ArrayLike<number>, high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, limitMove = 1): Float32Array {
  const n = Math.min(open.length, high.length, low.length, close.length);
  const out = new Float32Array(n).fill(NaN);
  if (n < 2 || limitMove <= 0) return out;
  let asi = 0;
  for (let i = 1; i < n; i++) {
    const C = close[i], O = open[i], Cy = close[i - 1], Oy = open[i - 1];
    const hcY = Math.abs(high[i] - Cy);
    const lcY = Math.abs(low[i] - Cy);
    const hl = high[i] - low[i];
    const K = Math.max(hcY, lcY);
    const cyoy = 0.25 * Math.abs(Cy - Oy);
    let R;
    if (hcY >= lcY && hcY >= hl) R = hcY - 0.5 * lcY + cyoy;
    else if (lcY >= hcY && lcY >= hl) R = lcY - 0.5 * hcY + cyoy;
    else R = hl + cyoy;
    let si = 0;
    if (Math.abs(R) > 1e-12) {
      const num = (C - Cy) + 0.5 * (C - O) + 0.25 * (Cy - Oy);
      si = 50 * (num / R) * (K / limitMove);
    }
    asi += si;
    out[i] = asi;
  }
  return out;
}
