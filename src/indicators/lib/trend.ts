// src/indicators/lib/trend.ts — Tendance & directionnalité.
// Port FIDÈLE de indicator_all.rs. Calcul f64, stockage f32.

import { smma } from './ma.ts';
import { atr } from './volatility.ts';
import { fmax, fmin } from './util.ts';
import { rollingExtremaIndex, rollingMax, rollingMin, rollingSum } from './window.ts';

/**
 * Aroon Up/Down sur `period`. Canon TV/StockCharts (le corps ci-dessous fait foi) :
 * fenêtre de period+1 barres [i−period .. i], up = 100·(period − (i − idxPlusHaut))/period,
 * 1ʳᵉ sortie à i=period ; period ≤ 0 ou ≥ n → tout NaN. DERNIÈRE occurrence à égalité
 * (`>=`/`<=`, ≡ deque) — diffère de np.argmax (1ʳᵉ occurrence), d'où la tolérance golden
 * large sur les rares égalités. (Docstring remise au vrai — revue aroon flux : l'ancienne
 * décrivait la formule pré-canon /(period−1).)
 */
export function aroon(high: ArrayLike<number>, low: ArrayLike<number>, period: number): { up: Float32Array; down: Float32Array } {
  const n = Math.min(high.length, low.length);
  const up = new Float32Array(n).fill(NaN);
  const down = new Float32Array(n).fill(NaN);
  if (period <= 0 || period >= n) return { up, down };
  // CANON TradingView (ta.aroon) / StockCharts : fenêtre de period+1 barres [i-period .. i],
  // diviseur `period` (≠ ancien port Rust : period barres / (period-1), une 3ᵉ convention).
  // up = 100·(period − barsSinceHigh)/period, barsSince = i − (DERNIÈRE occurrence du plus-haut).
  // 1ʳᵉ sortie à i=period. NaN dans la fenêtre ignoré (≥/≤ false) ; fenêtre tout-NaN → NaN.
  // INDEX du plus-haut/plus-bas glissant O(n) (deque) sur la fenêtre de period+1 barres
  // [i-period .. i]. La deque garde la DERNIÈRE occurrence à valeur égale (évince `<=`/`>=`)
  // = exactement la convention `>=`/`<=` de la boucle naïve ; fenêtre tout-NaN → index -1
  // → up/down restent NaN (≡ hiIdx/loIdx == -1). Byte-identique.
  const hiIdxW = new Int32Array(n);
  const loIdxW = new Int32Array(n);
  rollingExtremaIndex(high, low, period + 1, hiIdxW, loIdxW);
  for (let i = period; i < n; i++) {
    const hiIdx = hiIdxW[i], loIdx = loIdxW[i];
    if (hiIdx >= 0) up[i] = (100 * (period - (i - hiIdx))) / period;
    if (loIdx >= 0) down[i] = (100 * (period - (i - loIdx))) / period;
  }
  return { up, down };
}

/**
 * Directional Movement (+DM / −DM) per-barre. Port de `directional_movement`.
 * up = H[i]−H[i-1] ; dn = L[i-1]−L[i] ; +DM = up si up>dn et up>0 ; −DM = dn si dn>up et dn>0.
 */
export function directionalMovement(high: ArrayLike<number>, low: ArrayLike<number>): { plus: Float32Array; minus: Float32Array } {
  const n = Math.min(high.length, low.length);
  const plus = new Float32Array(n);
  const minus = new Float32Array(n);
  // DM INDÉFINI à la barre 0 (aucune barre précédente) → NaN, pas 0 : un 0 fini diluerait la graine
  // SMMA de l'ADX (parité Wilder canon — DI démarre à `period`, ADX à 2·period−1, pas un cran trop tôt).
  if (n > 0) { plus[0] = NaN; minus[0] = NaN; }
  for (let i = 1; i < n; i++) {
    const up = high[i] - high[i - 1];
    const dn = low[i - 1] - low[i];
    if (up > dn && up > 0) plus[i] = up;
    if (dn > up && dn > 0) minus[i] = dn;
  }
  return { plus, minus };
}

/**
 * ADX (+DI / −DI / ADX). Port de `indicator_all.rs::adx`.
 * +DI = SMMA(+DM)/ATR·100, −DI idem ; DX = |+DI−−DI|/(+DI+−DI)·100 ; ADX = SMMA_skip_nan(DX).
 */
