// src/indicators/lib/window.ts — extrema glissants O(n) amortis (deque monotone).
//
// PRIMITIVE PARTAGÉE des indicateurs « fenêtre » (stochastic, kdj, williamsR,
// choppiness, priceChannel, donchian, aroon, …). Remplace la boucle interne
// O(period) par-barre (→ O(n·period)) par l'algorithme « ascending-minima » :
// une deque monotone d'INDICES dont la tête EST l'extrême de la fenêtre courante.
//
// ── Pourquoi c'est byte-identique aux boucles naïves qu'elle remplace ──
//   • La deque ne fait QUE des comparaisons pures (>, <) entre valeurs du tableau,
//     exactement comme la boucle `if (a[j] > hi) hi = a[j]`. Aucune arithmétique
//     n'est introduite → résultat bit-pour-bit identique, f32/f64 indifférent.
//   • NaN n'est JAMAIS empilé (≡ `NaN > x` / `NaN < x` toujours faux dans la boucle
//     naïve : un NaN ne devient jamais l'extrême). Une fenêtre SANS aucune valeur
//     finie laisse la deque VIDE → on écrit `emptyFill` (le sentinelle choisi par
//     l'appelant pour reproduire SA sémantique : −Infinity/+Infinity comme les seeds
//     ±Infinity, ou NaN comme le post-test `!(hi>=lo)`).
//   • Convention d'ÉGALITÉ : on évince les queues `<=` (max) / `>=` (min), donc parmi
//     des valeurs égales la tête garde l'indice le PLUS RÉCENT. Sans effet sur la
//     VALEUR de l'extrême ; c'est l'INDICE de la dernière occurrence — exactement la
//     convention TradingView de `aroon` (`>=`/`<=`, dernière occurrence) et de
//     `fiftyTwoWeek`/`stochRsi` déjà en place dans ce repo.
//
// Toutes les fonctions opèrent sur une fenêtre glissante de `win` barres se
// terminant à `i` : [i−win+1 .. i]. Pour i < win−1 la fenêtre est INCOMPLÈTE et
// `out[i]` reçoit l'extrême des barres DÉJÀ vues (ou `emptyFill` si aucune n'est
// finie) ; l'appelant lit de toute façon à partir de son propre index de warmup.
//
// Allocation : deque = un Int32Array(n) d'indices, têtes/queues MONOTONES (jamais
// décrémentées au-delà, jamais de wraparound — le pattern exact de stochRsi /
// fiftyTwoWeek déjà dans ce repo). ZÉRO allocation par-barre ; O(n) amorti (chaque
// indice est empilé puis dépilé au plus une fois).

/**
 * Maximum glissant O(n) sur une fenêtre de `win` barres se terminant à i.
 * @param a tableau d'entrée
 * @param win taille de la fenêtre (≥1)
 * @param out réceptacle, longueur ≥ a.length
 * @param emptyFill valeur écrite quand la fenêtre n'a AUCUNE valeur finie
 * @returns le réceptacle `out`
 */
export function rollingMax(a: ArrayLike<number>, win: number, out: Float32Array | Float64Array | number[], emptyFill = NaN): Float32Array | Float64Array | number[] {
  const n = Math.min(a.length, out.length); // ne lit/écrit jamais au-delà de la longueur logique
  const q = new Int32Array(n); // déque décroissante d'indices : [head, tail) ; tête = max
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) {
    const v = a[i];
    if (!Number.isNaN(v)) {
      // évince les queues dominées (<= : à valeur égale, garde l'indice le plus récent)
      while (tail > head && a[q[tail - 1]] <= v) tail--;
      q[tail++] = i;
    }
    // évince la tête sortie de fenêtre (indice ≤ i−win, càd < i−win+1)
    while (tail > head && q[head] <= i - win) head++;
    out[i] = tail > head ? a[q[head]] : emptyFill;
  }
  return out;
}

/**
 * Minimum glissant O(n) sur une fenêtre de `win` barres. Voir {@link rollingMax}.
 * @returns le réceptacle `out`
 */
