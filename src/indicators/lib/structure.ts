// src/indicators/lib/structure.ts — Niveaux & structure de prix.
// Port FIDÈLE de indicator_all.rs (sauf fiftyTwoWeek = corrigé au CANON, fenêtre
// glissante). Calcul f64, stockage f32.

import { rollingMax, rollingMin } from './window.ts';

/** Niveaux de pivot (pivot + 3 résistances + 3 supports), tous Float32Array (warm-up NaN). */
type PivotLevels = { pivot: Float32Array; r1: Float32Array; r2: Float32Array; r3: Float32Array; s1: Float32Array; s2: Float32Array; s3: Float32Array };

/**
 * Pivot Points Standard (pivot, R1/R2/R3, S1/S2/S3). p/r1/s1 ≡ `indicator_all.rs::pivot_standard`
 * (oracle) ; R2/R3/S2/S3 = niveaux réels ajoutés (formules floor-trader vérifiées en revue 0.2j).
 * ⚠️ CALCUL PAR BARRE COURANTE (comme le Rust). Les pivots classiques projettent les niveaux de
 * la période PRÉCÉDENTE → pour éviter le look-ahead, le moteur DOIT appliquer un décalage de 1
 * barre (ou un resample HTF) au RENDU (config registry, Phase 0.3/0.4). Idem pour les 3 variantes.
 */
export function pivotStandard(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>): PivotLevels {
  const n = Math.min(high.length, low.length, close.length);
  const pivot = new Float32Array(n).fill(NaN);
  const r1 = new Float32Array(n).fill(NaN), r2 = new Float32Array(n).fill(NaN), r3 = new Float32Array(n).fill(NaN);
  const s1 = new Float32Array(n).fill(NaN), s2 = new Float32Array(n).fill(NaN), s3 = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const p = (high[i] + low[i] + close[i]) / 3;
    const range = high[i] - low[i];
    pivot[i] = p;
    r1[i] = 2 * p - low[i]; s1[i] = 2 * p - high[i];   // p/r1/s1 ≡ Rust (oracle)
    r2[i] = p + range; s2[i] = p - range;              // niveaux réels ajoutés
    r3[i] = high[i] + 2 * (p - low[i]); s3[i] = low[i] - 2 * (high[i] - p);
  }
  return { pivot, r1, r2, r3, s1, s2, s3 };
}

/**
 * Pivot Points Fibonacci (réel). P=(H+L+C)/3 ; R/S = P ± {0.382, 0.618, 1.0}·range.
 */
export function pivotFibonacci(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>): PivotLevels {
  const n = Math.min(high.length, low.length, close.length);
  const pivot = new Float32Array(n).fill(NaN);
  const r1 = new Float32Array(n).fill(NaN), r2 = new Float32Array(n).fill(NaN), r3 = new Float32Array(n).fill(NaN);
  const s1 = new Float32Array(n).fill(NaN), s2 = new Float32Array(n).fill(NaN), s3 = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const p = (high[i] + low[i] + close[i]) / 3;
    const range = high[i] - low[i];
    pivot[i] = p;
    r1[i] = p + 0.382 * range; s1[i] = p - 0.382 * range;
    r2[i] = p + 0.618 * range; s2[i] = p - 0.618 * range;
    r3[i] = p + range; s3[i] = p - range;
  }
  return { pivot, r1, r2, r3, s1, s2, s3 };
}

/**
 * Pivot Points Woodie (réel). P=(H+L+2C)/4 ; R1=2P−L, S1=2P−H ; R2=P+range, S2=P−range ;
 * R3=H+2(P−L), S3=L−2(H−P).
 */
export function pivotWoodie(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>): PivotLevels {
  const n = Math.min(high.length, low.length, close.length);
  const pivot = new Float32Array(n).fill(NaN);
  const r1 = new Float32Array(n).fill(NaN), r2 = new Float32Array(n).fill(NaN), r3 = new Float32Array(n).fill(NaN);
  const s1 = new Float32Array(n).fill(NaN), s2 = new Float32Array(n).fill(NaN), s3 = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const p = (high[i] + low[i] + 2 * close[i]) / 4;
    const range = high[i] - low[i];
    pivot[i] = p;
    r1[i] = 2 * p - low[i]; s1[i] = 2 * p - high[i];
    r2[i] = p + range; s2[i] = p - range;
    r3[i] = high[i] + 2 * (p - low[i]); s3[i] = low[i] - 2 * (high[i] - p);
  }
  return { pivot, r1, r2, r3, s1, s2, s3 };
}