export function adx(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number): { adx: Float32Array; plusDi: Float32Array; minusDi: Float32Array } {
  const n = Math.min(high.length, low.length, close.length);
  const atrVals = atr(high, low, close, period);
  const { plus: pdm, minus: ndm } = directionalMovement(high, low);
  const pdmS = smma(pdm, period);
  const ndmS = smma(ndm, period);
  const pdi = new Float32Array(n).fill(NaN);
  const ndi = new Float32Array(n).fill(NaN);
  const dx = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(pdmS[i]) || Number.isNaN(atrVals[i]) || atrVals[i] < 1e-9) continue;
    pdi[i] = (pdmS[i] / atrVals[i]) * 100;
    ndi[i] = (ndmS[i] / atrVals[i]) * 100;
    const sum = pdi[i] + ndi[i];
    dx[i] = sum < 1e-9 ? 0 : (Math.abs(pdi[i] - ndi[i]) / sum) * 100;
  }
  return { adx: smma(dx, period), plusDi: pdi, minusDi: ndi }; // smma durci = ex-smma_skip_nan (préfixe NaN du DX)
}

/**
 * Parabolic SAR. Port de `indicator_all.rs::parabolic_sar` (machine à état).
 * NB : carrys scalaires sar/ep/af en f64 (≥ précis ; les branches comparent sar vs
 * low/high — validé contre l'oracle Rust, pas de flip de branche sur les données test).
 */
export function parabolicSar(high: ArrayLike<number>, low: ArrayLike<number>, afStep: number, afMax: number): Float32Array {
  const n = Math.min(high.length, low.length);
  const out = new Float32Array(n).fill(NaN);
  if (n < 2) return out;
  let isLong = true;
  let sar = low[0];
  let ep = high[0];
  let af = afStep;
  out[0] = sar;
  for (let i = 1; i < n; i++) {
    sar = sar + af * (ep - sar);
    if (isLong) {
      sar = fmin(sar, low[i - 1]);
      if (i >= 2) sar = fmin(sar, low[i - 2]);
      if (sar > low[i]) {
        isLong = false; sar = ep; ep = low[i]; af = afStep;
      } else if (high[i] > ep) {
        ep = high[i]; af = Math.min(af + afStep, afMax); // af : pas de NaN (params scalaires)
      }
    } else {
      sar = fmax(sar, high[i - 1]);
      if (i >= 2) sar = fmax(sar, high[i - 2]);
      if (sar < high[i]) {
        isLong = true; sar = ep; ep = high[i]; af = afStep;
      } else if (low[i] < ep) {
        ep = low[i]; af = Math.min(af + afStep, afMax);
      }
    }
    out[i] = sar;
  }
  return out;
}

/**
 * SuperTrend (ligne, direction). Port de `indicator_all.rs::supertrend` (machine à état).
 * Carry st[i-1]/dir[i-1] relu depuis les tableaux f32 (fidèle Rust). dir ∈ {+1,−1}.
 */
export function superTrend(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number, mult: number): { st: Float32Array; dir: Float32Array } {
  const n = Math.min(high.length, low.length, close.length);
  const st = new Float32Array(n).fill(NaN);
  const dir = new Float32Array(n).fill(NaN);
  if (n === 0) return { st, dir };
  const atrVals = atr(high, low, close, period);
  // SEED au 1er bar d'ATR FINI (pas `i===period-1` en dur : avec un préfixe NaN l'ATR ne
  // commence qu'après, sinon le seed est sauté et toute la série reste NaN). Carry sur le
  // DERNIER st/dir valides (≡ st[i-1]/dir[i-1] sur données propres → parité oracle ; robuste
  // à un gap interne).
  let lastSt = NaN, lastDir = 0, seeded = false;
  for (let i = period - 1; i < n; i++) {
    // garde aussi l'OHLC : trueRange utilise fmax NaN-ignorant → un seul high (ou low) NaN donne un
    // ATR FINI mais hl2=NaN → lastSt=NaN figerait Math.max/min pour le reste. Skip = carry conservé, reprise.
    if (Number.isNaN(atrVals[i]) || !Number.isFinite(high[i]) || !Number.isFinite(low[i]) || !Number.isFinite(close[i])) continue;
    const hl2 = (high[i] + low[i]) / 2;
    const up = hl2 - mult * atrVals[i];
    const dn = hl2 + mult * atrVals[i];
    if (!seeded) {
      st[i] = close[i] > dn ? up : dn;
      dir[i] = close[i] > dn ? 1 : -1;
      seeded = true;
    } else if (lastDir === 1) {
      const newUp = Math.max(up, lastSt);
      if (close[i] < newUp) { st[i] = dn; dir[i] = -1; }
      else { st[i] = newUp; dir[i] = 1; }
    } else {
      const newDn = Math.min(dn, lastSt);
      if (close[i] > newDn) { st[i] = up; dir[i] = 1; }
      else { st[i] = newDn; dir[i] = -1; }
    }
    lastSt = st[i]; lastDir = dir[i];
  }
  return { st, dir };
}

