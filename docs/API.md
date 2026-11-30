# Integration guide

[Accueil en français](../README.fr.md) · [Ce guide en français](API.fr.md) · [Gallery](GALLERY.md) · [Project home](../README.md)

## Mount a component

Load `dist/chart.css` and import the factories from `dist/chart-api.js`. Use one sized element per component. The chart factories return instance handles. Use `destroy()` to release charts, and `dispose()` for a data grid. For a framework integration, make these calls from the matching mount and unmount hooks.

The examples below assume the distribution is served alongside the host page. The [public TypeScript declarations](../src/chart/chart-api.d.ts) specify the full interfaces, available options and events.

## Cartesian charts

Use `createChart(host, { type })` to select an initial representation and `setType(type, typeParams?)` to change an existing instance. `setType` returns the active type. A toolbar can use `canSetType` to check which choices the instance can currently display. [See the full catalog with screenshots.](GALLERY.md)

| Representation | Input and binding |
| --- | --- |
| `candle`, `ohlc`, `hollow`, `hilow`, `heikin`, `hlc` | `setData` with OHLC bars. `heikin` derives smoothed bars. `hlc` shows the close with the high–low band. |
| `renko`, `pf`, `kagi`, `range`, `tlb` | `setData` with OHLC bars. These types rebuild the plotted series from price movement. |
| `line`, `step-line`, `line-markers`, `spline`, `area`, `columns` | `setTable(table, { x, y })` for independent numeric values, or `setData` for bar closes. |
| `baseline` | `setData` with OHLC bars to shade above and below the reference level. |
| `scatter`, `bubble` | `setTable` with `x` and `y`. A bubble also takes a nonnegative `size` per point. |
| `bar` | `setTable` with categorical `x` and numeric `y`. Supply one row per category in display order. |
| `area-range` | `setTable` with `x`, `lo` and `hi`. With OHLC input it renders the high–low envelope. |
| `box` | `setBoxes` with `{ category, min, q1, median, q3, max }` per category, in ascending statistical order. |
| `heatmap`, `surface` | `setHeatGrid` with a row-major intensity grid, or `setTable` with one row per cell and channels `x`, `y` and `value`. |

### OHLCV and streamed bars

Pass rows with `time`, `open`, `high`, `low`, `close` and optional `volume` to `setData`. Supply timestamps in **Unix seconds** in ascending order. Use `appendBars` for a batch strictly after the current last bar. It throws for invalid append order or an in-flight asset/timeframe switch. Use `setData` to replace the dataset. Apps that fetch by asset and timeframe can implement `ChartConfig.dataProvider` and assemble a provider series with `buildSeries`.

### Typed column bindings

`tableOf` takes named columns of equal length. Choose `numericColumn` for numbers, `datetimeColumn` for Unix **milliseconds**, and `categoricalColumn` for strings. Numeric cells can use `NaN` for gaps where the chart accepts them. The binding maps visual channels to column names.

```js
import { createChart, datetimeColumn, numericColumn, tableOf } from './dist/chart-api.js';

const chart = createChart(document.querySelector('#plot'), { type: 'area-range' });
const data = tableOf([
  datetimeColumn('day', [Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 2), Date.UTC(2026, 0, 3)]),
  numericColumn('low', [7, 9, 8]),
  numericColumn('high', [12, 16, 13]),
]);
const result = chart.setTable(data, { x: 'day', lo: 'low', hi: 'high' });
if (!result.ok) console.error(result.errors);
```

Ordered numeric or datetime axes require strictly increasing X values. Scatter and bubble accept unordered rows and duplicate X values, which the binding sorts. Heat grids allow one sample per cell, with uniformly spaced Y levels. Bindings return `{ ok: true }` or `{ ok: false, errors }`. `tableOf` throws for structurally invalid tables such as mismatched column lengths.

### Transform price, change the view and inspect it

- Use `typeParams` for the parameters a transform consumes. For example, `chart.setType('renko', { brickMode: 'fixed', brick: 2 })` builds bricks two price units tall.
- Set the viewport by index with `setVisibleRange`, by timestamp with `setVisibleRangeByTime`, or fit the dataset with `fitContent`. `timeScale()` offers index-based panning and zooming.
- Request a price scale with `setScaleMode`. It accepts `'linear'`, `'log'` and `'percent'`, and returns the mode applied.
- Observe `viewportChange`, `typeChange` and `barsAppended` via `subscribe`. The returned function unsubscribes. `getState()` exposes the current series type, length and viewport.
- Add a built-in indicator with `chart.addInstance('ema', { period: 20 })`. Use its returned key with `updateInstance` and `removeInstance`. `isIndicatorSupported` checks compatibility with the active series type. The [indicator registry](../src/indicators/registry.ts) defines the indicator IDs and settings.
- Use `setDataLabels`, `setOverlayMarkers`, `setAnnotationLines` and `setAnnotationBands` for host annotations. For interactive drawing, check `canSetTool(id)` before selecting a tool with `setTool(id)`. `undo` and `redo` operate on drawing history.

