// src/chart/indicators-host.ts — the REGISTRY-DRIVEN indicator renderer (Tier 2 Phase 5 — the
// indicators plan's deferred « Phase 0.4 » generic path): consumes INDICATOR_REGISTRY
// metadata (mode overlay|pane, series types line|histogram, css classes/vars, pane
// scale/height/label) instead of per-indicator hand renderers, so a new registry entry
// renders with zero chart-side code. Steady-state only (no intro FX — the chart never
// animates candles); emits the SAME classes/vars as the training engines so
// indicators/css-vars.js theming + training.css selectors apply unchanged.
//
// Placement contract (training's assembly): overlay series render in DATA space INSIDE
// .chart-pan (they ride the pan fast path's transform); pane line/histogram content is
// data-space too; pane chrome (zero refline, the dblclick label) is PIXEL space outside.
// The Y scale of every series is frozen between full renders, like the price axis.
//
// State/persistence are the SHARED indicators modules (getIndicators() bridge): the
// vol/ema/macd toggles + cfg are one user preference across training and the chart.

import { getAssetSeries } from '../chart-ui/data-layer-registry.ts';   // the tier-safe data-layer seam (was window.AssetSeries)
import { getIndicators } from './indicators-registry.ts';   // the tier-safe seam (was getIndicators()) — null on a standalone-lib chart
import { getSettingsPopup } from '../chart-ui/settings-popup-registry.ts';   // the tier-safe seam (was window.SettingsPopup) — buildRgba helper, null off a popup-bearing page
import { escapeHtml } from '../chart-ui/combo.ts';   // l'échappeur partagé de chart-ui (feuille sans import)

import { panesFor, paneTop } from './panes.ts';
import { encodeMultiRel } from '../chart-render/path-encode.ts';   // L5: lignes en relatif (diffusion d'erreur, −53 % d'octets)
import { COLOR_RGB, COLOR_A, colorJoin } from '../indicators/color-split.ts'; // S11 : la couleur fenêtrée arrive par DEUX colonnes f32 du moteur
import { rgbaCssFill, rgbaCssStroke } from '../chart-render/rgba-css.ts'; // #14b G : format inline RGBA ÉPINGLÉ, partagé avec les bougies (chart-render.ts)
import { createPathPrebuilder } from '../chart-render/path-prebuilder.ts'; // L2: build des lignes overlay HORS main thread, derrière la marge d'overscan
import { binProfile } from '../chart-render/drawings/volume-profile-core.ts'; // VPVR: noyau de binning partagé (POC + zone de valeur) — voir docs/DESIGN-volume-profile.md
import * as Geometry from '../chart-render/geometry.ts';   // projection géométrique pure (overscan / BAR_WIDTH_DATA) — était window.ChartGeometry
import * as PriceScale from '../chart-render/price-scale.ts'; // échelle de prix pure (logBand / yToPrice / formatPriceFull) — était window.PriceScale
import { paneAxisFor, type PaneAxisSpec } from '../chart-render/pane-axis.ts';   // ph.4 §8: the per-pane axis voice (refs/ladder/fmt resolved from the registry contract)
import { priceTicks } from '../chart-render/price-axis.ts';   // ph.4 §8: the ONE WHICH×WHERE generator — panes speak through it (never a parallel walk)
import type { TextLabel } from '../chart-3d/webgpu/text/text-emitter.ts';   // S-D.2b: the pane-ref GPU lane speaks the ENGINE's label type (render.ts's precedent) — never a re-declared twin

import { parseCssColorU32 } from '../chart-render/chart-theme.ts';   // ③-D2: an inline --ind-color resolves HERE; a class colour needs the caller's probe
import { indicatorMips } from '../chart-render/render-singletons.ts'; // le cache de mips indicateur PARTAGÉ (UNE instance inter-bundles) — était window.ChartGeometry.indicatorMips

/** ③-D2 — a lane label that still carries its CSS class, because the host cannot resolve a
 *  colour (no probe) and the caller can. Everything else is already final at this point. */
export type OnChartLabel = TextLabel & { cls: string };
import { createIndicatorEngine } from './indicator-engine.ts'; // Phase 5 B.2b: le moteur Worker+checkpoint/replay que render() PULL (fenêtré, rebasé) au lieu de lire IND[full]
import { clampCfg, clampParam } from '../indicators/param-bounds.ts'; // #2: le label de pane (et le binning VPVR) lit les MÊMES bornes que le compute (jamais « (99999) » vs « (200) »)
import { createMtfHost, effectiveLockTf } from './indicators-mtf.ts'; // MTF lock: instances verrouillées sur une UT ≠ celle du chart (sup. tenue / inf. échantillonnée ; compute once-cache + remap non-repaint fusionné dans ECOLS) — docs/DESIGN-mtf-indicator-lock.md
import { createColorColsProvider } from './color-cols.ts'; // #14b : cols couleur rev-portées — identité stable + rev par mutation ⇒ le memo runFor flux sert entre les renders (plus de run complet du dag par render)

// ── RÈGLES D'INTERPOLATION DE BALISAGE ────────────────────────────────────────────────────────
// Ce fichier compose des chaînes assignées à `svg.innerHTML` (chart/render.ts) : toute valeur
// interpolée est une frontière. La règle est en DEUX classes, énoncées comme des PROPRIÉTÉS —
// une liste de sites rouille (celle d'avant avait déjà manqué `text-anchor`), une propriété non.
//
//  ① VALEURS D'ORIGINE UTILISATEUR OU HÔTE ⇒ TOUJOURS `escapeHtml`.
//     Aujourd'hui : `def.label` / `def.paneLabel(cfg)` (texte authoré en Flux) · `key` (dérivée
//     d'`opts.id`, reçu par l'API) · la valeur de `style` et `L.fill` (deux lectures de
//     `cfg.color`, écrit par api.updateInstance).
//     ⚠ LE COMPTE DES BARRIÈRES CONTOURNÉES, une bonne fois, parce que trois artefacts en
//     donnaient trois : renommage `…Esc` · délimiteur `'` · alias `key || ''` · nom hissé en
//     constante · `//` dans un littéral + exemption sur la ligne brute (gate v1, regex) ·
//     attribut non quoté + concaténation + casse (gate v2, AST) = SIX. La v3 change de
//     discriminant ; son journal complet vit dans scripts/check-markup-escape-fence.mjs.
//     ⚠ CETTE CLASSE EST TENUE EN DEUX MOITIÉS, parce qu'aucune ne suffit seule :
//       · les TESTS UNITAIRES d'`instKeyAttr`/`instStyleAttr` prouvent que les constructeurs
//         échappent — mais pas qu'on passe par eux ;
//       · le GATE `scripts/check-markup-escape-fence.mjs` (câblé dans `npm run check`) tient
//         « un seul point d'émission », sur TOUTE la production, et déclare son propre résidu.
//       Quatre barrières antérieures vivaient dans le test et se sont TOUTES fait contourner :
//       elles s'ancraient sur l'expression de la VALEUR, qu'on renomme librement.
//     ⚠ RÉSIDU DE CONTEXTE, nommé parce que ① se lirait sinon comme une frontière close :
//       `escapeHtml` est un échappeur HTML (`< > & " '`). Le puits d'un attribut `style` est une
//       liste de déclarations CSS, où `;` et `:` ne sont PAS des méta-caractères HTML et passent
//       donc intacts : un `cfg.color` hostile n'ouvre aucun attribut ni aucune balise (l'attaque
//       que ce volet ferme), mais il peut AJOUTER des déclarations CSS sur l'élément. Ce que ça
//       vaut dépend de l'élément — un `<path>` SVG n'est pas une boîte CSS positionnable — et le
//       CSS n'exécute pas de script. Non régressif (c'était pire avant : la valeur était nue),
//       hors de portée du langage (mesuré : Flux n'atteint pas `cfg.color`), et CONSIGNÉ.
//
//  ② TOUT LE RESTE doit tomber dans une de ces trois familles, sinon il relève de ① :
//     · NOMBRES et géométrie — coordonnées, `.toFixed(n)`, entiers d'index, données de path
//       (`d`, `up`, `dn`, `u`, `dseg`, `shades[cls]`) bâties en `M…h…v…z` ;
//     · VOCABULAIRES CLOS — `cssClass` et ses variantes viennent de `present.ts` (jeu fermé de
//       tags `flux-…`, jamais du texte d'auteur : un alias `as` est un Ident et n'y entre pas) ;
//       `text-anchor` vaut `'end'|'start'` ; les suffixes de classe sont des littéraux ;
//     · TEXTE DÉRIVÉ DE NOMBRES — `String(pv)`, prix formatés, libellés d'axe. La branche
//       `sd.name.toUpperCase()` est gatée sur `def.levelLabels`, posé UNIQUEMENT par le def natif
//       Pivot Points (registry.ts) — jamais par le pont Flux (mesuré).
//     Non échappés à dessein : `x`/`y` de `paneLabelSvg` et `rgbaCssFill|Stroke(c: number)`.
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** L'UNIQUE façon d'émettre `data-inst-key`. Extrait pour une raison de VÉRIFIABILITÉ : 23 sites
 *  écrits à la main ne se surveillent pas (voir le compte des barrières contournées en tête de
 *  fichier). La vérification se partage : les tests UNITAIRES tiennent que cette fonction échappe,
 *  le gate `check-markup-escape-fence` tient qu'aucun autre site n'émet l'attribut. Aucune des
 *  deux moitiés ne suffit seule — et l'ancre du gate n'est PAS « un nom qu'on ne peut pas
 *  renommer » : on ne renomme pas l'attribut DOM, mais on l'ÉPELLE autrement, et c'est comme ça
 *  qu'une version de la barrière est tombée. */
export const instKeyAttr = (key: string): string => `data-inst-key="${escapeHtml(key)}"`;   // fence:inst-key-ctor — l'UNIQUE émission de l'attribut ; toute autre est une régression

/** Idem pour le `style` d'instance : les variables CSS par-instance viennent de l'HÔTE
 *  (`def.colorVars(cfg, …)` / `cfg.color`, écrits par api.updateInstance). CLÉ ET VALEUR sont
 *  échappées — elles sortent du MÊME objet, et n'en échapper qu'une était une doctrine à moitié
 *  appliquée sur la même expression. Rend '' quand il n'y a rien (aucun attribut parasite). */
export const instStyleAttr = (vars: Record<string, string>): string => {
  const ks = Object.keys(vars);
  return ks.length ? ` style="${ks.map((k) => `${escapeHtml(k)}:${escapeHtml(String(vars[k]))}`).join(';')}"` : '';   // fence:inst-style-ctor — le SEUL site autorisé à composer sa valeur ; son échappement (clé ET valeur) est tenu par les tests unitaires, pas par la barrière
};

const I = () => getIndicators();

// ── Cohesive type vocabulary for the host (type-only). The window.* bridges
// (Indicators / AssetSeries / SettingsPopup) are `any` (globals.d.ts),
// so the registry def / instance cfg / series-def values reached THROUGH them are honestly `any`;
// these types pin the SHAPES the host itself owns (the LOD sample, the render frame/geometry, the
// instance spec, the landed prebuild) so they're reused rather than re-described inline.

/** One LOD sample over the rendered range (lodSamples). `i` = bucket centre (fractional at K>1) or the
 *  bar index at K=1; `repIdx` = the real bar to read series values from; `lo`/`hi` = the bucket's index
 *  bounds (lo===hi===repIdx at K=1); `bw` = data-space body width; `x` = the shared data-space x. */
type Sample = { i: number, repIdx: number, lo: number, hi: number, bw: number, x: number };

/** A reader that maps a bar index → a series value (mip-backed at K>1, rebased-direct at K=1). */
type SeriesReader = (i: number) => number;
/** A price→pixel (or value→pixel) projector (frame.py / frame.emitE / a pane's yOf). */
type YProject = (v: number) => number;

/** The viewport stamp fields the render frame carries. `cw` = chart pixel width (W). */
interface FrameGeom {
  viewStart: number;  // first visible bar
  viewEnd: number;    // last visible bar
  cw?: number;        // chart pixel width (W)
}

/** The byte-sensitive geometry/closures the render frame carries (buildChartFrame's return + `geom`).
 *  Only the fields the host reads are listed; window.* deps stay `any`. */
interface RenderFrame {
  emitXOf: SeriesReader;  // bar (fractional ok) → bounded emitted x
  emitSlot: number;       // BAR_WIDTH_DATA · emitScale
  emitBw: number;         // data-space body width · emitScale
  emitScale: number;      // sx · EMIT_PX_FACTOR in split (1 otherwise) — keys the prebuild
  emitZoomScale: number;  // .chart-zoom X scale (1/EMIT in split, 1 otherwise)
  emitE: YProject;        // localE overlay emitter (= py outside split)
  py: YProject;           // price→pixel (clamped ±2·chartH)
  /** widen-consumers: the display-band py (compare widen) — price-anchored chrome builds
   *  through it; absent/undefined outside a widen (then ≡ py). */
  displayPy?: YProject;
  displayBand?: { priceMin: number; priceMax: number } | null;
  renderStart: number;    // first rendered (overscan/full-level) bar
  renderEnd: number;      // last rendered bar
  lodK: number;           // LOD bucket step (1 = raw)
  lodBuckets: ReadonlyArray<{ lo: number, hi: number, l: number, h: number }> | null;  // the LOD cache (READ-ONLY)
  chartH: number;         // plot height
  chartW: number;         // plot width
  padT: number;           // top gutter
  padX: number;           // left gutter
  padR: number;           // right gutter
  priceMin: number;       // band low (forward-space)
  priceMax: number;       // band high (forward-space)
  scaleMode: 'log' | 'linear' | 'percent';  // this chart's Y scale mode
  snapUnit: number;       // emitted-units-per-device-pixel X snap (0 outside split)
  snapYUnit: number;      // device Y snap, 1/dpr CSS px (0 outside split)
  tyBuild: number;        // px→localE Y translate (0 outside split)
  invSyZoom: number;      // px→localE Y scale (1 outside split)
  snapLine: ((v: number, strokeCss: number) => number) | null;  // pixel-space stroke centerer (null outside split)
  geom: FrameGeom;        // the viewport stamp fields
}

/** The displayed chart series the host consumes (the AssetSeries-resolved store — only the read fields are
 *  pinned; `bars` is the SoA BarStore with private __live/__committed columns → `any`). `st` (bar step secs)
 *  + `timeAt` are read by the MTF host (indicators-mtf). */
type ChartSeries = { tf: string, asset: any, length: number, bars: any, st: number, timeAt: (i: number) => number,
  vol?: ArrayLike<number> | null };

/** A visible indicator instance spec the engine mirrors (also the hidden 3D depth spec). */
type InstanceSpec = { key: string, type: string, cfg: any };
/** A landed off-thread prebuild: the frame key it was built for + one `d` string per overlay-line slot. */
type Prebuilt = { key: string, byColor: string[] };
/** A right-axis price label (MA period / pivot level) — `arr` is re-read at the current viewEnd so the label
 *  follows the line edge at the fast path; `fill` (MA only) is the per-instance colour. */
type MaLabel = { arr: ArrayLike<number>, txt: string, cls: string, kind: string, fill?: string | null };
/** A VPVR price-anchored tag (VAH/POC/VAL) — `price` is the frozen value re-projected onto py at the fast path. */
type VpTag = { price: number, txt: string, x: number, anchor: string };

// LOD sample list over the rendered range: bucket centres at K>1 (repIdx = the real bar
// to read series values from), raw bars at K=1 — the LOD sample shape lodSamples() builds below.
// OPT-1a: the per-sample data-space x (xb(i)) is series-independent — derived once here and
// shared by every series of the render (lines feed it to the L5 relative encoder, the
// histograms offset it by bw/2).
function lodSamples(frame: RenderFrame): Sample[] {
  // émission bornée (anti-code-barre) : x/largeurs via les helpers du frame — rebasés-échellés
  // en mode split (identité sinon). JAMAIS Geometry.dataX brut ici : à 1M+ barres le data-space
  // monte à ~11M d'unités et le raster Chrome s'effondre.
  const xb = frame.emitXOf;
  const slotE = frame.emitSlot;
  const out: Sample[] = [];
  if (frame.lodBuckets && frame.lodBuckets.length) {
    for (const bk of frame.lodBuckets) {
      const c = (bk.lo + bk.hi) / 2;
      out.push({ i: c, repIdx: Math.round(c), lo: bk.lo, hi: bk.hi, bw: (bk.hi - bk.lo + 1) * slotE * 0.8, x: xb(c) }); // 0.8 = the engine's LOD_BODY_FRAC (bucket bars align edge-to-edge with bucketed candles)
    }
  } else {
    for (let i = frame.renderStart; i <= frame.renderEnd; i++) out.push({ i, repIdx: i, lo: i, hi: i, bw: frame.emitBw, x: xb(i) });
  }
  return out;
}

// merged histogram path (data-space rects as M…h…v…h…z runs — the engine's collapse idiom)
function histPath(samples: Sample[], pick: (s: Sample) => ({ y: number, h: number, isUp: boolean } | null), snapUnit = 0, snapYUnit = 0): { up: string, dn: string } {
  // snapUnit > 0 (mode split) : bords des barres sur la grille device — même raison que les
  // rects collapse du moteur (l'AA Chrome fractionnaire éteint des colonnes denses).
  // snapYUnit (netteté §11, 1/dpr px CSS) : bords haut/bas pareil — deux bords snappés puis
  // hauteur dérivée (≥ 1 px device), jamais y et h indépendants. y est déjà clampé par le pick.
  const SN = snapUnit;
  const snapL = SN ? (v: number) => Math.round(v / SN) * SN : (v: number) => v;
  const snapW = SN ? (v: number) => Math.max(SN, Math.round(v / SN) * SN) : (v: number) => v;
  const SNY = snapYUnit;
  const snapY = SNY ? (v: number) => Math.round(v / SNY) * SNY : (v: number) => v;
  let up = '', dn = '';
  for (const s of samples) {
    const v = pick(s);
    if (v == null) continue;
    const { y, h, isUp } = v;
    if (!(h > 0)) continue;
    const l = snapL(s.x - s.bw / 2), w = snapW(s.bw);
    const yS = snapY(y), hS = SNY ? Math.max(SNY, snapY(y + h) - yS) : h;
    const d = `M${l.toFixed(1)} ${yS.toFixed(1)}h${w.toFixed(1)}v${hS.toFixed(1)}h${(-w).toFixed(1)}z`;
    if (isUp) up += d; else dn += d;
  }
  return { up, dn };
}

// polyline path over samples — L5 RELATIVE encoding (error-diffused: every decoded point
// within ±0.05px of truth, no cumulative drift; −53% bytes measured) with NaN warm-up gaps
// as subpaths. x = the shared per-render sample positions (OPT-1a); `valAt(repIdx)` is the
// (possibly mip-backed) reader. Exported for the unit test pinning prebuild(buildOverlayPaths) ≡ render(linePath).
export function linePath(samples: Sample[], valAt: SeriesReader, py: YProject): string {
  return encodeMultiRel(samples.length, (j) => samples[j].x, (j) => {
    const v = valAt(samples[j].repIdx);
    return Number.isFinite(v) ? py(v) : NaN;
  });
}

// #14b sorte G : la couleur inline d'une SÉRIE tracée par-barre (histogramme = fill par rect,
// ligne = stroke par segment) utilise le MÊME formatteur RGBA épinglé que les bougies —
// `rgbaCssFill`/`rgbaCssStroke` (chart-render/rgba-css.ts, source UNIQUE, zéro dérive).

