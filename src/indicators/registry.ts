// src/indicators/registry.ts — INDICATOR_REGISTRY : source unique de vérité des
// indicateurs (métadonnées + calcul). Couche DATA pure que le rendu générique
// (chart/indicators-host.ts) consomme : overlay vs pane, échelle, refLines, label, couleurs.
//
// Contrat compute(cols, cfg) → { sérieNommée: Float32Array } : chaque série est
// FRAÎCHEMENT allouée (sauf passthrough du volume = colonne source, jamais
// réécrite) car _cacheIND stashe les références dans IND_BY_ASSET — réutiliser un
// buffer corromprait les snapshots per-asset.
//
// `cols` = vues colonnes extraites des bars une fois : { open, high, low, close, volume }.
// Les cssClass calquent EXACTEMENT les sélecteurs existants (chart.css/training.css) ; les
// couleurs viennent de css-vars.js (noms de variables CSS codés en dur, indexés par classe).
//
// `defaults` = les valeurs PAR DÉFAUT du cfg user-tunable de l'indicateur (data pure, JAMAIS
// mutée) : addInstance(type, cfg) en fait un DEEP CLONE → `instance.cfg` (le store mutable que
// le popup édite en place) et precompute passe `instance.cfg` à compute(cols, cfg). Un nouvel
// indicateur déclare ses params ICI ; l'état vivant (visibilité + cfg) appartient à l'INSTANCE
// (indicators/instances.js), pas au registre.

import {
  ema, sma, wma, smma, dema, tema, hma, alma, lsma, kama,
  mcginleyDynamic, gmma, maChannel, tripleEmaCross, vwma, hammingMa,
} from './lib/ma.ts';
import {
  macd as macdFn, rsi, stochastic, stochRsi, ultimateOscillator,
  williamsR, connorsRsi, cci, roc, momentum, trix, dpo, kst, tsi, cmo,
  fisherTransform, coppockCurve, chopZone, awesomeOscillator, kdj,
  smiErgodic, rvi, priceOscillator, acceleratorOscillator, accumulativeSwingIndex,
} from './lib/oscillators.ts';
import {
  mfi, obv, eom, klingerOscillator, vwap,
  accumulationDistribution, cmf, chaikinOscillator, pvt, volumeOscillator, netVolume, eldersForceIndex,
} from './lib/volume.ts';
import {
  choppiness, atr, bollinger, keltner, donchian, envelopes, stdErrorBands,
  chaikinVolatility, massIndex, historicalVolatility, bbPctB, bbw,
} from './lib/volatility.ts';
import { aroon, chandeKrollStop, superTrend, parabolicSar, ichimoku, adx, vortex, williamsAlligator } from './lib/trend.ts';
import { balanceOfPower } from './lib/price.ts';
import { linearRegressionSlope } from './lib/statistical.ts';
import {
  fiftyTwoWeek, williamsFractal, zigzag,
  pivotStandard, pivotFibonacci, pivotWoodie, pivotCamarilla,
} from './lib/structure.ts';

// Vues colonnes extraites des bars une fois et passées à compute(cols, cfg) — la forme produite
// par precompute.buildCols : open/high/low/volume = ALIAS f64 zéro-copie des colonnes du store SoA
// (volume null si la série n'en porte pas), close = extraction f32 PRÉSERVÉE (EMA/MACD byte-stables),
// timeAt(i)→epoch SECONDES (carte index→temps, OPTIONNELLE, fil des pivots ancrés-session ; null = repli).
// Les fns lib acceptent ArrayLike<number> → Float64Array/Float32Array conviennent toutes.
interface IndicatorCols {
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float32Array;
  volume: Float64Array | null;
  timeAt: ((i: number) => number) | null;
}
// Le `rgba` passé à colorVars = SettingsPopup.buildRgba(hex, alpha) → chaîne rgba(...) (ou le hex brut
// dans le bridge minimal). Le `cfg` (1er arg) est dynamique par-indicateur (champs *Color/opacity) → any.
type ColorVarFn = (hex: string, alpha: number) => string;

// clamp/fclamp DURCIS (audit SOTA LOW4) : une valeur non-numérique / NaN (cfg corrompu via
// addInstance) retombe sur `lo` (défaut sain) au lieu de NaN → indicateur silencieusement vide.
const clamp = (v: number, lo: number, hi: number): number => { const r = Math.round(v); return r >= lo ? (r <= hi ? r : hi) : lo; };
const fclamp = (v: number, lo: number, hi: number): number => (v >= lo ? (v <= hi ? v : hi) : lo); // sans arrondi — offsets/sigma/pct flottants
const nanFill = (n: number): Float32Array => (new Float32Array(n).fill(NaN)); // série vide (consommateurs volume sans volume)

// Chop Zone (E5) — bucketing CANON TradingView de l'angle EMA (degrés) en 9 zones :
// seuils symétriques 0.71/2.14/3.57/5° ; index 0 = pente la + HAUTE (turquoise),
// 4 = neutre (jaune), 8 = la + BASSE (rouge foncé). NaN (warm-up) → NaN.
function chopZoneIndex(a: number): number {
  if (Number.isNaN(a)) return NaN;
  if (a >= 5) return 0;
  if (a >= 3.57) return 1;
  if (a >= 2.14) return 2;
  if (a >= 0.71) return 3;
  if (a >= -0.71) return 4;
  if (a >= -2.14) return 5;
  if (a >= -3.57) return 6;
  if (a >= -5) return 7;
  return 8;
}

export const INDICATOR_REGISTRY: Record<string, any> = {
  vol: {
    id: 'vol',
    label: 'Volume',
    category: 'volume',
    mode: 'overlay',
    description: 'Le volume échangé, barre par barre — l’histogramme au pied du graphique.',
    glossary: 't-volume',
    // passthrough = rendu DIRECTEMENT depuis la colonne volume (jamais précalculé
    // dans IND) ; le rendu actuel lit VOLUME / ser.vol. Depuis Lot F F2, precompute
    // expose cols.volume (alias f64 STABLE de bars.vol, null sans volume) — compute()
    // est prêt pour le chemin de rendu générique (0.4) qui l'appellera avec ces cols.
    passthrough: true,
    defaults: { upColor: '#4cd1a0', downColor: '#e84d6a', opacity: 0.22 },
    // opacity = styling knob (the compute is a passthrough, it never reads it). Declaring its bounds
    // here routes it through the registry-bounds path so the popup input carries max="1" (caps the
    // spinner at 1). clampCfg will now clamp opacity to [0,1] before compute — harmless (compute
    // ignores it) and the render's buildRgba already clamps the alpha. Default 0.22 is in-range → no-op.
    params: { opacity: { min: 0, max: 1, step: 0.01 } },
    series: [{ name: 'vol', type: 'histogram' }],
    // Contrat couleur PAR-INSTANCE (déféré #1) : le host émet ces vars sur les <path> de
    // CETTE instance (surcharge la var svg-level posée par css-vars.js → couleur par-instance).
    // Noms + alpha EXACTEMENT ceux de css-vars.js (vol → buildRgba(color, opacity)).
    colorVars: (c: any, rgba: ColorVarFn) => ({ '--vol-up-color': rgba(c.upColor, c.opacity), '--vol-down-color': rgba(c.downColor, c.opacity) }),
    compute(cols: IndicatorCols) {
      return { vol: cols.volume };
    },
  },

  ema: {
    id: 'ema',
    label: 'EMA',
    category: 'ma',
    mode: 'overlay',
    description: 'La moyenne mobile exponentielle — le poids aux prix récents, suit vite le marché.',
    glossary: 't-ema',
    // MA MONO-SÉRIE (comme sma) : période éditable, couleur PAR-INSTANCE (palette + --ind-color
    // sur le chart ; les 4 instances `ema` des JEUX portent les hexes historiques --ema1..4).
    // cssClass DISTINCTE de la
    // base .ema (sinon class="ema ema" doublonnée) → .ema-line.
    defaults: { period: 20 },
    params: { period: { min: 1, max: 500, step: 1 } },
    series: [{ name: 'ema', type: 'line', cssClass: 'ema-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { ema: ema(cols.close, c.period) };
    },
  },

  macd: {
    id: 'macd',
    label: 'MACD',
    category: 'oscillator',
    mode: 'pane',
    description: 'La vélocité du prix : écart de deux EMA, ligne de signal et histogramme.',
    glossary: 't-macd',
    defaults: {
      fast: 12,
      slow: 26,
      signal: 9,
      lineColor: '#326ee6',
      signalColor: '#ff7d32',
      histPosColor: '#4cd1a0',
      histNegColor: '#e84d6a',
      showLines: true,
      showHistogram: true,
    },
    params: { fast: { min: 1, max: 200, step: 1 }, slow: { min: 1, max: 400, step: 1 }, signal: { min: 1, max: 200, step: 1 } },
    paneScale: 'auto-absmax', // échelle-Y symétrique sur le max abs de la fenêtre visible
    paneHeight: (H: number) => Math.min(80, Math.max(50, H * 0.22)),
    paneGap: 14,
    refLines: [{ value: 0, cssClass: 'macd-zero' }],
    // label = nom d'affichage (toolbar) ; paneLabel = titre dynamique dans le pane (avec params).
    // cfg pré-clampé amont (paneLabelSvg appelle paneLabel(clampCfg(def,cfg))) → label ≡ pane.
    paneLabel: (cfg: any) => `MACD (${cfg.fast}, ${cfg.slow}, ${cfg.signal})`,
    // Contrat couleur PAR-INSTANCE (déféré #1) : le host émet ces vars sur les <path> de
    // CETTE instance (surcharge les vars svg-level posées par css-vars.js → couleur par-instance).
    // Noms + alpha (1 / 0.95 / 0.42) EXACTEMENT ceux de css-vars.js → instance unique byte-identique.
    colorVars: (c: any, rgba: ColorVarFn) => ({
      '--macd-line-color': rgba(c.lineColor, 1), '--macd-signal-color': rgba(c.signalColor, 1),
      '--macd-hist-pos-bright': rgba(c.histPosColor, 0.95), '--macd-hist-pos-dark': rgba(c.histPosColor, 0.42),
      '--macd-hist-neg-bright': rgba(c.histNegColor, 0.95), '--macd-hist-neg-dark': rgba(c.histNegColor, 0.42),
    }),
    series: [
      { name: 'macd', type: 'line', cssClass: 'macd-line' },
      { name: 'signal', type: 'line', cssClass: 'macd-signal' },
      { name: 'hist', type: 'histogram', cssClass: 'macd-hist' },
    ],
    // Bornes (fast≤200, slow≤400, signal≤200) déclarées dans `params` ; cfg pré-clampé par clampCfg amont.
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults; // défaut défensif (rendu générique 0.4 sans cfg) — un seul endroit pour 12/26/9
      return macdFn(cols.close, c.fast, c.slow, c.signal); // { macd, signal, hist } — formes lib/registre alignées (plus de remap)
    },
  },
};

// ─────────────────────────── BATCH A — overlays MA-like ───────────────────────────
// 13 entrées registry-driven (rendu = chart/indicators-host.ts sur chart.html
// UNIQUEMENT — le rendu training reste figé sur ses 3 legacy). Absentes du layout
// par défaut du chart ; ajoutées via le picker (ChartApi.addInstance).
// Couleurs HARDCODÉES dans chart.css par cssClass (pas de champ color mort dans
// defaults — la tunabilité couleur arrivera avec le popup générique/css-vars
// généralisé). Label de droite : period LIVE du cfg (host, mono-séries).

// Fabrique d'entrée overlay MONO-SÉRIE à période : clé IND = id (name === id).
// `meta` = { description, glossary, periodMax } — description/fiche pour le
// catalogue ƒx (tooltip + lien glossaire), exigées par le test DoD du registre.
function maEntry(id: string, label: string, fn: (input: ArrayLike<number>, period: number) => Float32Array, period: number, meta: { periodMax?: number; periodMin?: number; description?: string; glossary?: string } = {}) {
  const periodMax = meta.periodMax || 500;
  // periodMin (audit SOTA MEDIUM0) : kama/lsma renvoient tout-NaN si period < 2 (formule
  // exigeant ≥ 2) → un clamp min 1 dessinait un overlay MORT à period=1. Borne par fn.
  const periodMin = meta.periodMin || 1;
  return {
    id,
    label,
    category: 'ma',
    mode: 'overlay',
    description: meta.description,
    glossary: meta.glossary,
    defaults: { period },
    // bornes du SEUL paramètre (period) — source unique lue par compute (clampCfg amont),
    // label de droite (host), légende (formatParams) et popup (deriveFields min/max/step).
    params: { period: { min: periodMin, max: periodMax, step: 1 } },
    series: [{ name: id, type: 'line', cssClass: id.toLowerCase() }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { [id]: fn(cols.close, c.period) }; // pré-clampé par clampCfg(def,cfg) à l'appel (precompute.js)
    },
  };
}