### Heat grids and relief

Provide `columns * rows` values to `setHeatGrid`, with row 0 at the lowest Y level. Each row runs left to right. For streaming, `appendHeatColumns` accepts one or more columns from oldest to newest, with the levels of each column ordered bottom to top. `updateHeatColumn` replaces the newest column in place. For box plots, `updateLastBox` replaces the latest five-number summary.

`set3DRotation(degrees)` tilts the chart and `set3DYaw(degrees)` rotates it around its vertical axis. Choose `surface` for relief over a heat lattice. At zero tilt and zero yaw the lattice is viewed flat. Use `list3DZSources()` and `set3DZSource(id)` to map candle depth to one of the instance's available series. The engine also contains the experimental `scatter-3d` and `line-3d` representations outside the typed public `SeriesTypeId` surface.

## Radial charts

Choose the type when calling `createRadialChart(host, { type })`, then use its matching data method. Radial charts expose `hitTest(clientX, clientY)` and `getState()`. Set `motion: 'off'` on the configuration to apply data changes without animation.

| Type | Method | Input |
| --- | --- | --- |
| `pie`, `donut` | `setData` or `setTable` | Labeled nonnegative slice values. `setExploded` offsets selected slices. `holeFrac` sets the donut hole as a fraction of its outer radius. |
| `sunburst` | `setTree` | An ID per node and a weight per leaf. Branch weights are computed from their descendants. |
| `gauge`, `bullet` | `setGauge` | A value and a `min`/ `max` interval, with optional zones and thresholds. `bullet` supports horizontal and vertical orientations. |
| `funnel`, `pyramid` | `setStages` | Labeled stages in top-to-bottom order. |
| `spider` | `setSpider` | At least three axes and one or more series whose values correspond to those axes, with a shared radial scale. |
| `polar` | `setPolarGrid`, `setPolarSeries`, or both | A row-major sectors-by-rings intensity grid, and/or angular points, lines, areas and sectors. Use `appendPolarColumns` and `updatePolarColumn` to stream the grid. |

```js
import { createRadialChart } from './dist/chart-api.js';

const radial = createRadialChart(document.querySelector('#regions'), {
  type: 'donut', holeFrac: 0.5, motion: 'off',
});
const result = radial.setData([
  { label: 'North', value: 44 },
  { label: 'South', value: 32 },
  { label: 'West', value: 24 },
]);
if (!result.ok) console.error(result.errors);
```

## Treemaps and data grids

`createTreemapChart` takes a `tiling` of `'squarify'`, `'slice-dice'` or `'strip'`. Pass `setTree` a hierarchy with unique node IDs and values on the leaves. The tree view uses IDs as visible labels. For a single level of cells, pass a categorical label column and a numeric value column to `setTable(table, { label, value })`. Both methods return a data verdict.

```js
import { createTreemapChart } from './dist/chart-api.js';

const map = createTreemapChart(document.querySelector('#budget'), { tiling: 'squarify' });
const result = map.setTree({
  id: 'Total',
  children: [
    { id: 'North', children: [{ id: 'Operations', value: 32 }, { id: 'Research', value: 14 }] },
    { id: 'South', value: 20 },
  ],
});
if (!result.ok) console.error(result.errors);
```

`attachDatagrid` uses the same `Table` model with column display descriptors. Each descriptor has a `key` matching the column name and a `title` for its heading. Width, alignment and numeric precision can be supplied. The grid virtualizes DOM rows and provides `scrollToRow`, `prependRows` and `removeRow`.

```js
import { attachDatagrid, categoricalColumn, numericColumn, tableOf } from './dist/chart-api.js';

const grid = attachDatagrid(document.querySelector('#measures'), { label: 'Measurements' });
grid.setTable(tableOf([
  categoricalColumn('site', ['North', 'South']),
  numericColumn('value', [18.5, 24.0]),
]), [
  { key: 'site', title: 'Site' },
  { key: 'value', title: 'Measurement', decimals: 1, align: 'right' },
]);
```

## Browser requirements

Charts need WebGPU and a secure context, such as HTTPS or localhost. The grid uses the DOM. Cartesian charts default to `gpuDisplay: 'active'`, which renders the flat chart with WebGPU. `'deferred'` paints the series after `set3DMode(true)`. `'none'` leaves SVG axes, grid and annotations available for host use. Subscribe to `3dReady` for the first painted GPU frame.

Keep the worker URLs intact if you rebundle the chart module. A restrictive CSP must permit the module script, its workers and the indicator math's WebAssembly. Set `a11y: true` on supported chart factories for their accessibility affordances. The Cartesian `localization` option accepts `priceFormatter` and `timeFormatter` callbacks.
