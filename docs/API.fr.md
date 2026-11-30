# Guide d’intégration

[Guide in English](API.md) · [Galerie](GALLERY.fr.md) · [Accueil du projet](../README.fr.md)

## Monter un composant

Chargez `dist/chart.css` et importez les fonctions de création depuis `dist/chart-api.js`. Utilisez un élément dimensionné par composant. Chaque fonction renvoie un objet qui pilote son instance. Libérez les graphiques avec `destroy()` et les grilles de données avec `dispose()`. Dans un framework, associez ces appels au montage et au démontage.

Les exemples ci-dessous supposent que la distribution est servie avec la page hôte. Les [déclarations TypeScript](../src/chart/chart-api.d.ts) détaillent les interfaces, les options et les événements.

## Graphiques cartésiens

Choisissez la représentation initiale avec `createChart(host, { type })`, puis utilisez `setType(type, typeParams?)` pour modifier une instance. `setType` renvoie le type actif. Une barre d’outils peut interroger `canSetType` pour vérifier les options que l’instance peut afficher. [Voir le catalogue complet avec captures.](GALLERY.fr.md)

| Représentation | Entrée et liaison |
| --- | --- |
| `candle`, `ohlc`, `hollow`, `hilow`, `heikin`, `hlc` | `setData` avec des barres OHLC. `heikin` construit des barres lissées. `hlc` associe la clôture à la bande haut-bas. |
| `renko`, `pf`, `kagi`, `range`, `tlb` | `setData` avec des barres OHLC. Ces types reconstruisent la série affichée à partir des mouvements de prix. |
| `line`, `step-line`, `line-markers`, `spline`, `area`, `columns` | `setTable(table, { x, y })` pour des valeurs indépendantes, ou `setData` pour les clôtures des barres. |
| `baseline` | `setData` avec des barres OHLC pour remplir la zone de part et d’autre d’un niveau de référence. |
| `scatter`, `bubble` | `setTable` avec `x` et `y`. Les bulles prennent aussi une taille `size` positive ou nulle pour chaque point. |
| `bar` | `setTable` avec `x` catégoriel et `y` numérique. Une ligne par catégorie, dans l’ordre d’affichage. |
| `area-range` | `setTable` avec `x`, `lo` et `hi`. Avec des barres OHLC, le graphique représente l’enveloppe haut-bas. |
| `box` | `setBoxes` avec `{ category, min, q1, median, q3, max }` par catégorie, dans l’ordre statistique croissant. |
| `heatmap`, `surface` | `setHeatGrid` avec une grille d’intensité concaténée par ligne, ou `setTable` avec une ligne par cellule et les canaux `x`, `y` et `value`. |

### Barres OHLCV et flux

Passez à `setData` les champs `time`, `open`, `high`, `low`, `close` et éventuellement `volume`. Indiquez les dates en **secondes Unix**, dans l’ordre croissant. Utilisez `appendBars` pour un lot strictement postérieur à la dernière barre. La méthode lève une exception si l’ordre est invalide ou si un changement d’actif ou d’unité de temps est en cours. Utilisez `setData` pour remplacer le jeu de données. Une application qui charge des données par actif et unité de temps peut fournir `ChartConfig.dataProvider` et construire les séries du fournisseur avec `buildSeries`.

### Liaison de colonnes typées

`tableOf` assemble des colonnes nommées de même longueur. Utilisez `numericColumn` pour les nombres, `datetimeColumn` pour les dates en **millisecondes Unix**, et `categoricalColumn` pour les chaînes. Les cellules numériques peuvent porter `NaN` pour représenter un trou là où le type l’accepte. La liaison associe les canaux visuels aux noms des colonnes.

```js
import { createChart, datetimeColumn, numericColumn, tableOf } from './dist/chart-api.js';

const chart = createChart(document.querySelector('#graphique'), { type: 'area-range' });
const data = tableOf([
  datetimeColumn('jour', [Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 2), Date.UTC(2026, 0, 3)]),
  numericColumn('bas', [7, 9, 8]),
  numericColumn('haut', [12, 16, 13]),
]);
const result = chart.setTable(data, { x: 'jour', lo: 'bas', hi: 'haut' });
if (!result.ok) console.error(result.errors);
```