// ZigZag (capacité I) — polyline RELIANT les pivots À TRAVERS les NaN. Le tableau ne porte une valeur
// QU'aux pivots (NaN ailleurs) : linePath couperait à chaque NaN (sous-chemins) et ne relierait RIEN.
// On relie les pivots VISIBLES [rs, re] en UNE polyline, plus les segments ENTRANT/SORTANT vers le pivot
// voisin hors-fenêtre — mais CLIPPÉS au bord : on interpole la VALEUR à l'index rs/re puis py(), si bien
// que l'X ÉMIS reste à emitXOf(rs)/emitXOf(re) ∈ [0, largeur de rendu]. ⚠️ Émettre l'X BRUT d'un pivot
// lointain (des milliers de barres hors-vue à K=1) gonflerait la bbox de la couche .chart-pan composite
// et FLOUTERAIT tout le calque (« code-barre ») — c'est le pendant X du clamp Y (chart-frame.js, ±2·chartH),
// jusqu'ici absent ; le clip de borne le fournit. Y borné par le clamp de frame.py. PAS de mip (pivots
// épars → un bucket LOD les manquerait). NB perf : recherche du voisin non bornée (break au 1er fini ;
// à K≥2 full-level rs=0 → la boucle gauche est un no-op) → O(barres) au dézoom — ACCEPTÉ (overlay
// off-default, sortie éparse) ; un sidecar d'indices de pivots le bornerait si jamais nécessaire. Le
// DERNIER segment « repaint » au fil des ticks (pivot provisoire recalculé par la lib) = canon ZigZag.
// Exporté pour le test unitaire (connect-gaps + clip de borne = le cœur de la capacité I).
export function zigzagPath(arr: ArrayLike<number>, rs: number, re: number, xb: SeriesReader, py: YProject): string {
  const n = arr.length;
  const vi: number[] = []; const vv: number[] = []; // pivots VISIBLES (index, valeur)
  for (let i = rs; i <= re; i++) { const v = arr[i]; if (Number.isFinite(v)) { vi.push(i); vv.push(v); } }
  // voisins JUSTE hors fenêtre (segments entrant/sortant) — trouvés mais JAMAIS émis à leur X brut
  let loI = -1, loV = 0; for (let i = rs - 1; i >= 0; i--) { if (Number.isFinite(arr[i])) { loI = i; loV = arr[i]; break; } }
  let hiI = -1, hiV = 0; for (let i = re + 1; i < n; i++) { if (Number.isFinite(arr[i])) { hiI = i; hiV = arr[i]; break; } }
  const px: number[] = []; const pv: number[] = []; // (x émis, VALEUR) ; bornes clippées à rs/re par interpolation de la valeur
  // entrant : loI → 1er point à droite (1er pivot visible, sinon hiI), clippé à rs
  const fI = vi.length ? vi[0] : hiI, fV = vi.length ? vv[0] : hiV;
  if (loI >= 0 && fI > rs) { const t = (rs - loI) / (fI - loI); px.push(xb(rs)); pv.push(loV + t * (fV - loV)); }
  for (let k = 0; k < vi.length; k++) { px.push(xb(vi[k])); pv.push(vv[k]); }
  // sortant : dernier point à gauche (dernier pivot visible, sinon loI) → hiI, clippé à re
  const lI = vi.length ? vi[vi.length - 1] : loI, lV = vi.length ? vv[vv.length - 1] : loV;
  if (hiI >= 0 && lI >= 0 && lI < re) { const t = (re - lI) / (hiI - lI); px.push(xb(re)); pv.push(lV + t * (hiV - lV)); }
  const fx: number[] = [];
  const fy: number[] = []; // py() + garde LOG (prix ≤ 0 → NaN), polyline continue
  for (let k = 0; k < px.length; k++) { const y = py(pv[k]); if (Number.isFinite(y)) { fx.push(px[k]); fy.push(y); } }
  if (fx.length < 2) return '';
  return encodeMultiRel(fx.length, (j) => fx[j], (j) => fy[j]);
}

// VPVR (capacité J) — Volume Profile « Visible Range » : histogramme HORIZONTAL du volume par PALIER de
// PRIX sur la fenêtre VISIBLE. Calculé au RENDU (viewport-dépendant : ne peut pas être précalculé) ; le
// host émet la GÉOMÉTRIE dans .vp-space (X ancré au bord DROIT, Y en localE suivant le transform de .price-space →
// L3 H2 : SUIT l'autoscale au pan) ; DONNÉES re-binnées au full render (viewport), seule la POSITION suit. `prices` = le prix par
// barre (close, via l'IND) ; `vol` = le poids. `buckets` paliers sur [priceMin, priceMax] (la bande de prix
// VISIBLE). POC = palier au plus gros volume ; zone de valeur (VA) = paliers cumulant `vaPct` du volume
// AUTOUR du POC (extension vers le voisin le + volumineux). Barres ancrées à x0 (bord droit), largeur
// ∝ vol/maxVol·maxW. Retour : 3 chaînes de rects fusionnés (bar/va/poc) + pocY (centre du POC) pour la ligne.
// Binning en ESPACE PIXEL via py (py applique la transformée log/linéaire) : on bucket py(close) entre les
// bords PIXEL du plot [yTop, yBottom] — sinon (binning en prix vs priceMin/priceMax qui sont en espace-fwd
// LOG) tous les prix tomberaient dans un seul palier en mode log. Paliers uniformes À L'ÉCRAN (lignes
// régulièrement espacées) ; gère log & linéaire identiquement. Exporté pour le test unitaire.
/** Options du profil (tous optionnels) : modes dist/volume/side + bandes O/H/L/C (séries store brutes)
 *  + l'émetteur Y localE eyOf/hk (L3 H2). close = le f64 brut pour la direction close≥open. */
type ProfileOpts = { dist?: string, volume?: string, side?: string, high?: ArrayLike<number>, low?: ArrayLike<number>,
  open?: ArrayLike<number>, close?: ArrayLike<number>, eyOf?: YProject, hk?: number };
/** @param prices  per-bar close (the IND f32 series) @param vol  per-bar weight
 *  @param vs @param ve  visible bar range @param buckets  price rows
 *  @param py @param yTop @param yBottom  plot pixel bounds
 *  @param x0  anchor edge @param maxW  max bar width @param vaPct  value-area fraction
 *  @param opts */
export function profileRects(prices: ArrayLike<number>, vol: ArrayLike<number>, vs: number, ve: number, buckets: number, py: YProject, yTop: number, yBottom: number, x0: number, maxW: number, vaPct: number, opts?: ProfileOpts): { bar: string, va: string, poc: string, up: string, dn: string, pocY: number | null, vahY: number | null, valY: number | null } {
  const empty: { bar: string, va: string, poc: string, up: string, dn: string, pocY: number | null, vahY: number | null, valY: number | null }
    = { bar: '', va: '', poc: '', up: '', dn: '', pocY: null, vahY: null, valY: null };
  const span = yBottom - yTop;
  if (!vol || !(span > 0) || !(buckets > 0) || !(maxW > 0)) return empty;
  // Binning + POC + zone de valeur = le noyau partagé binProfile (mapping PIXEL : coord = py(price), domaine [yTop,span]).
  // opts (optionnel, Phase 1) : dist:'spread' (volume étalé sur [haut,bas] de la barre, défaut TV) + volume:'updown'
  // (split vert/rouge via close≥open). SANS opts → mode close + total, BYTE-IDENTIQUE au legacy (mêmes floats, floor,
  // ordre) — c'est ce que la suite goldens et le test profileRects vérifient ; le branchement visuel passe opts plus tard.
  const o = opts || {};
  const split = o.volume === 'updown' && !!o.open;
  const cl = (i: number) => py(prices[i]);
  // bande [haut,bas] en pixels (ordre libre, binProfile trie). Le `if` (≡ l'ancien `spread`) NARROW o.high/o.low
  // pour les closures, lesquelles ne sont créées QUE dans cette branche → derefs sûrs sans cast.
  let c0 = cl, c1 = cl;
  if (o.dist === 'spread' && o.high && o.low) { const hi = o.high, lo = o.low; c0 = (i: number) => py(hi[i]); c1 = (i: number) => py(lo[i]); }
  // direction = close≥open (convention TV). On lit le close BRUT f64 (o.close = series.bars.c) et non `prices` (le close
  // f32 du moteur) : sinon une barre quasi-doji peut basculer de couleur au bit f32 (≠ TV, ≠ l'histogramme volume f64).
  const dcl = o.close || prices;
  const openCol = o.open;   // capturé pour la closure de direction ; `split && openCol` ≡ `split` (split ⟹ o.open truthy) et NARROW openCol present
  const dirOf = (split && openCol) ? (i: number) => (dcl[i] >= openCol[i] ? 1 : -1) : undefined;
  const r = binProfile(vs, ve, buckets, vaPct, c0, c1, yTop, span, (i: number) => vol[i], dirOf);
  const bv = r.vol, poc = r.poc, maxV = r.maxV, inVa = r.inVa, vaLo = r.vaLo, vaHi = r.vaHi;
  if (!(maxV > 0)) return empty;
  // bord d'ancrage : à DROITE (défaut) les barres partent de x0 vers la GAUCHE (x0−w) ; à GAUCHE elles partent de x0
  // vers la DROITE (x0). `rect(lx,wd)` = un palier dont le bord gauche est lx, largeur wd. side='right' ⇒ byte-identique.
  const left = o.side === 'left';
  // L3 (H2) — émission Y des rangées : eyOf = PIXEL→localE. Le groupe .vp-space porte le MÊME transform Y que
  // .price-space (translate ty, scale syZoom) ⟹ l'histogramme SUIT l'axe pendant le pan (X inchangé = ancré au
  // bord d'écran). hk = facteur d'échelle hauteur (= invSyZoom). DÉFAUT identité (eyOf=y, hk=1) ⟹ byte-identique
  // au legacy/goldens : eT=yT, eH=h·1=h EXACT (hk séparé ⟹ pas de dérive ULP de (yT+h)−yT). pocY/vahY/valY restent
  // en PIXEL (l'appelant en dérive les PRIX des labels via yToPrice, et applique eyOf lui-même aux lignes VAH/VAL/POC).
  const eyOf = o.eyOf || ((y: number) => y);
  const hk = o.hk != null ? o.hk : 1;
  const rect = (lx: number, wd: number, yT: number, h: number) => `M${lx.toFixed(1)} ${yT.toFixed(1)}h${wd.toFixed(1)}v${h.toFixed(1)}h${(-wd).toFixed(1)}z`;
  let bar = '', va = '', pocBar = '', upS = '', dnS = '';
  for (let b = 0; b < buckets; b++) {
    if (!(bv[b] > 0)) continue;
    const yT = yTop + (b / buckets) * span, h = span / buckets; // rangées pixel uniformes, jointives
    const eT = eyOf(yT), eH = h * hk;                           // localE (identité ⟹ eT=yT, eH=h)
    const w = (bv[b] / maxV) * maxW;
    if (!(w > 0)) continue;
    if (split && r.up) {   // split ⟹ dirOf passé à binProfile ⟹ r.up alloué (lockstep kernel) ; `&& r.up` NARROW sans changer le comportement
      // largeur totale w (∝ volume) scindée : up collé au bord d'ancrage x0, dn adjacent vers l'intérieur → total = w.
      const upW = (r.up[b] / bv[b]) * w, dnW = w - upW;
      if (upW > 0) upS += rect(left ? x0 : x0 - upW, upW, eT, eH);
      if (dnW > 0) dnS += rect(left ? x0 + upW : x0 - w, dnW, eT, eH);
      continue;
    }
    const d = rect(left ? x0 : x0 - w, w, eT, eH);
    if (b === poc) pocBar += d; else if (inVa[b]) va += d; else bar += d;
  }
  // VAH/VAL = les BORDS prix de la zone de valeur : haut de la rangée la + haute (vaLo) = VAH (prix max),
  // bas de la rangée la + basse (vaHi) = VAL (prix min). Rangée 0 = haut du plot (prix max) → row index ↑ = prix ↓.
  return {
    bar, va, poc: pocBar, up: upS, dn: dnS,
    pocY: poc >= 0 ? yTop + ((poc + 0.5) / buckets) * span : null,
    vahY: poc >= 0 ? yTop + (vaLo / buckets) * span : null,
    valY: poc >= 0 ? yTop + ((vaHi + 1) / buckets) * span : null,
  };
}

// R4c — aire d'une bande overlay (def.band) : un polygone fermé par RUN de samples où
// les DEUX bornes sont finies — aller sur upper, retour sur lower, z. Un trou NaN ferme
// le polygone et en rouvre un (les bandes du registre partagent leur warm-up upper/lower
// par construction : mid ± largeur). Coordonnées absolues toFixed(1) (idiome histPath) :
// le contour du fill est RECOUVERT par les strokes des 2 lignes (L5 ±0.05px) — pas de
// couture visible, le relatif n'apporterait rien ici. Lecteurs mip-backed = les MÊMES
// valeurs que les lignes à K>1 (jamais de divergence fill/stroke au LOD).
export function bandPath(samples: Sample[], upAt: SeriesReader, loAt: SeriesReader, py: YProject): string {
  let d = '';
  let xs: number[] | null = null;
  let yU: number[] | null = null;
  let yL: number[] | null = null;
  const flush = () => {
    if (xs && yU && yL && xs.length >= 2) {   // xs/yU/yL posés ENSEMBLE (tous null ou tous tableaux) → `&& yU && yL` NARROW les 3, redondants mais toujours vrais
      let s = `M${xs[0].toFixed(1)} ${yU[0].toFixed(1)}`;
      for (let j = 1; j < xs.length; j++) s += `L${xs[j].toFixed(1)} ${yU[j].toFixed(1)}`;
      for (let j = xs.length - 1; j >= 0; j--) s += `L${xs[j].toFixed(1)} ${yL[j].toFixed(1)}`;
      d += s + 'z';
    }
    xs = null;
  };
  for (const s of samples) {
    const yu = py(upAt(s.repIdx)), yl = py(loAt(s.repIdx)); // tester py() (pas la valeur brute) : une bande
    if (Number.isFinite(yu) && Number.isFinite(yl)) {       // < 0 en échelle LOG est finie mais py→NaN (≡ règle linePath)
      if (!xs || !yU || !yL) { xs = []; yU = []; yL = []; }   // les 3 en lockstep ⟹ `!xs||!yU||!yL` ≡ `!xs` ; corréler les 3 NARROW yU/yL avec xs après le bloc
      xs.push(s.x); yU.push(yu); yL.push(yl);
    } else flush();
  }
  flush();
  return d;
}

/** S11 (§10) : la couleur d'une barre depuis les DEUX colonnes f32 du moteur. Les colonnes sont
 * REBASÉES sur l'origine de fenêtre (`arr[0]` = la valeur à la barre `origin`) comme toute colonne
 * de série ; les sites de rendu, eux, parlent en indices de barre ABSOLUS.
 *
 * Le `− origin` est donc le point exact où la couleur peut se décaler SANS RIEN CASSER : sans lui,
 * chaque barre reçoit la couleur d'une barre `origin` plus loin — un rendu plausible, jamais une
 * erreur, jamais un crash. C'est pour cette raison qu'il est une fonction NOMMÉE, testable et
 * mutable, et pas une expression noyée dans une closure.
 *
 * Aucun mip : une couleur MOYENNÉE n'a pas de sens (à LOD > 1 le pull est fullSpan, origin 0). */
export function windowColorReader(rgb: ArrayLike<number>, alpha: ArrayLike<number>, origin: number): (i: number) => number {
  return (i: number) => colorJoin(rgb[i - origin], alpha[i - origin]);
}

/** S10.3 (§10) : des fragments groupés par couleur → des `<path>` PLEINS, un par couleur
 * DISTINCTE. alpha 0 (`na`) = pas d'override → la classe de base SEULE, donc un balisage
 * IDENTIQUE au chemin non coloré ; sinon `flux-barcolor` + fill inline.
 *
 * Partagé par les DEUX sites d'aire (marqueurs, bande) parce qu'ils émettent la même forme —
 * une 4ᵉ et une 5ᵉ copie de l'idiome auraient dérivé. Les 3 sites lignes/histogramme ne sont
 * PAS refactorés : leurs formes diffèrent (fill vs stroke, `instStyle`, attributs après `d`),
 * ils sont épinglés par des goldens, et les unifier ne rendrait rien à l'utilisateur. */
export function colorFillPaths(byColor: Map<number, string>, cls: string, keyAttr: string): string {
  let out = '';
  for (const [c, d] of byColor) out += (c & 255) === 0
    ? `<path class="${cls}" ${keyAttr} d="${d}"/>`
    : `<path class="${cls} flux-barcolor" ${keyAttr} style="${rgbaCssFill(c)}" d="${d}"/>`;
  return out;
}

/** S10.3 (§10) : bande COLORÉE PAR-BARRE (`fill lo..hi { color: }`) — même polygone que
 * `bandPath`, coupé aux CHANGEMENTS DE COULEUR, groupé par couleur u32.
 *
 * Deux règles portantes :
 * • **convention de segment identique aux LIGNES colorées** — le segment `[i−1 → i]` prend la
 *   couleur de la barre `i` (l'arrivée). Une seconde convention pour la même notion serait un
 *   piège : deux objets du même script se coloreraient d'un cran l'un par rapport à l'autre.
 * • **bord PARTAGÉ** — un run va de son premier échantillon jusqu'au PREMIER échantillon du run
 *   suivant, que les deux polygones ont donc en commun. Des runs disjoints laisseraient un
 *   liseré du fond entre deux couleurs : visible, et faux.
 *
 * Un trou `na` ferme le polygone et en rouvre un ; un run à un seul point ne rend rien — les
 * deux règles de `bandPath`, inchangées. alpha 0 (na) → bucket 0 = la classe de base. */
export function bandPathsByColor(samples: Sample[], upAt: SeriesReader, loAt: SeriesReader, py: YProject, colorAt: (i: number) => number): Map<number, string> {
  const byColor = new Map<number, string>();
  const xs: number[] = [], yU: number[] = [], yL: number[] = [];
  let runColor = -1;   // −1 = indécise : un run d'UN point n'a pas encore de segment, donc pas de couleur
  const flush = (): void => {
    if (xs.length < 2 || runColor < 0) return;
    let s = `M${xs[0].toFixed(1)} ${yU[0].toFixed(1)}`;
    for (let j = 1; j < xs.length; j++) s += `L${xs[j].toFixed(1)} ${yU[j].toFixed(1)}`;
    for (let j = xs.length - 1; j >= 0; j--) s += `L${xs[j].toFixed(1)} ${yL[j].toFixed(1)}`;
    byColor.set(runColor, (byColor.get(runColor) || '') + s + 'z');
  };
  /** vide le run ; `keepLast` re-sème le run suivant sur son DERNIER point = le bord partagé.
   *  (Run VIDE ⇒ les lectures rendent `undefined`, et `keepLast` est alors faux par construction :
   *  il n'est vrai qu'au site de coupe, gardé par `xs.length`.) */
  const reset = (keepLast: boolean): void => {
    const x = xs[xs.length - 1], u = yU[yU.length - 1], l = yL[yL.length - 1];
    xs.length = 0; yU.length = 0; yL.length = 0;
    if (keepLast) { xs.push(x); yU.push(u); yL.push(l); }
  };
  for (const s of samples) {
    const yu = py(upAt(s.repIdx)), yl = py(loAt(s.repIdx)); // tester py() (pas la valeur brute) : ≡ bandPath/linePath
    if (!Number.isFinite(yu) || !Number.isFinite(yl)) { flush(); reset(false); runColor = -1; continue; }
    const c = colorAt(s.repIdx) >>> 0;
    if (xs.length && runColor >= 0 && c !== runColor) { flush(); reset(true); }   // coupe : le run suivant repart du bord partagé
    if (xs.length) runColor = c;   // 2ᵉ point du run : c'est LUI qui décide la couleur (segment [i−1→i])
    xs.push(s.x); yU.push(yu); yL.push(yl);
  }
  flush();
  return byColor;
}

