# Chart API

Chart API is an embeddable JavaScript library for interactive charts and virtualized data grids. It includes a WebGPU renderer, zoom and pan, technical indicators, and drawing tools. Applications supply their own data.

## Use the JavaScript distribution

Download and unpack `chart-api-v0.1.0-dev.zip` from the [development release](https://github.com/charlesbr1/chart-api/releases/tag/v0.1.0-dev). Serve the unpacked directory over HTTP on localhost, then open `/examples/basic.html`. A JavaScript build step is unnecessary for this distribution.

## Build from source

Requires Node.js 22 or newer. Run the example in a browser with WebGPU enabled, using localhost or HTTPS.

```sh
npm ci
npm run build
python3 -m http.server 8000
```

Open [the example](http://localhost:8000/examples/basic.html). It uses synthetic data.

## Browser ESM

Serve the files from `dist/` together on the host page's origin. The JavaScript module uses adjacent module workers. Use a nonzero-height element for each chart.

```html
<link rel="stylesheet" href="./dist/chart.css">
<div id="prices" style="height: 360px"></div>
<script type="module">
  import { createChart } from './dist/chart-api.js';

  const chart = createChart(document.querySelector('#prices'));
  chart.setScaleMode('linear');
  chart.setData([
    { time: 1767225600, open: 100, high: 106, low: 96, close: 105 },
    { time: 1767312000, open: 105, high: 112, low: 101, close: 110 },
  ]);
  // When removing the chart from the page: chart.destroy();
</script>
```

Timestamps are Unix seconds. Use `setData` for OHLC(V) rows, `setTable` for columnar data, and the chart's append and update methods for streaming. `createRadialChart`, `createTreemapChart`, and `attachDatagrid` mount the other components. The [public API declarations](src/chart/chart-api.d.ts) document the data contracts, options and events.

Use `npm pack` to make a local package from the build. Package consumers resolving the JavaScript through a bundler should preserve the module worker URLs or use the browser ESM entry directly from the served build. A site with Content Security Policy needs to permit its module workers and WebAssembly compilation. The deterministic indicator math embeds WebAssembly and uses `wasm-unsafe-eval` when `script-src` is restricted.

## Checks

```sh
npm test
npx playwright install chromium
npm run test:browser
```

The browser check uses Chromium with WebGPU and verifies the installed-style bundle against a localhost page.

## Source

This development snapshot was extracted from the chart implementation on `wyckoff-game-draft` at `9bae4f4b2`. The standalone build includes scoped component styles, system fonts, and browser ESM entry points. The upstream notices for the embedded deterministic math are in [licenses/](licenses/). To regenerate its AssemblyScript module, run `npm run build:det-math`.