/**
 * Vortex (+VI / −VI). Port de `indicator_all.rs::vortex`. ΣTR < 1e-9 → skip.
 */
export function vortex(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number): { plus: Float32Array; minus: Float32Array } {
  const n = Math.min(high.length, low.length, close.length);
  const plus = new Float32Array(n).fill(NaN);
  const minus = new Float32Array(n).fill(NaN);
  if (period <= 0 || period >= n) return { plus, minus };
  // O(n) : 3 sommes glissantes ré-ancrées (VM+, VM−, TR), byte-identique (seuil trSum<1e-9 OK).
  // Termes définis pour j≥1 (réfèrent j−1) ; l'index 0 n'entre dans aucune fenêtre utilisée
  // (sorties dès i=period ⇒ fenêtres [≥1..i]). cf. window.ts::rollingSum.
  const pvmT = new Float64Array(n), nvmT = new Float64Array(n), trT = new Float64Array(n);
  for (let j = 1; j < n; j++) {
    pvmT[j] = Math.abs(high[j] - low[j - 1]);
    nvmT[j] = Math.abs(low[j] - high[j - 1]);
    trT[j] = fmax(fmax(high[j] - low[j], Math.abs(high[j] - close[j - 1])), Math.abs(low[j] - close[j - 1]));
  }
  const pvmS = rollingSum(pvmT, period), nvmS = rollingSum(nvmT, period), trS = rollingSum(trT, period);
  for (let i = period; i < n; i++) {
    const trSum = trS[i];
    if (trSum < 1e-9) continue;
    plus[i] = pvmS[i] / trSum;
    minus[i] = nvmS[i] / trSum;
  }
  return { plus, minus };
}

/**
 * Ichimoku Kinko Hyo — { tenkan, kijun, senkouA, senkouB, chikou }. Port de `indicator_all.rs::ichimoku`.
 * NB : senkou A/B NON déplacés vers l'avant (simplifié, fidèle Rust) ; chikou = close décalé en arrière de kijunP.
 */
export function ichimoku(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, tenkanP: number, kijunP: number, senkouBP: number, displacement = kijunP): { tenkan: Float32Array; kijun: Float32Array; senkouA: Float32Array; senkouB: Float32Array; chikou: Float32Array } {
  const n = Math.min(high.length, low.length, close.length);
  const midLine = (p: number): Float32Array => {
    const out = new Float32Array(n).fill(NaN);
    if (p <= 0 || p > n) return out;
    // max/min glissants O(n) (deque). emptyFill=NaN reproduit le post-test `!(hi>=lo)` :
    // fenêtre tout/asym-NaN → hi/lo NaN → NaN>=NaN faux → continue (garde NaN). Sinon hi/lo
    // finis → hi>=lo toujours vrai. Byte-identique (parité donchian/priceChannel/chandeKroll).
    const hiW = rollingMax(high, p, new Float64Array(n), NaN);
    const loW = rollingMin(low, p, new Float64Array(n), NaN);
    for (let i = p - 1; i < n; i++) {
      const hi = hiW[i], lo = loW[i];
      if (!(hi >= lo)) continue; // fenêtre tout/asym-NaN → garde NaN
      out[i] = (hi + lo) / 2;
    }
    return out;
  };
  const tenkan = midLine(tenkanP);
  const kijun = midLine(kijunP);
  const senkouB = midLine(senkouBP);
  const senkouA = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(tenkan[i]) || Number.isNaN(kijun[i])) continue;
    senkouA[i] = (tenkan[i] + kijun[i]) / 2;
  }
  // chikou = clôture reculée de `displacement` barres (indépendant du kijun ; défaut = kijunP = 26 canon)
  const chikou = new Float32Array(n).fill(NaN);
  const disp = displacement > 0 ? displacement : kijunP;
  for (let i = disp; i < n; i++) chikou[i - disp] = close[i];
  return { tenkan, kijun, senkouA, senkouB, chikou };
}

