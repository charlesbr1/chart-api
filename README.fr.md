# Chart API

[English](README.md) · Français

Chart API est une bibliothèque JavaScript intégrable pour les graphiques interactifs et les grilles de données virtualisées. Elle propose 25 types cartésiens, neuf types radiaux, une carte arborescente et une grille. WebGPU assure le rendu des graphiques à plat et en relief. L’application fournit les données et l’élément qui accueille chaque composant.

| Chandeliers à plat | Chandeliers en 3D |
| --- | --- |
| [![Graphique en chandeliers à plat](docs/gallery/candle.webp)](docs/GALLERY.fr.md#graphiques-de-prix) | [![Graphique incliné avec des chandeliers dont la profondeur dépend du volume](docs/gallery/candle-tilt.webp)](docs/GALLERY.fr.md#graphiques-de-prix) |

[Parcourir la galerie](docs/GALLERY.fr.md) · [Lire le guide d’intégration](docs/API.fr.md) · [Télécharger la version navigateur](https://github.com/charlesbr1/chart-api/releases/tag/v0.1.0-dev)

## Les composants disponibles

| Fonction | Visualisations | Données d’entrée |
| --- | --- | --- |
| `createChart` | Graphiques de prix et de séries temporelles, nuages de points et de bulles, barres par catégorie, boîtes à moustaches, cartes thermiques et surfaces | Barres OHLCV, colonnes typées, résumés à cinq nombres ou grilles d’intensité |
| `createRadialChart` | Diagrammes circulaires, anneaux, anneaux hiérarchiques, jauges, jauges à seuils, entonnoirs, pyramides, radars et graphiques polaires | Valeurs nommées, arbres pondérés, plages de jauge, étapes, profils par axe ou données angulaires |
| `createTreemapChart` | Hiérarchies en rectangles dont la surface représente la valeur, avec trois méthodes de pavage | Arbre pondéré ou table plate libellé/valeur |
| `attachDatagrid` | Grille DOM navigable au clavier qui affiche la fenêtre de lignes visible | Table typée et description des colonnes à afficher |

Les graphiques cartésiens gèrent le zoom, le déplacement, les outils de dessin, les indicateurs, les annotations et les événements de changement de vue. Le guide associe chaque famille à ses entrées et à ses méthodes publiques.

## Lancer les exemples

Téléchargez et décompressez `chart-api-v0.1.0-dev.zip` depuis la [version de développement](https://github.com/charlesbr1/chart-api/releases/tag/v0.1.0-dev). Dans le dossier extrait, démarrez un serveur HTTP. L’archive contient les modules navigateur déjà compilés.

```sh
python3 -m http.server 8000
```

Ouvrez [l’exemple de base](http://localhost:8000/examples/basic.html) dans un navigateur avec WebGPU activé. Utilisez localhost ou HTTPS.

Pour compiler la version courante du code source, utilisez Node.js 22 ou plus récent.

```sh
npm ci
npm run build
python3 -m http.server 8000
```

Ouvrez [la galerie interactive en français](http://localhost:8000/examples/gallery.html?lang=fr) depuis la copie du dépôt. Les exemples utilisent des données synthétiques et le même module navigateur accessible aux applications.

## Intégrer un graphique

Servez le module JavaScript, ses workers et la feuille de style ensemble dans `dist/`, depuis la même origine que la page. Donnez une hauteur à l’élément hôte.

```html
<link rel="stylesheet" href="./dist/chart.css">
<div id="prix" style="height: 360px"></div>

<script type="module">
  import { createChart } from './dist/chart-api.js';

  const chart = createChart(document.querySelector('#prix'), { type: 'candle', a11y: true });
  chart.setScaleMode('linear');
  chart.setData([
    { time: 1767225600, open: 100, high: 106, low: 96, close: 105 },
    { time: 1767312000, open: 105, high: 112, low: 101, close: 110 },
    { time: 1767398400, open: 110, high: 113, low: 104, close: 107 },
  ]);
</script>
```

Le champ `time` s’exprime en secondes Unix. Appelez `chart.destroy()` lors du retrait du composant. Le [guide d’intégration](docs/API.fr.md) et les [déclarations TypeScript](src/chart/chart-api.d.ts) détaillent les autres composants et leurs méthodes.

Exécutez `npm pack` pour créer un paquet local. Si vous utilisez un bundler, préservez les URL des workers. Une politique CSP restrictive doit autoriser les workers et la compilation du module WebAssembly embarqué pour le calcul déterministe des indicateurs. Ajoutez `'wasm-unsafe-eval'` à la directive `script-src` applicable si nécessaire.

## Vérifications et origine du code

```sh
npm test
npx playwright install chromium
npm run test:browser
```

Le test navigateur exerce les modules compilés sur localhost, notamment le rendu WebGPU et le montage et démontage des composants. Cette version de développement provient de `wyckoff-game-draft` au commit `9bae4f4b2`. La version autonome utilise une feuille CSS isolée et les polices système. Les [mentions des projets amont](licenses/) couvrent le calcul déterministe embarqué. Régénérez son module AssemblyScript avec `npm run build:det-math`.