export function rollingMin(a: ArrayLike<number>, win: number, out: Float32Array | Float64Array | number[], emptyFill = NaN): Float32Array | Float64Array | number[] {
  const n = Math.min(a.length, out.length); // ne lit/écrit jamais au-delà de la longueur logique
  const q = new Int32Array(n); // déque croissante d'indices ; tête = min
  let head = 0, tail = 0;
  for (let i = 0; i < n; i++) {
    const v = a[i];
    if (!Number.isNaN(v)) {
      while (tail > head && a[q[tail - 1]] >= v) tail--;
      q[tail++] = i;
    }
    while (tail > head && q[head] <= i - win) head++;
    out[i] = tail > head ? a[q[head]] : emptyFill;
  }
  return out;
}

/**
 * INDEX du max / min glissant (dernière occurrence, convention `>=`/`<=`).
 * `outIdxHi[i]` / `outIdxLo[i]` = l'INDICE (dans `hi`/`lo`) de l'extrême de la
 * fenêtre [i−win+1 .. i], ou `-1` si la fenêtre n'a aucune valeur finie.
 * Sert à `aroon` (bars-since-HH/LL = i − index) : la tête de la deque EST l'index.
 * @param outIdxHi index du max (−1 si fenêtre tout-NaN)
 * @param outIdxLo index du min (−1 si fenêtre tout-NaN)
 */
export function rollingExtremaIndex(hi: ArrayLike<number>, lo: ArrayLike<number>, win: number, outIdxHi: Int32Array | number[], outIdxLo: Int32Array | number[]): void {
  const n = Math.min(hi.length, lo.length);
  const qH = new Int32Array(n); let hH = 0, hT = 0; // déque max décroissante
  const qL = new Int32Array(n); let lH = 0, lT = 0; // déque min croissante
  for (let i = 0; i < n; i++) {
    const H = hi[i];
    if (!Number.isNaN(H)) {
      while (hT > hH && hi[qH[hT - 1]] <= H) hT--;
      qH[hT++] = i;
    }
    const L = lo[i];
    if (!Number.isNaN(L)) {
      while (lT > lH && lo[qL[lT - 1]] >= L) lT--;
      qL[lT++] = i;
    }
    while (hT > hH && qH[hH] <= i - win) hH++;
    while (lT > lH && qL[lH] <= i - win) lH++;
    outIdxHi[i] = hT > hH ? qH[hH] : -1;
    outIdxLo[i] = lT > lH ? qL[lH] : -1;
  }
}

/**
 * Moyenne + somme des carrés des écarts (population) sur fenêtre glissante O(n).
 *
 * PRIMITIVE PARTAGÉE des indicateurs « variance de fenêtre » (stddev, bollinger,
 * historicalVolatility). Remplace le DOUBLE passage O(n·period) par-barre
 * (somme → moyenne → Σ(x−moyenne)²) par deux accumulateurs glissants ré-ancrés.
 *
 * ── Pourquoi c'est byte-identique au double-passage qu'elle remplace ──
 *   • VARIANCE — origine décalée (shift local) : on accumule d = x − c, où c est une
 *     valeur DE la fenêtre (ré-ancrée). x−c est PETIT → Σ(x−c)² échappe à la
 *     cancellation catastrophique de Σx²−(Σx)²/n. On rend varr = Q − S²/period
 *     (identité algébrique de Σ(x−mean)²). Le shift garde le f64 assez précis pour
 *     que la troncature f32 finale tombe sur les MÊMES bits que le 2-passes
 *     (0 ULP / 0 diff prouvé par fuzz : grande magnitude + variance minuscule).
 *   • MOYENNE — somme plaine Sx ré-ancrée : au ré-ancrage Sx = Σx (gauche→droite)
 *     = EXACTEMENT la somme naïve ; entre deux ré-ancrages Sx glisse (add/sub) et
 *     l'écart f64 est absorbé par la troncature f32. Le ré-ancrage tous les `period`
 *     pas BORNE la dérive ET resynchronise sur une somme exacte.
 *   • NaN — finiteCount : on ne somme QUE le fini. Une fenêtre contenant un
 *     non-fini (NaN/±Inf) laisse finite < period → mean = varr = NaN (≡ le naïf,
 *     dont Σ propage le non-fini en NaN). Les non-finis n'entrant jamais dans les
 *     accumulateurs, ceux-ci restent propres → récupération EXACTE dès que le trou
 *     sort de la fenêtre.
 *   • COHÉRENCE des retraits : ré-ancrage tous les `period` pas ⇒ toute valeur qui
 *     SORTIRA avant le prochain ré-ancrage a été ajoutée sous le c COURANT.
 *
 * O(n) amorti (chaque barre : 1 ajout + 1 retrait ; recalcul de fenêtre 1×/period).
 *
 * @param period taille de la fenêtre (≥1)
 * @returns mean = moyenne de la fenêtre ;
 *   varr = Σ(x−mean)² (population, ddof=0 ; l'appelant divise par period ou period−1).
 *   NaN aux index incomplets ou à fenêtre non-tout-finie (l'appelant lit depuis son
 *   propre warmup). Calcul f64 (le stockage f32 reste à la charge de l'appelant).
 */
