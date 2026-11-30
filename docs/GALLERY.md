# Chart API gallery

[Home](../README.md) · [Français](GALLERY.fr.md)

Screenshots from the production JavaScript module in Chromium with WebGPU, using synthetic data. The examples cover all 25 public Cartesian types, all nine radial families, treemaps, the data grid, and several rendering variants. The grid renders in the DOM.

To interact with the charts, build and serve the repository, then open `http://localhost:8000/examples/gallery.html`. The [gallery source](../examples/gallery.html) is in the repository.

- [Price charts](#price-charts)
- [Price transforms](#price-transforms)
- [Cartesian charts](#cartesian-charts)
- [Heat and relief](#heat-and-relief)
- [Radial and composition](#radial-and-composition)
- [Hierarchy and tables](#hierarchy-and-tables)
- [Experimental engine views](#experimental-engine-views)

## Price charts

| Preview | Preview |
| --- | --- |
| **Candlesticks** · `candle`<br>![Candlesticks](gallery/candle.webp)<br>`setData(bars)` · Filled open–close bodies and high–low wicks. | **Candlesticks in 3D** · `candle`<br>![Candlesticks in 3D](gallery/candle-tilt.webp)<br>`set3DRotation(deg)` and `set3DYaw(deg)` · The candlestick view with volume-driven depth. |
| **OHLC bars** · `ohlc`<br>![OHLC bars](gallery/ohlc.webp)<br>`setData(bars)` · Vertical high–low range with separate opening and closing ticks. | **Hollow candles** · `hollow`<br>![Hollow candles](gallery/hollow.webp)<br>`setData(bars)` · Candle bodies alternate between outline and solid fills. |
| **High–low bars** · `hilow`<br>![High–low bars](gallery/hilow.webp)<br>`setData(bars)` · Draws the high–low range as a vertical mark. | **Heikin-Ashi** · `heikin`<br>![Heikin-Ashi](gallery/heikin.webp)<br>`setData(bars)` · Displays smoothed Heikin-Ashi values derived recursively from OHLC. |
| **High–low band with close** · `hlc`<br>![High–low band with close](gallery/hlc.webp)<br>`setData(bars)` · Close line over a filled high–low band. |  |

## Price transforms

| Preview | Preview |
| --- | --- |
| **Renko** · `renko`<br>![Renko](gallery/renko.webp)<br>`setData(bars)` · Price movements form bricks, here with `{ brickMode: "fixed", brick: 1.2 }`. | **Point & figure** · `pf`<br>![Point & figure](gallery/pf.webp)<br>`setData(bars)` · Rising X columns and falling O columns on a price grid. Shown with a three-box reversal. |
| **Kagi** · `kagi`<br>![Kagi](gallery/kagi.webp)<br>`setData(bars)` · A variable-width path after threshold reversals. Shown with a fixed reversal of 3.5. | **Range candles** · `range`<br>![Range candles](gallery/range.webp)<br>`setData(bars)` · Candles rebuilt on a fixed price span of 1.5 in this example. |
| **Three-line break** · `tlb`<br>![Three-line break](gallery/tlb.webp)<br>`setData(bars)` · A price path produced by breaks beyond the most recent lines. Uses `{ lines: 3 }`. |  |

## Cartesian charts

| Preview | Preview |
| --- | --- |
| **Line** · `line`<br>![Line](gallery/line.webp)<br>`setTable` · Connects numeric or time-ordered `x` and numeric `y` values. | **Step line** · `step-line`<br>![Step line](gallery/step-line.webp)<br>`setTable` · Holds a sample through each interval, then steps to the next value. |
| **Line with markers** · `line-markers`<br>![Line with markers](gallery/line-markers.webp)<br>`setTable` · Marks each observed `{ x, y }` point along a connected line. | **Spline** · `spline`<br>![Spline](gallery/spline.webp)<br>`setTable` · A Catmull–Rom interpolation through the original `{ x, y }` observations. |
| **Area** · `area`<br>![Area](gallery/area.webp)<br>`setTable` · Fills the region below the connected `y` values. | **Baseline area** · `baseline`<br>![Baseline area](gallery/baseline.webp)<br>`setData(bars)` · Contrasting fills show values above and below the first visible close. |
| **Range area** · `area-range`<br>![Range area](gallery/area-range.webp)<br>`setTable` with `{ x, lo, hi }` · Fills between the lower and upper series. | **Numeric columns** · `columns`<br>![Numeric columns](gallery/columns.webp)<br>`setTable` with `{ x, y }` · Vertical value columns against zero, on a numeric or time axis. |
| **Categorical columns** · `bar`<br>![Categorical columns](gallery/bar.webp)<br>`setTable` with categorical `x` · Vertical columns for named categories. Signed values cross zero. | **Box plot** · `box`<br>![Box plot](gallery/box.webp)<br>`setBoxes(rows)` · Min, lower quartile, median, upper quartile and max for each group. |
| **Scatter** · `scatter`<br>![Scatter](gallery/scatter.webp)<br>`setTable` with `{ x, y }` · Draws independent samples without connectors. | **Bubble** · `bubble`<br>![Bubble](gallery/bubble.webp)<br>`setTable` with `{ x, y, size }` · The third nonnegative channel controls marker area. |

## Heat and relief

| Preview | Preview |
| --- | --- |
| **Heatmap** · `heatmap`<br>![Heatmap](gallery/heatmap.webp)<br>`setHeatGrid` or lattice `setTable` · Color shows intensity across the X–Y grid. | **3D surface** · `surface`<br>![3D surface](gallery/surface.webp)<br>`setHeatGrid` or lattice `setTable` · The heat lattice becomes a relief mesh when tilted. |

## Radial and composition

| Preview | Preview |
| --- | --- |
| **Pie** · `pie`<br>![Pie](gallery/pie.webp)<br>`setData` or radial `setTable` · Slices represent shares of a total. | **Donut** · `donut`<br>![Donut](gallery/donut.webp)<br>`setData` or radial `setTable` · The same slice model with a central hole controlled by `holeFrac`. |
| **Sunburst** · `sunburst`<br>![Sunburst](gallery/sunburst.webp)<br>`setTree(root)` · Nested rings show each branch and its descendant weights. | **Gauge** · `gauge`<br>![Gauge](gallery/gauge.webp)<br>`setGauge(spec)` · An arc-based value readout with colored intervals and thresholds. |
| **Horizontal bullet chart** · `bullet`<br>![Horizontal bullet chart](gallery/bullet.webp)<br>`setGauge(spec)` · Shows the same gauge model on a horizontal track. | **Vertical bullet chart** · `bullet`<br>![Vertical bullet chart](gallery/bullet-vertical.webp)<br>`setGauge(spec)` and `orientation: "vertical"` · The track reads upward from its minimum. |
| **Funnel** · `funnel`<br>![Funnel](gallery/funnel.webp)<br>`setStages(rows)` · Ordered horizontal stages taper toward the bottom. | **Pyramid** · `pyramid`<br>![Pyramid](gallery/pyramid.webp)<br>`setStages(rows)` · Ordered sections with a pointed silhouette. |
| **Radar** · `spider`<br>![Radar](gallery/spider.webp)<br>`setSpider(spec)` · Compares series across named spokes on a shared scale. | **Polar heatmap** · `polar`<br>![Polar heatmap](gallery/polar.webp)<br>`setPolarGrid(spec)` · Intensity cells arranged as angular sectors and radial rings. |
| **Polar points** · `polar`<br>![Polar points](gallery/polar-points.webp)<br>`setPolarSeries` with `kind: "points"` · Independent angle/radius samples. | **Polar line** · `polar`<br>![Polar line](gallery/polar-line.webp)<br>`setPolarSeries` with `kind: "line"` · Connects samples in polar coordinates. |
| **Polar area** · `polar`<br>![Polar area](gallery/polar-area.webp)<br>`setPolarSeries` with `kind: "area"` · Fills between inner and outer radii. | **Polar sector** · `polar`<br>![Polar sector](gallery/polar-sector.webp)<br>`setPolarSeries` with `kind: "sector"` · Colors bounded regions by angle and radius. |

## Hierarchy and tables

| Preview | Preview |
| --- | --- |
| **Treemap with compact cells** · `squarify`<br>![Treemap with compact cells](gallery/treemap-squarify.webp)<br>`setTree(root)` · The default tiling favors compact cell aspect ratios. | **Slice-and-dice treemap** · `slice-dice`<br>![Slice-and-dice treemap](gallery/treemap-slice-dice.webp)<br>`setTree(root)` · Alternates horizontal and vertical subdivisions by tree depth. |
| **Strip treemap** · `strip`<br>![Strip treemap](gallery/treemap-strip.webp)<br>`setTree(root)` · Packs cells into strips while preserving input order. | **Virtualized data grid** · `attachDatagrid`<br>![Virtualized data grid](gallery/datagrid.webp)<br>`grid.setTable(table, columns)` · A DOM grid with native scrolling and a virtualized viewport. |

## Experimental engine views

The engine includes these two experimental views. Their identifiers are omitted from the public `SeriesTypeId` union and their use in integrations is unsupported.

| Preview | Preview |
| --- | --- |
| **3D scatter** · `scatter-3d`<br>![3D scatter](gallery/scatter-3d.webp)<br>Experimental relief points. The demo binds `{ x, y, z }` and then tilts the view. | **3D line** · `line-3d`<br>![3D line](gallery/line-3d.webp)<br>Experimental relief line. The demo binds `{ x, y, z }` and then tilts the view. |

## Regenerate the screenshots

Install the project's dependencies, Playwright's Chromium and `cwebp` from libwebp. The capture command builds the browser module, renders every example, confirms that the canvases paint, and writes the WebP files.

```sh
npm ci
npx playwright install chromium
npm run capture:gallery
```

Pass an example ID to refresh a single file, such as `npm run capture:gallery -- heatmap`.