/**
 * Pivot Points Camarilla (réel). P=(H+L+C)/3 ; R/S = C ± range·1.1·{1/12, 1/6, 1/4, 1/2} (4 niveaux).
 */
export function pivotCamarilla(high: ArrayLike<number>, low: ArrayLike<number>, close: ArrayLike<number>): { pivot: Float32Array; r1: Float32Array; r2: Float32Array; r3: Float32Array; r4: Float32Array; s1: Float32Array; s2: Float32Array; s3: Float32Array; s4: Float32Array } {
  const n = Math.min(high.length, low.length, close.length);
  const pivot = new Float32Array(n).fill(NaN);
  const r1 = new Float32Array(n).fill(NaN), r2 = new Float32Array(n).fill(NaN), r3 = new Float32Array(n).fill(NaN), r4 = new Float32Array(n).fill(NaN);
  const s1 = new Float32Array(n).fill(NaN), s2 = new Float32Array(n).fill(NaN), s3 = new Float32Array(n).fill(NaN), s4 = new Float32Array(n).fill(NaN);
  for (let i = 0; i < n; i++) {
    const c = close[i];
    const range = high[i] - low[i];
    pivot[i] = (high[i] + low[i] + c) / 3;
    r1[i] = c + (range * 1.1) / 12; s1[i] = c - (range * 1.1) / 12;
    r2[i] = c + (range * 1.1) / 6; s2[i] = c - (range * 1.1) / 6;
    r3[i] = c + (range * 1.1) / 4; s3[i] = c - (range * 1.1) / 4;
    r4[i] = c + (range * 1.1) / 2; s4[i] = c - (range * 1.1) / 2;
  }
  return { pivot, r1, r2, r3, r4, s1, s2, s3, s4 };
}

/**
 * 52-Week High/Low CANONIQUE — plus haut / plus bas sur une fenêtre GLISSANTE de
 * `period` barres (le « plafond/plancher de l'année » : 365 en quotidien crypto 7j/7,
 * 252 en quotidien actions — le registre fournit le défaut). Correction canon : le
 * Rust cumulait depuis l'origine (running max/min) — un plus-haut vieux de 3 ans
 * restait « 52-week high » pour toujours.
 * Fenêtre pleine exigée (NaN avant period−1, contrat donchian) ; un NaN DANS la
 * fenêtre est ignoré (sémantique f32::max conservée — il n'empoisonne pas, il ne
 * compte simplement pas) ; fenêtre toute-NaN → NaN. Implémentation deque monotone
 * O(n) (period=365 par défaut : le scan naïf coûterait ~365·n par precompute).
 */
export function fiftyTwoWeek(high: ArrayLike<number>, low: ArrayLike<number>, period: number): { upper: Float32Array; lower: Float32Array } {
  const n = Math.min(high.length, low.length);
  const upper = new Float32Array(n).fill(NaN);
  const lower = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return { upper, lower };
  // Deques monotones d'INDICES (décroissante pour le max, croissante pour le min) :
  // tête = l'extrême de la fenêtre courante ; éviction par indice sorti de fenêtre.
  // Comparaisons pures (aucune arithmétique) → exact, f64/f32 indifférent.
  const qU = new Int32Array(n); let uH = 0, uT = 0; // [uH, uT) — candidats max
  const qL = new Int32Array(n); let lH = 0, lT = 0; // [lH, lT) — candidats min
  for (let i = 0; i < n; i++) {
    const hv = high[i];
    if (!Number.isNaN(hv)) { // NaN jamais empilé = ignoré
      while (uT > uH && high[qU[uT - 1]] <= hv) uT--;
      qU[uT++] = i;
    }
    const lv = low[i];
    if (!Number.isNaN(lv)) {
      while (lT > lH && low[qL[lT - 1]] >= lv) lT--;
      qL[lT++] = i;
    }
    while (uT > uH && qU[uH] <= i - period) uH++;
    while (lT > lH && qL[lH] <= i - period) lH++;
    if (i >= period - 1) {
      if (uT > uH) upper[i] = high[qU[uH]];
      if (lT > lH) lower[i] = low[qL[lH]];
    }
  }
  return { upper, lower };
}