export function rollingMeanVar(input: ArrayLike<number>, period: number): { mean: Float64Array; varr: Float64Array } {
  const n = input.length;
  const mean = new Float64Array(n).fill(NaN);
  const varr = new Float64Array(n).fill(NaN);
  if (period <= 0 || period > n) return { mean, varr };
  let c = 0, Sx = 0, S = 0, Q = 0, finite = 0, anchored = -1;
  for (let i = period - 1; i < n; i++) {
    const start = i + 1 - period;
    if (anchored < 0 || i - anchored >= period) {
      // ré-ancrage : recalcule la fenêtre sous un c neuf (somme exacte + shift frais)
      c = Number.isFinite(input[i]) ? input[i] : 0;
      Sx = 0; S = 0; Q = 0; finite = 0;
      for (let j = start; j <= i; j++) {
        const x = input[j];
        if (Number.isFinite(x)) { const d = x - c; Sx += x; S += d; Q += d * d; finite++; }
      }
      anchored = i;
    } else {
      // glisse : +entrant input[i], −sortant input[start−1] (fini seulement)
      const xi = input[i];
      if (Number.isFinite(xi)) { const d = xi - c; Sx += xi; S += d; Q += d * d; finite++; }
      const xo = input[start - 1];
      if (Number.isFinite(xo)) { const d = xo - c; Sx -= xo; S -= d; Q -= d * d; finite--; }
    }
    if (finite < period) continue; // fenêtre non-tout-finie → mean/varr restent NaN
    mean[i] = Sx / period;
    let vv = Q - (S * S) / period; if (vv < 0) vv = 0; // Σ(x−mean)² ; clamp anti-négatif (arrondi)
    varr[i] = vv;
  }
  return { mean, varr };
}

/**
 * Somme glissante O(n) sur une fenêtre de `period` barres se terminant à i.
 *
 * PRIMITIVE PARTAGÉE des indicateurs « somme de fenêtre » (sma, vwma, …).
 * Remplace la re-sommation naïve par-barre (O(n·period)) par une somme courante
 * ré-ancrée tous les `period` pas.
 *
 * ── Byte-identité à la re-sommation naïve ──
 *   • Au RÉ-ANCRAGE, S = Σx (gauche→droite sur la fenêtre) = EXACTEMENT la somme
 *     naïve ; entre deux ré-ancrages S glisse (add/sub) et l'écart f64 de
 *     ré-association est absorbé par la troncature f32 de l'appelant (validé fuzz).
 *     Le ré-ancrage tous les `period` pas BORNE la dérive ET resynchronise sur exact.
 *   • finiteCount : on ne somme QUE le fini → une fenêtre contenant un non-fini
 *     laisse finite < period → sum[i] = NaN (≡ le naïf dont Σ propage le non-fini).
 *     Récupération EXACTE dès que le trou sort (les non-finis ne polluent jamais S).
 *
 * NB : la byte-identité du GLISSANT (ré-association f64) repose sur l'absorption f32
 * finale — réservé aux sorties stockées en f32. Pour une somme dont le résultat brut
 * alimente une autre arithmétique sensible, préférer garder la boucle naïve
 * (cf. choppiness/massIndex de volatility.js).
 *
 * @param period taille de la fenêtre (≥1)
 * @returns sommes de fenêtre (NaN aux index incomplets / fenêtre
 *   non-tout-finie ; l'appelant divise / combine puis stocke en f32).
 */
