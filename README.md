# Chart API

English · [Français](README.fr.md)

Chart API is an embeddable JavaScript library for interactive charts and virtualized data grids. It ships 25 Cartesian chart types, nine radial types, a treemap and a data grid. Charts use WebGPU for flat views and 3D relief. Your application supplies the data and the container for each component.

| Flat candlesticks | Candlesticks in 3D |
| --- | --- |
| [![Flat candlestick chart](docs/gallery/candle.webp)](docs/GALLERY.md#price-charts) | [![Tilted chart showing candlesticks with volume-driven depth](docs/gallery/candle-tilt.webp)](docs/GALLERY.md#price-charts) |

[Browse the chart gallery](docs/GALLERY.md) · [Read the integration guide](docs/API.md) · [Download the browser build](https://github.com/charlesbr1/chart-api/releases/tag/v0.1.0-dev)

## What you can build

| Factory | Displays | Data inputs |
| --- | --- | --- |
| `createChart` | Price and time-series views, scatter and bubble charts, categorical columns, box plots, heatmaps and surfaces | OHLCV rows, typed columns, five-number summaries or intensity grids |
| `createRadialChart` | Pie, donut, sunburst, gauge, bullet, funnel, pyramid, radar and polar charts | Labeled values, weighted trees, gauge ranges, stages, axis profiles or angular data |
| `createTreemapChart` | Hierarchies in rectangles sized by value, with three tiling algorithms | A weighted tree or a flat label/value table |
| `attachDatagrid` | A keyboard-navigable DOM grid that renders the visible row window | A typed table and its display columns |

Cartesian charts include zoom and pan, drawing tools, indicators, annotations and viewport events. The integration guide links each chart family to its input format and public methods.

## Run it locally

Download and extract `chart-api-v0.1.0-dev.zip` from the [development release](https://github.com/charlesbr1/chart-api/releases/tag/v0.1.0-dev). Start an HTTP server in the extracted folder and open the example. The ZIP includes the built browser modules.

```sh
python3 -m http.server 8000
```

Open [the basic example](http://localhost:8000/examples/basic.html) in a browser with WebGPU enabled. Use localhost or HTTPS.

To build the current source, use Node.js 22 or later.

```sh
npm ci
npm run build
python3 -m http.server 8000
```

Open [the interactive gallery](http://localhost:8000/examples/gallery.html) from the source checkout. It uses synthetic data to render the examples through the same browser module that applications import.

## Embed a chart

Serve the JavaScript module, its worker files and the stylesheet together in `dist/` on the page's origin. Give the host element a height.

```html
<link rel="stylesheet" href="./dist/chart.css">
<div id="prices" style="height: 360px"></div>

<script type="module">
  import { createChart } from './dist/chart-api.js';

  const chart = createChart(document.querySelector('#prices'), { type: 'candle', a11y: true });
  chart.setScaleMode('linear');
  chart.setData([
    { time: 1767225600, open: 100, high: 106, low: 96, close: 105 },
    { time: 1767312000, open: 105, high: 112, low: 101, close: 110 },
    { time: 1767398400, open: 110, high: 113, low: 104, close: 107 },
  ]);
</script>
```

The `time` field uses Unix seconds. Call `chart.destroy()` when removing the component. The other factories and their data methods are described in the [integration guide](docs/API.md) and the [TypeScript declarations](src/chart/chart-api.d.ts).

Run `npm pack` to create a local package. Bundled integrations need to preserve the module workers' URLs. A restrictive Content Security Policy must allow the workers and compilation of the embedded WebAssembly used by the deterministic indicator math. Include `'wasm-unsafe-eval'` in the applicable `script-src` policy when needed.

## Checks and source

```sh
npm test
npx playwright install chromium
npm run test:browser
```

The browser check exercises the built modules over localhost, including WebGPU rendering and mount/unmount behaviour. The development snapshot comes from `wyckoff-game-draft` at `9bae4f4b2`. The standalone build uses scoped CSS and system fonts. The [upstream notices](licenses/) cover the embedded deterministic math. Regenerate its AssemblyScript module with `npm run build:det-math`.