/**
 * Price Channel (upper/middle/lower) = plus haut / médian / plus bas sur `period`.
 * Port de `indicator_all.rs::price_channel`.
 */
export function priceChannel(high: ArrayLike<number>, low: ArrayLike<number>, period: number): { upper: Float32Array; middle: Float32Array; lower: Float32Array } {
  const n = Math.min(high.length, low.length);
  const upper = new Float32Array(n).fill(NaN);
  const middle = new Float32Array(n).fill(NaN);
  const lower = new Float32Array(n).fill(NaN);
  if (period <= 0 || period > n) return { upper, middle, lower };
  // max/min glissants O(n) (deque). emptyFill=NaN reproduit le post-test `!(hi>=lo)` :
  // fenêtre tout-NaN → hi=lo=NaN → NaN>=NaN faux → continue. Byte-identique (parité donchian).
  const hiW = rollingMax(high, period, new Float64Array(n), NaN);
  const loW = rollingMin(low, period, new Float64Array(n), NaN);
  for (let i = period - 1; i < n; i++) {
    const hi = hiW[i], lo = loW[i];
    if (!(hi >= lo)) continue; // fenêtre tout-NaN → garde NaN (≠ ±Infinity ; parité donchian/chandeKroll/52w)
    upper[i] = hi;
    lower[i] = lo;
    middle[i] = (hi + lo) / 2;
  }
  return { upper, middle, lower };
}

/**
 * Williams Fractal (up/down) — motif 5 barres. Port de `indicator_all.rs::williams_fractal`.
 * up[i]=high[i] si high[i] > ses 4 voisins (i±1, i±2) ; down[i]=low[i] symétrique.
 */
export function williamsFractal(high: ArrayLike<number>, low: ArrayLike<number>): { up: Float32Array; down: Float32Array } {
  const n = Math.min(high.length, low.length);
  const up = new Float32Array(n).fill(NaN);
  const down = new Float32Array(n).fill(NaN);
  if (n < 5) return { up, down };
  for (let i = 2; i < n - 2; i++) {
    if (high[i] > high[i - 1] && high[i] > high[i - 2] && high[i] > high[i + 1] && high[i] > high[i + 2]) up[i] = high[i];
    if (low[i] < low[i - 1] && low[i] < low[i - 2] && low[i] < low[i + 1] && low[i] < low[i + 2]) down[i] = low[i];
  }
  return { up, down };
}

/**
 * ZigZag — machine à état (renversements sur seuil %). Port de `indicator_all.rs::zigzag`.
 * Marque les pivots quand le mouvement contre-tendance dépasse `thresholdPct` %.
 */
export function zigzag(close: ArrayLike<number>, thresholdPct: number): Float32Array {
  const n = close.length;
  const out = new Float32Array(n).fill(NaN);
  if (n === 0) return out;
  const thr = thresholdPct / 100;
  // graine sur la 1ʳᵉ clôture FINIE (parité ema/smma/volume) : un préfixe NaN figerait sinon lastPivot=NaN
  // → tout le zigzag NaN. Données propres (s=0) → byte-identique.
  let s = 0;
  while (s < n && !Number.isFinite(close[s])) s++;
  if (s >= n) return out;
  let lastPivot = close[s];
  let lastPivotIdx = s;
  let trendUp = true;
  out[s] = close[s];
  for (let i = s + 1; i < n; i++) {
    const change = (close[i] - lastPivot) / Math.max(Math.abs(lastPivot), 1e-9);
    if ((trendUp && change < -thr) || (!trendUp && change > thr)) {
      out[lastPivotIdx] = lastPivot;
      out[i] = close[i];
      lastPivot = close[i];
      lastPivotIdx = i;
      trendUp = !trendUp;
    } else if ((trendUp && close[i] > lastPivot) || (!trendUp && close[i] < lastPivot)) {
      lastPivot = close[i];
      lastPivotIdx = i;
    }
  }
  out[lastPivotIdx] = lastPivot;
  return out;
}

// (Removed 2026-06-15) the legacy whole-buffer price-space `volumeProfile(close,volume,buckets)` — superseded by the
// viewport kernel `chart-render/drawings/volume-profile-core.ts` (`binProfile`), wired by nothing, and the JS↔Rust
// parity it was pinned to is no longer maintained (the Rust oracle was a starting basis, not a kept contract). Deleted
// with its golden slot + tests + the main.rs emit. No-dead-code (feedback_no_dead_code).