// E6b — NUAGE BICOLORE (kumo ichimoku) : aire entre 2 lignes, segment par segment, colorée
// selon le signe de (upper − lower) — vert quand A≥B (haussier), rouge sinon. Au CROISEMENT
// (twist) on coupe au point d'INTERSECTION DES 2 SEGMENTS DESSINÉS (pixels) : ts =
// (ya0−yb0)/((ya0−yb0)−(ya1−yb1)), si bien que le fill rejoint EXACTEMENT les lignes senkou
// tracées (et non un point en prix qui dériverait d'un sous-pixel en log). Dénominateur ≠ 0
// dans cette branche (les écarts pixel sont de signes opposés ⇔ le test de signe prix). Un
// trou NaN saute le segment. Retour { up, dn } = 2 chaînes de polygones (chacune un <path>).
// Exporté pour le test unitaire (géométrie de twist = le path-builder le plus délicat du host).
export function cloudPaths(samples: Sample[], upAt: SeriesReader, loAt: SeriesReader, py: YProject): { up: string, dn: string } {
  let up = '', dn = '';
  for (let k = 0; k + 1 < samples.length; k++) {
    const sA = samples[k], sB = samples[k + 1];
    const a0 = upAt(sA.repIdx), b0 = loAt(sA.repIdx);
    const a1 = upAt(sB.repIdx), b1 = loAt(sB.repIdx);
    const x0 = sA.x, x1 = sB.x;
    const ya0 = py(a0), yb0 = py(b0), ya1 = py(a1), yb1 = py(b1);
    // tester py() : une valeur senkou finie mais ≤ 0 (échelle LOG) → py NaN ; ne pas l'émettre dans le path d
    if (!(Number.isFinite(ya0) && Number.isFinite(yb0) && Number.isFinite(ya1) && Number.isFinite(yb1))) continue;
    const d0 = a0 - b0, d1 = a1 - b1;
    if ((d0 >= 0) === (d1 >= 0)) {
      // pas de croisement : un trapèze, couleur du signe du segment
      const poly = `M${x0.toFixed(1)} ${ya0.toFixed(1)}L${x1.toFixed(1)} ${ya1.toFixed(1)}L${x1.toFixed(1)} ${yb1.toFixed(1)}L${x0.toFixed(1)} ${yb0.toFixed(1)}z`;
      if (d0 >= 0) up += poly; else dn += poly;
    } else {
      // croisement (twist) : intersection des 2 segments dessinés → 2 triangles colorés
      const g0 = ya0 - yb0, g1 = ya1 - yb1;          // écarts pixel (signes opposés ici)
      const ts = g0 / (g0 - g1);
      const xc = x0 + ts * (x1 - x0), yc = ya0 + ts * (ya1 - ya0); // = yb0+ts·(yb1−yb0) au croisement
      const triL = `M${x0.toFixed(1)} ${ya0.toFixed(1)}L${xc.toFixed(1)} ${yc.toFixed(1)}L${x0.toFixed(1)} ${yb0.toFixed(1)}z`;
      const triR = `M${xc.toFixed(1)} ${yc.toFixed(1)}L${x1.toFixed(1)} ${ya1.toFixed(1)}L${x1.toFixed(1)} ${yb1.toFixed(1)}z`;
      if (d0 >= 0) { up += triL; dn += triR; } else { dn += triL; up += triR; }
    }
  }
  return { up, dn };
}

// E7 — STEP (paliers de pivots) : une série en ESCALIER (constante par bloc) rendue en
// SEGMENTS HORIZONTAUX nets, un par palier, JOINTIFS au milieu des frontières (aucune
// contremarche tracée — le look canonique des niveaux de pivots). Chaque palier = un
// sous-chemin `M x0 y L x1 y` (y constant) ; un changement de valeur clôt le palier au
// MILIEU entre les 2 barres et en ouvre un autre → les paliers s'aboutent proprement.
// Un trou NaN (bloc 0 sans précédent) clôt le palier courant. Coords absolues toFixed(1).
// Exporté pour le test unitaire (la géométrie de l'escalier = la propriété UX porteuse).
// `bounds` (optionnel) = les frontières EXACTES de bloc [0,…,n] (def.bounds) : on casse le palier au vrai bord
// de bloc (changement de bloc du bar représentatif), même entre deux blocs de MÊME niveau — sinon (séries sans
// bornes : synthétiques/tests) on retombe sur le changement de VALEUR (rétro-compatible). Le changement de bloc
// SUBSUME le changement de valeur (un nouveau niveau implique toujours un nouveau bloc).
/** @param samples @param valAt @param py
 *  @param bounds  exact block boundaries [0,…,n] (def.bounds) */
export function stepPath(samples: Sample[], valAt: SeriesReader, py: YProject, bounds?: ArrayLike<number> | null): string {
  let d = '', runVal = NaN, startX = 0, prevX = 0, open = false, seen = false;
  let bp = 0, prevBlock = -1;   // pointeur AVANT dans bounds + bloc de l'échantillon précédent (pour la frontière)
  const emit = (endX: number) => {
    // endX > startX : jamais de sous-chemin de longueur nulle (un `M x y L x y` se peint en
    // POINT avec stroke-linecap:round — point pivot parasite au bord). Tout palier légitime
    // va d'un milieu/centre à un x strictement supérieur.
    if (open && Number.isFinite(runVal) && endX > startX) {
      const y = py(runVal).toFixed(1);
      d += `M${startX.toFixed(1)} ${y}L${endX.toFixed(1)} ${y}`;
    }
    open = false;
  };
  for (const s of samples) {
    const v = valAt(s.repIdx);
    let block = -1;
    if (bounds) { while (bp + 1 < bounds.length && bounds[bp + 1] <= s.repIdx) bp++; block = bp; }   // bloc du bar représentatif
    if (!Number.isFinite(v)) {
      emit(prevX);                              // fin du palier au dernier x fini
    } else if (!open) {
      // reprise après un trou (bloc 0 NaN) → démarre à la FRONTIÈRE (milieu avec la barre
      // précédente, fût-elle NaN) pour aligner le 1er palier comme les internes ; au tout
      // 1er échantillon de la série (aucun prédécesseur), reste au centre de barre.
      open = true; runVal = v; startX = seen ? (prevX + s.x) / 2 : s.x;
    } else if (bounds ? (block !== prevBlock) : (v !== runVal)) {
      const mid = (prevX + s.x) / 2;            // frontière de bloc = milieu entre les 2 barres
      emit(mid); open = true; runVal = v; startX = mid;
    }
    prevX = s.x; seen = true; prevBlock = block;
  }
  emit(prevX);
  return d;
}

// Médiane des écarts consécutifs d'un tableau de bornes [0,b1,…,n] = la largeur de bloc REPRÉSENTATIVE (seuil
// LOD step↔ligne). Sous l'ancre 'bars' tous les écarts valent period → médiane = period (= l'ancien seuil) ;
// sous une ancre calendaire les écarts varient (une semaine = 5-7 barres jour) → la médiane suit la VRAIE largeur.
export function medianBlockWidth(bounds: ArrayLike<number>): number {
  const g: number[] = [];
  for (let i = 1; i < bounds.length; i++) g.push(bounds[i] - bounds[i - 1]);
  if (!g.length) return 1;
  g.sort((a, b) => a - b);
  const m = g.length >> 1;
  return g.length % 2 ? g[m] : Math.round((g[m - 1] + g[m]) / 2);
}

// E7 — empilement sans chevauchement : LEVÉ en module pur (src/core/stack-labels.ts) au titre du
// lot ⑦-chores, pour que les data labels le réutilisent sans qu'un producteur importe un host, et
// pour que les outils de dessin l'aient gratuitement. Ré-exporté ici : c'était l'export historique
// que les tests de ce module consomment, et le déplacer sans le ré-exporter serait une rupture
// gratuite. Le corps, ses propriétés et ses raisons vivent désormais à un seul endroit.
import { stackLabels } from '../core/stack-labels.ts';
export { stackLabels };

// E2 — markers : UN seul <path> de petits motifs fusionnés aux (x, py(value)) des samples
// finis (jamais 1 nœud/barre — l'idiome merge du moteur). Coords absolues toFixed(1).
// `shape` (tous LIVRÉS) : 'dot' = cercle SAR (2 demi-arcs) ; 'triangle-down' = fractale haute
// (au-dessus du plus-haut, pointe vers la barre) ; 'triangle-up' = fractale basse (sous le
// plus-bas, pointe vers la barre). Une nouvelle forme s'ajoute par une branche `shape` ici.
// ⚠️ LOD K>1 : on lit le bar REPRÉSENTATIF du bucket (valAt(repIdx)) — sans effet pour
// un marker DENSE (SAR : chaque barre finie) ; un consommateur CLAIRSEMÉ (fractals)
// perdra les points tombant entre 2 représentants (même régime que les lignes NaN-trouées,
// invisible à l'échelle bucket — à garder en tête au câblage E3).
const MARKER_R = 1.7; // rayon du point SAR (px CSS, avant transform de pan)
const TRI_GAP = 3, TRI_W = 7, TRI_H = 6; // triangle fractal : écart au prix, largeur, hauteur
// xk = compensation X du groupe .chart-zoom (scale(emitZoomScale 1)) en mode splitZoomGroup :
// les marqueurs ont une LARGEUR CONSTANTE en px (≠ les lignes, polylignes sans extension
// horizontale dans le path). Sans ça, leurs deltas X s'écrasent à ×emitZoomScale (=0.1 → 1/10e
// de largeur : ronds en fuseaux, triangles en lamelles) sur le chart/éditeur (split). Hors split
// xk=1 → byte-identique. Y JAMAIS scalé (le groupe ne scale que X).
/** @param samples @param valAt @param py @param shape
 *  @param xk  .chart-zoom X compensation (split) */
export function markersPath(samples: Sample[], valAt: SeriesReader, py: YProject, shape: string, xk = 1): string {
  let d = '';
  const hw = (TRI_W / 2) * xk;   // xk entier (1 ou EMIT_PX_FACTOR) → hw propre, formatage inchangé à xk=1
  const rx = MARKER_R * xk, ry = MARKER_R; // rayon X compensé du scale groupe, rayon Y brut → cercle au rendu
  for (const s of samples) {
    const v = valAt(s.repIdx);
    if (!Number.isFinite(v)) continue;
    d += markerGlyph(s.x, py(v), shape, rx, ry, hw);
  }
  return d;
}

/** S10.3 (§10) : le fragment de path d'UN marqueur. Extrait pour que la variante COLORÉE
 * (`markersPathsByColor`) partage EXACTEMENT la géométrie — deux constructeurs de glyphes
 * dériveraient, et la dérive serait invisible : les deux « rendent un point ». Pure, sans état :
 * l'ordre de concaténation de `markersPath` est inchangé ⇒ byte-identique. */
function markerGlyph(x: number, y: number, shape: string, rx: number, ry: number, hw: number): string {
  if (shape === 'dot') {
    // cercle plein = 2 demi-arcs depuis le bord gauche ; coords relatives après le M absolu
    return `M${(x - rx).toFixed(1)} ${y.toFixed(1)}a${rx} ${ry} 0 1 0 ${(2 * rx).toFixed(1)} 0a${rx} ${ry} 0 1 0 ${(-2 * rx).toFixed(1)} 0`;
  }
  if (shape === 'triangle-down') {
    // fractale HAUTE : triangle AU-DESSUS du plus-haut, pointe en bas (vers la barre)
    const ty = y - TRI_GAP; // pointe juste au-dessus du prix (y plus petit = plus haut)
    return `M${x.toFixed(1)} ${ty.toFixed(1)}L${(x - hw).toFixed(1)} ${(ty - TRI_H).toFixed(1)}L${(x + hw).toFixed(1)} ${(ty - TRI_H).toFixed(1)}z`;
  }
  if (shape === 'triangle-up') {
    // fractale BASSE : triangle SOUS le plus-bas, pointe en haut (vers la barre)
    const ty = y + TRI_GAP;
    return `M${x.toFixed(1)} ${ty.toFixed(1)}L${(x - hw).toFixed(1)} ${(ty + TRI_H).toFixed(1)}L${(x + hw).toFixed(1)} ${(ty + TRI_H).toFixed(1)}z`;
  }
  return ''; // forme inconnue : rien (le contrat de markersPath — jamais un throw au rendu)
}

/** S10.3 (§10) : marqueurs COLORÉS PAR-BARRE (`mark { color: }`, `plot <signal> { color: }`) —
 * MÊMES glyphes, groupés par couleur u32 : 1 `<path>` par couleur DISTINCTE (l'idiome des
 * lignes/histogramme). Un marqueur est un glyphe INDÉPENDANT : le regroupement ne coupe aucune
 * géométrie continue, donc aucune couture — contrairement aux lignes et aux bandes.
 * alpha 0 (na) → bucket 0 = la classe de base, sans override.
 *
 * Le `if (g)` porte le MÊME contrat que le `if (d)` du site non coloré : une forme inconnue ne
 * dessine rien, donc n'ouvre pas de bucket. Sans lui, `colorFillPaths` émettrait un `<path d="">`
 * par couleur — et `byColor.size` mentirait sur ce qui a été dessiné. */
export function markersPathsByColor(samples: Sample[], valAt: SeriesReader, py: YProject, shape: string, xk: number, colorAt: (i: number) => number): Map<number, string> {
  const byColor = new Map<number, string>();
  const hw = (TRI_W / 2) * xk;
  const rx = MARKER_R * xk, ry = MARKER_R;
  for (const s of samples) {
    const v = valAt(s.repIdx);
    if (!Number.isFinite(v)) continue;
    const g = markerGlyph(s.x, py(v), shape, rx, ry, hw);
    if (!g) continue;
    const c = colorAt(s.repIdx) >>> 0;
    byColor.set(c, (byColor.get(c) || '') + g);
  }
  return byColor;
}

// OPT-1a + B.2b: mip-backed, WINDOW-REBASED series reader. `arr` is the engine.window() pull (length
// b−a+1, index 0 = bar `origin`). At K>1 the pull is the FULL series (origin 0) so the indicatorMips
// bucket math (needs the true n, (i/lodK)|0 absolute-bucket lookup) is unchanged + Object.is-identical
// to arr[repIdx]. At K=1 the pull is the visible window → the direct read REBASES by `origin`
// (arr[i−origin]). `origin` defaults to 0 (the K>1 / full-pull case = the legacy arr[i] behaviour).
/** @param arr  the engine window() pull (origin `origin`) @param lodK
 *  @param origin */
function mipReader(arr: ArrayLike<number>, lodK: number, origin = 0): SeriesReader {
  const mip = (Number.isInteger(lodK) && lodK > 1) ? indicatorMips.values(arr, lodK) : null;
  return mip ? (i: number) => mip[(i / lodK) | 0] : (i: number) => arr[i - origin];
}

// L2: the window the NEXT margin-exhaustion rebuild will render, panning in `dir` by the
// OBSERVED per-event step from the current fast-path state — pure math, unit-tested. Pans
// advance in steps, so the rebuild lands on the FIRST step whose margin drops under `thr`
// (shouldRerender strict <): k = floor((margin − thr)/step) + 1 steps from now. Exact for a
// steady drag (each subsequent fast-path pan re-kicks with the latest step/position, so the
// LAST kick before exhaustion converges); a step change → the key just misses → sync build.
// Returns null when the direction is already edge-clamped (edge-aware = no rebuild coming).
/** The fast-path pan state (the rendered + visible window bounds). */
type PanState = { viewStart: number, viewEnd: number, renderStart: number, renderEnd: number };
/** The stored geometry record kickPrebuild reads (PanState + the LOD/scale/emit fields). */
type PanGeom = PanState & { lodK: number, chartH: number, scaleMode: 'log' | 'linear' | 'percent', emitScale: number };
/** @param lg @param totalBars @param dir  pan direction (+1/−1)
 *  @param ov  overscan @param thr  rebuild threshold @param step  per-event bar step */
export function projectNextWindow(lg: PanState, totalBars: number, dir: number, ov: number, thr: number, step: number): { vs2: number, ve2: number, rs2: number, re2: number } | null {
  if (!Number.isInteger(step) || step < 1) return null;
  const nB = lg.viewEnd - lg.viewStart + 1;
  const margin = dir > 0 ? lg.renderEnd - lg.viewEnd : lg.viewStart - lg.renderStart;
  if (dir > 0 && lg.renderEnd >= totalBars - 1) return null; // right edge — no rebuild coming
  if (dir < 0 && lg.renderStart <= 0) return null;           // left edge
  const k = Math.max(1, Math.floor((margin - thr) / step) + 1);
  let vs2 = lg.viewStart + dir * k * step;
  vs2 = Math.max(0, Math.min(totalBars - nB, vs2));
  const ve2 = vs2 + nB - 1;
  return { vs2, ve2, rs2: Math.max(0, vs2 - ov), re2: Math.min(totalBars - 1, ve2 + ov) };
}

/**
 * Étape 5 (chart-3d/mode3d.ts sub-panes): the geometry of ONE visible+rendered lower oscillator pane the LAST
 * render() committed — the rect (`top`, `h`, RAW: the caller folds the 4px inset) + the value band [vMin, vMax]
 * the 2D path mapped its `yOf` through (fixed → paneRange; auto-minmax → the visible-window lo/hi; auto-absmax →
 * [−absMax, +absMax]). NOT recomputable outside the host without duplicating the per-window scan + the serial-
 * subtraction caveat — so the host hands it to mode3d, guaranteeing the WebGPU pane uses the SAME band/rect as
 * the SVG (byte-parity). `vMin`/`vMax` are null for a `ribbon` pane (categorical, no Y axis).
 */
export interface PaneRenderInfo { key: string; top: number; h: number; vMin: number | null; vMax: number | null; paneScale: string; axis?: PaneAxisSpec | null; }

/**
 * @param port  full re-render trigger (toggles change geometry)
 * @param model  the per-instance indicator list model (createInstanceModel; else getIndicators())
 */