const GMMA_SHORT = [3, 5, 8, 10, 12, 15];
const GMMA_LONG = [30, 35, 40, 45, 50, 60];

for (const e of [
  maEntry('sma', 'SMA', sma, 20, {
    description: 'La moyenne simple des n dernières clôtures — la référence, lente et lisible.',
    glossary: 't-sma' }),
  maEntry('wma', 'WMA', wma, 20, {
    description: 'Moyenne pondérée linéairement : la dernière bougie pèse n fois la plus ancienne.',
    glossary: 't-wma' }),
  maEntry('smma', 'SMMA', smma, 7, {
    description: 'Le lissage de Wilder : une EMA à mémoire longue, très lente et stable.',
    glossary: 't-smma' }),
  maEntry('dema', 'DEMA', dema, 9, { // défaut canon Mulloy/TV (21 → warm-up 2·20=40, vide sur fenêtre courte)
    description: 'Deux étages d’EMA recombinés : une grande part du retard annulée, le lissage gardé.',
    glossary: 't-dema' }),
  maEntry('tema', 'TEMA', tema, 9, { // défaut canon (21 → warm-up 3·20=60, TEMA invisible au boot)
    description: 'Trois étages d’EMA : encore moins de retard que la DEMA, plus nerveuse.',
    glossary: 't-tema' }),
  maEntry('hma', 'Hull MA', hma, 16, {
    description: 'Hull : retard quasi nul, courbe très nette — elle épouse aussi les faux virages.',
    glossary: 't-hma' }),
  maEntry('lsma', 'LSMA', lsma, 25, {
    description: 'Le point final de la droite de régression : anticipe le virage au lieu de le subir.',
    glossary: 't-lsma', periodMin: 2 }), // lsma exige period ≥ 2 (sinon tout-NaN)
  maEntry('kama', 'KAMA', kama, 10, { // défaut canon Kaufman KAMA(10,2,30) — StockCharts/TA-Lib/Pine
    description: 'Adaptative de Kaufman : quasi plate dans le range, rapide dès que ça tend.',
    glossary: 't-kama', periodMin: 2 }), // kama exige period ≥ 2 (sinon tout-NaN)
  maEntry('mcginley', 'McGinley', mcginleyDynamic, 14, {
    description: 'Auto-régulée par la vitesse du marché : colle au prix sans retoucher la période.',
    glossary: 't-mcginley' }),
  {
    id: 'alma',
    label: 'ALMA',
    category: 'ma',
    mode: 'overlay',
    description: 'Fenêtre gaussienne décalée : le lissé d’une moyenne longue, la réactivité d’une courte.',
    glossary: 't-alma',
    defaults: { period: 9, offset: 0.85, sigma: 6 }, // défaut canon Legoux/TV (fenêtre 9, offset 0.85, sigma 6)
    params: { period: { min: 1, max: 500, step: 1 }, offset: { min: 0, max: 1, step: 0.01 }, sigma: { min: 0.1, max: 50, step: 0.1 } },
    series: [{ name: 'alma', type: 'line', cssClass: 'alma' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { alma: alma(cols.close, c.period, c.offset, c.sigma) };
    },
  },
  {
    id: 'gmma',
    label: 'GMMA',
    category: 'ma',
    mode: 'overlay',
    description: 'Guppy : deux faisceaux d’EMA — traders courts contre investisseurs longs.',
    glossary: 't-guppy',
    // Pas de defaults : les 12 périodes Guppy SONT la définition de l'indicateur.
    // 2 cssClass partagées (court/long) → la fusion OPT-1c du host émet 2 <path>,
    // pas 12 ; pas de period sur les séries → pas de label de droite.
    series: [
      ...GMMA_SHORT.map((p) => ({ name: `ma${p}`, type: 'line', cssClass: 'gmma-short' })),
      ...GMMA_LONG.map((p) => ({ name: `ma${p}`, type: 'line', cssClass: 'gmma-long' })),
    ],
    compute(cols: IndicatorCols) {
      return gmma(cols.close);
    },
  },
  {
    id: 'maChannel',
    label: 'MA Channel',
    category: 'ma',
    mode: 'overlay',
    description: 'Une moyenne ± k % : enveloppe de sur-extension à largeur fixe (Envelopes).',
    glossary: 't-ma-channel',
    defaults: { period: 20, offsetPct: 0.02 },
    params: { period: { min: 1, max: 500, step: 1 }, offsetPct: { min: 0, max: 0.5, step: 0.001 } },
    // 3 séries même cssClass → 1 <path> fusionné (même couleur, canal cohérent).
    series: [
      { name: 'upper', type: 'line', cssClass: 'machannel' },
      { name: 'middle', type: 'line', cssClass: 'machannel' },
      { name: 'lower', type: 'line', cssClass: 'machannel' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return maChannel(cols.close, c.period, c.offsetPct);
    },
  },
  {
    id: 'tripleEma',
    label: 'Triple EMA Cross',
    category: 'ma',
    mode: 'overlay',
    description: 'Système 4-9-18 : l’ordre des trois EMA suit la tendance, le croisement bascule.',
    glossary: 't-triple-ema',
    defaults: { fast: 4, mid: 9, slow: 18 }, // système 4-9-18 classique
    params: { fast: { min: 1, max: 200, step: 1 }, mid: { min: 1, max: 300, step: 1 }, slow: { min: 1, max: 400, step: 1 } },
    series: [
      { name: 'fast', type: 'line', cssClass: 'triple-fast' },
      { name: 'mid', type: 'line', cssClass: 'triple-mid' },
      { name: 'slow', type: 'line', cssClass: 'triple-slow' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return tripleEmaCross(cols.close, c.fast, c.mid, c.slow);
    },
  },
]) INDICATOR_REGISTRY[e.id] = e;

// ─────────────────────────── BATCH B — panes bande-fixe ───────────────────────────
// 10 oscillateurs en pane sous le plot prix (capacité host R4a : paneScale 'fixed' +
// paneRange [min,max] → yOf linéaire statique, chrome rendu même à données NaN) ;
// cci est UNBOUNDED → reste 'auto-absmax', ses refLines ±100 vivent en data-space et
// ne s'affichent que quand l'échelle les contient (garde host « refLine dans le pane »).
// Boot OFF, couleurs hardcodées chart.css par cssClass, label de pane PASSIF
// (.pane-label — les réglages par indicateur arriveront avec le popup générique).

const stdPaneHeight = (H: number) => Math.min(80, Math.max(50, H * 0.22)); // même gabarit que MACD
const band = (v: number) => ({ value: v, cssClass: 'pane-band' });
// Fabrique d'entrée PANE : seulement les champs réellement partagés (gabarit, gap,
// toggle, catégorie par défaut) — échelle, bandes, séries et compute restent déclarés
// explicitement par entrée (lisibilité > magie).
function paneEntry(e: any) {
  return {
    category: 'oscillator',
    mode: 'pane',
    paneHeight: stdPaneHeight,
    paneGap: 14,
    ...e,
  };
}

for (const e of [
  paneEntry({
    id: 'rsi',
    label: 'RSI',
    description: 'La vitesse des variations, bornée 0-100 : surachat 70, survente 30, divergences.',
    glossary: 't-rsi',
    defaults: { period: 14 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'fixed',
    paneRange: [0, 100],
    refLines: [band(30), band(50), band(70)],   // §8 ph.4 (owner-ruled): the RSI axis speaks 30/50/70
    paneLabel: (cfg: any) => `RSI (${cfg.period})`,
    series: [{ name: 'rsi', type: 'line', cssClass: 'rsi-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { rsi: rsi(cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'stoch',
    label: 'Stochastique',
    description: 'Où ferme le prix dans sa fourchette récente : %K et %D, zones 20/80.',
    glossary: 't-stochastique',
    defaults: { kPeriod: 14, dPeriod: 3 },
    params: { kPeriod: { min: 1, max: 500, step: 1 }, dPeriod: { min: 1, max: 200, step: 1 } },
    paneScale: 'fixed',
    paneRange: [0, 100],
    refLines: [band(20), band(80)],
    paneLabel: (cfg: any) => `Stoch (${cfg.kPeriod}, ${cfg.dPeriod})`,
    series: [
      { name: 'k', type: 'line', cssClass: 'stoch-k' },
      { name: 'd', type: 'line', cssClass: 'stoch-d' },
    ],
    // %K BRUT (fast) + %D = SMA(%K, dPeriod) — convention canon actée (pas de slow-%K).
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return stochastic(cols.high, cols.low, cols.close, c.kPeriod, c.dPeriod);
    },
  }),
  paneEntry({
    id: 'stochRsi',
    label: 'Stoch RSI',
    description: 'Le stochastique appliqué au RSI : des extrêmes francs et fréquents, très réactif.',
    glossary: 't-stoch-rsi',
    defaults: { rsiPeriod: 14, stochPeriod: 14, smoothK: 3, smoothD: 3 }, // canon TradingView 14/14/3/3
    params: { rsiPeriod: { min: 1, max: 500, step: 1 }, stochPeriod: { min: 1, max: 500, step: 1 }, smoothK: { min: 1, max: 100, step: 1 }, smoothD: { min: 1, max: 100, step: 1 } },
    paneScale: 'fixed',
    paneRange: [0, 100],
    refLines: [band(20), band(80)],
    paneLabel: (cfg: any) => `Stoch RSI (${cfg.rsiPeriod}, ${cfg.stochPeriod}, ${cfg.smoothK}, ${cfg.smoothD})`,
    series: [
      { name: 'k', type: 'line', cssClass: 'stochrsi-k' },
      { name: 'd', type: 'line', cssClass: 'stochrsi-d' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return stochRsi(cols.close, c.rsiPeriod, c.stochPeriod, c.smoothK, c.smoothD);
    },
  }),
  paneEntry({
    id: 'mfi',
    unsupportedOn: ['renko', 'pf', 'kagi', 'range', 'tlb'],   // DP-3 T3-F/T4/Kagi/Range/TLB: per-COLUMN volume/typical-price is semantically diluted on a price-event re-binned series (TV greys these)
    label: 'MFI',
    category: 'volume',
    description: 'Le RSI pondéré par le volume : un sommet que l’argent ne finance plus décroche.',
    glossary: 't-mfi',
    defaults: { period: 14 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'fixed',
    paneRange: [0, 100],
    refLines: [band(20), band(80)],
    paneLabel: (cfg: any) => `MFI (${cfg.period})`,
    series: [{ name: 'mfi', type: 'line', cssClass: 'mfi-line' }],
    // 1er consommateur VOLUME du registre — cols.volume est NULLABLE (série sans
    // volume) : NaN-fill pleine longueur → le pane fixe rend son chrome vide
    // (refLines + label), aucune ligne, aucun throw.
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      if (!cols.volume) return { mfi: nanFill(cols.close.length) };
      return { mfi: mfi(cols.high, cols.low, cols.close, cols.volume, c.period) };
    },
  }),
  paneEntry({
    id: 'williamsR',
    label: 'Williams %R',
    description: 'La clôture dans le range récent, de −100 à 0 : −20 tendu, −80 épuisé.',
    glossary: 't-williams-r',
    defaults: { period: 14 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'fixed',
    paneRange: [-100, 0],
    refLines: [band(-20), band(-80)],
    paneLabel: (cfg: any) => `Williams %R (${cfg.period})`,
    series: [{ name: 'williamsR', type: 'line', cssClass: 'willr-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { williamsR: williamsR(cols.high, cols.low, cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'choppiness',
    label: 'Choppiness',
    category: 'volatility',
    description: 'Tendance ou marmelade ? Au-dessus de 61,8 ça piétine, sous 38,2 ça déroule.',
    glossary: 't-choppiness',
    defaults: { period: 14 },
    params: { period: { min: 2, max: 500, step: 1 } }, // min 2 : ln(period) s'annule à 1
    paneScale: 'fixed',
    paneRange: [0, 100],
    refLines: [band(38.2), band(61.8)], // bornes Fibonacci canoniques (tendance/congestion)
    paneLabel: (cfg: any) => `CHOP (${cfg.period})`,
    series: [{ name: 'choppiness', type: 'line', cssClass: 'chop-line' }],
    // period min 2 : le dénominateur ln(period) s'annule à 1 (la lib ne le garde pas).
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { choppiness: choppiness(cols.high, cols.low, cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'aroon',
    label: 'Aroon',
    category: 'trend',
    description: 'Le chronomètre des extrêmes : la fraîcheur du dernier plus-haut et plus-bas.',
    glossary: 't-aroon',
    defaults: { period: 25 }, // Chande original (TV : 14)
    params: { period: { min: 2, max: 500, step: 1 } }, // min 2 : period 1 → lignes plates à 100 (dégénéré)
    paneScale: 'fixed',
    paneRange: [0, 100],
    paneLabel: (cfg: any) => `Aroon (${cfg.period})`, // cfg pré-clampé (label ≡ période réelle)
    series: [
      { name: 'up', type: 'line', cssClass: 'aroon-up' },
      { name: 'down', type: 'line', cssClass: 'aroon-down' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return aroon(cols.high, cols.low, c.period);
    },
  }),
  paneEntry({
    id: 'ultimate',
    label: 'Ultimate Oscillator',
    description: 'La pression acheteuse sur trois horizons (7/14/28) pondérés 4/2/1.',
    glossary: 't-ultimate-oscillator',
    defaults: { p1: 7, p2: 14, p3: 28 },
    params: { p1: { min: 1, max: 500, step: 1 }, p2: { min: 1, max: 500, step: 1 }, p3: { min: 1, max: 500, step: 1 } },
    paneScale: 'fixed',
    paneRange: [0, 100],
    refLines: [band(30), band(70)],
    paneLabel: (cfg: any) => `UO (${cfg.p1}, ${cfg.p2}, ${cfg.p3})`,
    series: [{ name: 'ultimate', type: 'line', cssClass: 'uo-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { ultimate: ultimateOscillator(cols.high, cols.low, cols.close, c.p1, c.p2, c.p3) };
    },
  }),
  paneEntry({
    id: 'connors',
    label: 'Connors RSI',
    description: 'Le RSI du très court terme à trois jauges : extrêmes 10/90, retour à la moyenne.',
    glossary: 't-connors-rsi',
    defaults: { rsiPeriod: 3, streakPeriod: 2, rankPeriod: 100 },
    params: { rsiPeriod: { min: 1, max: 200, step: 1 }, streakPeriod: { min: 1, max: 200, step: 1 }, rankPeriod: { min: 1, max: 1000, step: 1 } },
    paneScale: 'fixed',
    paneRange: [0, 100],
    refLines: [band(10), band(90)],
    paneLabel: (cfg: any) => `CRSI (${cfg.rsiPeriod}, ${cfg.streakPeriod}, ${cfg.rankPeriod})`,
    series: [{ name: 'connors', type: 'line', cssClass: 'crsi-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { connors: connorsRsi(cols.close, c.rsiPeriod, c.streakPeriod, c.rankPeriod) };
    },
  }),
  paneEntry({
    id: 'cci',
    label: 'CCI',
    description: 'L’écart du prix typique à sa moyenne, normalisé : ±100 = zones étirées.',
    glossary: 't-cci',
    defaults: { period: 20 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax', // UNBOUNDED — pas de paneRange
    refLines: [{ value: 0, cssClass: 'pane-zero' }, band(-100), band(100)], // ligne zéro (passage 0 = signal) comme les autres centrés
    paneLabel: (cfg: any) => `CCI (${cfg.period})`,
    series: [{ name: 'cci', type: 'line', cssClass: 'cci-line' }],
    // CCI canonique (Lambert) = sur le TYPICAL PRICE (H+L+C)/3 — la lib est
    // input-générique (golden/oracle la testent sur close) ; le câblage canon se
    // décide ici. tp dérivé en f64 (close f32 → ~1-ULP, négligeable devant la MAD).
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      const { high, low, close } = cols;
      const n = close.length;
      const tp = new Float64Array(n);
      for (let i = 0; i < n; i++) tp[i] = (high[i] + low[i] + close[i]) / 3;
      return { cci: cci(tp, c.period) };
    },
  }),
]) INDICATOR_REGISTRY[e.id] = e;

// ─────────────────────────── BATCH C — panes auto ───────────────────────────
// 15 entrées : oscillateurs zéro-centrés ('auto-absmax' + ligne zéro .pane-zero, dont awesome),
// cmo borné ±100 ('fixed', bandes ±50), et les 3 NON zéro-centrés qui exigent la
// capacité host R4b 'auto-minmax' (atr ≥ 0, obv cumulatif, kdj dont le J déborde 0-100 —
// l'absmax forcerait le zéro au centre et gâcherait la moitié du pane). obv/eom/klinger = consommateurs
// VOLUME (cols.volume NULLABLE → NaN-fill, modèle mfi). obv et kst n'ont aucun
// paramètre : paneLabel SANS argument (l'invariant test exige defaults seulement
// quand le label lit un cfg).

const zeroLine = [{ value: 0, cssClass: 'pane-zero' }];

for (const e of [
  paneEntry({
    id: 'roc',
    label: 'ROC',
    description: 'La variation en % sur n barres : la ligne zéro est la frontière de régime.',
    glossary: 't-roc',
    defaults: { period: 9 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `ROC (${cfg.period})`,
    series: [{ name: 'roc', type: 'line', cssClass: 'roc-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { roc: roc(cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'momentum',
    label: 'Momentum',
    description: 'L’écart brut entre la clôture et celle d’il y a n barres — le ROC sans le %.',
    glossary: 't-roc',
    defaults: { period: 10 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `Momentum (${cfg.period})`,
    series: [{ name: 'momentum', type: 'line', cssClass: 'momentum-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { momentum: momentum(cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'trix',
    label: 'TRIX',
    description: 'La vitesse d’une EMA triple-lissée : le bruit éliminé, le zéro = retournement.',
    glossary: 't-trix',
    defaults: { period: 18 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `TRIX (${cfg.period})`,
    series: [{ name: 'trix', type: 'line', cssClass: 'trix-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { trix: trix(cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'dpo',
    label: 'DPO',
    description: 'La tendance retirée, reste le cycle : le prix décalé comparé à sa moyenne.',
    glossary: 't-dpo',
    defaults: { period: 21 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `DPO (${cfg.period})`,
    series: [{ name: 'dpo', type: 'line', cssClass: 'dpo-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { dpo: dpo(cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'kst',
    label: 'KST',
    description: 'Quatre ROC lissés et pondérés 1-2-3-4, plus un signal : des bascules argumentées.',
    glossary: 't-kst',
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: () => 'KST (10·15·20·30)', // périodes FIXES de la lib (Pring)
    series: [
      { name: 'kst', type: 'line', cssClass: 'kst-line' },
      { name: 'signal', type: 'line', cssClass: 'kst-signal' },
    ],
    compute(cols: IndicatorCols) {
      return kst(cols.close);
    },
  }),
  paneEntry({
    id: 'tsi',
    label: 'TSI',
    description: 'Le momentum doublement lissé (EMA 25 puis 13), normalisé : une jauge ±100 lisse.',
    glossary: 't-tsi',
    defaults: { long: 25, short: 13, signal: 13 },
    params: { long: { min: 1, max: 500, step: 1 }, short: { min: 1, max: 500, step: 1 }, signal: { min: 1, max: 200, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: [...zeroLine, band(25), band(-25)], // ±25 = seuils surachat/survente usuels du TSI
    paneLabel: (cfg: any) => `TSI (${cfg.long}, ${cfg.short}, ${cfg.signal})`,
    // 2 lignes (TSI + signal EMA) — le CROISEMENT est le signal canonique TV (MEDIUM5).
    series: [
      { name: 'tsi', type: 'line', cssClass: 'tsi-line' },
      { name: 'signal', type: 'line', cssClass: 'tsi-signal' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      const t = tsi(cols.close, c.long, c.short);
      return { tsi: t, signal: ema(t, c.signal) };
    },
  }),
  paneEntry({
    id: 'eom',
    label: 'EOM',
    category: 'volume',
    description: 'Le prix avance-t-il sans effort ? Déplacement × range ÷ volume, lissé sur 14.',
    glossary: 't-eom',
    defaults: { period: 14 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `EOM (${cfg.period})`,
    series: [{ name: 'eom', type: 'line', cssClass: 'eom-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      if (!cols.volume) return { eom: nanFill(cols.close.length) };
      return { eom: eom(cols.high, cols.low, cols.volume, c.period) };
    },
  }),
  paneEntry({
    id: 'klinger',
    label: 'Klinger',
    category: 'volume',
    description: 'Le volume converti en force (EMA 34 − EMA 55) : l’effort qui contredit le prix.',
    glossary: 't-klinger',
    defaults: { fast: 34, slow: 55, signal: 13 },
    params: { fast: { min: 1, max: 300, step: 1 }, slow: { min: 1, max: 500, step: 1 }, signal: { min: 1, max: 200, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `KVO (${cfg.fast}, ${cfg.slow}, ${cfg.signal})`,
    // 2 lignes (KVO + signal EMA 13) — le croisement KVO/signal est le trigger canonique TV (MEDIUM6).
    series: [
      { name: 'klinger', type: 'line', cssClass: 'kvo-line' },
      { name: 'signal', type: 'line', cssClass: 'kvo-signal' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      if (!cols.volume) return { klinger: nanFill(cols.close.length), signal: nanFill(cols.close.length) };
      const k = klingerOscillator(cols.high, cols.low, cols.close, cols.volume, c.fast, c.slow);
      return { klinger: k, signal: ema(k, c.signal) };
    },
  }),
  paneEntry({
    id: 'fisher',
    label: 'Fisher Transform',
    description: 'Le prix médian normalisé puis transformé : des retournements en pointes nettes.',
    glossary: 't-fisher',
    defaults: { period: 9 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `Fisher (${cfg.period})`,
    // 2 lignes (Fisher + Trigger = Fisher décalé d'1 barre) — le croisement est LE signal d'Ehlers (MEDIUM7).
    series: [
      { name: 'fisher', type: 'line', cssClass: 'fisher-line' },
      { name: 'trigger', type: 'line', cssClass: 'fisher-trigger' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      const f = fisherTransform(cols.high, cols.low, c.period);
      const trigger = new Float32Array(f.length).fill(NaN);
      for (let i = 1; i < f.length; i++) trigger[i] = f[i - 1]; // décalage d'1 barre
      return { fisher: f, trigger };
    },
  }),
  paneEntry({
    id: 'coppock',
    label: 'Coppock',
    description: 'Deux ROC longs lissés par une WMA 10 : le détecteur des grands creux de marché.',
    glossary: 't-coppock',
    defaults: { long: 14, short: 11, wma: 10 },
    params: { long: { min: 1, max: 500, step: 1 }, short: { min: 1, max: 500, step: 1 }, wma: { min: 1, max: 200, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `Coppock (${cfg.long}, ${cfg.short}, ${cfg.wma})`,
    series: [{ name: 'coppock', type: 'line', cssClass: 'coppock-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { coppock: coppockCurve(cols.close, c.long, c.short, c.wma) };
    },
  }),
  paneEntry({
    id: 'cmo',
    label: 'CMO',
    description: 'Chande : gains moins pertes sur le total, borné ±100 — un RSI sans lissage.',
    glossary: 't-cmo',
    defaults: { period: 9 }, // défaut canon TradingView (ta.cmo length=9)
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'fixed',
    paneRange: [-100, 100],
    refLines: [band(-50), band(50)],
    paneLabel: (cfg: any) => `CMO (${cfg.period})`,
    series: [{ name: 'cmo', type: 'line', cssClass: 'cmo-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { cmo: cmo(cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'awesome',
    label: 'Awesome Oscillator',
    description: 'Le momentum de Bill Williams : SMA(5) − SMA(34) du prix médian, en histogramme bicolore.',
    glossary: 't-awesome-oscillator',
    // SANS paramètre (5/34 figés, comme la définition) ; HISTOGRAMME bicolore (vert montant /
    // rouge descendant) — le seul pane histogramme hors MACD (LOW7, le rendu existait, manquait l'entrée).
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: () => 'AO (5, 34)',
    // histColorMode 'delta' = couleur BAR-À-BAR (vert si la barre monte vs la précédente, rouge si elle
    // descend, INDÉPENDAMMENT du signe) — la définition canon de Bill Williams + la fiche glossaire ;
    // ≠ le mode SIGNE 4-nuances du MACD (où la ligne zéro a un sens).
    series: [{ name: 'ao', type: 'histogram', cssClass: 'ao-hist', histColorMode: 'delta' }], // classe PROPRE (≠ macd-hist : le toggle hide-histogram du MACD ne doit pas vider le pane AO)
    compute(cols: IndicatorCols) {
      return { ao: awesomeOscillator(cols.high, cols.low) };
    },
  }),
  paneEntry({
    id: 'kdj',
    label: 'KDJ',
    description: 'Le stochastique chinois : K et D lissés récursivement, plus la ligne J = 3K−2D, plus rapide.',
    glossary: 't-kdj',
    defaults: { period: 9, kPeriod: 3, dPeriod: 3 },
    params: { period: { min: 1, max: 500, step: 1 }, kPeriod: { min: 1, max: 100, step: 1 }, dPeriod: { min: 1, max: 100, step: 1 } },
    // J DÉBORDE 0-100 (ligne rapide) → 'fixed' l'écraserait ; auto-minmax fait tenir tout le signal.
    paneScale: 'auto-minmax',
    refLines: [band(20), band(80)], // zones survente/surachat de K/D (affichées quand l'échelle les contient)
    paneLabel: (cfg: any) => `KDJ (${cfg.period}, ${cfg.kPeriod}, ${cfg.dPeriod})`,
    series: [
      { name: 'k', type: 'line', cssClass: 'kdj-k' },
      { name: 'd', type: 'line', cssClass: 'kdj-d' },
      { name: 'j', type: 'line', cssClass: 'kdj-j' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return kdj(cols.high, cols.low, cols.close, c.period, c.kPeriod, c.dPeriod);
    },
  }),
  paneEntry({
    id: 'atr',
    label: 'ATR',
    category: 'volatility',
    description: 'Le range vrai moyen (Wilder) : combien l’actif bouge réellement par barre.',
    glossary: 't-atr',
    defaults: { period: 14 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-minmax', // strictement ≥ 0 — l'absmax gâcherait la moitié du pane
    paneLabel: (cfg: any) => `ATR (${cfg.period})`,
    series: [{ name: 'atr', type: 'line', cssClass: 'atr-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { atr: atr(cols.high, cols.low, cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'obv',
    unsupportedOn: ['renko', 'pf', 'kagi', 'range', 'tlb'],   // DP-3 T3-F/T4/Kagi/Range/TLB: per-COLUMN volume/typical-price is semantically diluted on a price-event re-binned series (TV greys these)
    label: 'OBV',
    category: 'volume',
    description: 'Le volume additionné dans le sens du prix : sa divergence trahit l’accumulation.',
    glossary: 't-obv',
    paneScale: 'auto-minmax', // cumulatif, niveau arbitraire — jamais zéro-centré
    paneLabel: () => 'OBV',   // aucun paramètre
    series: [{ name: 'obv', type: 'line', cssClass: 'obv-line' }],
    compute(cols: IndicatorCols) {
      if (!cols.volume) return { obv: nanFill(cols.close.length) };
      return { obv: obv(cols.close, cols.volume) };
    },
  }),
]) INDICATOR_REGISTRY[e.id] = e;

// ─────────────────────────── BATCH D — bandes/canaux overlay ───────────────────────────
// 7 entrées overlay prix (capacité host R4c : champ d'entrée `band` = aire remplie
// entre 2 séries déclarées — les séries restent des 'line' normales, donc fusion
// OPT-1c et prebuild L2 inchangés ; le fill est construit en sync à chaque render,
// émis dans prePan = derrière les bougies, et ride le pan fast-path comme le reste
// de la couche). Paires upper/lower = UNE cssClass partagée (1 <path> fusionné),
// médiane plus discrète, fill à opacité faible. Boot OFF, couleurs chart.css.
// EXCLUSION documentée : priceChannel (structure.js) = formule STRICTEMENT identique
// à donchian (mêmes boucles upper/middle/lower) → seul donchian est câblé, la fiche
// t-donchian porte déjà l'alias « Price Channel ». envelopes vs maChannel (batch A) :
// même famille, fiche commune t-ma-channel — envelopes = la version % classique
// (pct/100) AVEC fill, maChannel garde son offset-fraction 1-classe sans fill.

function overlayEntry(e: any) {
  return {
    category: 'volatility',
    mode: 'overlay',
    ...e,
  };
}

for (const e of [
  overlayEntry({
    id: 'bollinger',
    label: 'Bollinger',
    description: 'SMA 20 ± 2 écarts-types : l’enveloppe qui respire avec la volatilité.',
    glossary: 't-bollinger',
    defaults: { period: 20, mult: 2 },
    params: { period: { min: 1, max: 500, step: 1 }, mult: { min: 0, max: 10, step: 0.1 } },
    series: [
      { name: 'upper', type: 'line', cssClass: 'boll-band' },
      { name: 'middle', type: 'line', cssClass: 'boll-mid' },
      { name: 'lower', type: 'line', cssClass: 'boll-band' },
    ],
    band: { upper: 'upper', lower: 'lower', cssClass: 'boll-fill' },
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return bollinger(cols.close, c.period, c.mult);
    },
  }),
  overlayEntry({
    id: 'keltner',
    label: 'Keltner',
    description: 'EMA 20 ± 2 ATR(10) : le canal calibré au range vrai, plus stable que Bollinger.',
    glossary: 't-keltner',
    defaults: { period: 20, mult: 2, atrPeriod: 10 }, // canon TradingView/StockCharts (20, 2.0, 10) — ATR séparé
    params: { period: { min: 1, max: 500, step: 1 }, mult: { min: 0, max: 10, step: 0.1 }, atrPeriod: { min: 1, max: 500, step: 1 } },
    series: [
      { name: 'upper', type: 'line', cssClass: 'kelt-band' },
      { name: 'middle', type: 'line', cssClass: 'kelt-mid' },
      { name: 'lower', type: 'line', cssClass: 'kelt-band' },
    ],
    band: { upper: 'upper', lower: 'lower', cssClass: 'kelt-fill' },
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return keltner(cols.high, cols.low, cols.close, c.period, c.mult, c.atrPeriod);
    },
  }),
  overlayEntry({
    id: 'donchian',
    label: 'Donchian',
    description: 'Plus haut / plus bas des n dernières barres : le canal des cassures (Turtles).',
    glossary: 't-donchian',
    defaults: { period: 20 },
    params: { period: { min: 1, max: 500, step: 1 } },
    series: [
      { name: 'upper', type: 'line', cssClass: 'donch-band' },
      { name: 'middle', type: 'line', cssClass: 'donch-mid' },
      { name: 'lower', type: 'line', cssClass: 'donch-band' },
    ],
    band: { upper: 'upper', lower: 'lower', cssClass: 'donch-fill' },
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return donchian(cols.high, cols.low, c.period);
    },
  }),
  overlayEntry({
    id: 'envelopes',
    label: 'Envelopes',
    category: 'ma', // famille MA (fiche commune t-ma-channel avec maChannel, batch A)
    description: 'SMA ± k % fixes : l’enveloppe d’écartement constant, sourde à la volatilité.',
    glossary: 't-ma-channel',
    defaults: { period: 20, pct: 2.5 }, // pct en POURCENTAGE (lib : /100) — ≠ maChannel offset-fraction
    params: { period: { min: 1, max: 500, step: 1 }, pct: { min: 0, max: 50, step: 0.1 } },
    series: [
      { name: 'upper', type: 'line', cssClass: 'env-band' },
      { name: 'middle', type: 'line', cssClass: 'env-mid' },
      { name: 'lower', type: 'line', cssClass: 'env-band' },
    ],
    band: { upper: 'upper', lower: 'lower', cssClass: 'env-fill' },
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return envelopes(cols.close, c.period, c.pct);
    },
  }),
  overlayEntry({
    id: 'stdErrorBands',
    label: 'Std Error Bands',
    description: 'Régression ± erreur standard lissées : le couloir statistique de la tendance.',
    glossary: 't-std-error-bands',
    defaults: { period: 21, mult: 2 }, // Andersen classique (21, 2 SE)
    params: { period: { min: 3, max: 500, step: 1 }, mult: { min: 0, max: 10, step: 0.1 } }, // min 3 : SE divise par period−2
    series: [
      { name: 'upper', type: 'line', cssClass: 'seb-band' },
      { name: 'middle', type: 'line', cssClass: 'seb-mid' },
      { name: 'lower', type: 'line', cssClass: 'seb-band' },
    ],
    band: { upper: 'upper', lower: 'lower', cssClass: 'seb-fill' },
    // period min 3 : la SE divise par period−2 (la lib ne garde que period ≥ 2).
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return stdErrorBands(cols.close, c.period, c.mult);
    },
  }),
  overlayEntry({
    id: 'fiftyTwoWeek',
    label: '52 Week High/Low',
    category: 'structure',
    description: 'Le plafond et le plancher glissants d’un an — les aimants que tout le monde cite.',
    glossary: 't-52-week',
    defaults: { period: 365 }, // année crypto 7j/7 en quotidien (actions : 252)
    params: { period: { min: 1, max: 10000, step: 1 } }, // borne haute 10000 : année horaire = 8760
    series: [
      { name: 'upper', type: 'line', cssClass: 'w52-high' },
      { name: 'lower', type: 'line', cssClass: 'w52-low' },
    ],
    // PAS de band : deux niveaux indépendants (plafond/plancher), pas un canal à remplir.
    // Borne haute 10000 : la deque est O(n) (period sans coût) et l'année horaire = 8760.
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return fiftyTwoWeek(cols.high, cols.low, c.period);
    },
  }),
  overlayEntry({
    id: 'chandeKroll',
    label: 'Chande Kroll Stop',
    category: 'trend',
    description: 'Stops suiveurs à 1 ATR des extrêmes : haut pour les shorts, bas pour les longs.',
    glossary: 't-chande-kroll',
    defaults: { period: 10, mult: 1, smooth: 9 }, // livre/TV (p, x, q)
    params: { period: { min: 1, max: 500, step: 1 }, mult: { min: 0, max: 10, step: 0.1 }, smooth: { min: 1, max: 500, step: 1 } },
    series: [
      { name: 'short', type: 'line', cssClass: 'cks-short' },
      { name: 'long', type: 'line', cssClass: 'cks-long' },
    ],
    // PAS de band : deux stops directionnels, jamais une zone à remplir.
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return chandeKrollStop(cols.high, cols.low, cols.close, c.period, c.mult, c.smooth);
    },
  }),
]) INDICATOR_REGISTRY[e.id] = e;

// ─────────────────────────── BATCH E — spéciaux ───────────────────────────
// Indicateurs à rendu non-trivial. E1 = supertrend BICOLORE : plutôt qu'une capacité
// host « ligne par état » dédiée (un seul consommateur — même politique que F4 différé),
// on MASQUE la ligne de stop `st` en DEUX séries 'line' normales selon le sens `dir`
// (up = st quand dir=+1 [stop sous le prix], down = st quand dir=−1 [stop au-dessus]).
// Le host rend déjà les lignes NaN-trouées (subpaths) + fusion par cssClass + prebuild
// L2 + mip LOD : ZÉRO code host nouveau. Au flip à la barre i, `up` finit en i−1 et
// `down` commence en i (barres ADJACENTES, pas de barre manquante) dans 2 <path>
// disjoints → aucun segment ne relie les deux côtés = le comportement CANON (Pine
// plot(dir<0?st:na)/plot(dir>0?st:na) : le stop bascule de côté, il ne traverse PAS
// le prix — un trait reliant serait faux). 2 séries → pas de label d'axe droit.

for (const e of [
  overlayEntry({
    id: 'supertrend',
    label: 'Supertrend',
    category: 'trend',
    description: 'Le stop suiveur à base d’ATR : sous le prix en tendance haussière, au-dessus en baissière.',
    glossary: 't-supertrend',
    defaults: { period: 10, mult: 3 },
    params: { period: { min: 1, max: 500, step: 1 }, mult: { min: 0.1, max: 20, step: 0.1 } }, // mult ≥ 0.1 : mult=0 colle la bande au prix (dégénéré)
    series: [
      { name: 'up', type: 'line', cssClass: 'supertrend-up' },
      { name: 'down', type: 'line', cssClass: 'supertrend-down' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      const { st, dir } = superTrend(cols.high, cols.low, cols.close, c.period, c.mult);
      const n = st.length;
      const up = new Float32Array(n).fill(NaN);
      const down = new Float32Array(n).fill(NaN);
      for (let i = 0; i < n; i++) {
        if (!Number.isFinite(st[i])) continue;
        if (dir[i] === 1) up[i] = st[i]; else if (dir[i] === -1) down[i] = st[i];
      }
      return { up, down };
    },
  }),
  // E2 — markers/dots : capacité host nouvelle (un <path> de motifs fusionnés, jamais
  // 1 nœud/barre). 2 consommateurs engagés : parabolicSar (dense, ICI) et fractals (clairsemé,
  // E3 — ajoutera la forme triangle). SAR = points MONOCHROMES (canon Wilder/TV ; le sens
  // de tendance est porté par la POSITION sous/au-dessus du prix, pas par la couleur).
  overlayEntry({
    id: 'parabolicSar',
    label: 'Parabolic SAR',
    category: 'trend',
    description: 'Les points d’arrêt-et-retournement de Wilder : sous le prix en hausse, au-dessus en baisse.',
    glossary: 't-parabolic-sar',
    defaults: { afStep: 0.02, afMax: 0.2 }, // accélération Wilder canonique
    // Bornes STATIQUES pour le popup/légende (afStep 0.001..1, afMax 0.001..1) ; la contrainte
    // DYNAMIQUE afMax ≥ afStep (live, pas un bord statique) reste dans le compute ci-dessous.
    // afMax.min = 0 (PAS 0.001) : avec un step de 0.01 et min 0.001, le défaut 0.2 ne tombe PAS sur la
    // grille HTML5 (0.001 + k·0.01) → le spinner du popup affiche :invalid. min 0 met 0.2 sur la grille.
    // La VRAIE borne basse d'afMax (≥ afStep) reste imposée DYNAMIQUEMENT par le compute (fclamp(step,1)).
    params: { afStep: { min: 0.001, max: 1, step: 0.001 }, afMax: { min: 0, max: 1, step: 0.01 } },
    series: [{ name: 'sar', type: 'markers', shape: 'dot', cssClass: 'sar-dots' }],
    // EXCEPTION (cf. plan #2 STEP 2) : clamps LAISSÉS car la borne basse d'afMax est le `step` LIVE
    // (afStep clampé), pas un bord statique → clampCfg amont ne peut l'exprimer. cfg déjà pré-clampé
    // [0.001,1] par clampCfg ; ce fclamp(step,1) rejoue la contrainte d'ordre afMax ≥ afStep.
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      const step = fclamp(c.afStep, 0.001, 1);
      const max = fclamp(c.afMax, step, 1); // contrainte d'ordre : afMax ≥ afStep (sinon SAR figé)
      return { sar: parabolicSar(cols.high, cols.low, step, max) };
    },
  }),
  // E3 — fractals : 2ᵉ consommateur de la capacité markers (clairsemé). williamsFractal
  // est SANS paramètre (motif 5 barres figé — pas de defaults, comme gmma). Les marqueurs
  // pointent VERS la barre : triangle ▽ au-dessus du plus-haut (fractale haute = résistance),
  // △ sous le plus-bas (fractale basse = support). Couleurs up/down du site.
  overlayEntry({
    id: 'fractals',
    label: 'Fractales de Williams',
    category: 'structure',
    description: 'Les pivots à 5 barres de Williams : un plus-haut (ou plus-bas) entouré de barres moins extrêmes.',
    glossary: 't-fractals-williams',
    series: [
      { name: 'up', type: 'markers', shape: 'triangle-down', cssClass: 'fractal-up' },
      { name: 'down', type: 'markers', shape: 'triangle-up', cssClass: 'fractal-down' },
    ],
    compute(cols: IndicatorCols) {
      return williamsFractal(cols.high, cols.low);
    },
  }),
  // E5 — chopZone : RUBAN de 9 zones (capacité host paneScale 'ribbon'). chopZone() rend
  // un ANGLE EMA continu (degrés) ; on le BUCKETE ici au canon TradingView (seuils
  // symétriques 0.71/2.14/3.57/5°) en indice de zone 0..8 (0 = pente la + HAUTE = turquoise,
  // 4 = neutre/jaune, 8 = la + BASSE = rouge foncé). La lib (testée golden/oracle sur l'angle)
  // reste INCHANGÉE : c'est le rendu qui colore (décision actée « angle continu → zones=rendu »).
  paneEntry({
    id: 'chopZone',
    label: 'Chop Zone',
    category: 'trend', // mesure la DIRECTION/force de la pente EMA (≠ choppiness = congestion)
    description: 'L’angle d’une EMA 34 peint en zones : turquoise quand ça grimpe, rouge quand ça plonge.',
    glossary: 't-chop-zone',
    defaults: { period: 34 }, // EMA 34 canon TradingView
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'ribbon',
    paneHeight: (H: number) => Math.max(22, Math.min(34, H * 0.05)), // strip mince
    paneLabel: (cfg: any) => `Chop Zone (${cfg.period})`,
    series: [{ name: 'zone', type: 'ribbon', cssClass: 'chop-ribbon' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      const angle = chopZone(cols.high, cols.low, cols.close, c.period);
      const n = angle.length;
      const zone = new Float32Array(n).fill(NaN);
      for (let i = 0; i < n; i++) zone[i] = chopZoneIndex(angle[i]);
      return { zone };
    },
  }),
  // E6 — ichimoku (5 lignes ; le nuage = E6b). Capacité host R4d « déplacement X » :
  // senkouA/senkouB sont projetés +kijun barres dans le FUTUR (sd.xShift:'kijun' → le host
  // trace à emitXOf(i + kijun)). Le chikou est DÉJÀ décalé en arrière DANS la lib
  // (chikou[i−kijun]=close[i], les 26 dernières barres NaN) → AUCUN xShift au rendu. tenkan/
  // kijun = barre courante. ⚠️ la projection futur au-delà de la dernière barre est CLIPPÉE
  // par .chart-pan-clip (le chart ne réserve pas d'espace futur — limite documentée, réserve
  // = tâche géométrie transverse séparée). Le nuage sous/autour du prix rend correctement.
  overlayEntry({
    id: 'ichimoku',
    label: 'Ichimoku',
    category: 'trend',
    description: 'Les cinq lignes de l’Ichimoku : conversion, base, les deux bords du nuage projeté et le retard.',
    glossary: 't-ichimoku',
    // displacement = décalage du nuage/chikou, INDÉPENDANT du kijun (défaut 26 = convention ; à 26 →
    // aucun changement visuel, mais correct quand kijun change). senkou projetés +displacement, chikou −displacement.
    defaults: { tenkan: 9, kijun: 26, senkouB: 52, displacement: 26 },
    params: { tenkan: { min: 1, max: 500, step: 1 }, kijun: { min: 1, max: 500, step: 1 }, senkouB: { min: 1, max: 500, step: 1 }, displacement: { min: 1, max: 500, step: 1 } },
    series: [
      { name: 'tenkan', type: 'line', cssClass: 'ichi-tenkan' },
      { name: 'kijun', type: 'line', cssClass: 'ichi-kijun' },
      { name: 'senkouA', type: 'line', cssClass: 'ichi-senkou-a', xShift: 'displacement' },
      { name: 'senkouB', type: 'line', cssClass: 'ichi-senkou-b', xShift: 'displacement' },
      { name: 'chikou', type: 'line', cssClass: 'ichi-chikou' }, // déjà décalé en arrière dans la lib (−displacement)
    ],
    // E6b — le NUAGE (kumo) : aire bicolore entre senkouA/B, DÉCALÉE du même +displacement que les
    // lignes senkou ; vert quand A≥B (haussier), rouge sinon, coupée au croisement (twist).
    cloud: { upper: 'senkouA', lower: 'senkouB', xShift: 'displacement', upClass: 'ichi-cloud-up', downClass: 'ichi-cloud-down' },
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return ichimoku(cols.high, cols.low, cols.close, c.tenkan, c.kijun, c.senkouB, c.displacement);
    },
  }),
  // E4 — vwap : ligne overlay UNIQUE, ancrée depuis l'origine (cumulative, SANS paramètre —
  // comme gmma/fractals, pas de defaults). Aucune capacité host nouvelle : c'est une 'line'
  // ordinaire (fusion + prebuild + mip réutilisés). Consommateur VOLUME → cols.volume
  // NULLABLE (modèle obv/mfi : NaN-fill pleine longueur sans volume).
  overlayEntry({
    id: 'vwap',
    unsupportedOn: ['renko', 'pf', 'kagi', 'range', 'tlb'],   // DP-3 T3-F/T4/Kagi/Range/TLB: per-COLUMN volume/typical-price is semantically diluted on a price-event re-binned series (TV greys these)
    label: 'VWAP ancré', // ancré-depuis-l'origine (≠ VWAP de SESSION qui se réinitialise chaque jour) — libellé honnête
    category: 'volume',
    description: 'Le prix moyen pondéré par le volume depuis l’origine : la ligne de référence des institutionnels.',
    glossary: 't-vwap',
    series: [{ name: 'vwap', type: 'line', cssClass: 'vwap-line' }],
    compute(cols: IndicatorCols) {
      if (!cols.volume) return { vwap: nanFill(cols.close.length) };
      return { vwap: vwap(cols.high, cols.low, cols.close, cols.volume) };
    },
  }),
]) INDICATOR_REGISTRY[e.id] = e;

// E7 — pivots ×4 (ANCRÉS SESSION). Quand cols.timeAt est présent (chemin chart), on agrège par
// SEGMENT CALENDAIRE (anchor 'auto'|'day'|'week'|'month' via pivotAutoAnchor/pivotBucket) ; sinon
// (séries synthétiques / jeux / tests sans horodatage) on retombe sur des BLOCS de `period` barres.
// Chaque segment agrège H=max, L=min, C=clôture du dernier bar, applique la FORMULE de la lib aux
// agrégats, et diffuse les niveaux du segment PRÉCÉDENT (anti-look-ahead) en PALIERS constants sur le
// segment courant → escalier via la ligne normale (zéro capacité host). 1er segment = NaN (pas de précédent).
// bucket calendaire d'un epoch (SECONDES) → jour/semaine en maths epoch pures (rapide), mois via Date.
function pivotBucket(epochSec: number, anchor: string): number {
  if (anchor === 'week') return Math.floor((epochSec - 4 * 86400) / (7 * 86400)); // epoch 0 = jeudi → semaines lun-dim
  if (anchor === 'month') { const d = new Date(epochSec * 1000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); }
  return Math.floor(epochSec / 86400); // 'day'
}
// 'auto' = heuristique MAISON (≠ la table exacte de TradingView) sur la CADENCE des barres : on prend
// le delta inter-barre MINIMUM (robuste aux trous week-end/FX — la moyenne qu'un seul grand trou fausse) ;
// intraday (< 1j) → pivots JOUR ; ~1j (≤ 3j) → SEMAINE ; au-delà → MOIS. anchor explicite pour passer outre.
function pivotAutoAnchor(timeAt: (i: number) => number, n: number): string {
  if (n < 2) return 'day';
  let cad = Infinity;
  for (let i = 1; i < n; i++) { const d = timeAt(i) - timeAt(i - 1); if (d > 0 && d < cad) cad = d; }
  if (!Number.isFinite(cad)) return 'day';
  return cad < 86400 ? 'day' : cad <= 3 * 86400 ? 'week' : 'month';
}
// indices de DÉBUT de segment [0, …, n] : par FRONTIÈRES CALENDAIRES si timeAt + ancre ≠ 'bars'
// (vrais pivots de session), sinon par BLOCS de N barres (fallback : séries sans horodatage, tests).
// EXPOSÉ via def.bounds (pivotEntry) : le rendu (host stepPath + 3D overlay-source) RE-CALCULE ces frontières
// EXACTES — même fonction, mêmes entrées (timeAt, n, cfg) que le compute → mêmes bornes, sans toucher le contrat
// compute→engine (l'escalier casse au vrai bord de bloc, le seuil step↔ligne suit la vraie largeur de segment).
export function pivotBounds(n: number, timeAt: any, cfg: any): number[] {
  const anchorReq = (cfg && cfg.anchor) || 'auto';
  const bounds = [0];
  if (n > 1 && anchorReq !== 'bars' && typeof timeAt === 'function') {
    const anchor = anchorReq === 'auto' ? pivotAutoAnchor(timeAt, n) : anchorReq;
    let prev = pivotBucket(timeAt(0), anchor);
    for (let i = 1; i < n; i++) {
      const b = pivotBucket(timeAt(i), anchor);
      if (b !== prev) { bounds.push(i); prev = b; }
    }
  } else {
    const N = clamp(Number.isFinite(+(cfg && cfg.period)) ? +cfg.period : 20, 1, 1000);
    for (let s = N; s < n; s += N) bounds.push(s);
  }
  if (n > 0) bounds.push(n);
  return bounds;
}
function pivotBlocks(cols: any, cfg: any, fn: any) {
  const { high, low, close } = cols;
  const n = close.length;
  const bounds = pivotBounds(n, cols.timeAt, cfg); // [0, b1, b2, …, n]
  const nb = Math.max(0, bounds.length - 1);
  const bH = new Float32Array(nb), bL = new Float32Array(nb), bC = new Float32Array(nb);
  for (let b = 0; b < nb; b++) {
    const s = bounds[b], e = bounds[b + 1];
    let hi = -Infinity, lo = Infinity;
    for (let j = s; j < e; j++) { if (high[j] > hi) hi = high[j]; if (low[j] < lo) lo = low[j]; }
    // segment dégénéré (aucun high/low fini) → NaN uniforme (sinon ∓Infinity diffuserait dans IND).
    bH[b] = hi > -Infinity ? hi : NaN;
    bL[b] = lo < Infinity ? lo : NaN;
    bC[b] = close[e - 1]; // clôture du DERNIER bar du segment
  }
  const lv = fn(bH, bL, bC); // formule lib appliquée aux agrégats de segment
  const out: Record<string, Float32Array> = {};
  for (const key of Object.keys(lv)) {
    const arr = new Float32Array(n);
    const src = lv[key];
    for (let i = bounds[0]; i < (bounds[1] || 0); i++) arr[i] = NaN; // 1er segment = pas de précédent
    // diffusion par RUNS de segment (anti-look-ahead : segment courant = niveaux du segment PRÉCÉDENT).
    for (let b = 1; b < nb; b++) {
      const v = src[b - 1], s = bounds[b], e = bounds[b + 1];
      for (let i = s; i < e; i++) arr[i] = v;
    }
    out[key] = arr;
  }
  return out;
}
// rôle → classe : pivot central neutre, r* résistances (rouge), s* supports (vert).
// type 'step' : rendu en SEGMENTS HORIZONTAUX par bloc (escalier net, look canonique).
const pivotSeries = (names: string[]) => names.map((nm) => ({
  name: nm, type: 'step', cssClass: nm === 'pivot' ? 'pivot-p' : nm[0] === 'r' ? 'pivot-r' : 'pivot-s',
}));
function pivotEntry(id: string, label: string, fn: any, names: string[], description: string) {
  return overlayEntry({
    id, label, category: 'structure', description, glossary: 't-points-pivots',
    // SESSION-ANCHORED (Phase 5 MF-1): pivotBlocks reads cols.timeAt (the index→epoch map) under a calendar
    // anchor (auto/day/week/month). timeAt is a FUNCTION — not structured-cloneable — so the compute Worker
    // can't receive it and would silently fall back to bar-blocks (≠ the calendar segments). The host engine
    // client routes any sessionAnchored type through the SYNC engine (which holds the real timeAt), never the
    // worker. (Conservative: even anchor:'bars' pivots route to sync — correct, just not worker-accelerated.)
    sessionAnchored: true,
    // anchor = frontière de session : 'auto' (jour en intraday, semaine/mois en HTF), 'day'|'week'|'month',
    // ou 'bars' (repli historique par blocs de barres, p.ex. séries sans horodatage). PAS de `period`
    // par défaut : sous l'ancre par défaut 'auto' (chart = horodaté → segments calendaires) il est INUTILISÉ
    // — l'afficher dans la légende/picker (« (20) ») serait trompeur ; le repli 'bars' prend 20 en dur
    // (pivotBounds + host step-LOD). Le seul vrai paramètre user = `anchor`, exposé en SELECT dans le
    // popup générique (deriveFields lit `enums.anchor` ci-dessous ; labels FR dans indicator-param-popup).
    defaults: { anchor: 'auto' },
    enums: { anchor: ['auto', 'day', 'week', 'month', 'bars'] },
    series: pivotSeries(names),
    levelLabels: true, // le host étiquette chaque niveau (P/R1/S1…) au bord droit, dé-chevauchés
    // Frontières EXACTES de segment [0,…,n] (les mêmes que le compute) pour le rendu de l'escalier : le host
    // (stepPath) + le 3D (overlay-source) les RE-CALCULENT au tracé pour casser au vrai bord de bloc (même deux
    // blocs de MÊME niveau) et fixer le seuil step↔ligne sur la VRAIE largeur de segment (≠ period sous calendrier).
    bounds(n: number, timeAt: any, cfg: any) { return pivotBounds(n, timeAt, cfg || this.defaults); },
    compute(cols: IndicatorCols, cfg: any) { return pivotBlocks(cols, cfg || this.defaults, fn); },
  });
}

const PIV_STD = ['pivot', 'r1', 'r2', 'r3', 's1', 's2', 's3'];
for (const e of [
  pivotEntry('pivotStandard', 'Pivots Standard', pivotStandard, PIV_STD,
    'Les pivots classiques (P, R1-3, S1-3) du bloc précédent, tenus en paliers sur le bloc courant.'),
  pivotEntry('pivotFibonacci', 'Pivots Fibonacci', pivotFibonacci, PIV_STD,
    'Pivots à retracements de Fibonacci (0,382 / 0,618 / 1) autour du pivot du bloc précédent.'),
  pivotEntry('pivotWoodie', 'Pivots Woodie', pivotWoodie, PIV_STD,
    'Pivots de Woodie (clôture pondérée) du bloc précédent, en paliers horizontaux.'),
  pivotEntry('pivotCamarilla', 'Pivots Camarilla', pivotCamarilla, ['pivot', 'r1', 'r2', 'r3', 'r4', 's1', 's2', 's3', 's4'],
    'Pivots de Camarilla : huit niveaux resserrés du bloc précédent, pour le retour à la moyenne.'),
]) INDICATOR_REGISTRY[e.id] = e;

// ─────────────────────────── BATCH F — directionnels / oscillateurs / volatilité (panes) ───────────────────────────
// 13 entrées de pane qui réutilisent les capacités host DÉJÀ bâties (paneScale fixed /
// auto-absmax / auto-minmax + histogramme delta) — ZÉRO code host nouveau. Toutes les
// fiches glossaire existent déjà (batches glossaire C-F) ; ici = câblage registre + CSS +
// tests. Boot OFF, couleurs hardcodées chart.css, label de pane passif (.pane-label).
// rvi/bop = 1ᵉʳˢ consommateurs de cols.open (alias f64 STABLE du store, jamais nullable).
for (const e of [
  paneEntry({
    id: 'adx',
    label: 'ADX / DMI',
    category: 'trend',
    description: 'La force d’une tendance de 0 à 100 : +DI et −DI donnent le sens, l’ADX au-dessus de 25 confirme qu’elle porte.',
    glossary: 't-adx',
    defaults: { period: 14 },
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'fixed',
    paneRange: [0, 100],
    refLines: [band(25), band(40)], // 25 = la tendance porte (Wilder) ; 40 = tendance forte
    paneLabel: (cfg: any) => `ADX (${cfg.period})`,
    // ligne principale = abréviation (adx) ; paire directionnelle canonique +DI/−DI (décision C4).
    series: [
      { name: 'adx', type: 'line', cssClass: 'adx-line' },
      { name: 'plusDi', type: 'line', cssClass: 'adx-pdi' },
      { name: 'minusDi', type: 'line', cssClass: 'adx-mdi' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return adx(cols.high, cols.low, cols.close, c.period); // { adx, plusDi, minusDi }
    },
  }),
  paneEntry({
    id: 'vortex',
    label: 'Vortex',
    category: 'trend',
    description: 'Deux flux qui s’enroulent (+VI / −VI) normalisés par le range vrai : leur croisement signe le renversement de régime.',
    glossary: 't-vortex',
    defaults: { period: 14 },
    params: { period: { min: 2, max: 500, step: 1 } }, // min 2 : period 1 = fenêtre dégénérée (ΣTR d'une barre)
    paneScale: 'auto-minmax', // +VI / −VI ≥ 0, oscillent autour de 1 — l'absmax (zéro au centre) gâcherait le pane
    refLines: [{ value: 1, cssClass: 'pane-band' }], // parité +VI = −VI (rendue par le host quand l'échelle la contient)
    paneLabel: (cfg: any) => `Vortex (${cfg.period})`,
    series: [
      { name: 'plus', type: 'line', cssClass: 'vortex-plus' },
      { name: 'minus', type: 'line', cssClass: 'vortex-minus' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return vortex(cols.high, cols.low, cols.close, c.period); // { plus, minus }
    },
  }),
  paneEntry({
    id: 'smiErgodic',
    label: 'SMI Ergodic',
    description: 'Un TSI accompagné de sa ligne de signal : le croisement des deux donne le timing que le TSI seul, trop lisse, ne précise pas.',
    glossary: 't-smi-ergodic',
    defaults: { long: 20, short: 5, signal: 5 }, // canon TradingView SMI Ergodic (20, 5, 5)
    params: { long: { min: 1, max: 500, step: 1 }, short: { min: 1, max: 500, step: 1 }, signal: { min: 1, max: 200, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `SMI Erg (${cfg.long}, ${cfg.short}, ${cfg.signal})`,
    // 2 lignes (SMI + signal) — le croisement est le déclencheur canonique (langage MACD/signal).
    series: [
      { name: 'smi', type: 'line', cssClass: 'smi-line' },
      { name: 'signal', type: 'line', cssClass: 'smi-signal' },
    ],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return smiErgodic(cols.close, c.long, c.short, c.signal); // { smi, signal }
    },
  }),
  paneEntry({
    id: 'rvi',
    label: 'RVI',
    description: 'Clôture moins ouverture rapportée au range, lissée sur 4 barres : la vigueur des acheteurs, croisée à sa ligne de signal.',
    glossary: 't-rvi',
    defaults: { period: 10 }, // RVI standard (Ehlers)
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `RVI (${cfg.period})`,
    // 2 lignes (RVI + signal SWMA[1,2,2,1] interne à la lib) — le croisement = bascule.
    series: [
      { name: 'rvi', type: 'line', cssClass: 'rvi-line' },
      { name: 'signal', type: 'line', cssClass: 'rvi-signal' },
    ],
    // 1er consommateur de cols.open (avec bop) : alias f64 STABLE du store (jamais nullable).
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return rvi(cols.open, cols.high, cols.low, cols.close, c.period); // { rvi, signal }
    },
  }),
  paneEntry({
    id: 'priceOscillator',
    label: 'Price Oscillator',
    description: 'L’écart entre deux EMA devenu une ligne : positif quand la rapide est au-dessus, zéro au croisement — le cœur du MACD sans signal.',
    glossary: 't-price-oscillator',
    defaults: { fast: 12, slow: 24 }, // canon du repo (oracle/gen-golden/conformance price_oscillator 12/24) ; ≠ ligne MACD 12/26
    params: { fast: { min: 1, max: 200, step: 1 }, slow: { min: 1, max: 400, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `PO (${cfg.fast}, ${cfg.slow})`,
    series: [{ name: 'po', type: 'line', cssClass: 'po-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { po: priceOscillator(cols.close, c.fast, c.slow) };
    },
  }),
  paneEntry({
    id: 'acceleratorOscillator',
    label: 'Accelerator Oscillator',
    description: 'L’Awesome Oscillator moins sa propre moyenne (SMA 5) : mesure si l’élan accélère ou freine, un cran avant l’AO.',
    glossary: 't-accelerator-oscillator',
    // SANS paramètre (AO 5/34 puis SMA 5 figés, comme la définition de Bill Williams) ;
    // HISTOGRAMME bicolore delta (vert si la barre monte vs la précédente, rouge sinon) — comme l'AO.
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: () => 'AC',
    series: [{ name: 'ac', type: 'histogram', cssClass: 'ac-hist', histColorMode: 'delta' }],
    compute(cols: IndicatorCols) {
      return { ac: acceleratorOscillator(cols.high, cols.low) };
    },
  }),
  paneEntry({
    id: 'balanceOfPower',
    label: 'Balance of Power',
    description: 'Qui possède la bougie ? Clôture moins ouverture divisée par le range : +1 tout aux acheteurs, −1 tout aux vendeurs.',
    glossary: 't-balance-of-power',
    // SANS paramètre : mesure BRUTE barre par barre (Igor Livshin). Bornée [−1, 1] → pane fixe.
    paneScale: 'fixed',
    paneRange: [-1, 1],
    refLines: zeroLine, // 0 = équilibre acheteurs/vendeurs (0 ∈ (−1, 1))
    paneLabel: () => 'BOP',
    series: [{ name: 'bop', type: 'line', cssClass: 'bop-line' }],
    // 2ᵉ consommateur de cols.open (avec rvi).
    compute(cols: IndicatorCols) {
      return { bop: balanceOfPower(cols.open, cols.high, cols.low, cols.close) };
    },
  }),
  paneEntry({
    id: 'linearRegressionSlope',
    label: 'LinReg Slope',
    category: 'statistical',
    description: 'La pente de la régression linéaire glissante : combien la droite des moindres carrés gagne par barre, zéro = plat.',
    glossary: 't-regression-slope',
    defaults: { period: 14 },
    params: { period: { min: 2, max: 500, step: 1 } }, // min 2 : la régression exige ≥ 2 points (sinon tout-NaN)
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `LinReg Slope (${cfg.period})`,
    series: [{ name: 'lrs', type: 'line', cssClass: 'lrs-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { lrs: linearRegressionSlope(cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'chaikinVolatility',
    label: 'Chaikin Volatility',
    category: 'volatility',
    description: 'La variation en % d’une EMA du range haut-bas : positif quand les bougies s’élargissent, négatif quand elles se referment.',
    glossary: 't-chaikin-volatility',
    defaults: { period: 10 }, // canon Chaikin (EMA 10 du range, ROC 10)
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `Chaikin Vol (${cfg.period})`,
    series: [{ name: 'cvol', type: 'line', cssClass: 'cvol-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { cvol: chaikinVolatility(cols.high, cols.low, c.period) };
    },
  }),
  paneEntry({
    id: 'massIndex',
    label: 'Mass Index',
    category: 'volatility',
    description: 'Somme du ratio EMA/EMA² du range sur 25 barres : un renflement au-dessus de 27 qui retombe annonce un pivot probable.',
    glossary: 't-mass-index',
    defaults: { emaPeriod: 9, sumPeriod: 25 }, // canon Dorsey (EMA 9, somme 25)
    params: { emaPeriod: { min: 1, max: 200, step: 1 }, sumPeriod: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-minmax', // jamais zéro-centré (oscille ~22-27) → l'absmax gâcherait le pane
    refLines: [band(27), band(26.5)], // bulge > 27 puis repli sous 26,5 = renversement probable (Dorsey)
    paneLabel: (cfg: any) => `Mass (${cfg.emaPeriod}, ${cfg.sumPeriod})`,
    series: [{ name: 'mass', type: 'line', cssClass: 'mass-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { mass: massIndex(cols.high, cols.low, c.emaPeriod, c.sumPeriod) };
    },
  }),
  paneEntry({
    id: 'historicalVolatility',
    label: 'Historical Volatility',
    category: 'volatility',
    description: 'L’écart-type des rendements logarithmiques, annualisé (×√252) : la volatilité en % par an, comparable entre actifs.',
    glossary: 't-historical-volatility',
    defaults: { period: 10 }, // HV 10 jours (canon options/risk)
    params: { period: { min: 2, max: 500, step: 1 } }, // min 2 : variance échantillon (÷ period−1)
    paneScale: 'auto-minmax', // strictement ≥ 0
    paneLabel: (cfg: any) => `HV (${cfg.period})`,
    series: [{ name: 'hv', type: 'line', cssClass: 'hv-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { hv: historicalVolatility(cols.close, c.period) };
    },
  }),
  paneEntry({
    id: 'bbPctB',
    label: 'Bollinger %B',
    category: 'volatility',
    description: 'Où est le prix entre les bandes de Bollinger, en jauge : 0 sur la bande basse, 1 sur la haute, au-delà il en est sorti.',
    glossary: 't-bb-pctb',
    defaults: { period: 20, mult: 2 },
    params: { period: { min: 1, max: 500, step: 1 }, mult: { min: 0, max: 10, step: 0.1 } },
    paneScale: 'auto-minmax', // %B déborde [0,1] (le prix peut SORTIR des bandes) → pas de fixed
    refLines: [{ value: 0, cssClass: 'pane-band' }, { value: 1, cssClass: 'pane-band' }], // touches des bandes basse/haute
    paneLabel: (cfg: any) => `%B (${cfg.period}, ${cfg.mult})`,
    series: [{ name: 'pctB', type: 'line', cssClass: 'pctb-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { pctB: bbPctB(cols.close, c.period, c.mult) };
    },
  }),
  paneEntry({
    id: 'bbw',
    label: 'Bollinger Band Width',
    category: 'volatility',
    description: 'La largeur des bandes de Bollinger rapportée à la médiane, en % : au plancher quand la volatilité se comprime (squeeze).',
    glossary: 't-bbw',
    defaults: { period: 20, mult: 2 },
    params: { period: { min: 1, max: 500, step: 1 }, mult: { min: 0, max: 10, step: 0.1 } },
    paneScale: 'auto-minmax', // largeur ≥ 0
    paneLabel: (cfg: any) => `BBW (${cfg.period}, ${cfg.mult})`,
    series: [{ name: 'bbw', type: 'line', cssClass: 'bbw-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { bbw: bbw(cols.close, c.period, c.mult) };
    },
  }),
]) INDICATOR_REGISTRY[e.id] = e;

// ─────────────────────────── BATCH G — indicateurs de VOLUME ───────────────────────────
// 8 panes volume + 1 overlay (vwma). ZÉRO capacité host nouvelle : panes auto-absmax (oscillateurs
// zéro-centrés : cmf/chaikinOsc/volumeOsc/netVolume[histogramme signe]/force-index) ou auto-minmax
// (cumulatifs : A/D, PVT, ASI), vwma = ligne overlay mono-série. TOUS les consommateurs de volume
// gèrent cols.volume NULLABLE → NaN-fill pleine longueur (modèle obv/mfi). asi = consommateur de
// cols.open (pas de volume). Fiches glossaire pré-existantes. Boot OFF, couleurs hardcodées chart.css.
for (const e of [
  paneEntry({
    id: 'accumulationDistribution',
    label: 'A/D Line',
    category: 'volume',
    description: 'Le volume pondéré par la position de la clôture dans son range, cumulé : l’accumulation que l’OBV rate (sans clôturer en hausse).',
    glossary: 't-ad-line',
    paneScale: 'auto-minmax', // cumulatif, niveau arbitraire — jamais zéro-centré
    paneLabel: () => 'A/D', // aucun paramètre
    series: [{ name: 'ad', type: 'line', cssClass: 'ad-line' }],
    compute(cols: IndicatorCols) {
      if (!cols.volume) return { ad: nanFill(cols.close.length) };
      return { ad: accumulationDistribution(cols.high, cols.low, cols.close, cols.volume) };
    },
  }),
  paneEntry({
    id: 'cmf',
    unsupportedOn: ['renko', 'pf', 'kagi', 'range', 'tlb'],   // DP-3 T3-F/T4/Kagi/Range/TLB: per-COLUMN volume/typical-price is semantically diluted on a price-event re-binned series (TV greys these)
    label: 'Chaikin Money Flow',
    category: 'volume',
    description: 'La brique de l’A/D Line sommée sur n barres et normalisée par le volume : au-dessus de zéro l’argent entre, en dessous il sort.',
    glossary: 't-cmf',
    defaults: { period: 20 }, // canon Chaikin (20 barres)
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax', // borné ±1 mais vit dans ±0,3 → l'auto-absmax zéro-centré reste lisible (vs fixed qui écraserait)
    refLines: [...zeroLine, band(0.25), band(-0.25)], // ±0,25 = flux acheteur/vendeur marqué (Chaikin)
    paneLabel: (cfg: any) => `CMF (${cfg.period})`,
    series: [{ name: 'cmf', type: 'line', cssClass: 'cmf-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      if (!cols.volume) return { cmf: nanFill(cols.close.length) };
      return { cmf: cmf(cols.high, cols.low, cols.close, cols.volume, c.period) };
    },
  }),
  paneEntry({
    id: 'chaikinOscillator',
    label: 'Chaikin Oscillator',
    category: 'volume',
    description: 'L’élan du flux d’argent : EMA 3 − EMA 10 de l’A/D Line — le MACD du flux, qui capte l’accélération avant la ligne elle-même.',
    glossary: 't-chaikin-oscillator',
    defaults: { fast: 3, slow: 10 }, // canon Chaikin (EMA 3/10 de l'A/D)
    params: { fast: { min: 1, max: 200, step: 1 }, slow: { min: 1, max: 400, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `Chaikin Osc (${cfg.fast}, ${cfg.slow})`,
    series: [{ name: 'chosc', type: 'line', cssClass: 'chosc-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      if (!cols.volume) return { chosc: nanFill(cols.close.length) };
      return { chosc: chaikinOscillator(cols.high, cols.low, cols.close, cols.volume, c.fast, c.slow) };
    },
  }),
  paneEntry({
    id: 'pvt',
    label: 'Price Volume Trend',
    category: 'volume',
    description: 'L’OBV qui dose : le volume pondéré par la variation en %, cumulé — une chute de 5 % pèse cinquante fois une de 0,1 %.',
    glossary: 't-pvt',
    paneScale: 'auto-minmax', // cumulatif
    paneLabel: () => 'PVT', // aucun paramètre
    series: [{ name: 'pvt', type: 'line', cssClass: 'pvt-line' }],
    compute(cols: IndicatorCols) {
      if (!cols.volume) return { pvt: nanFill(cols.close.length) };
      return { pvt: pvt(cols.close, cols.volume) };
    },
  }),
  paneEntry({
    id: 'volumeOscillator',
    label: 'Volume Oscillator',
    category: 'volume',
    description: 'Moyenne courte du volume moins moyenne longue, en % : positif quand l’activité enfle, négatif quand elle se tarit.',
    glossary: 't-volume-oscillator',
    defaults: { fast: 5, slow: 10 }, // canon (SMA 5/10 du volume)
    params: { fast: { min: 1, max: 200, step: 1 }, slow: { min: 1, max: 400, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `Vol Osc (${cfg.fast}, ${cfg.slow})`,
    series: [{ name: 'vo', type: 'line', cssClass: 'vo-line' }],
    // n'utilise QUE le volume (pas d'OHLC) — nullable → NaN-fill.
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      if (!cols.volume) return { vo: nanFill(cols.close.length) };
      return { vo: volumeOscillator(cols.volume, c.fast, c.slow) };
    },
  }),
  paneEntry({
    id: 'netVolume',
    label: 'Net Volume',
    category: 'volume',
    description: 'Le volume signé barre par barre, SANS cumul : +V si la clôture monte, −V si elle baisse — qui a gagné cette barre, et avec combien.',
    glossary: 't-net-volume',
    // HISTOGRAMME coloré par SIGNE (mode MACD par défaut : vert positif / rouge négatif, nuance
    // bright/dark selon la montée) ≠ delta (AO) — ici le signe a un sens (haussier/baissier).
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: () => 'Net Vol', // aucun paramètre
    series: [{ name: 'nv', type: 'histogram', cssClass: 'netvol-hist' }],
    compute(cols: IndicatorCols) {
      if (!cols.volume) return { nv: nanFill(cols.close.length) };
      return { nv: netVolume(cols.close, cols.volume) };
    },
  }),
  paneEntry({
    id: 'eldersForceIndex',
    label: 'Force Index',
    category: 'volume',
    description: 'Variation de clôture × volume de la barre, lissée par une EMA 13 : un mouvement ne pèse que s’il est ample ET traité en taille.',
    glossary: 't-force-index',
    defaults: { period: 13 }, // canon Elder (EMA 13)
    params: { period: { min: 1, max: 500, step: 1 } },
    paneScale: 'auto-absmax',
    refLines: zeroLine,
    paneLabel: (cfg: any) => `Force (${cfg.period})`,
    series: [{ name: 'efi', type: 'line', cssClass: 'efi-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      if (!cols.volume) return { efi: nanFill(cols.close.length) };
      return { efi: eldersForceIndex(cols.close, cols.volume, c.period) };
    },
  }),
  paneEntry({
    id: 'accumulativeSwingIndex',
    label: 'Accumulative Swing Index',
    category: 'trend',
    description: 'Le Swing Index de Wilder cumulé : ne garde que le swing significatif. Cassure confirmée quand l’ASI casse son propre niveau avec le prix.',
    glossary: 't-asi',
    // SANS paramètre : limitMove (T) figé à 1 (l'échelle dépend alors du niveau de prix — un T
    // « représentatif » par actif serait un raffinement de rendu, hors v1). USE cols.open (pas de volume).
    paneScale: 'auto-minmax', // cumulatif
    paneLabel: () => 'ASI',
    series: [{ name: 'asi', type: 'line', cssClass: 'asi-line' }],
    compute(cols: IndicatorCols) {
      return { asi: accumulativeSwingIndex(cols.open, cols.high, cols.low, cols.close) };
    },
  }),
  overlayEntry({
    id: 'vwma',
    label: 'VWMA',
    category: 'ma', // moyenne mobile pondérée volume — overlay prix, famille MA
    description: 'La moyenne mobile que le volume tire : chaque clôture pèse son volume — les séances traitées en taille comptent plus que les creuses.',
    glossary: 't-vwma',
    defaults: { period: 20 },
    params: { period: { min: 1, max: 500, step: 1 } },
    series: [{ name: 'vwma', type: 'line', cssClass: 'vwma' }],
    // overlay mono-série : le host donne le label de période à droite ; volume nullable → NaN-fill.
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      if (!cols.volume) return { vwma: nanFill(cols.close.length) };
      return { vwma: vwma(cols.close, cols.volume, c.period) };
    },
  }),
]) INDICATOR_REGISTRY[e.id] = e;

// ─────────────────────────── BATCH H — overlays structure/MA (alligator + Hamming) ───────────────────────────
// 2 overlays prix. ZÉRO capacité host nouvelle : alligator réutilise le DÉPLACEMENT X (E6, xShift par
// série) ; hammingMa = ligne MA mono-série (maEntry). Fiche t-alligator pré-existante ; t-hamming-ma
// CRÉÉE dans glossaire.html (4 endroits). Boot OFF, couleurs hardcodées chart.css.
for (const e of [
  overlayEntry({
    id: 'williamsAlligator',
    label: 'Alligator',
    category: 'trend',
    description: 'Les trois SMMA décalées de Bill Williams : mâchoire (13), dents (8), lèvres (5) — entrelacées en range, écartées en tendance.',
    glossary: 't-alligator',
    // Périodes SMMA FIGÉES 13/8/5 (définition, comme gmma) ; seuls les DÉCALAGES avant sont réglables
    // (canon 8/5/3). Le host projette chaque ligne à emitXOf(i + cfg[xShift]) — capacité E6 réutilisée,
    // ZÉRO code host nouveau. La lib rend les SMMA NON décalées ; le décalage vit au rendu.
    defaults: { jawShift: 8, teethShift: 5, lipsShift: 3 },
    params: { jawShift: { min: 1, max: 100, step: 1 }, teethShift: { min: 1, max: 100, step: 1 }, lipsShift: { min: 1, max: 100, step: 1 } },
    series: [
      { name: 'jaw', type: 'line', cssClass: 'alligator-jaw', xShift: 'jawShift' },
      { name: 'teeth', type: 'line', cssClass: 'alligator-teeth', xShift: 'teethShift' },
      { name: 'lips', type: 'line', cssClass: 'alligator-lips', xShift: 'lipsShift' },
    ],
    compute(cols: IndicatorCols) {
      return williamsAlligator(cols.high, cols.low); // { jaw, teeth, lips } = SMMA 13/8/5 de HL2 (décalage au rendu)
    },
  }),
  maEntry('hammingMa', 'Hamming MA', hammingMa, 20, {
    description: 'La moyenne mobile à fenêtre de Hamming (poids en cloche) : un lissage doux et propre qui pèse surtout le centre de la fenêtre.',
    glossary: 't-hamming-ma', periodMin: 2 }), // hammingMa exige period ≥ 2 (cos sur period−1)
]) INDICATOR_REGISTRY[e.id] = e;

// ─────────────────────────── BATCH I — ZigZag (capacité host « connect-gaps ») ───────────────────────────
// 1 overlay. ZigZag est le SEUL type qui RELIE des points épars à travers les NaN : la lib ne pose une
// valeur QU'aux pivots → linePath (qui coupe à chaque NaN) ne tracerait rien. Nouvelle capacité host
// 'zigzag' (zigzagPath : collecte les pivots finis + relie via encodeMultiRel ; rendu sync, ride le pan).
// thresholdPct = ampleur mini d'un renversement (%) ; le DERNIER segment repaint au fil des ticks (pivot
// provisoire = canon ZigZag, documenté). Boot OFF, fiche t-zigzag pré-existante, couleur hardcodée chart.css.
for (const e of [
  overlayEntry({
    id: 'zigzag',
    label: 'ZigZag',
    category: 'structure',
    description: 'Relie les pivots majeurs : tout mouvement sous le seuil % est ignoré, il ne reste que la structure de swings (dernier segment provisoire).',
    glossary: 't-zigzag',
    defaults: { thresholdPct: 5 }, // renversement ≥ 5 % (réglage courant)
    params: { thresholdPct: { min: 0.1, max: 50, step: 0.1 } },
    series: [{ name: 'zigzag', type: 'zigzag', cssClass: 'zigzag-line' }],
    compute(cols: IndicatorCols, cfg: any) {
      const c = cfg || this.defaults;
      return { zigzag: zigzag(cols.close, c.thresholdPct) };
    },
  }),
]) INDICATOR_REGISTRY[e.id] = e;

// ─────────────────────────── BATCH J — Volume Profile (VPVR, capacité host horizontale) ───────────────────────────
// 1 overlay. VPVR = histogramme HORIZONTAL du volume par PALIER DE PRIX sur la fenêtre VISIBLE — une
// primitive de RENDU distincte (longueur ≠ n, viewport-dépendante) : capacité host 'profile' (profileRects,
// émise dans la couche STATIQUE ancrée au bord droit, recalculée au full render). compute renvoie le PRIX
// par barre (close) ; le host le BINE × series.vol au rendu sur [priceMin, priceMax] visible, marque le POC
// (palier le plus traité) + la zone de valeur 70 %. La lib volumeProfile bine sur TOUT le buffer avec son
// propre min/max (non viewport) → NON câblée : le rendu viewport la supplante, comme anticipé par son
// commentaire (« la VRAIE VPVR sera une primitive de rendu distincte »). cols.volume nullable → le host ne
// rend rien sans volume. Fiche t-vp pré-existante. Boot OFF, couleurs hardcodées chart.css.
for (const e of [
  overlayEntry({
    id: 'volumeProfile',
    label: 'Volume Profile',
    category: 'volume',
    description: 'Histogramme HORIZONTAL du volume par palier de prix sur la fenêtre visible : le POC (palier le plus traité) et la zone de valeur (70 %).',
    glossary: 't-vp',
    // Phase 1 (VPVR 2.0) : dist = répartition du volume (spread = étalé sur [bas,haut] de chaque barre, défaut TV /
    // close = tout au close, base honnête) ; volume = affichage (updown = scindé vert haussier/rouge baissier via
    // close≥open, défaut / total = monocouleur + zone de valeur teintée) ; va = % de la zone de valeur (param promu).
    // Phase 1d : width = largeur max des barres en % du plot (promu de widthFrac) ; side = bord d'ancrage (droite défaut/
    // gauche) ; showValues = affiche les PRIX POC/VAH/VAL au bord (libellés « ≈ » — estimation, le volume-au-prix
    // intrabar est inconnu de l'OHLC). showValues OFF par défaut (rendu épuré ; le défaut reste sans texte).
    defaults: { buckets: 24, va: 70, dist: 'spread', volume: 'updown', width: 18, side: 'right', showValues: false },
    params: { buckets: { min: 4, max: 100, step: 1 }, va: { min: 50, max: 90, step: 1 }, width: { min: 5, max: 40, step: 1 } },
    enums: { dist: ['spread', 'close'], volume: ['updown', 'total'], side: ['right', 'left'] }, // SELECTs dans le popup générique (deriveFields lit def.enums)
    series: [{ name: 'vp', type: 'profile', cssClass: 'vp-bar' }],
    // compute renvoie le PRIX (close) par barre — le host le BINE × series.vol sur la fenêtre VISIBLE au
    // rendu (viewport-dépendant, ne peut pas être précalculé). En prod cols.close = extraction f32 FRAÎCHE
    // par précompute (≠ alias de colonne store) → renvoi ZÉRO-COPIE ; coercition seulement si l'entrée n'est
    // pas déjà une vue typée (fixtures de test). Volume nullable géré host-side (ne rend rien sans volume).
    compute(cols: IndicatorCols) {
      const c = cols.close;
      return { vp: c instanceof Float32Array ? c : Float32Array.from(c) };
    },
  }),
]) INDICATOR_REGISTRY[e.id] = e;

// Ordre stable d'itération = ordre DOM/rendu actuel (overlay volume puis EMA dans
// le pane prix, puis le pane MACD, puis les overlays batch A par-dessus, puis les
// panes batch B EMPILÉS sous le MACD dans l'ordre déclaré).
// Les 3 legacy sont déclarés vol→ema→macd ci-dessus, les batches sont APPENDUS.
// MTF indicator-lock opt-outs (docs/DESIGN-mtf-indicator-lock.md §4.2). Every indicator is lockable to a
// higher timeframe (default `mtfLockable` undefined → the host reads `!== false` → true) EXCEPT those where a
// TF lock is meaningless or ill-defined, flagged false in ONE place here:
//   vol            — passthrough (rendered from the source column, never engine-served)
//   volumeProfile  — viewport/range histogram, not a per-bar series
//   vwap, pivots×4 — session-ANCHORED : their "timeframe" IS the anchor; a lock conflicts
//   zigzag         — structural sparse pivots; the locked→displayed remap is ill-defined
for (const id of ['vol', 'volumeProfile', 'vwap', 'zigzag', 'pivotStandard', 'pivotFibonacci', 'pivotWoodie', 'pivotCamarilla']) {
  if (INDICATOR_REGISTRY[id]) INDICATOR_REGISTRY[id].mtfLockable = false;
}

export const INDICATOR_IDS = Object.keys(INDICATOR_REGISTRY);

// Storage keying is INSTANCE-scoped (multi-instance model) : the IND series key is
// `instSeriesKey(instance.key, seriesName)` = `${key}·${name}` (indicators/instances.js).
// Series names here must stay free of the key separators '#' and '·' so a key never
// mis-parses or collides — enforced by the registry invariant test. The registry holds
// only the shared DEFINITION (series shape/types/css/compute) ; the live per-occurrence
// state (visibility + cfg) lives on the instance, not here.