/**
 * Williams Alligator (jaw/teeth/lips = SMMA 13/8/5 de HL2). Port de `indicator_all.rs::williams_alligator`.
 */
export function williamsAlligator(high: ArrayLike<number>, low: ArrayLike<number>): { jaw: Float32Array; teeth: Float32Array; lips: Float32Array } {
  const n = Math.min(high.length, low.length);
  const hl2 = new Float32Array(n);
  for (let i = 0; i < n; i++) hl2[i] = (high[i] + low[i]) / 2;
  return { jaw: smma(hl2, 13), teeth: smma(hl2, 8), lips: smma(hl2, 5) };
}

/**
 * Chande Kroll Stop CANONIQUE (Chande & Kroll, « The New Technical Trader ») —
 * stops posés sur les EXTRÊMES récents, en deux passes :
 *   passe 1 : ph[i] = highest(high, period) − mult·ATR(period)
 *             pl[i] = lowest(low, period) + mult·ATR(period)
 *   passe 2 : short = highest(ph, smooth) ; long = lowest(pl, smooth)
 * (la passe 2 fait « tenir » le stop : il ne recule pas tant que l'extrême reste
 * dans la fenêtre smooth). Correction canon : le Rust posait close ∓ mult·ATR.
 * ATR = SMMA(TrueRange, period), même définition Wilder que le module volatilité.
 * Warm-up strict : ph/pl finis dès period−1 ; un NaN dans la fenêtre smooth
 * poisonne (sortie dès period+smooth−2) — convention massIndex/TV (highest(na)=na).
 * @param period fenêtre des extrêmes ET de l'ATR (p du livre)
 * @param mult multiple d'ATR (x du livre)
 * @param smooth fenêtre de tenue des stops (q du livre)
 */
export function chandeKrollStop(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>, period: number, mult: number, smooth: number): { long: Float32Array; short: Float32Array } {
  const n = Math.min(high.length, low.length, close.length);
  const long = new Float32Array(n).fill(NaN);
  const short = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n || smooth <= 0) return { long, short };
  const atrVals = atr(high, low, close, period);
  const ph = new Float64Array(n).fill(NaN); // stop préliminaire haut (course des shorts)
  const pl = new Float64Array(n).fill(NaN); // stop préliminaire bas (course des longs)
  // max/min glissants O(n) (deque) avec les MÊMES seeds ±Infinity que l'ancienne boucle : une
  // fenêtre toute-NaN laisse hi=-Infinity / lo=+Infinity → le post-test `!(hi>=lo)` continue
  // (ph/pl restent NaN). Une fenêtre avec ≥1 barre finie donne l'extrême fini → byte-identique.
  const hiW = rollingMax(high, period, new Float64Array(n), -Infinity);
  const loW = rollingMin(low, period, new Float64Array(n), Infinity);
  for (let i = period - 1; i < n; i++) {
    const a = atrVals[i];
    if (Number.isNaN(a)) continue;
    const hi = hiW[i], lo = loW[i];
    if (!(hi >= lo)) continue; // fenêtre sans extrême exploitable (toute-NaN) → reste NaN, pas ±Infinity
    ph[i] = hi - mult * a;
    pl[i] = lo + mult * a;
  }
  // O(n) : max(ph)/min(pl) glissants (déque) sur `smooth` + compte all-finite. La boucle PROPAGE le
  // NaN (ok=false) ≠ déque qui l'ignore → on exige cnt===smooth (ph[j] fini ⟺ pl[j] fini, posés
  // ensemble). Déque = comparaisons pures ⇒ byte-identique exact. cf. window.ts::rollingMax/Min.
  const shortW = rollingMax(ph, smooth, new Float64Array(n), -Infinity);
  const longW = rollingMin(pl, smooth, new Float64Array(n), Infinity);
  const finW = new Float64Array(n);
  for (let i = 0; i < n; i++) finW[i] = Number.isFinite(ph[i]) ? 1 : 0;
  const cntW = rollingSum(finW, smooth);
  for (let i = smooth - 1; i < n; i++) {
    if (cntW[i] !== smooth) continue;
    short[i] = shortW[i];
    long[i] = longW[i];
  }
  return { long, short };
}