export function createIndicatorsHost(port: { reRender: () => void, getLiveTail?: () => any }, model?: any) {
  // The PER-INSTANCE indicator list model (createInstanceModel — one per createChart, no cross-chart
  // sharing). Falls back to the shared default model (getIndicators()) for a minimal/legacy caller.
  const instModel = model || getIndicators();
  let lastBars: any = null;                  // precompute keyed on the RENDERED store identity
  // pass-H fix (P4.2): the flux COLOR channels (barColors / perBarColor) must read the RAW series
  // (D3 — color programs see instrument OHLC), NOT render()'s displayed series, which under a
  // non-candle type is the DERIVED o=h=l=c wrapper: close−open≡0 rules would mis-color, and the
  // derived store deliberately drops __liveGen so colorColsOf's freshness rev would freeze.
  // precompute() ALWAYS receives the raw displayed series (index.ts D3 threading) and always runs
  // before render() — stash it; candle path byte-identical (raw ≡ displayed there).
  let rawColorSeries: ChartSeries | null = null;
  let lastGen = -1;                          // + a live-mutation generation stamp (in-place tick keeps identity)
  // The engine setLive-vs-setSeries split key (B.2d): the COMMITTED history is unchanged iff the live store's committed
  // SOURCE identity (live.js __committedSrc — the column store the prefix was copied from) is unchanged, plus the cheap
  // (asset, tf, committedN) guards. A live forming tick / shape-grow keeps the source (only [committedN, n) moved →
  // setLive); an asset/tf switch, reload, tf-preview or history extension yields a NEW source → setSeries.
  let lastEngAsset: any = null;
  let lastEngTf: any = null;
  let lastEngCommittedN = -1;
  let lastCommittedSrc: any = null;
  let indGen = 0;                            // bumped per IND regeneration — the prebuild key's series-identity discriminator (review : un prebuild en vol d'un AUTRE asset ne doit jamais servir, même à bande/range coïncidents)
  // L2: the off-thread line prebuilder + its landed one-shot result {key, byColor}
  const prebuilder = createPathPrebuilder();
  let prebuilt: Prebuilt | null = null;
  const preStats = { kicked: 0, landed: 0, consumed: 0, lastKickKey: '', lastFrameKey: '' };

  // Phase 5 — the compute engine is the chart's SINGLE indicator-value source: render() AND the L2 prebuild
  // both PULL windowed values from it (the Worker + checkpoint/replay engine, byte-identical to
  // precomputeIndicators by the equivalence oracle). precomputeIndicators / IND are NOT used on the chart (the
  // games keep them on their own bespoke renderer). NO onLanded re-render: the synchronous window() read IS the
  // oracle (never blank/stale), so a landed worker pull only WARMS the cache for the next render of that window —
  // a reactive re-render would risk converting a fast-path pan into a full rebuild (chart-fastpath-pan). The
  // prebuild's staleness guard is `indGen` (the gen-fence), bumped on every data/asset/cfg/instance change.
  const engine = createIndicatorEngine();
  let lastKickSig = '';                      // kick-dedupe: only re-post a pull when (gen-via-indGen, window, count) changes
  // The 3D candle-Z "depth-only" spec: a HIDDEN engine instance for an indicator the user picked as the
  // Z source but that is NOT on the chart. It is fed to the engine ALONGSIDE the visible instances so
  // zSeries() can pull it, but it never renders a pane (visiblePaneInstances/overlayLineSpecs walk the
  // real `instances` list, not the engine specs). Set via setDepthZSource (chart-3d/mode3d.js). {key,type,cfg}.
  let depthSpec: InstanceSpec | null = null;

  // MTF lock (docs/DESIGN-mtf-indicator-lock.md) : the per-lockTf locked-series compute (once-cache) + the
  // non-repaint remap. A LOCKED instance is served by `mtf` (merged into ECOLS), NOT the main engine. The current
  // displayed TF (curDisplayTf) is the lock predicate's reference, set at the top of precompute()/render()/
  // kickPrebuild()/barColors() from the DISPLAYED series (preview-aware), so the legend badge + this split agree.
  const mtf = createMtfHost({ reRender: () => port.reRender(), getLiveTail: port.getLiveTail });
  let curDisplayTf: string | null = null;
  // The SINGLE lock predicate (also used by the legend badge in chart/index.js) : a mtfLockable instance whose
  // lockTf ≠ the displayed TF (higher held / lower sampled) is served by the MTF host, excluded from the main engine + prebuild.
  function isLocked(inst: any, def: any): boolean {
    const AS = getAssetSeries();
    return !!(AS && curDisplayTf && effectiveLockTf(inst.cfg, def, curDisplayTf, AS.stepSec));
  }

  // The visible instance specs the MAIN engine mirrors ({key,type,cfg}); the engine ignores passthrough/unknown.
  // LOCKED instances are EXCLUDED — served by the MTF host, so the main engine must neither cold-compute their
  // AUTO-TF column nor feed it to the prebuild. PLUS the hidden 3D depth spec when one is set (its synthetic key
  // won't collide with real instances). cfgKey includes lockTf, so a lock toggle bumps indGen (the gen-fence).
  function visibleEngineSpecs() {
    if (!I()) return [];   // P5b: no getIndicators() bridge → mirror nothing (graceful standalone-lib degrade)
    const { INDICATOR_REGISTRY } = I(); const instances = instModel.instances;
    const out = [];
    // INDICATOR_REGISTRY is guarded (a minimal bridge w/o it ⇒ no lock detection ⇒ original mirror-all behaviour);
    // effectiveLockTf returns null for an absent def, so a missing registry never crashes the engine mirror.
    for (const inst of instances) if (inst.visible && !isLocked(inst, INDICATOR_REGISTRY && INDICATOR_REGISTRY[inst.type])) out.push({ key: inst.key, type: inst.type, cfg: inst.cfg });
    if (depthSpec) out.push(depthSpec);   // the hidden 3D depth Z-source spec (Auto — never locked)
    return out;
  }

  // Mirror the visible instance set into the engine (idempotent). When the set/cfg ACTUALLY changed, bump indGen
  // + drop any landed prebuild — `indGen` is the prebuild's gen-fence (it rides preKey), so a cfg edit / add /
  // remove that bypasses precompute (chart/index.js edits → reRender, no data change) still invalidates a stale
  // prebuilt without an object-identity check. Called from precompute (after setSeries) AND at render top
  // (before the preHit consume, so the key reflects the edit).
  function syncEngineInstances() {
    if (engine.setInstances(visibleEngineSpecs())) { indGen++; prebuilt = null; }
  }

  // the VISIBLE pane-mode INSTANCES as pane descriptors {id, key, reg, cfg, paneHeight, paneGap}
  // — ONE pane per instance (two RSIs stack as two panes), in layout order. The descriptor's
  // `key` is the instance key (the render loop indexes panes by it; `id` is a kept legacy alias).
  function visiblePaneInstances() {
    if (!I()) return [];   // P5b: no getIndicators() bridge → no panes
    const { INDICATOR_REGISTRY } = I(); const instances = instModel.instances;
    const out = [];
    for (const inst of instances) {
      if (!inst.visible) continue;
      const reg = INDICATOR_REGISTRY[inst.type];
      if (reg.mode !== 'pane') continue;
      out.push({ id: inst.key, key: inst.key, reg, cfg: inst.cfg, paneHeight: reg.paneHeight, paneGap: reg.paneGap });
    }
    return out;
  }

  // the ORDERED overlay line SPECS {key,name} (layout order — the same order render()'s lineIdx walks).
  // Values are PULLED from the engine (kickPrebuild pulls the projected window; render pulls the current) —
  // no IND. The filter MUST match the render loop's (markers/xShift/step/zigzag/profile are sync-only,
  // never prebuilt) so lineIdx ↔ byColor stay aligned.
  function overlayLineSpecs() {
    if (!I()) return [];   // P5b: no getIndicators() bridge → no overlay line specs
    const { INDICATOR_REGISTRY } = I(); const instances = instModel.instances;
    const out = [];
    for (const inst of instances) {
      const def = INDICATOR_REGISTRY[inst.type];
      if (!inst.visible || !def || def.mode !== 'overlay' || def.passthrough || !def.series) continue;
      if (isLocked(inst, def)) continue;   // a LOCKED overlay line is sync-only (served from the MTF ECOLS merge, never prebuilt) → not a prebuild slot
      for (const sd of def.series) {
        if (sd.type === 'markers' || sd.type === 'step' || sd.type === 'zigzag' || sd.type === 'profile' || sd.xShift || sd.xShiftConst) continue;
        out.push({ key: inst.key, name: sd.name });
      }
    }
    return out;
  }

  // L3 — la clé d'exactitude, BAND-FREE : range + K + scale mode + line count + S (sxBuild de l'émission X
  // bornée — un resize LARGEUR change S → la clé rate proprement) + cH. La BANDE (pMin/pMax) et padT (pT)
  // SONT RETIRÉS : le `d` overlay est désormais émis en localE rebasé sur l'origine CANONIQUE de [rs,re]
  // (≠ bande visible) ⟹ il ne dépend QUE de rs/re/mode/cH (syBuild = chartH/spanRef[rs,re]) — ni de la bande
  // ni de padT, qui ne vivent que dans le transform de .price-space. C'EST LE GAIN L2 : un pan qui fait
  // DÉRIVER la bande ne casse plus la clé ⟹ hit-rate prebuild ~100 %. (cH gardé : syBuild ∝ chartH ⟹ un
  // resize HAUTEUR change le `d` localE ; le consume applique padT/bande via le transform, pas via le `d`.)
  const preKey = (rs: number, re: number, lodK: number, n: number, S: number, cH: number, mode: string): string => `${indGen}:${rs}:${re}:${lodK}:${mode}:${n}:${S}:${cH}`;

  // Étape 5: the per visible+rendered lower-pane geometry the LAST render() committed — published as a SIDE
  // EFFECT of render() (it never touches the SVG strings → goldens byte-identical) so mode3d.render(), which runs
  // right after the 2D render (paint3D), can build each sub-pane's data-space Viewport from the SAME band/rect.
  let lastPaneRenders: PaneRenderInfo[] = [];
  // T7.b b3a : la bande VOLUME (0→maxV, 22% bas du plot) publiée pour l'overlay flux
  // (miroir de lastPaneRenders — l'overlay projette un coord d'axe volume via yVol) ;
  // null si aucun indicateur volume ce frame ⇒ les coords volume skippent (patron T6R.a).
  let lastVolBand: { maxV: number; volBottom: number; volH: number } | null = null;

  // #14b : les cols HOST des canaux couleur (barColors / perBarColor) — identité stable par store
  // + rev bumpé à chaque mutation (identités de colonnes ∪ __liveGen, détectées au point de lecture)
  // ⇒ runFor mémoïse : 1 run de dag par RÉVISION de données au lieu d'1 par render. Voir color-cols.ts.
  const colorColsOf = createColorColsProvider();

  // #14b sous MTF-LOCK (user GO — le follow-up nommé des 3 sites couleur) : la couleur par-barre d'une instance
  // VERROUILLÉE se calcule sur le TF VERROUILLÉ (les mêmes données que sa géométrie — colorColsOf(lockedSeries),
  // rev-porté par identité de store, stable entre closes) puis se remappe barre-affichée → source via la carte
  // NON-REPAINT de indicators-mtf (bucket FERMÉ à l'open pour un lock supérieur ; barre fine FERMÉE au close
  // pour un lock inférieur ; −1 → transparent → couleur de base). null (série non résolue / canal absent / run
  // en échec) → l'ancien fallback couleur-de-base, jamais une couleur FAUSSE.
  const lockedColorCol = (inst: any, def: any, kind: 'bar' | 'series', displayedSeries: ChartSeries): Uint32Array | null => {
    try {
      const fn = kind === 'bar' ? def.barColors : def.perBarColor;
      if (typeof fn !== 'function' || typeof (mtf as any).colorSeriesFor !== 'function') return null;
      const lc = (mtf as any).colorSeriesFor(inst, displayedSeries);
      if (!lc) return null;
      const src: Uint32Array | null = fn(colorColsOf(lc.lockedSeries), inst.cfg);
      if (!src) return null;
      const n = displayedSeries.length | 0;
      const out = new Uint32Array(n);
      const idx = lc.idx;
      for (let i = 0; i < n && i < idx.length; i++) { const k = idx[i]; if (k >= 0 && k < src.length) out[i] = src[k] >>> 0; }
      return out;
    } catch (_e) { return null; }   // fallible by design — a colour failure must never break the render
  };

  return {
    /** The live per-instance indicator list — the arcade producer reads it for vol/macd/ema (the
     *  chart's PER-INSTANCE model, not the global default which #4b leaves empty on the chart). */
    liveInstances() { return instModel ? instModel.instances : []; },
    /** #14b : la colonne u32 RGBA par-barre qui RECOLORE LES BOUGIES (threadée à renderCandles).
     *  Fusion des instances flux `mode:'barcolor'` visibles (dernière couleur non-transparente
     *  gagne) ; null si aucune. Le def a déjà mappé dir/signal→u32 ; on n'agrège que des u32. */
    barColors(series: ChartSeries): Uint32Array | null {
      if (!I()) return null;
      curDisplayTf = series.tf;   // référence du prédicat lock — posée en tête comme precompute()/render()/kickPrebuild() (auto-suffisant, jamais un tf périmé)
      const { INDICATOR_REGISTRY } = I();
      const instances = instModel ? instModel.instances : [];
      const n = series.length;
      const cols = colorColsOf(rawColorSeries || series);   // rev-portées ⇒ les N instances/renders partagent le run mémoïsé (color-cols.ts) ; source RAW (pass-H)
      let out: Uint32Array | null = null;
      for (const inst of instances) {
        if (!inst.visible) continue;
        const def = INDICATOR_REGISTRY[inst.type];
        if (!def || def.mode !== 'barcolor' || typeof def.barColors !== 'function') continue;
        // #14b-lock : sous lock, barColors se calcule sur le TF VERROUILLÉ puis se remappe (non-repaint) —
        // le follow-up « colorer par le TF locké » est fait ; échec de résolution → bougies de base (jamais
        // une couleur FAUSSE calculée du TF principal).
        const col: Uint32Array | null = isLocked(inst, def)
          ? lockedColorCol(inst, def, 'bar', series)
          : def.barColors(cols, inst.cfg);
        if (!col) continue;
        if (!out) out = new Uint32Array(n);
        for (let i = 0; i < n && i < col.length; i++) { const c = col[i] >>> 0; if ((c & 255) !== 0) out[i] = c; }
      }
      return out;
    },
    /** Étape 5 (mode3d sub-panes): the geometry (rect + value band) of each visible+rendered lower pane from the
     *  LAST render() — read after the 2D render to build each pane's WebGPU Viewport at the SAME band as the SVG. */
    paneRenders(): PaneRenderInfo[] { return lastPaneRenders; },
    /** T7.b b3a : la bande VOLUME du dernier render (maxV fenêtre-visible + rect bottom/hauteur)
     *  — l'overlay flux y projette un coord d'axe volume ; null si aucune bande ce frame. */
    volumeBand(): { maxV: number; volBottom: number; volH: number } | null { return lastVolBand; },
    /** Étape 5: drop the recorded panes — called by the BLANK path (seriesLen=0 bypasses render(), so the in-render
     *  reset never fires) so a blank frame doesn't leave stale prior-frame panes for mode3d/get3DPaneInfo to read.
     *  NOT for the pan/live fast path: there the panes ride the transform (band stays consistent), so they're kept. */
    clearPaneRenders() { lastPaneRenders = []; lastVolBand = null; },
    /** The ORDERED lowerPaneParts for the frame (serial subtraction — chart/panes.js). */
    parts(H: number): number[] {
      if (!I()) return [];
      return panesFor(visiblePaneInstances(), H).parts;
    },

    /** L1: how many series ride a rebuild (candles + every enabled def's series + vol) —
     * feeds buildChartFrame's fullLevelSeries POINT budget (geometry.js, buckets×séries). */
    seriesCount() {
      if (!I()) return 1;
      const { INDICATOR_REGISTRY } = I(); const instances = instModel.instances;
      let n = 1;                                             // candles
      for (const inst of instances) {
        if (!inst.visible) continue;
        const def = INDICATOR_REGISTRY[inst.type];
        // budget POINTS du full-level : on compte le coût RÉEL en points. Une série 'step'
        // (pivots) n'émet que ~ceil(n/période) segments — pas 1 point/bucket comme une ligne —
        // donc tout un indicateur step ne pèse qu'UN forfait (comme band/cloud), pas series.length
        // (sinon le gate full-level se ferme prématurément au zoom de prod, pessimisation gratuite).
        const stepDef = def.series && def.series.every((s: any) => s.type === 'step');
        n += stepDef ? 1 : (def.series ? def.series.length : 1); // passthrough compté par ses séries aussi
        if (def.band) n += 1;                                // R4c : l'aire ré-émet ~2·samples points — budget honnête
        if (def.cloud) n += 1;                               // E6b : le nuage bicolore ré-émet ~2·samples points aussi
      }
      return n;
    },

    /** Feed the compute engine when the rendered store's identity changed (asset/tf switch, live reshape,
     * tf preview, live forming tick) — skipped on every same-store render. The engine is the SINGLE indicator-
     * value source for the chart (render + the L2 prebuild both PULL it); precomputeIndicators is NOT called here
     * (the games keep it on their own bespoke path). B.2d: a live tick that leaves the committed history unchanged
     * uses engine.setLive (O(live-region)); a committed change uses engine.setSeries (O(committedN) re-checkpoint).
     * @param series the ENGINE value source (the displayed store — HA bars under Heikin, so MAs/ATR compute on them).
     * @param colorSeries the COLOR/DIRECTION source (pass-H/D3 — volume/VPVR up-down + flux barColors read the RAW
     *   instrument OHLC, NEVER a derived store). Defaults to `series` (candle/line/area/columns feed raw as `series`,
     *   so it IS raw). A value-changing display (Heikin) feeds the engine the HA `series` but passes the RAW series
     *   HERE, so the direction/color channels stay on the instrument — matching the 3D volume-fold's getRawSeries. */
    precompute(series: ChartSeries, colorSeries?: ChartSeries) {
      if (!I() || !series) return;
      curDisplayTf = series.tf;     // MTF lock reference (preview-aware): set BEFORE the identity guard + syncEngineInstances so the auto/locked split is current
      rawColorSeries = colorSeries || series;   // the color/DIRECTION channels' RAW source (pass-H/D3) — decoupled from the engine value series so Heikin's HA values never leak into the up/down direction. Refreshed before the identity guard so a same-store re-wrap still lands
      const bars = series.bars;
      // Identity guards the common path (asset/tf switch, reshape, tf-preview). But the live layer rewrites
      // the seam/tail OHLC columns IN PLACE on a derived-tf tick while KEEPING `bars` identity stable, so a
      // generation stamp (live.js combine() bumps bars.__liveGen) forces the recompute identity alone misses
      // — else the candle redraws with fresh OHLC at the right edge but the indicators stay a tick behind.
      const gen = bars && bars.__liveGen !== undefined ? bars.__liveGen : -1;
      if (bars === lastBars && gen === lastGen) return;
      lastBars = bars; lastGen = gen;
      const n = series.length || (bars ? bars.length : 0);
      const committedN = bars && bars.__committedN != null ? bars.__committedN : n;
      // ── B.2d setLive-vs-setSeries split: is the COMMITTED prefix [0, committedN) byte-identical to the one the
      // engine last checkpointed? ── live.js builds a live store by COPYING the committed prefix verbatim from
      // base.bars (the immutable-after-load history columns) and thereafter only rewrites the live region [committedN,
      // n) — the seam + forming buckets — NEVER [0, committedN). So the committed SOURCE identity (__committedSrc) is
      // an AIRTIGHT proxy for "committed prefix unchanged": same source ⟺ same prefix bytes; any reload / asset-switch
      // / history-extension yields a NEW base.bars → setSeries. committedN<n = a live region exists (a non-live store
      // has committedN===n); committedN===lastEngCommittedN = the engine's bundle frontier (setLive asserts it, and it
      // catches the contrived histLen-changed-with-same-shape edge); asset/tf are subsumed by the source identity but
      // kept explicit. When ANY differs → setSeries (re-cold-compute the committed checkpoints).
      const committedSrc = bars && bars.__committedSrc != null ? bars.__committedSrc : null;
      const committedUnchanged = committedN > 0 && committedN < n
        && committedSrc !== null && committedSrc === lastCommittedSrc
        && committedN === lastEngCommittedN
        && series.asset === lastEngAsset && series.tf === lastEngTf;
      indGen++;                              // a data/asset/live change → any prior prebuild's key is now stale (indGen rides preKey)
      prebuilt = null;
      if (committedUnchanged) {
        // COMMITTED UNCHANGED → overwrite ONLY the live region (the engine keeps the committed checkpoints). The
        // whole live region [committedN, n) is re-read (NOT an incremental tick(n−1)): live.js combine() rewrites it
        // in place and a worker RE-SNAPSHOT can revise an INTERIOR live bucket while keeping the shape (B.2b review)
        // — a single tick(n−1) would miss that → drift. setLive overwrites the WHOLE region → always correct. The
        // engine instances are already mirrored against this bundle (the last setSeries); render() re-mirrors any
        // instance edit at its top, so no syncEngineInstances here (a live tick changes no instance).
        engine.setLive(series.asset, series.tf, { o: bars.o, h: bars.h, l: bars.l, c: bars.c, vol: bars.vol || null }, committedN, n);
      } else {
        // COMMITTED CHANGED (or first load / no live region) → RE-SYNC the whole store. committedN = histLen−1 for a
        // live store (the seam = first live bar, MF-2); a non-live store has no __committedN → whole series committed.
        // series.timeAt → session-anchored pivots (routed to the sync engine, MF-1).
        engine.setSeries(series.asset, series.tf,
          { o: bars.o, h: bars.h, l: bars.l, c: bars.c, vol: bars.vol || null, timeAt: series.timeAt || null }, committedN);
        syncEngineInstances();               // mirror the instances against the FRESH bundle (cold-computes new ones)
      }
      // MTF: drop the locked-array cache on an ASSET switch — it keys by asset so a wrong-asset entry can never be
      // SERVED (correctness is safe regardless), but clearing bounds cross-asset memory + drops any prior asset's
      // locked arrays. NOT on a tf switch (the cache keys by lockTf, not display tf → still valid).
      if (series.asset !== lastEngAsset) mtf.clear();
      lastEngAsset = series.asset; lastEngTf = series.tf; lastEngCommittedN = committedN; lastCommittedSrc = committedSrc;
    },

    /** L2: kick an off-thread build of the overlay lines for the window the NEXT margin-
     * exhaustion rebuild will render (pan direction `dir`), with the band that render WILL
     * fit (projected lo/hi scan + the same PriceScale.logBand → identical floats → exact key).
     * K=1 only — at K≥2, L1's full-level range never rebuilds on pan. Fire-and-forget; the
     * promise never rejects (path-prebuilder contract); a superseded/stale result is dropped.
     * @param lg @param series @param dir @param step */
    kickPrebuild(lg: PanGeom, series: ChartSeries, dir: number, step: number) {
      if (!I() || lg.lodK !== 1 || !dir) return;
      curDisplayTf = series.tf;     // keep the lock split current so a locked line is never pulled from the main engine into a prebuild slot
      const specs = overlayLineSpecs();
      if (!specs.length) return;                             // no overlay LINE to prebuild
      const ov = Geometry.overlayAwareOverscan(Geometry.DEFAULT_OVERSCAN_BARS, this.seriesCount());
      const thr = Math.floor(Geometry.DEFAULT_OVERSCAN_BARS / 2);
      const proj = projectNextWindow(lg, series.length, dir, ov, thr, step);
      if (!proj) return;
      // L3 — repère Y CANONIQUE sur la plage de RENDU projetée [rs2, re2] : au hit, le render scanne
      // [renderStart, renderEnd] = [rs2, re2] avec la MÊME logBand ⟹ origin/syBuild byte-identiques ⟹ le
      // `d` localE du worker est consommable tel quel. La bande VISIBLE n'est PLUS scannée : le `d` est
      // band-free (rebasé sur [rs2,re2]) et preKey ne porte plus la bande ⟹ hit-rate ~100 % sur un pan.
      let rlo = Infinity, rhi = -Infinity;
      const lCol = series.bars.l, hCol = series.bars.h;
      for (let i = proj.rs2; i <= proj.re2; i++) { if (lCol[i] < rlo) rlo = lCol[i]; if (hCol[i] > rhi) rhi = hCol[i]; }
      const ref = PriceScale.logBand(rlo, rhi, undefined, lg.scaleMode);
      const ySpanRef = ref.priceMax - ref.priceMin;
      if (!(ySpanRef > 0)) return;                            // plage plate ou prix ≤0 → sync (couvre la fenêtre visible ⊆ [rs2,re2])
      const yOrigin = (ref.priceMin + ref.priceMax) / 2, ySyBuild = lg.chartH / ySpanRef;
      const key = preKey(proj.rs2, proj.re2, 1, specs.length, lg.emitScale, lg.chartH, lg.scaleMode);
      preStats.lastKickKey = key;
      if (prebuilt && prebuilt.key === key) return;          // already landed for this window
      // PULL the projected window's overlay-line VALUES from the ENGINE (the single source). value@bar is
      // window-independent (recursive replay from a checkpoint / windowed re-seed / batch slice are all
      // deterministic), so these are byte-identical to what the rebuild's render pulls from its own window —
      // the prebuilt `d` === the sync linePath `d`. The arrays are window-origin'd (index 0 = bar proj.rs2),
      // so readIdx is WINDOW-RELATIVE (j) while centres stay ABSOLUTE (proj.rs2+j, for the bounded x).
      const { instSeriesKey } = I();
      const instKeys = [...new Set(specs.map((s) => s.key))];
      const view = engine.window(instKeys, proj.rs2, proj.re2);
      const sds = specs.map((s) => view.cols[instSeriesKey(s.key, s.name)]);
      if (sds.some((a) => !a || !a.length)) return;          // an instance not yet computed → sync path only
      const count = proj.re2 - proj.rs2 + 1;
      const centres = new Float64Array(count), readIdx = new Int32Array(count);
      for (let j = 0; j < count; j++) { centres[j] = proj.rs2 + j; readIdx[j] = j; }
      preStats.kicked++;
      prebuilder.prebuild({
        centres, readIdx, K: 1, mipMode: false, series: sds,
        colorOf: Int32Array.from(specs, (_, i) => i), nColors: specs.length,
        // émission bornée : e(c) = ((c+0,5)·BWD − rs2·BWD)·S — affine en c avec l'origine de la
        // PROCHAINE fenêtre (son renderStart sera rs2) ; S = sx du DOM courant (clé l'inclut)
        xOfA: (0.5 - proj.rs2) * Geometry.BAR_WIDTH_DATA * lg.emitScale, xOfB: Geometry.BAR_WIDTH_DATA * lg.emitScale,
        y: { origin: yOrigin, syBuild: ySyBuild, chartH: lg.chartH, log: lg.scaleMode === 'log' },   // L3 localE band-free (this chart's mode; percent emits linear like the candles)
        relpath: true,
      }).then((r) => { if (!r.stale && r.byColor && !(r as any).error) { prebuilt = { key, byColor: r.byColor }; preStats.landed++; } });
    },

    /** L2 observabilité (specs/devtools) + the compute-engine counters (incl. the B.2d setLive-vs-setSeries split:
     *  engine.setSeries = a committed re-cold-compute, engine.setLive = the incremental live-region overwrite). */
    prebuildStats() { return { ...preStats, ...prebuilder.stats(), pending: !!prebuilt, engine: engine.stats() }; },

    /**
     * 3D-mode Z source: a SYNCHRONOUS windowed pull of one-or-more instance series from the compute
     * engine (the same `engine.window` render() uses), for the candle Z-depth (chart-3d/mode3d.js).
     * THE H1 CONTRACT (design §2.4, the #1 residual risk): the caller passes the EXACT window [a,b],
     * so the engine's origin-`a`-rebased columns satisfy `arr[0] === value@a` and `arr.length === b−a+1`.
     * We re-assert that length and report `ok=false` (→ the caller flattens to z=0) if any requested
     * key is missing (e.g. the instance isn't computed yet) or mis-sized, so a misalignment can never
     * render plausible-but-wrong depths. The engine must already be fed for the current series (the
     * chart's render path calls precompute()/render() before mode3d.render()).
     * @param seriesKeys  instSeriesKey(key,name) list (usually one)
     * @param a  window start bar (inclusive) — MUST be the rendered viewStart
     * @param b  window end bar (inclusive) — MUST be the rendered viewEnd
     */
    zSeries(seriesKeys: string[], a: number, b: number): { a: number, len: number, cols: Record<string, Float32Array>, ok: boolean } {
      const len = b - a + 1;
      if (!I() || !(len > 0) || !Array.isArray(seriesKeys) || !seriesKeys.length) return { a, len: Math.max(0, len), cols: {}, ok: false };
      // engine.window() takes INSTANCE keys and returns SERIES-keyed cols (instSeriesKey(key,name) = `${key}·${name}`),
      // exactly like the 2D render pull. Derive the instance keys from the requested series keys, pull once, then
      // read back by the series key. (Passing series keys straight to window() misses insts.get → empty cols.)
      const instanceKeys = [...new Set(seriesKeys.map((k) => { const i = String(k).lastIndexOf('·'); return i > 0 ? k.slice(0, i) : k; }))];
      const view = engine.window(instanceKeys, a, b);
      const cols = view.cols || {};   // engine.window() returns SeriesCols (Record<string, Float32Array>) — already precisely typed
      const ok = seriesKeys.every((k) => cols[k] && cols[k].length === len);
      return { a, len, cols, ok };
    },

    /** 3D candle-Z: register (or clear) a HIDDEN engine instance for an indicator the user picked as the
     * depth source but that is NOT on the chart, so zSeries([instSeriesKey(key,name)]) can serve it with
     * the engine's full caching/worker path and WITHOUT ever drawing a pane. Pass type=null to clear.
     * @param type  registry indicator id (e.g. 'rsi', 'macd') @param key  the synthetic engine
     *   instance key to mirror under (must not collide with a real instance) @param cfg  params (else def.defaults). */
    setDepthZSource(type: string | null, key: string, cfg?: object) {
      const Inds = I();
      if (!type || !Inds || !Inds.INDICATOR_REGISTRY[type]) {
        if (depthSpec) { depthSpec = null; syncEngineInstances(); }
        return;
      }
      const def = Inds.INDICATOR_REGISTRY[type];
      const next = { key, type, cfg: clampCfg(def, cfg || def.defaults || {}) };
      // skip the engine churn when nothing changed (same type/key/cfg) — JSON compare is cheap vs a re-mirror.
      if (depthSpec && depthSpec.type === type && depthSpec.key === key && JSON.stringify(depthSpec.cfg) === JSON.stringify(next.cfg)) return;
      depthSpec = next;
      syncEngineInstances();
    },

    /** Render every enabled indicator against a built frame.
     * @param frame @param series @param H @param priceCtx  formatPrice context (app payload) */
    render(frame: RenderFrame, series: ChartSeries, H: number, priceCtx: any, gpuText = false): { pricePrePan: string, chromePrePan: string, postPan: string, labels: string,
      vpGeom: string, vpLabels: string, relabelVp: ((py: YProject) => string) | null,
      priceLabels: string, relabelPrice: ((py: YProject, ve: number) => string) | null,
      paneRefText: TextLabel[] | null,
      // ③-D2 — the on-chart CONTENT labels on the ① lane. `cls` rides along because the host
      // owns no colour probe (the S-D.2b rule): the caller stamps `color`/`halo` from the live
      // stylesheet. The relabel twins are the fast path's, mirroring relabelPrice/relabelVp.
      priceText: OnChartLabel[] | null, relabelPriceText: ((py: YProject, ve: number) => OnChartLabel[]) | null,
      vpText: OnChartLabel[] | null, relabelVpText: ((py: YProject) => OnChartLabel[]) | null } {
      if (!I()) { lastPaneRenders = []; lastVolBand = null; return { pricePrePan: '', chromePrePan: '', postPan: '', labels: '', vpGeom: '', vpLabels: '', relabelVp: null, priceLabels: '', relabelPrice: null, paneRefText: null, priceText: null, relabelPriceText: null, vpText: null, relabelVpText: null }; } // T7.b b3 A-r1-F2 : symétrie du reset (pas de bande périmée si le bridge tombe)
      curDisplayTf = series.tf;     // MTF lock reference (preview-aware) — set BEFORE syncEngineInstances + the auto/locked split
      // render() PULLS every indicator value from the compute engine (below) — IND is not read on the chart.
      const { INDICATOR_REGISTRY, instSeriesKey } = I(); const instances = instModel.instances;
      // S-D.2b — the pane-ref labels' GPU collector (null under the svg voice — zero cost)
      const paneRefText: TextLabel[] | null = gpuText ? [] : null;
      const samples = lodSamples(frame);
      // L3 (.price-space) : le prePan se scinde en deux couches Z — pricePrePan (band/cloud,
      // PROJETÉS EN PRIX → sous le transform Y de .price-space, avec les bougies) vs chromePrePan
      // (vol bas-de-cadre, ruban/panes à échelle propre → X-émis mais Y PIXEL, HORS .price-space).
      // postPan (ema/markers) reste DEVANT, dans .price-space. labels = pixel-space hors pan.
      let pricePrePan = '', chromePrePan = '', postPan = '', labels = '', vpGeom = '';   // L3 (H2) : vpGeom = rangées/lignes VPVR en localE → groupe .vp-space (suit l'axe Y, X ancré écran)
      const paneOut: PaneRenderInfo[] = []; lastPaneRenders = paneOut;   // étape 5: published live (same ref) so any return path exposes the panes rendered so far (mode3d reads it after paint3D)
      lastVolBand = null;   // T7.b b3a : reset par frame — ré-armé plus bas SEULEMENT si un indicateur volume rend sa bande
      const maLabels: MaLabel[] = []; // labels de période des overlays mono-série, dé-chevauchés GLOBALEMENT en fin
      const vpTags: VpTag[] = [];   // L3 (H2) : labels VAH/POC/VAL ancrés-PRIX {price,txt,x,anchor} → groupe .vp-tags, ré-stampés au fast path (relabelVp)

      // Mirror the instance set into the engine FIRST (before the preHit consume), so a cfg edit / add / remove
      // that bypassed precompute (chart/index.js edits → reRender, no data change) has bumped indGen → the
      // stale prebuilt's preKey no longer matches. This is the gen-fence that replaces the old object-identity
      // guard (the engine returns fresh-per-call arrays, so identity no longer discriminates).
      syncEngineInstances();

      // déféré #1 — contrat couleur PAR-INSTANCE : def.colorVars(cfg, buildRgba) → { var: valeur }
      // émis en style inline sur CHAQUE <path> de l'instance (surcharge la var svg-level posée
      // process-wide par css-vars.js → chaque instance peint SA couleur). buildRgba via SettingsPopup
      // (identité en env unit — miroir css-vars.js). Calculé UNE fois ici (pas par path).
      const _sp = getSettingsPopup();
      const _spHelpers = _sp && _sp.helpers;
      const buildRgba = _spHelpers ? _spHelpers.buildRgba : (hex: string /*, a */) => hex;

      // L2: a landed prebuild matching THIS frame exactly (indGen+range+K+band+mode+count) serves the overlay
      // line `d`s — byte-identical by determinism (same encodeMultiRel, same engine values). indGen (in preKey)
      // is the gen-fence: any data/asset/cfg/instance change bumps it → a stale prebuilt can't match. One-shot
      // either way: a mismatched leftover is stale by definition.
      let preHit = null, lineIdx = 0;
      if (prebuilt) {
        const count = overlayLineSpecs().length;
        const key = preKey(frame.renderStart, frame.renderEnd, frame.lodK, count, frame.emitScale, frame.chartH, frame.scaleMode);   // L3 band-free
        preStats.lastFrameKey = key;
        if (prebuilt.key === key && prebuilt.byColor.length === count) { preHit = prebuilt; preStats.consumed++; }
        prebuilt = null;
      }

      // ── Phase 5 B.2b — PULL the visible windows from the compute engine (the single value source) ──
      // The instance set is already mirrored (syncEngineInstances above). Collect every engine-served series id
      // and choose the pull window: K>1 (the indicatorMips bucket math needs the true n + absolute-bucket
      // alignment) OR a WHOLE-ARRAY reader present — zigzag's connect-gaps scans the full series for off-window
      // pivots, VPVR/profile bins absolute close — force a FULL pull [0, n−1]; else (K=1, no such reader) the
      // visible window [renderStart−1 .. renderEnd] (the macd-histogram seed reads renderStart−1; every repIdx /
      // viewStart..viewEnd read lies inside). Every read then REBASES to the window origin EA (mipReader/at do
      // the i−EA shift; at K>1 EA=0 = legacy indexing).
      const nBars = series.length;
      let fullSpan = frame.lodK > 1;
      const engineIds = [];      // AUTO instance keys (the MAIN engine computes ALL of an instance's outputs in one
      const lockedInsts = [];    //   pull; window() returns cols keyed by instSeriesKey). LOCKED → the MTF host.
      for (const inst of instances) {
        if (!inst.visible) continue;
        const def = INDICATOR_REGISTRY[inst.type];
        if (!def || def.passthrough || !def.series) continue;        // vol (passthrough) renders from series.vol directly — never engine-served
        if (isLocked(inst, def)) { lockedInsts.push(inst); continue; } // MTF-locked → served by `mtf`, not the main engine (locked types are never zigzag/profile → no fullSpan)
        engineIds.push(inst.key);
        for (const sd of def.series) if (sd.type === 'zigzag' || sd.type === 'profile') fullSpan = true;
      }
      const winA = fullSpan ? 0 : Math.max(0, frame.renderStart - 1);
      const winB = fullSpan ? (nBars - 1) : frame.renderEnd;
      if (engineIds.length) {
        // off-thread pull-ahead (warms the landed cache for a re-render of this exact window) — deduped so a
        // steady frame re-render (resize / settle-resnap / instancesChanged) never re-posts the same pull.
        const ksig = `${indGen}:${winA}:${winB}:${engineIds.length}`;
        if (ksig !== lastKickSig) { lastKickSig = ksig; engine.kickValues(engineIds, winA, winB); }
      }
      const _view = engineIds.length ? engine.window(engineIds, winA, winB) : { a: winA, cols: {} };
      const EA = _view.a, ECOLS = (_view.cols as Record<string, Float32Array>);   // EA = window origin (bar at index 0 of every col)
      // MTF lock: merge the remapped locked columns into ECOLS (SAME window, origin EA=winA → winA=renderStart−1
      // covers the locked-MACD histogram seed; fullSpan 0..n−1 at K>1 keeps the mip origin-0 contract). The render
      // loop then reads a locked instance from ECOLS exactly like an Auto one (the step is drawn by linePath).
      if (lockedInsts.length) mtf.fillColumns(ECOLS, lockedInsts, series, winA, winB);
      const col = (k: string, name: string) => ECOLS[instSeriesKey(k, name)];         // the rebased window array for one series (length winB−winA+1)
      // S11 (§10) : LE lecteur de couleur par-barre d'une instance. Les 5 sites de rendu ne
      // manipulent plus un TABLEAU indexé en absolu — ils demandent « la couleur de cette barre »,
      // et le régime leur devient invisible :
      //  · FENÊTRÉ (module prêt) — deux colonnes du moteur, rebasées sur l'origine EA comme toute
      //    colonne de série, produites PENDANT le replay des séries ⇒ O(K + fenêtre) au lieu de
      //    O(historique), et une couleur qui ne PEUT PAS être celle d'une autre fenêtre.
      //  · MTF-LOCK — le TF VERROUILLÉ, remappé non-repaint (régime à part, inchangé).
      //  · REPLI — le run PLEIN mémoïsé : c'est le régime BATCH, où la couleur ride déjà le run
      //    des séries (memo partagé) et ne coûte donc rien de plus.
      // Le prédicat est AUTO-DESCRIPTIF (les colonnes existent, ou non) : aucun drapeau de régime
      // à tenir cohérent. Jamais de mip sur une couleur — une couleur moyennée n'a aucun sens.
      //
      // FRONTIÈRE DE COUVERTURE, mesurée (sonde négative au scellage) : les specs navigateur
      // enregistrent leurs defs par `registerFluxIndicator` DIRECT, sans le service flux — donc
      // sans `def.live`, donc toujours par le REPLI. Le chemin fenêtré est prouvé de bout en bout
      // par `flux/display/flux-engine.test.mjs` (service + engine-core + module wasm RÉELS, et
      // l'égalité des clés `instSeriesKey` avec celles que `col()` compose ici) ; les 3 lignes
      // ci-dessous sont le seul maillon qu'aucun navigateur n'exerce. Nommé, pas supposé.
      const colorReader = (inst: any, def: any, k: string, locked: boolean, cfg: any): ((i: number) => number) | null => {
        if (typeof def.perBarColor !== 'function') return null;
        if (locked) { const lc = lockedColorCol(inst, def, 'series', series); return lc ? (i: number) => lc[i] >>> 0 : null; }
        const rgb = col(k, COLOR_RGB), a = col(k, COLOR_A);
        if (rgb && a) return windowColorReader(rgb, a, EA);
        const full: Uint32Array | null = def.perBarColor(colorColsOf(rawColorSeries || series), cfg);
        return full ? (i: number) => full[i] >>> 0 : null;
      };
      const rdr = (arr: ArrayLike<number>) => mipReader(arr, frame.lodK, EA);            // mip-aware (K>1) / rebased-direct (K=1) sample reader
      const at = (arr: ArrayLike<number> | undefined, i: number) => { if (!arr) return NaN; const j = i - EA; return (j >= 0 && j < arr.length) ? arr[j] : NaN; };  // bounds-safe scalar read

      // pile de panes calculée UNE fois (jeu activé + H constants sur la frame) puis indexée par id —
      // avant : panesFor + findIndex DANS la boucle par-indicateur = O(P²) scans/allocs par render.
      const PANES = panesFor(visiblePaneInstances(), H).panes;
      const paneIdxByKey = new Map(PANES.map((p, i) => [p.def.key, i]));
      // P5-B (décision user, parité TV/D3) : la DIRECTION up/down (histogramme volume + split VPVR) lit l'OHLC
      // BRUT de l'instrument (rawColorSeries, le patron pass-H) — jamais le close-store dérivé o=h=l=c des types
      // line/area, où close−open ≡ 0 rendrait chaque barre 'up'. Garde de longueur : une lecture ABSOLUE ne doit
      // jamais dés-indexer sur un stash périmé. Candle : brut === affiché → byte-identique (goldens intacts).
      const dirBars = (rawColorSeries && rawColorSeries.bars && rawColorSeries.bars.length === series.bars.length)
        ? rawColorSeries.bars : series.bars;
      for (const inst of instances) {
        if (!inst.visible) continue;
        const def = INDICATOR_REGISTRY[inst.type];
        const key = inst.key;     // instance-scoped IND keys + pane index
        const cfg = inst.cfg;     // this instance's params (period/colors/…)
        const locked = isLocked(inst, def);   // MTF-locked → its overlay LINES are sync-only (served from the MTF ECOLS merge, never prebuilt)
        // #14a : l'override `offset` (def.offset, causal §3.2.6 règle 6) DÉCALE la série tracée de N barres
        // vers la DROITE — samples ré-projetés en X (mêmes valeurs/couleurs, position décalée). offset
        // 0/absent ⇒ === samples (byte-identique, goldens intacts) ; consommé par les séries line/histogram.
        const drawSamples = def.offset ? samples.map((s) => ({ ...s, x: frame.emitXOf(s.i + def.offset) })) : samples;
        // per-instance colour vars (déféré #1) — UNE voie pour TOUS les types : def.colorVars donne
        // les vars de CETTE instance (macd → --macd-* ; vol → --vol-* ; monoLine → --ind-color via le
        // cas dégénéré ci-dessous), émises en style inline sur chaque <path> de l'instance pour
        // surcharger la var svg-level (process-wide) → couleur PAR-INSTANCE. read par `stroke/fill:
        // var(--…, <canon>)` (chart.css). Instance #1 = vars canon ⇒ DOM identique au svg-level d'avant
        // (cas mono-instance courant). cfg.color absent + pas de colorVars → instStyle '' (neutre).
        const vars = def.colorVars ? def.colorVars(cfg, buildRgba) : ((cfg && cfg.color) ? { '--ind-color': cfg.color } : {});
        // un `cfg.color` forgé fermait l'attribut `style` puis ouvrait le sien (mesuré :
        // `red" onload="…`) — d'où l'échappement, au point de COMPOSITION, dans `instStyleAttr`.
        const instStyle = instStyleAttr(vars as Record<string, string>);
        // hissé comme `instStyle` : la clé est INVARIANTE dans tout le rendu de l'instance, et
        // plusieurs sites vivent dans des boucles (par couleur, par nuance).
        // MESURÉ, un seul banc, une seule unité — le coût de COMPOSER UN SITE de balisage :
        //     site hissé (ce code)        2,7 ns      ← ce qu'on paie
        //     site appelant le ctor       45,5 ns     ← ce qu'on paierait sans hissage
        //     site d'AVANT le volet, nu   3,6 ns      ← ce qu'on payait sans échappement
        // ⇒ l'échappement coûte −0,9 ns par site : RIEN. (L'appel `instKeyAttr` seul vaut 40,5 ns ;
        // c'est le hissage qui le sort des 22 sites.) `paneLabelSvg` garde l'appel direct : autre
        // portée, un seul site, et son `key` est un PARAMÈTRE.
        // ⚠ la branche `passthrough` (histogramme de volume) ci-dessous lit `instStyle` mais PAS
        // `keyAttr` : pour ces instances-là, l'appel est calculé puis jeté. Chiffré plutôt
        // qu'argumenté — 40,5 ns, soit 4,9 µs/s pour une instance volume à 120 fps, 4,9e-4 % du
        // budget d'une frame. Les trois évitements possibles (dupliquer la condition de branche,
        // un thunk paresseux qui rajoute un appel aux 22 sites, restructurer la chaîne if/else en
        // `continue` anticipé) coûtent plus en clarté qu'ils ne rendent : on garde.
        const keyAttr = instKeyAttr(key);

        if (def.mode === 'overlay' && def.passthrough) {
          // ── volume histogram (bottom 22% band of the price plot, scaled to the VISIBLE max) ──
          if (!series.vol) continue;
          const vol = series.vol;   // capturé NARROWED après le guard (la closure ne propage pas le narrowing de série.vol)
          const buckets = frame.lodBuckets;
          const volAt = (s: Sample) => (buckets ? sumVol(vol, s) : vol[s.repIdx]);
          let maxV = 0;
          for (const s of samples) { if (s.i >= frame.geom.viewStart && s.i <= frame.geom.viewEnd) { const v = volAt(s); if (v > maxV) maxV = v; } }
          if (!(maxV > 0)) continue;
          const volH = frame.chartH * 0.22, volBottom = frame.padT + frame.chartH;
          lastVolBand = { maxV, volBottom, volH };   // T7.b b3a : publie la bande (maxV fenêtre-visible, ≡ le yOf peint) pour l'overlay flux
          const O = dirBars.o, C = dirBars.c;   // P5-B : direction depuis l'OHLC BRUT (voir dirBars) — candle : ≡ series.bars
          const { up, dn } = histPath(samples, (s) => {
            const v = volAt(s);
            if (!(v > 0)) return null;
            const h = Math.min((v / maxV) * volH, frame.chartH * 2);   // borne anti-flou : un pic offscreen ne doit pas étirer la bbox de couche
            return { y: volBottom - h, h, isUp: C[s.hi] >= O[s.lo] }; // direction NETTE du bucket (1ʳᵉ ouverture→dernière clôture, ≡ candle) ; K=1 : lo===hi===repIdx → byte-identique
          }, frame.snapUnit, frame.snapYUnit);
          // the engine's steady-state classes — .chart-svg .vol.up/.down (css-vars themed) ;
          // instStyle porte --vol-up/down-color PAR-INSTANCE (surcharge la var svg-level)
          chromePrePan += (up ? `<path class="vol up"${instStyle} d="${up}"/>` : '')
            + (dn ? `<path class="vol down"${instStyle} d="${dn}"/>` : '');
        } else if (def.mode === 'overlay') {
          // samples décalés en X mémoïsés par valeur de shift : ichimoku réutilise le MÊME décalage
          // (displacement) pour le nuage + senkouA + senkouB → 1 seul map au lieu de 3 par render.
          let _shiftCache: { shift: number, samples: Sample[] } | null = null;
          const shiftedSamples = (sh: number) => {
            if (!sh) return samples;
            if (!_shiftCache || _shiftCache.shift !== sh) _shiftCache = { shift: sh, samples: samples.map((s) => ({ ...s, x: frame.emitXOf(s.i + sh) })) };
            return _shiftCache.samples;
          };
          // #14b sorte G : la couleur par-barre d'un def flux { color: }. null si le def n'a pas de
          // canal ⇒ rendu par-défaut BYTE-IDENTIQUE (goldens ema/instance). Une série colorée
          // bypasse le prebuild. S10.3 : posé AU-DESSUS du bloc bande — un `fill { color: }` colore
          // son AIRE, qui se rend avant les lignes. S11 : le choix de régime (fenêtré / MTF-lock /
          // run plein) vit désormais DANS `colorReader`, un seul site pour les deux branches.
          const colorAt = colorReader(inst, def, key, locked, cfg);   // S11 : un LECTEUR, pas un tableau — le régime est invisible aux sites (voir colorReader)
          // ── R4c : l'aire de bande (def.band) D'ABORD, dans prePan = DERRIÈRE les
          // bougies (comme le volume), même couche .chart-pan → ride le pan fast-path.
          // Jamais prebuilte (le prebuilder n'émet que des polylignes ouvertes) : le
          // fill se reconstruit en sync à chaque render, coût ≈ 2 lignes de plus.
          if (def.band) {
            const up = col(key, def.band.upper);
            const lo = col(key, def.band.lower);
            if (up && up.length && lo && lo.length) {
              if (colorAt) {
                // S10.3 (§10) : bande colorée par-barre — polygones coupés aux changements de
                // couleur, à bord PARTAGÉ (zéro couture), un <path> par couleur distincte.
                pricePrePan += colorFillPaths(bandPathsByColor(samples, rdr(up), rdr(lo), frame.emitE, colorAt), def.band.cssClass, keyAttr);
              } else {
                const d = bandPath(samples, rdr(up), rdr(lo), frame.emitE);   // L3 : aire en localE (sous .price-space)
                if (d) pricePrePan += `<path class="${def.band.cssClass}" ${keyAttr} d="${d}"/>`;
              }
            }
          }
          // E6b — NUAGE bicolore ichimoku (kumo) : aire entre senkouA/B, DÉCALÉE +kijun
          // (mêmes samples décalés que les lignes senkou), coupée vert/rouge au croisement.
          // En prePan/.chart-pan derrière les bougies → ride le pan ; jamais prebuilté.
          if (def.cloud) {
            const up = col(key, def.cloud.upper);
            const lo = col(key, def.cloud.lower);
            if (up && up.length && lo && lo.length) {
              const cCfg = cfg || def.defaults || {};
              const sh = def.cloud.xShift ? clampParam(def, def.cloud.xShift, cCfg[def.cloud.xShift] ?? 0) : 0;
              const cs = shiftedSamples(sh);
              const { up: u, dn } = cloudPaths(cs, rdr(up), rdr(lo), frame.emitE);   // L3 : nuage en localE
              if (u) pricePrePan += `<path class="${def.cloud.upClass}" ${keyAttr} d="${u}"/>`;
              if (dn) pricePrePan += `<path class="${def.cloud.downClass}" ${keyAttr} d="${dn}"/>`;
            }
          }
          // ── price-overlay lines (ema) — after the candles, labels on the right axis ──
          // OPT-1c: fused per cssClass — series sharing a class/couleur concatenate their
          // subpaths into ONE <path> (N nodes → C). Unique classes (today's 4 EMAs) emit
          // byte-identically to the unfused form (Map keeps insertion order); the fusion
          // engages by itself the day two series share a class (the ~95-indicator registry).
          const byClass = new Map();
          let markerEls = '';
          for (const sd of def.series) {
            const arr = col(key, sd.name);   // the engine window array (rebased to EA; FULL when fullSpan, e.g. zigzag/profile)
            // E2 markers (SAR dots…) : émis en sync, postPan (devant les bougies),
            // jamais prebuiltes → n'avancent PAS lineIdx (exclues d'overlayLineSpecs).
            if (sd.type === 'markers') {
              if (arr && arr.length) {
                // xk = compensation X du scale .chart-zoom (split) : EMIT_PX_FACTOR entier (round tue le bruit
                // flottant de 1/0.1) ; hors split emitZoomScale=1 → xk=1 → path byte-identique.
                const xk = frame.emitZoomScale && frame.emitZoomScale < 1 ? Math.round(1 / frame.emitZoomScale) : 1;
                // #8 : marqueurs à DÉCALAGE X CONST (flux williamsFractal −2 : le signal confirmé se repose
                // SUR la barre du fractal). Clamp défensif ±500 (mêmes raisons que MAX_OFFSET_BARS/xShift).
                const mShift = sd.xShiftConst ? Math.max(-500, Math.min(500, sd.xShiftConst | 0)) : 0;
                const mSamples = mShift ? shiftedSamples(mShift) : samples;
                // data-inst-key (comme les lignes/bandes/step) : permet à l'overlay-hide 3D de cibler CETTE
                // instance (`[data-inst-key].sar-dots`) quand les dots sont redessinés en relief.
                if (colorAt) {
                  // S10.3 (§10) : marqueurs colorés par-barre (`mark { color: }`, `plot <signal>
                  // { color: }`) — l'ancienne frontière v1 « les points gardent leur couleur de
                  // base ». Un glyphe est indépendant : groupement par couleur sans couture.
                  markerEls += colorFillPaths(markersPathsByColor(mSamples, rdr(arr), frame.emitE, sd.shape, xk, colorAt), sd.cssClass, keyAttr);
                } else {
                  const d = markersPath(mSamples, rdr(arr), frame.emitE, sd.shape, xk);   // L3 : marqueurs en localE
                  if (d) markerEls += `<path class="${sd.cssClass}" ${keyAttr} d="${d}"/>`;
                }
              }
              continue;
            }
            // E6 — ligne à DÉPLACEMENT X (ichimoku senkou +kijun, projetée dans le futur) :
            // mêmes valeurs, mais tracées à emitXOf(i + shift). Le décalage = le champ cfg
            // nommé par sd.xShift (clampé comme dans compute pour rester d'accord avec le
            // chikou pré-décalé de la lib), OU la constante sd.xShiftConst (#8 : offset de
            // DÉFINITION flux — ichimoku senkou +disp, chikou −disp — SIGNÉ : <0 dessine vers
            // le passé). Au-delà de la dernière barre → clippé par .chart-pan-clip (le chart
            // ne réserve pas d'espace futur — limite documentée, ≡ senkou natif).
            // En sync (exclue du prebuild), fusionnée dans byClass comme une ligne normale.
            if (sd.xShift || sd.xShiftConst) {
              if (arr && arr.length) {
                // bornes du déplacement via le REGISTRE (#2 single-source) : ichimoku displacement max 500,
                // alligator jaw/teeth/lipsShift max 100 — chaque entrée sa borne (cfg host non pré-clampé).
                // xShiftConst : clamp défensif ±500 (déjà validé au lowering flux — MAX_OFFSET_BARS).
                const shift = sd.xShift
                  ? clampParam(def, sd.xShift, cfg[sd.xShift] ?? 0)
                  : Math.max(-500, Math.min(500, sd.xShiftConst | 0));
                const shifted = shiftedSamples(shift); // mémoïsé : nuage + senkouA + senkouB partagent le décalage
                const d = linePath(shifted, rdr(arr), frame.emitE);   // L3 : ligne décalée (senkou) en localE
                if (d) byClass.set(sd.cssClass, (byClass.get(sd.cssClass) || '') + d);
              }
              continue;
            }
            // E7 — palier step (pivots) : segments horizontaux par bloc, fusionnés par classe
            // (R1/R2/R3 partagent .pivot-r → 1 <path>). Sync, n'avance PAS lineIdx.
            if (sd.type === 'step') {
              if (arr && arr.length) {
                // K ≥ N : le bucket LOD couvre un palier → l'escalier dégénère → on retombe sur linePath (encodage
                // L5 compact, honnête : pas de faux paliers). Frontières EXACTES via def.bounds (RE-calculées au
                // tracé, mêmes entrées que le compute) : le seuil N = VRAIE largeur de bloc médiane (exact sous
                // TOUTE ancre — calendaire incluse, où period est inutilisé) ; stepPath casse au vrai bord de bloc.
                // Repli (def sans bounds / pas de timeAt) : N = period, cassure sur changement de valeur (ancien).
                const bounds = def.bounds ? def.bounds(series.length, series.timeAt || null, cfg) : null;
                let N;
                if (bounds) N = Math.max(1, medianBlockWidth(bounds));
                else { const pn = Number(cfg.period); N = Number.isFinite(pn) ? Math.max(1, Math.min(1000, Math.round(pn))) : 20; }
                const d = frame.lodK >= N
                  ? linePath(samples, rdr(arr), frame.emitE)   // L3 : palier/ligne en localE
                  : stepPath(samples, rdr(arr), frame.emitE, bounds);
                if (d) byClass.set(sd.cssClass, (byClass.get(sd.cssClass) || '') + d);
                // label de niveau au bord droit (P/R1/S1…) — valeur du dernier bloc visible
                if (def.levelLabels) {
                  const txt = sd.name === 'pivot' ? 'P' : sd.name.toUpperCase();
                  // L3 chrome-follow (review HIGH-1) : ARRAY stocké (≠ valeur figée du build) → relabelPrice re-lit
                  // au viewEnd COURANT ⟹ le label de niveau suit le bout de la ligne au fast path. Visibilité + NaN
                  // + dé-chevauchement (avec les MA + autres pivots en un passage, LOW10) (re)calculés dans buildMaLabels.
                  maLabels.push({ arr, txt, cls: sd.cssClass, kind: 'level' });
                }
              }
              continue;
            }
            // ZigZag (capacité I) : polyline reliant les pivots à travers les NaN. Rendu en SYNC
            // (jamais prebuilté — le prebuilder ne connaît pas le « saute-les-NaN »), n'avance PAS
            // lineIdx (exclu d'overlayLineSpecs, MÊME filtre). Fusionné dans byClass comme une ligne.
            if (sd.type === 'zigzag') {
              if (arr && arr.length) {
                const d = zigzagPath(arr, frame.renderStart, frame.renderEnd, frame.emitXOf, frame.emitE);   // L3 : zigzag en localE (X émis, Y localE)
                if (d) byClass.set(sd.cssClass, (byClass.get(sd.cssClass) || '') + d);
              }
              continue;
            }
            // VPVR (capacité J) : histogramme HORIZONTAL viewport. Calculé au rendu (prix = arr = close de
            // l'IND, poids = series.vol sur la fenêtre VISIBLE). GÉOMÉTRIE → vpGeom (.vp-space, X ancré bord DROIT,
            // Y localE → SUIT l'axe au pan, L3 H2) ; TEXTE VAH/POC/VAL → vpTags (ré-stampé au fast path). Données
            // re-binnées au full render. Rendu SYNC, n'avance PAS lineIdx (exclu d'overlayLineSpecs). buckets clampé ICI.
            if (sd.type === 'profile') {
              if (arr && arr.length && series.vol) {
                // bornes buckets via le registre (#2 single-source ; ?? defaults : clampParam fait tomber
                // l'undefined sur min=4, on veut le défaut 24). cfg host non pré-clampé (≡ xShift/period).
                const nb = clampParam(def, 'buckets', cfg.buckets ?? def.defaults.buckets);
                const vaPct = clampParam(def, 'va', cfg.va ?? def.defaults.va) / 100; // % → fraction (param promu)
                // Phase 1d : largeur max des barres = `width` % du plot (promu de widthFrac : 18 défaut → 0.18·chartW).
                const maxW = clampParam(def, 'width', cfg.width ?? def.defaults.width) / 100 * frame.chartW;
                // dist/volume/side VALIDÉS contre def.enums (hors-enum — appelant programmatique / cfg corrompu — retombe
                // sur le défaut, pas un pass silencieux). side = bord d'ancrage des barres ; showValues = prix POC/VA.
                const enumOr = (key: string) => (def.enums && def.enums[key] && def.enums[key].includes(cfg[key]) ? cfg[key] : def.defaults[key]);
                const side = enumOr('side');
                const plotL = frame.padX, plotR = (frame.geom.cw || 0) - frame.padR;
                const x0 = side === 'left' ? plotL : plotR;   // bord d'ancrage des barres (les LIGNES, elles, font toute la largeur)
                const showValues = (cfg.showValues ?? def.defaults.showValues) === true;
                // opts porte O/H/L/C (séries store, index ABSOLU = aligné à arr car profile force fullSpan/EA=0) + les modes.
                // close = série BRUTE f64 (≠ arr f32) pour la direction close≥open. dist:'spread' étale sur [bas,haut]
                // (géométrie → bars AFFICHÉES) ; open/close = DIRECTION du split updown → OHLC BRUT (P5-B, voir dirBars).
                const opts = { high: series.bars.h, low: series.bars.l, open: dirBars.o, close: dirBars.c, dist: enumOr('dist'), volume: enumOr('volume'), side };
                // L3 (H2) — eyOf = PIXEL→localE (≡ candle EY) : rangées + lignes émises dans .vp-space, qui porte le MÊME
                // transform Y que .price-space ⟹ l'histogramme SUIT l'autoscale au pan (sans re-binning), X ancré à l'écran
                // inchangé. Hors-split (training) tyBuild=0/invSyZoom=1 ⟹ eyOf=identité ⟹ byte-identique. Binning TOUJOURS
                // en ESPACE PIXEL (py, bords pixel du plot — robuste log/linéaire) ; eyOf/hk ne déplacent que l'émission Y.
                const eyOf = (y: number) => (y - frame.tyBuild) * frame.invSyZoom;
                const pr = profileRects(arr, series.vol, frame.geom.viewStart, frame.geom.viewEnd, nb,
                  frame.displayPy ?? frame.py, frame.padT, frame.padT + frame.chartH, x0, maxW, vaPct, { ...opts, eyOf, hk: frame.invSyZoom });   // widen-consumers: the VP histogram sticks to the widened candles (display band)
                // data-inst-key (comme lignes/bandes/markers) : permet à l'overlay-hide 3D de cibler CETTE
                // instance (`[data-inst-key].vp-*`) quand l'histogramme est redessiné en bins de profondeur.
                if (pr.up) vpGeom += `<path class="vp-up" ${keyAttr} d="${pr.up}"/>`;   // updown : volume haussier (close≥open)
                if (pr.dn) vpGeom += `<path class="vp-dn" ${keyAttr} d="${pr.dn}"/>`;   // updown : volume baissier
                if (pr.bar) vpGeom += `<path class="${sd.cssClass}" ${keyAttr} d="${pr.bar}"/>`;   // total : monocouleur
                if (pr.va) vpGeom += `<path class="${sd.cssClass} vp-va" ${keyAttr} d="${pr.va}"/>`;
                if (pr.poc) vpGeom += `<path class="${sd.cssClass} vp-poc" ${keyAttr} d="${pr.poc}"/>`;
                // bords de la zone de valeur (VAH haut / VAL bas) + POC : traits PLEINE LARGEUR (x pixel = ancré écran),
                // Y en localE (eyOf) → ils SUIVENT l'axe dans .vp-space avec les rangées, dans LES DEUX modes.
                if (pr.vahY != null) { const e = eyOf(pr.vahY).toFixed(1); vpGeom += `<line class="vp-va-line" ${keyAttr} x1="${plotL}" y1="${e}" x2="${plotR.toFixed(1)}" y2="${e}"/>`; }
                if (pr.valY != null) { const e = eyOf(pr.valY).toFixed(1); vpGeom += `<line class="vp-va-line" ${keyAttr} x1="${plotL}" y1="${e}" x2="${plotR.toFixed(1)}" y2="${e}"/>`; }
                if (pr.pocY != null) { const e = eyOf(pr.pocY).toFixed(1); vpGeom += `<line class="vp-poc-line" ${keyAttr} x1="${plotL}" y1="${e}" x2="${plotR.toFixed(1)}" y2="${e}"/>`; }
                if (showValues) {
                  // prix POC/VAH/VAL au bord OPPOSÉ aux barres, libellés « ≈ » (ESTIMATION — le volume-au-prix intrabar
                  // est inconnu de l'OHLC ; doctrine honnêteté). Prix = yToPrice (inverse exact de py, PIXEL) formaté par
                  // formatPriceFull (la VOIX read-out #11). TEXTE = chrome pixel (ne peut PAS scaler dans .vp-space sans
                  // déformer la police) → collecté avec son PRIX FIGÉ dans vpTags, ré-stampé au fast path via relabelVp(pyNow)
                  // (dé-chevauché LÀ, sur les positions courantes) → il SUIT l'axe avec ses lignes au lieu de figer.
                  const lblX = side === 'left' ? plotR : plotL, anchor = side === 'left' ? 'end' : 'start';
                  for (const [y, name] of [[pr.vahY, 'VAH'], [pr.pocY, 'POC'], [pr.valY, 'VAL']] as [number | null, string][]) {
                    if (y == null) continue;
                    const p = PriceScale.yToPrice(y, frame.displayBand?.priceMin ?? frame.priceMin, frame.displayBand?.priceMax ?? frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);   // widen-consumers: invert through the band the pixels sit at
                    if (Number.isFinite(p)) vpTags.push({ price: p, txt: `${name} ≈ ${PriceScale.formatPriceFull(p, priceCtx)}`, x: lblX, anchor });
                  }
                }
              }
              continue;
            }
            // L2 alignment: an AUTO line consumes the next prebuild slot (lineIdx++, byColor[myIdx]); a LOCKED line
            // is excluded from overlayLineSpecs() (sync-only from the MTF ECOLS merge), so it must NOT advance lineIdx
            // (that would desync the prebuilt slots for the auto lines ordered after it) and never read preHit.
            const myIdx = locked ? -1 : lineIdx++;           // L2: aligned with overlayLineSpecs() order (locked lines excluded)
            if (!arr || !arr.length) continue;
            if (colorAt) {
              // §14b G : ligne overlay colorée par-barre (MA colorée) — segments bucketés par couleur,
              // stroke inline. Bypasse le prebuild (path mono-couleur inutile) ; lineIdx++ déjà consommé
              // (alignement des lignes suivantes préservé). En localE (frame.emitE), même lecteur mip (rdr)
              // que le chemin par-défaut ⇒ mêmes points. na (alpha 0) → classe de base (couleur d'instance).
              const readV = rdr(arr);
              const byColor = new Map<number, string>();
              let px = NaN, pyv = NaN;
              for (const s of drawSamples) {
                const v = readV(s.repIdx);
                const yv = Number.isFinite(v) ? frame.emitE(v) : NaN;
                if (Number.isFinite(px) && Number.isFinite(yv)) {
                  const c = colorAt(s.repIdx);
                  byColor.set(c, (byColor.get(c) || '') + `M${px.toFixed(1)} ${pyv.toFixed(1)}L${s.x.toFixed(1)} ${yv.toFixed(1)}`);
                }
                if (Number.isFinite(yv)) { px = s.x; pyv = yv; } else { px = NaN; pyv = NaN; }
              }
              if (!byColor.size) continue;
              for (const [c, dseg] of byColor) postPan += (c & 255) === 0
                ? `<path class="ema ${sd.cssClass}" ${keyAttr}${instStyle} fill="none" d="${dseg}" stroke-linecap="round" stroke-linejoin="round"/>`
                : `<path class="ema ${sd.cssClass} flux-barcolor" ${keyAttr} fill="none" style="${rgbaCssStroke(c)}" d="${dseg}" stroke-linecap="round" stroke-linejoin="round"/>`;
            } else {
              // preHit.byColor[myIdx] is the prebuilt `d` (built off-thread from the ENGINE's projected window) —
              // byte-identical to this sync linePath: value@bar is window-independent, so kickPrebuild's pull and
              // render's pull give the same values, and encodeMultiRel is deterministic. A locked line is always sync.
              const d = (!locked && preHit && !def.offset) ? preHit.byColor[myIdx] : linePath(drawSamples, rdr(arr), frame.emitE);   // L3 : ligne overlay (ema…) en localE ; offset → bypass prebuild (le prebuilt n'est pas décalé)
              if (!d) continue;
              byClass.set(sd.cssClass, (byClass.get(sd.cssClass) || '') + d);
            }
            // Label de droite (batch A) : period STATIQUE de la série (les 4 EMA fixes
            // by design) sinon period LIVE du cfg pour les mono-séries tunables ;
            // multi-séries sans period (gmma/canaux/triple) → AUCUN label (sinon
            // 12 <text>undefined</text> superposés pour gmma).
            const pvRaw = sd.period != null ? sd.period
              : (def.series.length === 1 ? cfg.period : null);
            const pv = pvRaw != null ? Math.round(pvRaw) : null; // arrondi : le label suit la courbe (LOW0)
            if (pv != null) {
              // L3 chrome-follow (review HIGH-1) : on stocke l'ARRAY (≠ la valeur FIGÉE du build) → relabelPrice
              // re-LIT la valeur au viewEnd COURANT au fast path ⟹ le label suit le BOUT de la ligne EMA (pas le
              // bar de build, sinon position périmée 100-260 px). arr couvre l'overscan ⟹ lecture valide au nouveau
              // bord ; visibilité + NaN + dé-chevauchement (MEDIUM9 : MA convergentes) (re)calculés dans buildMaLabels.
              // déféré (P2) — la pastille de période d'un overlay mono-série (ema…) prend la COULEUR de SON
              // instance (vars['--ind-color'], idem la ligne) ⇒ parité avec les jeux (.ema20/50/100/200
              // colorées) au lieu d'un label noir. fill null si pas de couleur par-instance (instance #1 canon /
              // pas de cfg.color) ⇒ aucun style inline ⇒ DOM par défaut inchangé (chart.html vol+macd : 0 ema → 0 impact).
              maLabels.push({ arr, txt: String(pv), cls: sd.cssClass, kind: 'ma', fill: vars['--ind-color'] || null });
            }
          }
          for (const [cls, d] of byClass) {
            // data-inst-key : lets the 3D overlay-hide target THIS instance's path (`[data-inst-key].cls`) so a locked
            // sibling sharing the class isn't collaterally hidden (chart-3d/overlay-source). Inert in 2D.
            postPan += `<path class="ema ${cls}" ${keyAttr}${instStyle} fill="none" d="${d}" stroke-linecap="round" stroke-linejoin="round"/>`;
          }
          postPan += markerEls;                              // markers DEVANT les lignes/bougies
          // E7 — les labels de niveau (P/R1/S1…) sont collectés dans maLabels (groupe GLOBAL) et
          // émis APRÈS la boucle, dé-chevauchés conjointement avec les MA (cf. fin de renderInto).
        } else {
          // ── pane: data-space lines + histogram, pixel-space ref lines + label ──
          const panes = PANES;
          const k = paneIdxByKey.get(key) ?? -1;   // les valeurs de la Map sont des indices de pane (≥0, jamais nullish) → `?? -1` ≡ l'ancien has()?get():-1 (lookup unique, k:number)
          if (k < 0) continue;
          const top = paneTop(panes, k, frame.padT, frame.chartH);
          const h = panes[k].h;

          if (def.paneScale === 'ribbon') {
            // E5 — RUBAN catégoriel (chop zone) : colonnes pleine-hauteur, couleur = ZONE.
            // Pas d'axe Y (la valeur de série = un INDICE de zone, pas une grandeur), pas de
            // refLine. Une couleur = UN <path> de rects fusionnés (idiome merge du moteur,
            // jamais 1 nœud/barre). En prePan/.chart-pan → ride le pan fast-path.
            const arr = col(key, def.series[0].name);
            if (arr) {
              const SN = frame.snapUnit || 0;
              const snapL = SN ? (v: number) => Math.round(v / SN) * SN : (v: number) => v;
              const snapW = SN ? (v: number) => Math.max(SN, Math.round(v / SN) * SN) : (v: number) => v;
              const SNY = frame.snapYUnit || 0;
              const snapY = SNY ? (v: number) => Math.round(v / SNY) * SNY : (v: number) => v;
              const yT = snapY(top), hR = SNY ? Math.max(SNY, snapY(top + h) - yT) : h; // 2 bords snappés → hauteur
              const byZone = new Map();
              for (const s of samples) {
                const z = at(arr, s.repIdx);
                if (!Number.isFinite(z)) continue;
                const zi = z | 0;
                // RUBAN = bande CONTINUE : cellule = SLOT plein (pas la largeur de corps 0.8) → voisins jointifs.
                const span = (s.hi - s.lo + 1) * frame.emitSlot;
                const xl = snapL(s.x - span / 2), wS = snapW(span);
                byZone.set(zi, (byZone.get(zi) || '') + `M${xl.toFixed(1)} ${yT.toFixed(1)}h${wS.toFixed(1)}v${hR.toFixed(1)}h${(-wS).toFixed(1)}z`);
              }
              for (const [zi, d] of byZone) chromePrePan += `<path class="${def.series[0].cssClass} z${zi}" ${keyAttr}${instStyle} d="${d}"/>`;   // étape 5: data-inst-key (pane ribbon twin)
            }
            // label INTERACTIF (uniforme) ; le ruban n'a ni refLine ni échelle → on saute le reste
            if (def.paneLabel) labels += paneLabelSvg(def, cfg, key, frame.padX, (top + 12).toFixed(1));
            paneOut.push({ key, top, h, vMin: null, vMax: null, paneScale: 'ribbon' });   // étape 5: ribbon = categorical, no Y band
            continue;
          }
          const mid = top + h / 2; // (échelles non-ruban seulement)
          let yOfRaw: (v: number) => number;
          let paneVMin = NaN, paneVMax = NaN;   // étape 5: the [vMin,vMax] band yOfRaw maps through — captured per scale below → mode3d's pane Viewport (byte-parity)
          if (def.paneScale === 'fixed') {
            // R4a — échelle FIXE déclarée au registre (paneRange [min,max] : RSI/stoch 0-100,
            // Williams %R −100..0) : mapping linéaire statique, AUCUN scan de fenêtre, et pas
            // de garde absMax — un pane à données toutes-NaN (mfi sans volume) rend quand même
            // son chrome (refLines + label), comme un pane vide TradingView.
            const [rLo, rHi] = def.paneRange;
            yOfRaw = (v) => top + 4 + ((rHi - v) / (rHi - rLo)) * (h - 8); // 4px inset = the engine's pane breathing room
            paneVMin = rLo; paneVMax = rHi;   // étape 5
          } else {
            // échelles AUTO sur la fenêtre VISIBLE — un seul scan lo/hi partagé
            // (arrays bound ONCE before the scan — un seul lookup clé par série, pas par cellule)
            const paneArrs = def.series.map((sd: any) => col(key, sd.name));
            let lo = Infinity, hi = -Infinity;
            for (let i = frame.geom.viewStart; i <= frame.geom.viewEnd; i++) {
              for (const arr of paneArrs) {
                const v = arr && at(arr, i);
                if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
              }
            }
            if (!(hi >= lo)) continue;             // aucune donnée finie dans la fenêtre
            if (def.paneScale === 'auto-minmax') {
              // R4b — échelle [min,max] des données : pour les séries NON zéro-centrées
              // (ATR ≥ 0, OBV cumulatif…) l'absmax gâcherait la moitié du pane (zéro
              // forcé au centre). Série PLATE → bande artificielle ±1 autour de la valeur.
              if (hi === lo) { hi = lo + 1; lo = lo - 1; }
              const span = hi - lo, hiC = hi;
              yOfRaw = (v) => top + 4 + ((hiC - v) / span) * (h - 8);
              paneVMin = lo; paneVMax = hi;   // étape 5
            } else {
              // auto-absmax : échelle symétrique zéro-centrée. max(|lo|,|hi|) ≡ max|v|
              // du scan absolu (les extrêmes absolus sont atteints aux bornes —
              // byte-identique, goldens re-prouvés).
              const absMax = Math.max(Math.abs(lo), Math.abs(hi));
              if (!(absMax > 0)) continue;
              yOfRaw = (v) => mid - (v / absMax) * (h / 2 - 4);  // même inset 4px
              paneVMin = -absMax; paneVMax = absMax;   // étape 5: symmetric zero-centred band
            }
          }
          // clampé ±2·h hors du pane (le bug du flou : v offscreen > absMax visible → y explose
          // → bbox de couche → downscale GPU ; les bornes sont loin hors du clip → pixels
          // visibles inchangés)
          const yLo = top - 2 * h, yHi = top + 3 * h;
          const yOf = (v: number) => { const y = yOfRaw(v); return y < yLo ? yLo : (y > yHi ? yHi : y); };
          const paneAxis = paneAxisFor(def.paneScale, def.refLines);   // ph.4: the §8 axis payload rides the SAME record (DI seam — mode3d consumes it registry-free)
          paneOut.push({ key, top, h, vMin: paneVMin, vMax: paneVMax, paneScale: def.paneScale, axis: paneAxis });   // étape 5: this pane WILL render (past the no-data/absMax guards) → record its band+rect for mode3d
          let paneEls = '';
          // #14b sorte G : la couleur par-barre d'un plot flux { color: }, indexée par barre entière
          // comme les bougies (def.barColors). null quand le def n'a pas de canal ⇒ le rendu
          // par-défaut ci-dessous est BYTE-IDENTIQUE (goldens). Alpha 0 (na) = pas d'override →
          // retombe sur la classe de base. S11 : le régime vit dans `colorReader` — et le « un u32
          // ne round-trip pas en f32 » qui justifiait le hors-ECOLS est levé par le découpage 24/8
          // (indicators/color-split.ts), pas contourné.
          const colorAt = colorReader(inst, def, key, locked, cfg);   // S11 : un LECTEUR, pas un tableau — le régime est invisible aux sites (voir colorReader)
          for (const sd of def.series) {
            const arr = col(key, sd.name);
            if (!arr) continue;
            // déféré #1 (suite) — show-flags PAR-INSTANCE (macd) : hôte autoritaire. Le cfg porte
            // showLines/showHistogram (déclarés UNIQUEMENT par le macd) → on SAUTE l'émission de
            // cette série quand son drapeau est false, par instance. css-vars.js ne touche plus la
            // classe svg-level macd-hide-* sur le chart (svg._indSolid) → un 2e macd honore SON
            // toggle, et le #1 ne masque plus le sien. Défaut true/absent → on émet TOUT (DOM par
            // défaut inchangé → goldens byte-stables). Borné au macd : un indic sans ces clés passe.
            if (cfg && sd.type === 'histogram' && cfg.showHistogram === false) continue;
            if (cfg && sd.type === 'line' && cfg.showLines === false) continue;
            if (sd.type === 'histogram') {
              const SN = frame.snapUnit || 0;                              // snapping device (même règle que histPath)
              const snapL = SN ? (v: number) => Math.round(v / SN) * SN : (v: number) => v;
              const snapW = SN ? (v: number) => Math.max(SN, Math.round(v / SN) * SN) : (v: number) => v;
              const SNY = frame.snapYUnit || 0;                            // snap Y device (netteté §11 — même règle que histPath)
              const snapY = SNY ? (v: number) => Math.round(v / SNY) * SNY : (v: number) => v;
              if (colorAt) {
                // §14b G : bucket-par-COULEUR explicite (flux) au lieu des 4 nuances de thème — 1 <path>
                // fill inline / couleur distincte (idiome merge du moteur). Barre entière du bucket LOD
                // (repIdx) comme barColorAt(Math.round) des bougies. na (alpha 0) → classe de base (sans override).
                const byColor = new Map<number, string>();
                for (const s of drawSamples) {
                  const v = at(arr, s.repIdx);
                  if (!Number.isFinite(v) || v === 0) continue;
                  const y = v > 0 ? yOf(v) : mid;
                  const hh = Math.abs(yOf(v) - mid);
                  if (!(hh > 0)) continue;
                  const xl = snapL(s.x - s.bw / 2), wS = snapW(s.bw);
                  const yS = snapY(y), hhS = SNY ? Math.max(SNY, snapY(y + hh) - yS) : hh;
                  const c = colorAt(s.repIdx);
                  byColor.set(c, (byColor.get(c) || '') + `M${xl.toFixed(1)} ${yS.toFixed(1)}h${wS.toFixed(1)}v${hhS.toFixed(1)}h${(-wS).toFixed(1)}z`);
                }
                for (const [c, d] of byColor) paneEls += (c & 255) === 0
                  ? `<path class="${sd.cssClass}" ${keyAttr}${instStyle} d="${d}"/>`
                  : `<path class="${sd.cssClass} flux-barcolor" ${keyAttr} style="${rgbaCssFill(c)}" d="${d}"/>`;
              } else {
                // baseline = mid : propre à l'échelle zéro-centrée auto-absmax (macd). Aucune
                // entrée 'fixed' n'a d'histogramme aujourd'hui — un futur en voudrait yOf(0).
                // the engine's 4-shade modulation: rising-vs-previous picks bright/dark
                const shades: Record<string, string> = { 'up-bright': '', 'up-dark': '', 'dn-bright': '', 'dn-dark': '' };
                // seeded from the bar BEFORE the rendered range + updated unconditionally —
                // the engine's exact walk (else the left edge mis-shades when panned)
                let prevRaw = frame.renderStart > 0 ? at(arr, frame.renderStart - 1) : NaN;
                for (const s of drawSamples) {
                  const v = at(arr, s.repIdx);
                  const prev = Number.isFinite(prevRaw) ? prevRaw : 0;
                  prevRaw = v;
                  if (!Number.isFinite(v) || v === 0) continue;
                  const y = v > 0 ? yOf(v) : mid;
                  const hh = Math.abs(yOf(v) - mid);
                  if (!(hh > 0)) continue;
                  const rising = v > prev;
                  // 'delta' (AO/Bill Williams) : couleur = montée/descente vs barre précédente, peu importe le signe.
                  // défaut (MACD) : signe d'abord, puis nuance bright/dark selon la montée — la ligne zéro a un sens.
                  const cls = sd.histColorMode === 'delta'
                    ? (rising ? 'up-bright' : 'dn-bright')
                    : (v >= 0 ? (rising ? 'up-bright' : 'up-dark') : (rising ? 'dn-dark' : 'dn-bright'));
                  const xl = snapL(s.x - s.bw / 2), wS = snapW(s.bw);
                  const yS = snapY(y), hhS = SNY ? Math.max(SNY, snapY(y + hh) - yS) : hh;   // deux bords puis hauteur (yOf déjà clampé ±2·h)
                  shades[cls] += `M${xl.toFixed(1)} ${yS.toFixed(1)}h${wS.toFixed(1)}v${hhS.toFixed(1)}h${(-wS).toFixed(1)}z`;
                }
                for (const cls in shades) { if (shades[cls]) paneEls += `<path class="${sd.cssClass} ${cls}" ${keyAttr}${instStyle} d="${shades[cls]}"/>`; }   // étape 5: data-inst-key (pane histogram twin)
              }
            } else if (colorAt) {
              // §14b G : ligne colorée par-barre — chaque segment [préc→i] prend la couleur de la barre
              // i (arrivée) ; bucket-par-couleur (1 <path> stroke inline / couleur). Même lecteur mip que
              // le chemin par défaut (rdr) ⇒ mêmes points. na (alpha 0) → classe de base (sans override).
              const readV = rdr(arr);
              const byColor = new Map<number, string>();
              let px = NaN, py = NaN;
              for (const s of drawSamples) {
                const v = readV(s.repIdx);
                const y = Number.isFinite(v) ? yOf(v) : NaN;
                if (Number.isFinite(px) && Number.isFinite(y)) {
                  const c = colorAt(s.repIdx);
                  byColor.set(c, (byColor.get(c) || '') + `M${px.toFixed(1)} ${py.toFixed(1)}L${s.x.toFixed(1)} ${y.toFixed(1)}`);
                }
                if (Number.isFinite(y)) { px = s.x; py = y; } else { px = NaN; py = NaN; }
              }
              for (const [c, d] of byColor) paneEls += (c & 255) === 0
                ? `<path class="${sd.cssClass}" ${keyAttr}${instStyle} fill="none" d="${d}" stroke-linecap="round" stroke-linejoin="round"/>`
                : `<path class="${sd.cssClass} flux-barcolor" ${keyAttr} fill="none" style="${rgbaCssStroke(c)}" d="${d}" stroke-linecap="round" stroke-linejoin="round"/>`;
            } else {
              const d = linePath(drawSamples, rdr(arr), yOf);
              if (d) paneEls += `<path class="${sd.cssClass}" ${keyAttr}${instStyle} fill="none" d="${d}" stroke-linecap="round" stroke-linejoin="round"/>`;   // étape 5: data-inst-key → mode3d's instance-scoped overlay-hide can swap this pane line for its WebGPU twin
            }
          }
          chromePrePan += paneEls;
          const cw = frame.geom.cw || 0;
          // ph.4 §8 — the PER-PANE Y AXIS: the registry refs + the nice ladder speak through the
          // ONE price-axis generator (pane-axis.ts resolves the kind voice; priceTicks arbitrates
          // strength + label thinning on the pane's own y map). REF lines/labels keep the shipped
          // classes, label voice and 1px snap byte-for-byte (ascending order now); the LADDER adds
          // the §2-styled faint pane gridlines (0.5 snap, .pane-grid marks them for the 3D-mode
          // chrome hide) + gutter value labels (.pane-tick, the fmtPaneValue voice). The pane-bound
          // guard survives: on an AUTO scale a data-space ref (cci ±100) is dropped by the
          // generator's band filter, and the clamp backstop keeps anything odd out of the plot.
          if (paneAxis && paneVMax > paneVMin) {
            const paneTicks = priceTicks({
              lo: paneVMin, hi: paneVMax, mode: 'linear', posY: yOf,
              heightPx: h - 8, minLabelPx: paneAxis.minLabelPx,
              ladder: paneAxis.ladder ? undefined : false, refs: paneAxis.refs, fmt: paneAxis.fmt,
              refLabelGapPx: 0,   // review p1 MED: refs are SEMANTIC thresholds — at flat every
              // non-zero registry threshold stays labeled (the shipped stance; ADX 25+40 sit
              // 10.8px apart at max pane height and BOTH must voice). The ladder still yields
              // to their occupancy; under tilt the 3D emitter keeps the §3 projected de-overlap.
            });
            for (const t of paneTicks) {
              if (t.y < top || t.y > top + h) continue;
              const isRef = t.strength === 2;
              // an AUTO-PROMOTED zero (a minmax band crossing 0 — OBV/KDJ — with no registry
              // refLine) speaks the shipped PANE-ZERO voice: its class, line-only (§8's
              // emphasized baseline; a labelled « 0 » would break the pane zero-mute stance)
              const promotedZero = isRef && t.cls == null;
              const yS = frame.snapLine ? frame.snapLine(t.y, isRef ? 1 : 0.5).toFixed(2) : t.y.toFixed(1);
              const cls = t.cls ?? (isRef ? 'pane-zero' : t.strength === 1 ? 'grid-line grid-line--major pane-grid' : 'grid-line pane-grid');
              labels += `<line class="${cls}" x1="${frame.padX}" y1="${yS}" x2="${(cw - frame.padR).toFixed(1)}" y2="${yS}"/>`;
              if (t.keptLabel && !promotedZero) {
                // TEXT-UNIFY S-D.2b — the pane-ref VALUE labels move to the GPU lane under the
                // gpu voice (8px mono, text-color @ 0.4 — the .pane-ref-label CSS values; the
                // caller resolves the color u32 and hands them with the axis set). The ladder
                // LINES stay SVG (the gridline stance); the svg voice is byte-identical.
                // `kind` is the GPU-voice twin of the class the svg branch writes on the next line —
                // the two voices must stay distinguishable the same way, or an assertion about a
                // REF label silently accepts a plain tick with the same digits.
                if (gpuText) paneRefText!.push({ text: t.label, kind: isRef ? 'pane-ref' : 'pane-tick', x: cw - frame.padR + 3, y: parseFloat(yS) + 3, anchor: 'start', sizePx: 8, weight: 400, color: 0, opacity: 0.4 });
                else labels += `<text class="pane-ref-label${isRef ? '' : ' pane-tick'}" x="${(cw - frame.padR + 3).toFixed(1)}" y="${(parseFloat(yS) + 3).toFixed(1)}">${t.label}</text>`;
              }
            }
          }
          // chaque pane porte ses propres params + l'affordance dblclic UNIFORME (data-inst-key →
          // popup générique de CETTE instance) : tout indicateur de pane s'ouvre comme le MACD, plus
          // de cas particulier `def.id === 'macd'`. Les réglages restent aussi accessibles via la légende.
          if (def.paneLabel) labels += paneLabelSvg(def, cfg, key, frame.padX, (top + 12).toFixed(1));
        }
      }
      // L3 — labels du bord droit (périodes MA 'ma' + niveaux pivots 'level') = chrome ANCRÉ-PRIX : émis dans
      // LEUR PROPRE groupe .ma-labels, RÉ-ÉMIS au fast path Y-follow via relabelPrice(pyNow) (idiome buildTicks)
      // → ils SUIVENT l'axe au lieu de figer. La clôture (re)projette sur py, filtre la visibilité, dé-chevauche
      // GLOBALEMENT (stackLabels — MA + pivots tous indicateurs confondus) puis émet. Ne MUTE PAS maLabels (copie
      // vis) → ré-exécutable. Byte-identique au build (py = frame.py) → golden par défaut inchangé.
      // ③-D2: ONE model, TWO voices (the S-B pattern). The projection + visibility filter +
      // global de-overlap happen once; the SVG serializer and the lane emitter both read the
      // SAME rows, so a label can never sit at two different places depending on the backend.
      const maLabelRows = (py: YProject, viewEnd: number) => {
        if (!maLabels.length) return null;
        const top = frame.padT, bot = frame.padT + frame.chartH, ve = Math.min(viewEnd, nBars - 1);
        const vis = [];
        // re-LIT la valeur de l'indicateur au viewEnd COURANT (arr couvre l'overscan) → la valeur SUIT le bord
        // droit ; au build ve = frame.geom.viewEnd ⟹ même valeur qu'avant ⟹ byte-identique (golden défaut inchangé).
        for (const L of maLabels) { const v = at(L.arr, ve); const y = py(v); if (y >= top && y <= bot) vis.push({ y, txt: L.txt, cls: L.cls, kind: L.kind, fill: L.fill }); }
        if (!vis.length) return null;
        stackLabels(vis, top + 6, bot - 2, 11);
        return { lx: (frame.geom.cw ? frame.geom.cw : 0) - frame.padR - 4, rows: vis }; // x brut (parité golden, inchangé)
      };
      const buildMaLabels = (py: YProject, viewEnd: number) => {
        const m = gpuText ? null : maLabelRows(py, viewEnd);   // the gpu voice mutes the <text> — one voice at a time
        if (!m) return '';
        let s = '';
        for (const L of m.rows) {
          s += L.kind === 'level'
            ? `<text class="pivot-label ${L.cls}" x="${m.lx.toFixed(1)}" y="${(L.y + 3).toFixed(1)}" text-anchor="end">${L.txt}</text>`
            : `<text class="ema-label ${L.cls}"${L.fill ? ` style="fill:${escapeHtml(String(L.fill))}"` : ''} x="${m.lx}" y="${(L.y + 4).toFixed(1)}" text-anchor="end">${L.txt}</text>`;
        }
        return s;
      };
      // the lane twin. Sizes/weights/tracking mirror chart.css EXACTLY (.pivot-label 9px/600 at
      // 0.02em, .ema-label 10px/600 at 0.04em) and the baseline is the same y the <text> carried
      // — the SVG dy was already baked into these numbers, not a separate attribute.
      const maTextLabels = (py: YProject, viewEnd: number): OnChartLabel[] => {
        const m = maLabelRows(py, viewEnd);
        if (!m) return [];
        const out: OnChartLabel[] = [];
        for (const L of m.rows) {
          const level = L.kind === 'level';
          out.push({
            text: L.txt, kind: level ? 'chart-level' : 'chart-ma', cls: level ? `pivot-label ${L.cls}` : `ema-label ${L.cls}`,
            x: m.lx, y: L.y + (level ? 3 : 4), anchor: 'end',
            sizePx: level ? 9 : 10, weight: 600, letterSpacingEm: level ? 0.02 : 0.04,
            color: L.fill ? parseCssColorU32(L.fill, 0xffffffff) : 0,   // an inline --ind-color wins; 0 ⇒ the caller resolves the class
          });
        }
        return out;
      };
      // L3 (H2) — labels VAH/POC/VAL = chrome ANCRÉ-PRIX (texte, NE PEUT scaler dans .vp-space sans déformer la police) :
      // LEUR groupe .vp-tags, RÉ-ÉMIS au fast path Y-follow via relabelVp(pyNow) (idiome buildMaLabels) → ils SUIVENT l'axe
      // avec leurs lignes. La clôture re-projette le PRIX FIGÉ (data gelée au geste) sur py, filtre la visibilité, dé-chevauche
      // puis émet. Ne MUTE PAS vpTags (copie vis) → ré-exécutable. Le TEXTE (prix) est byte-identique au build ; la POSITION =
      // py(prix) = la VRAIE projection autoscale du prix (≠ ex-émission pixel-directe de ≤0,1 px : le round-trip yToPrice∘py
      // n'est pas l'identité f64 — invisible, intentionnel, aucun golden VPVR). Multi-instances dé-chevauchées par COLONNE x
      // (revue P1/L2). Aucune VPVR ⟹ '' (groupe vide, no-op fast path).
      const vpTagRows = (py: YProject) => {
        if (!vpTags.length) return null;
        const top = frame.padT, bot = frame.padT + frame.chartH;
        const vis = [];
        for (const t of vpTags) { const y = py(t.price); if (y >= top && y <= bot) vis.push({ y, txt: t.txt, x: t.x, anchor: t.anchor }); }
        if (!vis.length) return null;
        // dé-chevauchement PAR COLONNE x : des tags au MÊME bord se chevauchent (à dé-empiler), à des bords OPPOSÉS non
        // (2 instances side gauche/droite ne doivent pas se pousser). 1 instance ⟹ 1 colonne ⟹ MÊME empilement qu'avant H2.
        const byX = new Map<number, typeof vis>();
        for (const t of vis) { const g = byX.get(t.x); if (g) g.push(t); else byX.set(t.x, [t]); }
        for (const g of byX.values()) stackLabels(g, top + 6, bot - 2, 10); // dé-chevauche (gap ≈ police 9px), comme au build
        return byX;
      };
      const buildVpTags = (py: YProject) => {
        const byX = gpuText ? null : vpTagRows(py);   // the gpu voice mutes the <text>
        if (!byX) return '';
        let s = '';
        for (const g of byX.values()) for (const t of g) s += `<text class="vp-tag" x="${t.x}" y="${(t.y + 3).toFixed(1)}" text-anchor="${t.anchor}">${t.txt}</text>`;
        return s;
      };
      // the lane twin — .vp-tag is plain mono 9px with NO halo and no tracking (chart.css)
      const vpTextLabels = (py: YProject): OnChartLabel[] => {
        const byX = vpTagRows(py);
        if (!byX) return [];
        const out: OnChartLabel[] = [];
        for (const g of byX.values()) for (const t of g) out.push({ text: t.txt, kind: 'chart-vp', cls: 'vp-tag', x: t.x, y: t.y + 3, anchor: t.anchor as 'start' | 'end', sizePx: 9, weight: 400, color: 0 });
        return out;
      };
      // widen-consumers: price-anchored labels build at the DISPLAY py under a compare widen
      // (the candles pack there); the relabel closures receive the caller's pyDisp on the fast path
      return { pricePrePan, chromePrePan, postPan, labels, vpGeom, vpLabels: buildVpTags(frame.displayPy ?? frame.py), relabelVp: buildVpTags,
        priceLabels: buildMaLabels(frame.displayPy ?? frame.py, frame.geom.viewEnd), relabelPrice: buildMaLabels, paneRefText,
        // ③-D2 — null under the svg voice: not one row is built, so an unflipped chart pays nothing
        priceText: gpuText ? maTextLabels(frame.displayPy ?? frame.py, frame.geom.viewEnd) : null, relabelPriceText: gpuText ? maTextLabels : null,
        vpText: gpuText ? vpTextLabels(frame.displayPy ?? frame.py) : null, relabelVpText: gpuText ? vpTextLabels : null };
    },

    reRender: port.reRender,

    /** Release off-thread resources (the path-prebuilder's module Worker + the compute engine's worker).
     * Called from chart.destroy() so a createChart→pan→destroy cycle never leaks a running worker thread. */
    dispose() { prebuilder.dispose(); prebuilt = null; engine.dispose(); mtf.dispose(); },
  };
}