Sur un axe ordonné, les valeurs de X doivent être strictement croissantes. Les nuages de points et les bulles acceptent les lignes désordonnées et les valeurs de X répétées. La liaison trie ces lignes. Les grilles thermiques acceptent un échantillon par cellule et des niveaux Y espacés régulièrement. Les méthodes de liaison renvoient `{ ok: true }` ou `{ ok: false, errors }`. `tableOf` lève une exception si la structure de la table est invalide, par exemple si les colonnes ont des longueurs différentes.

### Transformer les prix, régler la vue et la suivre

- Passez dans `typeParams` les paramètres propres à la transformation. Par exemple, `chart.setType('renko', { brickMode: 'fixed', brick: 2 })` construit des briques de deux unités de prix.
- Définissez la fenêtre par indices avec `setVisibleRange`, par dates avec `setVisibleRangeByTime`, ou cadrez l’ensemble avec `fitContent`. `timeScale()` permet de déplacer et de zoomer la fenêtre par indices.
- Choisissez l’échelle de prix avec `setScaleMode`. La méthode accepte `'linear'`, `'log'` et `'percent'`, et renvoie le mode appliqué.
- Suivez `viewportChange`, `typeChange` et `barsAppended` avec `subscribe`. La fonction renvoyée ferme l’abonnement. `getState()` expose la fenêtre visible, le type et la longueur de la série.
- Ajoutez un indicateur intégré avec `chart.addInstance('ema', { period: 20 })`. Utilisez la clé renvoyée avec `updateInstance` et `removeInstance`. `isIndicatorSupported` vérifie la compatibilité avec le type actif. Le [registre des indicateurs](../src/indicators/registry.ts) définit leurs identifiants et réglages.
- Utilisez `setDataLabels`, `setOverlayMarkers`, `setAnnotationLines` et `setAnnotationBands` pour les annotations fournies par l’hôte. Pour le dessin interactif, vérifiez `canSetTool(id)` avant d’activer un outil avec `setTool(id)`. `undo` et `redo` agissent sur l’historique des dessins.

### Grilles thermiques et relief

Fournissez à `setHeatGrid` un tableau de `columns * rows` valeurs. La ligne 0 correspond au niveau Y le plus bas et chaque ligne se lit de gauche à droite. En flux, `appendHeatColumns` accepte une ou plusieurs colonnes de la plus ancienne à la plus récente, avec les niveaux de chaque colonne du bas vers le haut. `updateHeatColumn` remplace sur place la colonne la plus récente. Pour les boîtes à moustaches, `updateLastBox` remplace le dernier résumé à cinq nombres.

`set3DRotation(degrees)` incline la scène et `set3DYaw(degrees)` la fait tourner autour de son axe vertical. Choisissez `surface` pour voir la grille thermique en relief. Lorsque l’inclinaison et la rotation valent zéro, la grille est vue à plat. `list3DZSources()` et `set3DZSource(id)` permettent de lier la profondeur des chandeliers à l’une des séries accessibles sur l’instance. Le moteur contient aussi les représentations expérimentales `scatter-3d` et `line-3d`, en dehors de l’interface publique typée `SeriesTypeId`.

## Graphiques radiaux

Choisissez le type à la création avec `createRadialChart(host, { type })`, puis appelez la méthode d’alimentation correspondante. `hitTest(clientX, clientY)` interroge une position et `getState()` expose l’état. L’option `motion: 'off'` applique les changements sans animation.