export function rollingSum(input: ArrayLike<number>, period: number): Float64Array {
  const n = input.length;
  const sum = new Float64Array(n).fill(NaN);
  if (period <= 0 || period > n) return sum;
  let S = 0, finite = 0, anchored = -1;
  for (let i = period - 1; i < n; i++) {
    const start = i + 1 - period;
    if (anchored < 0 || i - anchored >= period) {
      S = 0; finite = 0;
      for (let j = start; j <= i; j++) { const x = input[j]; if (Number.isFinite(x)) { S += x; finite++; } }
      anchored = i;
    } else {
      const xi = input[i]; if (Number.isFinite(xi)) { S += xi; finite++; }
      const xo = input[start - 1]; if (Number.isFinite(xo)) { S -= xo; finite--; }
    }
    if (finite < period) continue;
    sum[i] = S;
  }
  return sum;
}

/**
 * Somme glissante + somme position-pondérée O(n) sur fenêtre de `period`.
 * Rend `sum` = Σx et `posw` = Σ j·x (j = 0..period−1, position dans la fenêtre,
 * plus ancien = 0). PRIMITIVE PARTAGÉE des moyennes à POIDS LINÉAIRES (wma, lsma,
 * linearRegressionSlope) : leurs poids se télescopent.
 *   • wma   : Σ(j+1)·x = posw + sum  → /(period(period+1)/2)
 *   • lsma / linRegSlope : sumY = sum, sumXY = posw → formule de régression
 *
 * ── Pourquoi O(n) byte-identique ──
 *   • SLIDE (fenêtre tout-finie → tout-finie) : l'élément sortant (position 0,
 *     poids 0) ne contribue pas à posw ; les éléments restants reculent d'une
 *     position (−1 chacun) → posw −= (Σrestants) = sum − xout ; l'entrant prend la
 *     position period−1 → posw += (period−1)·xin. D'où :
 *       posw ← posw − (sum − xout) + (period−1)·xin ;  sum ← (sum − xout) + xin.
 *   • RECOMPUTE (1er pas, dérive tous les `period` pas, OU transition impliquant un
 *     non-fini) : on resomme la fenêtre gauche→droite ⇒ posw/sum EXACTEMENT comme le
 *     naïf à ces points ; le télescopage entre deux recomputes est absorbé par la
 *     troncature f32 finale (validé fuzz : 0 ULP, y compris la cancellation de la
 *     formule de régression p·sumXY − sumX·sumY).
 *   • NaN — finiteCount : toute fenêtre non-tout-finie ⇒ sum/posw = NaN (≡ le naïf,
 *     dont Σ propage le non-fini). On RECOMPUTE tant que la fenêtre n'est pas pleine,
 *     puis on reprend le slide dès qu'elle l'est (le recompute reste correct au prix
 *     d'un O(period) local sur les rares zones trouées).
 *
 * @param period taille de la fenêtre (≥1)
 * @returns NaN aux index incomplets /
 *   fenêtre non-tout-finie ; l'appelant combine puis stocke en f32.
 */
export function rollingPosWeighted(input: ArrayLike<number>, period: number): { sum: Float64Array; posw: Float64Array } {
  const n = input.length;
  const sum = new Float64Array(n).fill(NaN);
  const posw = new Float64Array(n).fill(NaN);
  if (period <= 0 || period > n) return { sum, posw };
  let S = 0, W = 0, finite = 0, anchored = -1, prevFull = false;
  for (let i = period - 1; i < n; i++) {
    const start = i + 1 - period;
    const xin = input[i];
    const xout = start >= 1 ? input[start - 1] : NaN;
    const canSlide = prevFull && anchored >= 0 && (i - anchored) < period
      && Number.isFinite(xin) && Number.isFinite(xout);
    if (canSlide) {
      const staying = S - xout;            // somme des éléments qui restent (reculent d'1 position)
      W = W - staying + (period - 1) * xin;
      S = staying + xin;
    } else {
      S = 0; W = 0; finite = 0;            // recompute exact (gauche→droite) ; resynchronise + gère NaN
      for (let j = 0; j < period; j++) { const x = input[start + j]; if (Number.isFinite(x)) { S += x; W += j * x; finite++; } }
      anchored = i;
    }
    prevFull = finite === period;
    if (!prevFull) continue;               // fenêtre non-tout-finie → NaN
    sum[i] = S; posw[i] = W;
  }
  return { sum, posw };
}
