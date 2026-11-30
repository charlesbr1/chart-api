// src/chart/color-cols.ts — identité stable + révision (`rev`) des cols HOST des canaux couleur
// flux (#14b : def.barColors — recoloration des bougies — et def.perBarColor — série colorée
// par-barre).
//
// POURQUOI : runFor (flux/display/indicator.ts) mémoïse le run du dag par (identité cols, rev,
// cfg) — opt-in STRICT par `cols.rev: number` (sans rev, AUCUN cache : une mutation synchrone
// entre deux compute est un usage légal). Le host passait un littéral FRAIS sans rev à chaque
// render ⇒ cacheable=false ⇒ run COMPLET du dag par render et par canal — le dernier chemin flux
// non-mémoïsé du chart (les pulls de séries passent par les cols du moteur, déjà rev-portées).
//
// CONTRAT DE FRAÎCHEUR (le seul hasard de correction : un rev en retard = couleurs en retard) :
// rev DOIT bumper à CHAQUE mutation du contenu. L'oracle est complet par construction :
//   · les colonnes sont des TypedArrays à longueur FIXE ⇒ tout reshape / reload / asset-switch
//     RÉALLOUE ⇒ changement d'identité de colonne (comparé ici à chaque lecture) ;
//   · la SEULE écriture in-place du chart est live.ts combine() (couture + tail), qui bumpe
//     bars.__liveGen à chaque passage — le stamp que precompute() consomme déjà pour exactement
//     ce problème (identité stable, contenu mouvant).
// Lire (identités, __liveGen) à CHAQUE appel rend le provider indépendant de l'ordre
// precompute()/render() : la détection est au point de lecture, jamais différée.
//
// FORME : un wrapper par STORE (WeakMap par identité de `bars`) — deux stores qui alternent
// (préview TF ↔ principal) gardent chacun le leur (pas de thrash de rebuild), et la GC récupère
// tout avec le store. rev est monotone PAR PROVIDER : jamais réutilisé après un rebuild, donc pas
// d'ABA — une identité recyclée ne peut pas ressusciter une entrée (cols, rev) du memo.

/** Les cols HOST rev-portées (la forme HostCols de flux/display/indicator.ts + rev). */
export interface ColorCols {
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array | null;
  timeAt: ((i: number) => number) | null;
  rev: number;
}

/** Le sous-ensemble de ChartSeries lu ici (`bars` = BarStore SoA, colonnes privées → any). */
interface ColorSeries { bars: any, timeAt?: ((i: number) => number) | null }

/**
 * Fabrique le fournisseur de cols couleur d'UN host (un par createIndicatorsHost — l'état ne
 * fuit jamais entre charts). Retour d'identité STABLE tant que (identités de colonnes, timeAt)
 * tiennent ; rev bumpé quand __liveGen a tourné (mutation in-place à identités stables).
 */
export function createColorColsProvider(): (series: ColorSeries) => ColorCols {
  const byStore = new WeakMap<object, { cols: ColorCols, gen: number }>();
  let rev = 0;
  return (series: ColorSeries): ColorCols => {
    const bars = series.bars;
    const timeAt = series.timeAt || null;
    const volume: Float64Array | null = bars.vol || null;
    const gen: number = bars.__liveGen !== undefined ? bars.__liveGen : -1;
    const e = byStore.get(bars);
    if (e && e.cols.open === bars.o && e.cols.high === bars.h && e.cols.low === bars.l
          && e.cols.close === bars.c && e.cols.volume === volume && e.cols.timeAt === timeAt) {
      if (e.gen !== gen) { e.gen = gen; e.cols.rev = ++rev; }   // contenu muté in-place → révision
      return e.cols;
    }
    const cols: ColorCols = { open: bars.o, high: bars.h, low: bars.l, close: bars.c, volume, timeAt, rev: ++rev };
    byStore.set(bars, { cols, gen });
    return cols;
  };
}