// A pane indicator's title label. UNIFORM across EVERY pane : interactive (carries data-inst-key +
// the dblclick affordance) so the chart opens the generic per-instance param popup on dblclick of ANY
// pane (chart/index.js delegates on text.pane-label), not just MACD. `data-inst-key` pins the exact
// instance (two MACDs no longer share one opener).
// ⚠ def.label/paneLabel are NOT trusted: a Flux def composes them from AUTHORED text (the `title:`
// override, and the string label of a `mark`/`alert` — src/flux/display/indicator.ts; an `as` alias
// is an Ident and cannot carry these), and the result is concatenated into markup that
// chart/render.ts assigns to svg.innerHTML. A `<` in a label used to close the <text> element and
// inject one. A `"` used to terminate the aria-label attribute early and let the remainder be read
// as attributes — reachable two ways: ORDINARY source text carries quotes (`series("BTC-USD")`,
// `@ "1h"`, which also truncated the label for screen readers), and a single-quoted literal carries
// one directly (`title: 'x" onload=...'` — the lexer accepts BOTH delimiters). Every interpolated
// value goes through escapeHtml; do not reason about what the lexer supposedly forbids.
// (The games/editor MACD pane is rendered by chart-render.js with its own .macd-label wiring — separate.)
/** @param def  registry def (paneLabel/label) @param cfg  this instance's params @param key
 *  @param x @param y */
