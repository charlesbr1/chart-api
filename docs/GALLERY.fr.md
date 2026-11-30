# Galerie Chart API

[Accueil](../README.fr.md) · [English](GALLERY.md)

Captures du module JavaScript de production dans Chromium avec WebGPU, sur des données synthétiques. Les exemples couvrent les 25 types cartésiens publics, les 9 familles radiales, le treemap, la grille de données et plusieurs variantes de rendu. La grille est rendue en DOM.

Pour manipuler les graphiques, compilez et servez le dépôt, puis ouvrez `http://localhost:8000/examples/gallery.html?lang=fr`. Les [sources de la galerie](../examples/gallery.html) sont dans le dépôt.

- [Graphiques de prix](#graphiques-de-prix)
- [Transformations de prix](#transformations-de-prix)
- [Graphiques cartésiens](#graphiques-cartésiens)
- [Cartes thermiques et relief](#cartes-thermiques-et-relief)
- [Graphiques radiaux et composition](#graphiques-radiaux-et-composition)
- [Hiérarchie et tableaux](#hiérarchie-et-tableaux)
- [Vues expérimentales du moteur](#vues-expérimentales-du-moteur)

## Graphiques de prix

| Aperçu | Aperçu |
| --- | --- |
| **Chandeliers** · `candle`<br>![Chandeliers](gallery/candle.webp)<br>`setData(bars)` · Corps ouverture–clôture et mèches haut–bas. | **Chandeliers en 3D** · `candle`<br>![Chandeliers en 3D](gallery/candle-tilt.webp)<br>`set3DRotation(deg)` et `set3DYaw(deg)` · Les chandeliers en relief selon le volume. |
| **Barres OHLC** · `ohlc`<br>![Barres OHLC](gallery/ohlc.webp)<br>`setData(bars)` · Étendue haut–bas et repères distincts pour l’ouverture et la clôture. | **Chandeliers creux** · `hollow`<br>![Chandeliers creux](gallery/hollow.webp)<br>`setData(bars)` · Les corps de bougie alternent entre contours et aplats. |
| **Barres haut-bas** · `hilow`<br>![Barres haut-bas](gallery/hilow.webp)<br>`setData(bars)` · Trace l’étendue haut–bas sous forme de marque verticale. | **Heikin-Ashi** · `heikin`<br>![Heikin-Ashi](gallery/heikin.webp)<br>`setData(bars)` · Affiche les valeurs Heikin-Ashi lissées, calculées récursivement à partir des barres OHLC. |
| **Bande haut-bas avec clôture** · `hlc`<br>![Bande haut-bas avec clôture](gallery/hlc.webp)<br>`setData(bars)` · Courbe de clôture sur une bande haut–bas. |  |

## Transformations de prix

| Aperçu | Aperçu |
| --- | --- |
| **Renko** · `renko`<br>![Renko](gallery/renko.webp)<br>`setData(bars)` · Les mouvements de prix forment des briques, ici avec `{ brickMode: "fixed", brick: 1.2 }`. | **Points et figures** · `pf`<br>![Points et figures](gallery/pf.webp)<br>`setData(bars)` · Colonnes de X à la hausse et de O à la baisse sur une grille de prix. Retournement de trois cases ici. |
| **Kagi** · `kagi`<br>![Kagi](gallery/kagi.webp)<br>`setData(bars)` · Un tracé d’épaisseur variable après des retournements par seuil. Seuil fixe de 3,5 ici. | **Chandeliers de range** · `range`<br>![Chandeliers de range](gallery/range.webp)<br>`setData(bars)` · Chandeliers reconstruits sur une amplitude de prix fixe de 1,5 dans cet exemple. |
| **Cassure à trois lignes** · `tlb`<br>![Cassure à trois lignes](gallery/tlb.webp)<br>`setData(bars)` · Tracé produit par les cassures au-delà des dernières lignes. Utilise `{ lines: 3 }`. |  |

## Graphiques cartésiens

| Aperçu | Aperçu |
| --- | --- |
| **Courbe** · `line`<br>![Courbe](gallery/line.webp)<br>`setTable` · Relie les valeurs ordonnées de `x` numériques ou temporelles aux valeurs numériques de `y`. | **Courbe en escalier** · `step-line`<br>![Courbe en escalier](gallery/step-line.webp)<br>`setTable` · Maintient une valeur sur chaque intervalle, puis passe à la valeur suivante. |
| **Courbe à marqueurs** · `line-markers`<br>![Courbe à marqueurs](gallery/line-markers.webp)<br>`setTable` · Marque chaque observation `{ x, y }` le long de la courbe. | **Spline** · `spline`<br>![Spline](gallery/spline.webp)<br>`setTable` · Une interpolation de Catmull–Rom qui passe par les observations `{ x, y }`. |
| **Aire** · `area`<br>![Aire](gallery/area.webp)<br>`setTable` · Remplit la région située sous les valeurs `y` reliées. | **Aire autour de la référence** · `baseline`<br>![Aire autour de la référence](gallery/baseline.webp)<br>`setData(bars)` · Deux aplats distinguent les valeurs au-dessus et au-dessous de la première clôture visible. |
| **Bande entre deux séries** · `area-range`<br>![Bande entre deux séries](gallery/area-range.webp)<br>`setTable` avec `{ x, lo, hi }` · Remplit l’espace entre les séries basse et haute. | **Colonnes numériques** · `columns`<br>![Colonnes numériques](gallery/columns.webp)<br>`setTable` avec `{ x, y }` · Colonnes verticales partant de zéro, sur un axe numérique ou temporel. |
| **Colonnes par catégorie** · `bar`<br>![Colonnes par catégorie](gallery/bar.webp)<br>`setTable` avec un `x` catégoriel · Colonnes verticales pour des catégories nommées. Les valeurs signées traversent zéro. | **Boîte à moustaches** · `box`<br>![Boîte à moustaches](gallery/box.webp)<br>`setBoxes(rows)` · Minimum, quartile inférieur, médiane, quartile supérieur et maximum par groupe. |
| **Nuage de points** · `scatter`<br>![Nuage de points](gallery/scatter.webp)<br>`setTable` avec `{ x, y }` · Affiche les échantillons séparément, sans les relier. | **Bulles** · `bubble`<br>![Bulles](gallery/bubble.webp)<br>`setTable` avec `{ x, y, size }` · Le troisième canal, positif ou nul, commande l’aire du marqueur. |

## Cartes thermiques et relief

| Aperçu | Aperçu |
| --- | --- |
| **Carte thermique** · `heatmap`<br>![Carte thermique](gallery/heatmap.webp)<br>`setHeatGrid` ou grille `setTable` · La couleur indique l’intensité sur la grille X–Y. | **Surface 3D** · `surface`<br>![Surface 3D](gallery/surface.webp)<br>`setHeatGrid` ou grille `setTable` · La grille devient un maillage en relief lorsque la vue est inclinée. |

## Graphiques radiaux et composition

| Aperçu | Aperçu |
| --- | --- |
| **Diagramme circulaire** · `pie`<br>![Diagramme circulaire](gallery/pie.webp)<br>`setData` ou `setTable` radial · Les secteurs représentent les parts d’un total. | **Anneau** · `donut`<br>![Anneau](gallery/donut.webp)<br>`setData` ou `setTable` radial · Le même découpage avec un trou central réglé par `holeFrac`. |
| **Anneaux hiérarchiques** · `sunburst`<br>![Anneaux hiérarchiques](gallery/sunburst.webp)<br>`setTree(root)` · Des anneaux imbriqués représentent les branches et le poids de leurs descendants. | **Jauge** · `gauge`<br>![Jauge](gallery/gauge.webp)<br>`setGauge(spec)` · Une valeur lue sur un arc avec des intervalles colorés et des seuils. |
| **Jauge horizontale à repères** · `bullet`<br>![Jauge horizontale à repères](gallery/bullet.webp)<br>`setGauge(spec)` · Affiche le même modèle de jauge sur une piste horizontale. | **Jauge verticale à repères** · `bullet`<br>![Jauge verticale à repères](gallery/bullet-vertical.webp)<br>`setGauge(spec)` et `orientation: "vertical"` · La lecture suit la piste du minimum vers le haut. |
| **Entonnoir** · `funnel`<br>![Entonnoir](gallery/funnel.webp)<br>`setStages(rows)` · Les étapes horizontales ordonnées se rétrécissent vers le bas. | **Pyramide** · `pyramid`<br>![Pyramide](gallery/pyramid.webp)<br>`setStages(rows)` · Sections ordonnées dans une silhouette en pointe. |
| **Radar** · `spider`<br>![Radar](gallery/spider.webp)<br>`setSpider(spec)` · Compare des séries sur des axes nommés et une échelle commune. | **Carte thermique polaire** · `polar`<br>![Carte thermique polaire](gallery/polar.webp)<br>`setPolarGrid(spec)` · Cellules d’intensité réparties en secteurs angulaires et anneaux. |
| **Points polaires** · `polar`<br>![Points polaires](gallery/polar-points.webp)<br>`setPolarSeries` avec `kind: "points"` · Échantillons indépendants en angle et rayon. | **Courbe polaire** · `polar`<br>![Courbe polaire](gallery/polar-line.webp)<br>`setPolarSeries` avec `kind: "line"` · Relie les échantillons en coordonnées polaires. |
| **Aire polaire** · `polar`<br>![Aire polaire](gallery/polar-area.webp)<br>`setPolarSeries` avec `kind: "area"` · Remplit l’espace entre les rayons intérieurs et extérieurs. | **Secteurs polaires** · `polar`<br>![Secteurs polaires](gallery/polar-sector.webp)<br>`setPolarSeries` avec `kind: "sector"` · Colore des régions délimitées par des angles et des rayons. |

## Hiérarchie et tableaux

| Aperçu | Aperçu |
| --- | --- |
| **Treemap à cellules compactes** · `squarify`<br>![Treemap à cellules compactes](gallery/treemap-squarify.webp)<br>`setTree(root)` · Le pavage par défaut privilégie des cellules aux proportions compactes. | **Treemap à bandes alternées** · `slice-dice`<br>![Treemap à bandes alternées](gallery/treemap-slice-dice.webp)<br>`setTree(root)` · Alterne les subdivisions horizontales et verticales selon la profondeur. |
| **Treemap par rangées** · `strip`<br>![Treemap par rangées](gallery/treemap-strip.webp)<br>`setTree(root)` · Répartit les cellules en bandes en conservant l’ordre d’entrée. | **Grille de données virtualisée** · `attachDatagrid`<br>![Grille de données virtualisée](gallery/datagrid.webp)<br>`grid.setTable(table, columns)` · Une grille DOM à défilement natif dont les lignes visibles sont virtualisées. |

## Vues expérimentales du moteur

Le moteur contient ces deux vues expérimentales. Leur identifiant est absent de l’union publique `SeriesTypeId` et leur intégration n’est pas prise en charge.

| Aperçu | Aperçu |
| --- | --- |
| **Nuage de points 3D** · `scatter-3d`<br>![Nuage de points 3D](gallery/scatter-3d.webp)<br>Points en relief expérimentaux. La démo associe `{ x, y, z }` puis incline la vue. | **Courbe 3D** · `line-3d`<br>![Courbe 3D](gallery/line-3d.webp)<br>Courbe en relief expérimentale. La démo associe `{ x, y, z }` puis incline la vue. |

## Régénérer les captures

Installez les dépendances du projet, le Chromium fourni par Playwright et `cwebp` de libwebp. La commande compile le module navigateur, rend tous les exemples, vérifie le dessin des canvas et écrit les fichiers WebP.

```sh
npm ci
npx playwright install chromium
npm run capture:gallery
```

Passez l’identifiant d’un exemple pour refaire une seule capture, par exemple `npm run capture:gallery -- heatmap`.