| Type | Méthode | Entrée |
| --- | --- | --- |
| `pie`, `donut` | `setData` ou `setTable` | Des valeurs positives ou nulles avec libellés. `setExploded` écarte les parts choisies. `holeFrac` exprime le rayon du trou en fraction du rayon extérieur. |
| `sunburst` | `setTree` | Un identifiant par nœud et un poids par feuille. Le poids d’une branche est calculé à partir de ses descendants. |
| `gauge`, `bullet` | `setGauge` | Une valeur et un intervalle `min`/`max`, avec zones et seuils facultatifs. `bullet` accepte les orientations horizontale et verticale. |
| `funnel`, `pyramid` | `setStages` | Des étapes nommées, dans l’ordre d’affichage du haut vers le bas. |
| `spider` | `setSpider` | Au moins trois axes et une ou plusieurs séries associant une valeur à chaque axe, sur une échelle radiale commune. |
| `polar` | `setPolarGrid`, `setPolarSeries`, ou les deux | Une grille d’intensité par secteur et anneau, des points, lignes, aires et secteurs angulaires, ou leur combinaison. Utilisez `appendPolarColumns` et `updatePolarColumn` pour alimenter la grille en continu. |

```js
import { createRadialChart } from './dist/chart-api.js';

const radial = createRadialChart(document.querySelector('#regions'), {
  type: 'donut', holeFrac: 0.5, motion: 'off',
});
const result = radial.setData([
  { label: 'Nord', value: 44 },
  { label: 'Sud', value: 32 },
  { label: 'Ouest', value: 24 },
]);
if (!result.ok) console.error(result.errors);
```

## Cartes arborescentes et grilles de données

`createTreemapChart` accepte `'squarify'`, `'slice-dice'` ou `'strip'` dans son option `tiling`. Avec `setTree`, donnez un identifiant unique à chaque nœud et une valeur aux feuilles. Dans cette vue, les identifiants servent de libellés. Pour des cellules sur un seul niveau, liez une colonne catégorielle de libellés et une colonne numérique de valeurs avec `setTable(table, { label, value })`. Les deux méthodes renvoient un résultat de validation.

```js
import { createTreemapChart } from './dist/chart-api.js';

const map = createTreemapChart(document.querySelector('#budget'), { tiling: 'squarify' });
const result = map.setTree({
  id: 'Total',
  children: [
    { id: 'Nord', children: [{ id: 'Opérations', value: 32 }, { id: 'Recherche', value: 14 }] },
    { id: 'Sud', value: 20 },
  ],
});
if (!result.ok) console.error(result.errors);
```

`attachDatagrid` réutilise le même modèle `Table` avec des descriptions de colonnes à afficher. Une description contient la clé `key` de la colonne et le titre `title` de son en-tête. La largeur, l’alignement et la précision numérique sont configurables. La grille virtualise ses lignes DOM. Elle fournit `scrollToRow`, `prependRows` et `removeRow`.

```js
import { attachDatagrid, categoricalColumn, numericColumn, tableOf } from './dist/chart-api.js';

const grid = attachDatagrid(document.querySelector('#mesures'), { label: 'Mesures' });
grid.setTable(tableOf([
  categoricalColumn('site', ['Nord', 'Sud']),
  numericColumn('valeur', [18.5, 24.0]),
]), [
  { key: 'site', title: 'Site' },
  { key: 'valeur', title: 'Mesure', decimals: 1, align: 'right' },
]);
```

## Contraintes du navigateur

Les graphiques ont besoin de WebGPU et d’un contexte sécurisé, comme HTTPS ou localhost. La grille utilise le DOM. Pour les graphiques cartésiens, le réglage par défaut `gpuDisplay: 'active'` affiche la vue à plat dans WebGPU. Avec `'deferred'`, la série apparaît après `set3DMode(true)`. `'none'` laisse accessibles les axes SVG, la grille du graphique et les annotations. Abonnez-vous à `3dReady` pour connaître le moment où la première image GPU a été rendue.

Si vous recompilez le module avec un bundler, préservez les URL des workers. Une politique CSP restrictive doit autoriser le script, ses workers et le calcul WebAssembly des indicateurs. Activez `a11y: true` sur les composants compatibles pour bénéficier de leurs fonctions d’accessibilité. L’option cartésienne `localization` accepte les fonctions `priceFormatter` et `timeFormatter`.