export function paneLabelSvg(def: any, cfg: any, key: string, x: number | string, y: number | string): string {   // exporté pour le test (patron stackLabels) : ce balisage est une frontière de sécurité
  // escapeHtml = l'échappeur PARTAGÉ de chart-ui (le plus strict : lui seul couvre aussi `'`),
  // préféré à une variante locale de plus. Appliqué inconditionnellement : la nécessité vient de
  // ce que le PUITS est du balisage, pas de la provenance ; sur un label natif ASCII c'est un no-op
  // (vérifié : aucun des 84 defs du registre ne porte `< > & " '`).
  // `key` dérive de `opts.id`, que l'API de compilation reçoit de l'HÔTE (mesuré : un id forgé
  // atteint bien la clé) : s'appuyer sur « c'est machine-généré » serait réinstaller l'hypothèse de
  // confiance que ce correctif réfute — les 23 sites `data-inst-key` de ce fichier l'échappent donc.
  // `x`/`y` NON : ce sont des coordonnées, produites par les DEUX appelants internes en nombre ou
  // via toFixed — les échapper serait de l'ajout spéculatif sur un chemin de rendu.
  // ⚠ la fonction est EXPORTÉE (pour le test) : sa signature admet `string` en position
  // d'attribut. Un appelant hors de ce fichier devrait donc passer des nombres, ou la règle ①
  // ci-dessus s'appliquerait à lui.
  return `<text class="pane-label" x="${x}" y="${y}" ${instKeyAttr(key)}`
    + ` aria-label="Réglages ${escapeHtml(def.label)} — double-clic pour ouvrir">`
    // cfg pré-clampé aux bornes du registre → le label affiche la valeur EFFECTIVE (≡ la série tracée).
    + `<title>Double-clic pour ouvrir les réglages</title>${escapeHtml(def.paneLabel(clampCfg(def, cfg)))}</text>`;
}

// volume of one LOD sample: bucket sum over [lo..hi] at K>1, raw at K=1 (our frames pass vol:null,
// so the host sums from the source column using the bucket bounds carried on the sample).
function sumVol(vol: ArrayLike<number>, s: Sample): number {
  if (s.lo === s.hi) return vol[s.lo];
  let v = 0;
  for (let i = Math.max(0, s.lo); i <= s.hi && i < vol.length; i++) v += vol[i];
  return v;
}
