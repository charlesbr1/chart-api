// src/chart/chart-api.d.ts — the PUBLIC type surface of the createChart instance library.
//
// This is the artifact an embedder consumes (the same role lightweight-charts' bundled
// .d.ts plays). It is HAND-CURATED on purpose: auto-emitting declarations over the whole
// engine graph would drag in ~60 internal modules and leak private shapes. The public
// surface is small and stable enough to maintain by hand.
//
// chart/chart-api.api-check.ts is a compile-only consumer that pins this surface's internal
// consistency (every member is constructed and consumed, so a self-inconsistent edit fails
// `npm run typecheck`). Full conformance against the runtime chart/index.js lands when index.js
// is converted to TypeScript (migration stage S4); until then this file is kept in sync with the
// implementation by hand and by review.
//
// This file emits NO runtime bytes and is NOT in any build.mjs file-list (type-only source).
//
// DELIBERATELY NOT (yet) PUBLIC — curation, not omission: the compare facade
// (addCompare/removeCompare/listCompares/setCompareVisible/setScaleAnchor — its design is not
// sealed, see docs/HANDOFF-compare-series.md) and the embedder-internal hooks
// (getArcade/setArcade/getArcadeManager/openSelectionParams/openInstanceParams/
// indicatorInstances). They exist on the runtime instance but are not part of the promised
// surface until the owner seals them.

import type { Table, ChannelBinding } from '../chart-render/table.ts';
import type { TableSeriesError } from '../chart-render/table-series.ts';
// Re-exported so a pure-.d.ts consumer can NAME the types the setTable door takes/returns
// (the non-cartesian section below re-exports its parameter types the same way — p1 LOW-4).
export type { Table, ChannelBinding } from '../chart-render/table.ts';
export type { TableSeriesError } from '../chart-render/table-series.ts';

export type ScaleMode = 'log' | 'linear' | 'percent';

/** Main-series representation ids (the DP-3 registry keys). Grows per shipped type. Runtime validation is
 *  registry-driven (`canSetType` checks `listRepresentations()`); this union is the typed public surface.
 *  The registry also carries two INTERNAL ids ('scatter3d'/'line3d' — the 3D-mode companions) that are
 *  deliberately NOT public: typed setType can't name them, and untyped access is unsupported. */
export type SeriesTypeId =
  | 'candle' | 'line' | 'area'                          // P4
  | 'ohlc' | 'hollow' | 'hilow'                          // T1 — A1 candle-node draw-style swaps
  | 'step-line' | 'line-markers' | 'baseline' | 'hlc'   // T2.1 — A2 line-family (step / markers / two-colour / HL band)
  | 'columns'                                           // T2.2 — A2 histogram (kind:'quad', two-colour from a baseline)
  | 'bar'                                               // DP-5 — CATEGORICAL bar: the columns P2 render + the ordinal X voice (setTable {x: categorical, y})
  | 'box'                                               // D15 — box plot: body columns (q1→q3) + median/whisker chrome; ONE door setBoxes (five-number rows) + updateLastBox
  | 'heikin'                                            // T2.3 — A2 Heikin-Ashi (recursive OHLC smoothing on the candle prism pack)
  | 'renko'                                             // T3-E — Class B (price-event re-binned bricks on the P2 quad kernel; own drawings slot)
  | 'pf'                                                // T4 — Class B Point & Figure (level-walk X/O columns; own drawings slot)
  | 'kagi'                                              // Kagi — Class B variable-width yin/yang polyline (two-stream slab; own slot)
  | 'range'                                             // item A — Class B fixed-price-range candles (the candle prism pack; own slot)
  | 'tlb'                                               // item B — Class B Three-Line-Break (variable-height lines on the renko quad silhouette; own slot)
  | 'scatter'                                           // DP-5 phase 1 — dots-only P3 markers (the general catalog's first cartesian opener; Table-fed via setTable)
  | 'area-range'                                        // DP-5 phase 1 — P6 band between two value series (Table {x, lo, hi} via setTable; OHLC = the bars' high-low envelope)
  | 'bubble'                                            // DP-5 phase 1 — per-point-radius P3 dots (Table {x, y, size} via setTable; area-true √ scale)
  | 'spline'                                            // DP-5 phase 1 — Catmull-Rom smoothed line (curve-preprocess on P1; passes through every data point)
  | 'heatmap'                                           // DP-5 phase 3 — P5 texture+LUT lattice (Table {x, y, value} cells via setTable; theme colormaps)
  | 'surface';                                          // DP-5 phase 2 — P9 relief mesh over the same lattice (β=0 degrades to the heatmap view)

/** Per-type user params — serializable scalars only (they enter cache keys and persistence hashes). */
export type SeriesTypeParams = Record<string, number | string | boolean>;

/** A selectable depth source for the optional 3D candle mode. */
export interface ZSourceDescriptor {
  id: string;
  label: string;
  kind: string;
  key?: string;
  name?: string;
  type?: string;
}

/** Tunables for the optional WebGL/WebGPU 3D candle mode. */
export interface Chart3DConfig {
  depthScale: number;
  tubeDepth: number;
  lineDepth: number;
  lineDepthMode: 'flat' | 'source';
  normMode: 'signed' | 'bounded' | 'unsigned' | 'auto';
  normWindow: 'anchored' | 'visible';
  /** §3.4 color-by-z: scatter-3D dots ramp colour over z (default true; session-only, never persisted). */
  scatterColorByZ?: boolean;
  /** Mirror of {@link ChartConfig.areaGradient} as the 3D pass reads it — present on EVERY
   *  instance (a lean instance reports the default false). READ-ONLY in practice: the
   *  construction flag is the only way to set it, and set3DConfig's patch type excludes it
   *  (the runtime setter has no branch for it — a silently-dropped patch key would be the
   *  dead-operation anti-pattern canSetType/canSetTool exist to prevent). */
  areaGradient?: boolean;
}

/** The horizontal (time) axis controller, mirroring lightweight-charts' timeScale(). */
export interface TimeScaleApi {
  setVisibleRange(start: number, end: number): void;
  panBy(bars: number): void;
  zoomAround(centerBar: number, factor: number): void;
  fit(): void;
}

export interface ChartStateSnapshot {
  asset: string;
  tf: string;
  seriesLen: number;
  view: { start: number; end: number };
  /** The active main-series representation id ('candle' default). */
  type: SeriesTypeId;
  /** Per-type params (empty object for candle/line/area v1). */
  typeParams: Readonly<SeriesTypeParams>;
}

/** Caller-supplied formatting overrides (TradingView-shaped). */
export interface LocalizationOptions {
  priceFormatter?: (v: number) => string | number;
  timeFormatter?: (timeSec: number, stepSec: number) => string | number;
}

/** An indicator to attach at construction. */
export interface IndicatorSpec {
  type: string;
  cfg?: Record<string, unknown>;
  visible?: boolean;
}

/** Manifest metadata for one asset. */
export interface AssetMetaInfo {
  id: string;
  label: string;
  class: string;
  sc: number;
  tfs: string[];
}

/** The cols-only bar store backing a Series. The `__barStore` tag is load-bearing: the renderer
 *  gates on it (an untagged store renders blank), so a hand-built store MUST set it. */
export interface BarStore {
  o: Float64Array;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  vol: Float64Array | null;
  length: number;
  __barStore: true;
}

/** A loaded price series — the exact shape the engine consumes off a provider's `loadSeries`
 *  (matches the built-in asset-series/data-provider construction sites). */
export interface Series {
  asset: string;
  tf: string;
  /** price scale (10^decimals) */
  sc: number;
  /** first-bar epoch seconds */
  t0: number;
  /** step seconds per bar */
  st: number;
  length: number;
  bars: BarStore;
  vol: Float64Array | null;
  priceDecimals: number;
  idxAt(timeSec: number): number;
  timeAt(idx: number): number;
}

/**
 * The data-source contract — the seam that lets the engine run as a standalone library. Pass
 * `dataProvider` in ChartConfig to feed the whole chart from any source instead of the built-in
 * window-backed layer. The engine routes its entire data path through it: committed load
 * (`loadSeries`), the sync reflow/preview probe (`resolve`), and the MTF-lock TF chrome
 * (`stepSec`/`availableTfs`/`formatTf`). The optional members degrade gracefully — a provider that
 * omits `resolve` skips the morph/preview fast paths; omitting the TF helpers disables the MTF-lock
 * TF dropdown. `loadSeries` + `assetMeta` are the only hard requirements.
 */
export interface DataProvider {
  loadSeries(asset: string, tf: string): Series | Promise<Series>;
  assetMeta(asset: string): Promise<AssetMetaInfo | null>;
  /** SYNC cache probe (hit / derive-from-cached-base), else null. Enables the reflow morph + tf preview. */
  resolve?(asset: string, tf: string): Series | null;
  /** Candle duration of a tf token, in seconds. Enables the MTF-lock dropdown. */
  stepSec?(tf: string): number;
  /** Canonical tf stops offered for the given stored bases. */
  availableTfs?(storedTfs: string[]): string[];
  /** Display label for a tf token. */
  formatTf?(tf: string): string;
}

/** A single OHLC bar accepted by {@link ChartApi.setData}. */
export interface BarInput {
  /** epoch seconds */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

/** Options for {@link ChartApi.setTable}. */
export interface SetTableOptions {
  asset?: string;
  tf?: string;
  /** Axis/read-out precision of the y values (default 2). */
  priceDecimals?: number;
}
/** Result of {@link ChartApi.setTable} — a failed bind returns the FULL error list (one round-trip fix). */
export type SetTableResult = { ok: true } | { ok: false; errors: readonly TableSeriesError[] };

/** One box-plot row (D15): the five-number summary IS the row — validated finite and
 *  min ≤ q1 ≤ median ≤ q3 ≤ max (LOUD, row-sampled; never silently sorted or clamped). */
export interface BoxRow {
  category: string;
  min: number; q1: number; median: number; q3: number; max: number;
}

/** Options for {@link ChartApi.setData}. */
export interface SetDataOptions {
  asset?: string;
  tf?: string;
  priceDecimals?: number;
}

/**
 * Game-owned drawing config (ChartConfig.drawings as an OBJECT). The instance hosts the annotation app for its
 * svgId, but the embedder (training) injects the game's per-svgId draw hooks and owns persistence/grading/clear
 * (no localStorage, no fire, no dblclick popups).
 */
export interface ChartGameDrawings {
  /** The game's per-svgId draw hooks (all optional). */
  hooks: {
    canEdit?: () => boolean;
    snap?: (c: unknown, local: unknown) => { bar: number; price: number } | null;
    dragSnap?: (c: unknown, local: unknown) => { bar: number; price: number } | null;
    onLinesChanged?: () => void;
    lineExtraClass?: () => string;
    onSelectionChange?: (svgId: string, selIdx: number) => void;
  };
  /** Optional commit-time data host (loupe/measure stamping); omit for a pure drawing game. */
  dataHost?: unknown;
}

/**
 * Construction options. Every field is optional; omitting them all yields the default
 * full-featured chart. The lean seams (drawings/arcade/gpuDisplay:'none') suppress construction of
 * heavy hosts an embedder does not need.
 */
export interface ChartConfig {
  /** Initial asset symbol (default 'btc'). */
  asset?: string;
  /** Initial timeframe (default '1d'). */
  tf?: string;
  /** Initial main-series representation (default 'candle'; an unknown id falls back to candle).
   * On a LEAN instance (gpuDisplay:'none') non-candle coerces to candle — the non-candle visual is
   * GPU-owned (the SVG emits chrome only), so a lean boot would display nothing. Non-candle types
   * target GPU-DISPLAY instances (gpuDisplay:'active' — the default, every product surface): a GPU-enabled instance whose
   * display was never activated shows the series once it activates. */
  type?: SeriesTypeId;
  /** Initial per-type params — the same bag setType(type, typeParams) takes (W3-2). Dropped when `type`
   *  is coerced away (a bag is meaningless without its type). */
  typeParams?: Record<string, number | string | boolean>;
  /** `type:'area'` only — render the band fill as a per-trend VERTICAL GRADIENT (opaque at the peak → transparent at
   *  the baseline, green up / red down) instead of the flat mint fill. The mini-HTF minimap's look (P5.2). */
  areaGradient?: boolean;
  /** Override the generated svg id (advanced — see chart/index.js for the pairing caveat). */
  svgId?: string;
  /** Side the price axis renders on (default 'right'). `'none'` = CHROMELESS: a symmetric inset with no price
   *  gutter and no price ticks/labels (the mini-HTF minimap — its plot rect matches its overlay's). */
  axisSide?: 'left' | 'right' | 'none';
  /** TEXT-UNIFY — the axis-label voice (default 'gpu' since S-E, gated by the S-C bake-off
   *  no-regress acceptance). 'gpu' renders the time/price labels (+ the price badge text and
   *  the pane-ref values) through the engine text kernel (native-rasterizer RUN strata,
   *  device-px snapped): the SVG gutters keep their grid lines but emit no `<text>` nodes,
   *  and the labels ride the GPU frame. 'svg' is the explicit opt-out (the full DOM text
   *  voice — also the automatic session fallback when the chrome webfonts terminally fail
   *  or a cell sink is dead). Requires a GPU-display instance (gpuDisplay != 'none'); a lean instance
   *  ignores the flag and always speaks SVG. */
  textBackend?: 'svg' | 'gpu';
  padT?: number;
  padB?: number;
  /** Render the bottom time axis (default true). */
  timeAxis?: boolean;
  gridWrap?: boolean;
  /** Live-price badge placement, or false to suppress it. */
  priceBadge?: 'left' | 'right' | false;
  bandUsesBuckets?: boolean;
  fullLevelSeries?: number;
  overscanBars?: number;
  sizeFromClient?: boolean;
  preserveAspectRatio?: string;
  /** Formatting overrides for prices and times. */
  localization?: LocalizationOptions;
  /** Indicators to attach at construction. */
  indicators?: IndicatorSpec[];
  /** Inject a custom data source (defaults to the built-in window-backed provider). */
  dataProvider?: DataProvider;
  /**
   * Construct the drawings/annotation host (default true). `true` → the full host (persistence/fire/popups);
   * `false` → none (the embedder renders its own overlay); an OBJECT → a GAME-OWNED host (the instance hosts
   * the app for its svgId, the embedder injects the game's hooks + owns persistence/grading — see ChartGameDrawings).
   */
  drawings?: boolean | ChartGameDrawings;
  /**
   * The GPU display — ONE option with exactly THREE legal states, because there are exactly three.
   * (It replaced a pair of booleans, `mode3d` + `default3D`, whose four combinations included an
   * ILLEGAL one: "no controller, but activate it". Passing either legacy key is a LOUD refusal at
   * construction — an unknown option would otherwise be ignored in silence, and a spec would go
   * green while testing something else.)
   *
   * · `'active'` (DEFAULT) — constructed and activated at β=0. The flat chart IS this scene at β=0,
   *   pixel-identical to the retired 2D render, and it is the only thing that paints the series:
   *   since the b8 demolition the SVG candle path emits only under `svgSeries`. Every product
   *   surface wants this.
   * · `'deferred'` — constructed, NOT activated; something calls `set3DMode(true)` later (the
   *   CI/oracle door, a tilt-to-activate fixture). Chrome renders, NO series, and the axis labels
   *   stay in the SVG voice until the GPU lane has actually painted.
   * · `'none'` — no controller, EVER: SVG chrome (axes, grid, labels, drawings) and no series
   *   visual at all. The deterministic twin of the runtime's GPU-unavailable state, which a test
   *   cannot otherwise reach (chromium always has an adapter). Non-candle types coerce to candle.
   *   ⚠ if what you want is a chart that spends no canvas context, the answer is `renderSink` (one
   *   shared scene canvas for N charts), not a series-less chart.
   */
  gpuDisplay?: 'active' | 'deferred' | 'none';
  /**
   * Wire the touch pinch-twist orientation gesture (default true). `false` = the instance never
   * receives the yaw pair, so a two-finger twist is inert — the flat-only authoring surfaces
   * (the editor) turn it off: a twist-yawed chart under host-owned 2D overlays would misalign them,
   * and no rotation UI exists there to bring it back.
   */
  twist3D?: boolean;
  /** Enable the opt-in keyboard navigation + screen-reader live region. */
  a11y?: boolean;
  /** Predicate the chart calls to know if pointer input is currently blocked by the host. */
  isBlocked?: (e?: PointerEvent) => boolean;
  /**
   * Embedder seam: hide the crosshair while the pointer is over host chrome that overlays the plot
   * (e.g. the editor's zoom buttons). Called per pointermove; return true → the crosshair hides.
   */
  crosshairSuppress?: (e: PointerEvent) => boolean;
  getSelfgrade?: () => boolean;
  /**
   * Advanced embedder seam: a host-owned markers layer. `frame` is the internal render
   * frame; treated opaquely by external consumers.
   */
  markers?: {
    render: (frame: unknown) => string;
    /** Optional in-front-of-candles layer (event lines + labels), drawn as the frontmost annotation
     *  layer after the candles + indicator chrome. Omit it (the editor's level-markers host does) and
     *  the front slot emits nothing — render() alone is byte-identical to a host without this member. */
    renderFront?: (frame: unknown) => string;
    onFastPan?: (ctx: unknown) => string;
  };
  /** Advanced embedder seam: called after a pan is applied / settled. */
  onPanApplied?: (info: unknown) => void;
  onPanSettle?: () => void;
  /**
   * Advanced embedder seam: intercept a dblclick on an on-chart pane-label (the indicator title, e.g.
   * "MACD (12, 26, 9)"). Receives the resolved indicator instance + the label element; return `true` to
   * handle it and SUPPRESS the chart's built-in generic per-param popup. The training games use this to open
   * their OWN tabbed IndicatorsSettings popup instead. Omit it (chart.html / the editor) → the generic popup.
   */
  onPaneLabelDblclick?: (instance: unknown, label: unknown) => boolean;
}

/**
 * The instance handle returned by createChart — the library's public API.
 * Mirrors lightweight-charts conventions (timeScale, fitContent, subscribe, destroy)
 * while exposing this engine's extras (3D candle mode, timeframe preview, drawings).
 */
/**
 * Every event a chart instance emits. This is the READ vocabulary — the `chart:read` half of what
 * ⑦ mirrors into flux — and it is a TYPE rather than prose for the same reason the doors are a
 * manifest: the previous shape was `subscribe(event: string)` plus a comment naming eight of them,
 * while the engine emitted twenty-four. Sixteen were reachable and undocumented, and a caller who
 * mistyped one got silence.
 * A test holds this union to the engine's actual `emit()` sites in BOTH directions: an event
 * emitted and not listed fails, and an event listed and never emitted fails too.
 *
 * Each arm also declares its TEMPO — `@level` or `@edge`. A rate-shaped subscriber
 * (`OnSeries(k, C).throttle(100)`) must drop intermediate deliveries, and whether that is lossless
 * is a property of the EVENT, not of the subscriber:
 *   · `@level` — the latest event alone reconstructs what a consumer needs; an intermediate one is
 *                redundant. Safe to throttle.
 *   · `@edge`  — each carries a distinct occurrence, or is a BARRIER whose whole value is arriving
 *                *before* something else. Dropping one loses information no later event restores.
 * Tempo cannot be read off a name or a payload type, so it is DECLARED, and the generator refuses
 * an arm that is silent about it — the same discipline as the `@ctl`/`@read` capability tag.
 * `src/flux/display/chart-read.ts` reads it to refuse `.throttle()` on an edge instead of quietly
 * eating appended bars.
 */
export type ChartEvent =
  // lifecycle / data
  | 'ready'                 // @level the instance is constructed and its first series is bound
  | 'rendered'              // @level a frame was rendered (every full render and every settled fast path)
  | 'dataChanged'           // @level the series identity changed (asset, timeframe, setData, setTable)
  | 'assetWillChange'       // @edge an asset switch STARTED — fired before the old series is dropped
  | 'barsAppended'          // @edge { start, end } — the inclusive NEW-bar index range appendBars added
  | 'liveStatus'            // @level the live feed's connection state moved
  | 'error'                 // @edge a door or a load failed in a way the chrome should surface
  // view / scales
  | 'viewportChange'        // @level the visible bar range moved (pan, zoom, fit, setVisibleRange)
  | 'scaleModeChange'       // @level the price-axis mapping changed (linear / log / percent)
  | 'crosshairMove'         // @level the crosshair moved — the payload carries the bar and price under it
  | 'crosshairHide'         // @level the crosshair left the plot
  // series type / composition
  | 'typeChange'            // @level { type, typeParams } — a REAL setType change (an idempotent call is silent)
  | 'compareChanged'        // @level a compare series was added, removed, recoloured or toggled
  | 'instancesChanged'      // @level the indicator instance set changed (add / remove / update / applyLayout)
  | 'sentinelReview'        // @edge the data sentinel wants a human look at a suspicious bar
  // drawings
  | 'drawToolChange'        // @level the armed drawing tool changed (including disarm)
  | 'drawingsChanged'       // @level the user drawings changed (draw, edit, delete, undo, redo, clear)
  | 'selectionChanged'      // @level the selected drawing changed
  // intro / 3D
  | 'introStart'            // @level the GPU intro reveal began (candles hidden, canvas up)
  | 'introDone'             // @level the intro handed the surface back
  | '3dReady'               // @level the FIRST painted GPU frame — the honest paint witness
  | '3dModeChange'          // @level 3D candle mode was turned on or off
  | '3dRotationChange'      // @level { deg, yaw } — the 3D scene was re-oriented
  | '3dConfigChange';       // @level the depth tunables were patched

export interface ChartApi {
  // ── data / lifecycle ──
  /** Load a provider asset (and optionally switch timeframe in the same flight); settles when the
   *  series is rendered. In-flight switches serialize — a second call supersedes the first. */
  setAsset(asset: string, tf?: string): Promise<void>;
  /** Switch the timeframe on the CURRENT asset (base stops load; derived stops re-aggregate from
   *  the base); settles when the new series is rendered. */
  setTimeframe(tf: string): Promise<void>;
  /** Bring-your-own-data: render caller-supplied OHLC bars directly (no provider needed). */
  setData(bars: BarInput[], opts?: SetDataOptions): void;
  /**
   * DP-5 phase 1 — bind a columnar {@link Table} (the non-OHLC data model, chart-render/table.ts)
   * to the chart through a column→channel binding. The binding shape and the x-kind rule are
   * TYPE-DEPENDENT (the CURRENT type's data spec validates the bind): the cartesian XY set
   * (line/area/step-line/line-markers/columns/scatter/spline) binds {x, y} with x
   * numeric|datetime STRICTLY INCREASING; 'bubble' binds {x, y, size}; 'area-range' binds
   * {x, lo, hi}; 'bar' binds {x, y} with x CATEGORICAL (the ordinal voice); the lattice types
   * bind {x, y, value}. y-family channels are numeric; NaN = a gap. Validation happens ONCE at
   * bind (kind/constraint/X-order errors are RETURNED, never thrown, never silently coerced).
   * Same feed rules as setData (resets any internal live feed; supersedes an in-flight morph).
   */
  setTable(table: Table, binding: ChannelBinding, opts?: SetTableOptions): SetTableResult;
  /**
   * D15 — set the box-plot data (ONE door: the five-number summary IS the row). AUTO-sets the
   * type to 'box'. Empty rows = a valid stream start. Outliers are NOT a field — compose a
   * marker overlay on the same axes (one concern per series).
   */
  setBoxes(rows: readonly BoxRow[]): SetTableResult;
  /**
   * D15 — repaint the NEWEST box in place (the candle-live twin for distributions). `category`
   * omitted = unchanged; provided = a dupe-checked rename.
   */
  updateLastBox(row: Partial<Pick<BoxRow, 'category'>> & Omit<BoxRow, 'category'>): SetTableResult;
  /**
   * D15 — the marker overlay (outlier composition — one concern per series; also generic event
   * dots). x = a category name (resolved against the CURRENT series) or a raw bar index;
   * replace-the-set semantics, empty clears. Fixed-px themed dots on the same axes. Markers
   * are DISPLAY-ONLY: the y band frames the SERIES (a box's whiskers) — an out-of-band y
   * clips with the plot (composition never drives autoscale; widen the domain when an
   * off-band marker must show).
   */
  setOverlayMarkers(points: ReadonlyArray<{ x: number | string; y: number }>): SetTableResult;
  /**
   * ③ — the DATA LABEL overlay: per-datum CONTENT text anchored to (x, price). The
   * setOverlayMarkers TWIN: x = a category name (resolved against the CURRENT series — LOUD
   * on an unknown one, re-call after a data change) or a raw bar index; replace-the-set
   * semantics, an empty array clears. `text` must be a non-empty string (a blank label is a
   * data error, never an invisible row).
   *
   * Drawn through the GPU text lane in the site sans at `sizePx` (default 10), anchored
   * `anchor` (default 'middle') with the baseline `dy` px from the price (default −6, i.e.
   * just above the point; 0 = exactly on it). The style knobs are LOUD like the rows: a
   * non-finite `sizePx`/`dy`, a `sizePx` ≤ 0, or an anchor outside the three values rejects
   * the WHOLE call ('bad-shape' on that channel) instead of drawing something plausibly
   * wrong. DISPLAY-ONLY: the labels never drive autoscale, and an anchor outside the plot
   * rect is CLIPPED — they cannot paint over the axis gutters. v1 is author-placed with NO
   * auto-dodge: overlapping labels overlap.
   */
  setDataLabels(points: ReadonlyArray<{ x: number | string; y: number; text: string }>, opts?: { sizePx?: number; anchor?: 'start' | 'middle' | 'end'; dy?: number }): SetTableResult;
  /**
   * D16-full (§6.11) — the STREAMING heat-lattice door: `values` (row-major rows×columns,
   * row 0 = the LOWEST level) fill a W-column ring in one call (the static case IS the
   * streaming storage; the append/update verbs scroll it). AUTO-sets 'heatmap' UNLESS
   * the chart is already heatmap/surface (a surface view keeps viewing the SAME
   * lattice as relief). Y levels = level0 + k·pitch;
   * `domain` FIXES the color normalization (the streaming anti-flicker knob) — absent =
   * the exact sliding window. NaN cells are holes.
   */
  setHeatGrid(spec: { values: ArrayLike<number>; columns: number; rows: number; level0?: number; pitch?: number; domain?: { lo: number; hi: number } }): SetTableResult;
  /**
   * D16-full — append k columns (each = `rows` values, level-ascending, oldest→newest); the
   * ring scrolls once full, uploads ship only the written columns. The mirror keeps the SET
   * voice (appends never re-voice — the streaming a11y stance).
   */
  appendHeatColumns(cols: ArrayLike<number>): SetTableResult;
  /** D16-full — repaint the NEWEST column in place (the live tick; never advances the ring). */
  updateHeatColumn(col: ArrayLike<number>): SetTableResult;
  /**
   * BYO-streaming: append NEW trailing bars to the current series. Bar times must be strictly
   * increasing and after the last bar — a violation THROWS. On an empty chart the first batch is
   * the load (setData semantics). The view follows the right edge iff pinned there; a panned-back
   * view holds position. Fires 'barsAppended' {start, end} then 'dataChanged'. Empty array = no-op.
   * Also THROWS while an asset/timeframe switch is in flight — await setAsset/setTimeframe first.
   * Resets any active internal (crypto) live feed (manual streaming does not coexist with the
   * built-in feed — same rule as setData).
   */
  appendBars(bars: BarInput[]): void;
  /** A snapshot of what the chart is showing: asset, timeframe, series length, view bounds, and the
   *  active representation. The one read page chrome and tests use instead of scraping the DOM. */
  getState(): ChartStateSnapshot;
  /** Re-MEASURE the host box then re-render — the relayout hook for container changes the
   *  ResizeObserver cannot see (an ancestor scroll/transform). Also safe as a plain redraw. */
  resize(): void;
  /** Tear the instance down: listeners off, worker threads stopped, GPU resources released. Every
   *  door is a safe no-op afterwards — a destroyed chart refuses quietly, it never throws. */
  destroy(): void;

  // ── viewport ──
  /** Window the chart over the INCLUSIVE bar-index range [start, end], clamped to the series and
   *  to the minimum span. The X door every gesture and every link handle ends up calling. */
  setVisibleRange(start: number, end: number): void;
  /** The time-scale handle (lightweight-charts' shape): index↔time↔coordinate conversions and the
   *  visible-range accessors, for callers that think in time rather than bar indices.
   *  @ctl — the handle it returns MUTATES (setVisibleRange/panBy/zoomAround/fit), so holding it is write power. */
  timeScale(): TimeScaleApi;
  /** Window the chart over the WHOLE series, animated (the 380 ms fit tween). */
  fitContent(): void;
  /** Set the price-axis mapping (linear / logarithmic / percent); returns the APPLIED mode — a
   *  refusal (a mode the current series cannot express) answers the unchanged one.
   *  @ctl — it writes; the value it answers is the APPLIED mode after a possible refusal. */
  setScaleMode(mode: ScaleMode): ScaleMode;
  /** The active price-axis mapping. */
  getScaleMode(): ScaleMode;
  /** Swap the main-series representation over the SAME series; the view stays put and the swap is
   *  instant (no morph). Drawings and indicator sourcing follow the TYPE'S MECHANISM, not a blanket
   *  rule: across the shared-slot family (candle/ohlc/hollow/hilow/line-family/columns/…) drawings
   *  survive (shared slot, identical time map) and indicators compute on the raw OHLC; the
   *  DISPLAYED-VALUE types — heikin and the price-event re-binned renko/pf/kagi/range/tlb —
   *  deliberately feed indicators from the displayed store (HA values / column closes, the
   *  TradingView-standard reading) and the re-binned five keep their OWN drawings slot (their time
   *  map is lossy — candle-slot drawings do not carry over). Returns the APPLIED type: refusals (unknown id, an arcade mounted
   *  on this instance, a destroyed instance, or a non-candle target while the GPU cannot display it —
   *  a LEAN gpuDisplay:'none' instance, or after a GPU failure UNTIL a frame paints again; the non-candle
   *  visual is GPU-owned) return the current type unchanged. A call that changes
   *  NOTHING (same id, same params) is fully inert — no event, no render, and a playing intro keeps
   *  playing; a REAL change (the type id OR its params) cancels a mid-flight intro first and emits
   *  'typeChange' { type, typeParams }.
   *  @ctl — it writes; the value it answers is the APPLIED type after a possible refusal. */
  setType(type: SeriesTypeId, typeParams?: SeriesTypeParams): SeriesTypeId;
  /** The active main-series representation id. */
  getType(): SeriesTypeId;
  /** Whether setType(type) would be ACCEPTED right now — the same refusals setType applies (a mounted
   *  arcade, a destroyed instance, an unknown id, or a non-candle target while the GPU cannot display it:
   *  a lean gpuDisplay:'none' instance, or after a GPU failure until a frame paints again). Accepts any string
   *  (an unknown id returns false). The toolbar's series-type segment reads it to DISABLE a type setType
   *  would silently refuse (no dead click). Excludes the idempotent no-op.
   *  @read — a pure predicate over the current state. */
  canSetType(type: string): boolean;

  // ── timeframe preview (slider drag) ──
  /** Show a PREVIEW of another timeframe without committing it (the tf slider's drag state): the
   *  render is frozen on the preview and the committed series is untouched. */
  previewTimeframe(tf: string): void;
  /** Drop a {@link ChartApi.previewTimeframe} and return the surface to the committed series. */
  clearTimeframePreview(): void;

  // ── optional 3D candle mode (off by default) ──
  /** Returns whether 3D is being ATTEMPTED. Deactivation (`on:false`) is REFUSED (returns true,
   *  3D stays on) while a non-candle series type is displayed — the non-candle visual is
   *  GPU-owned (the SVG emits chrome only), so leaving the GPU display would show no main series
   *  at all; swap back with setType('candle') first.
   *  @ctl — it writes; the boolean is whether 3D is being attempted after the call. */
  set3DMode(on: boolean): boolean;
  /** Whether 3D candle mode is currently being attempted (the twin of set3DMode). */
  get3DMode(): boolean;
  /** Tilt the 3D scene (degrees); returns the APPLIED angle after clamping.
   *  @ctl — it writes; the number is the APPLIED angle after clamping. */
  set3DRotation(deg: number): number;
  /** The applied 3D tilt in degrees (0 = flat). */
  get3DRotation(): number;
  /** Rotate the 3D scene about its vertical axis (degrees); returns the APPLIED angle.
   *  @ctl — it writes; the number is the APPLIED angle after clamping. */
  set3DYaw(deg: number): number;
  /** The applied 3D yaw in degrees (0 = head-on). */
  get3DYaw(): number;
  /** How many candles the GPU scene currently carries — the paint witness the e2e read. */
  get3DCandleCount(): number;
  /** True while an asset/timeframe REFLOW morph is animating on the GPU scene. */
  is3DMorphing(): boolean;
  /** DP-3 T2.4 — true while a candle-node type-switch morph is animating: the STYLE axis (candle↔ohlc↔hollow↔hi-low
   *  shape blend), the DATA axis (candle↔heikin raw↔HA value lerp), or both composed (ohlc↔heikin). */
  is3DTypeMorphing(): boolean;
  /** The depth (z) sources this instance can map candles onto — id + label, for a picker. */
  list3DZSources(): ZSourceDescriptor[];
  /** Choose which measure drives candle DEPTH (an unknown id is ignored). */
  set3DZSource(id: string): void;
  /** The active depth-source id. */
  get3DZSource(): string;
  /** Patch the live depth tunables. `areaGradient` is EXCLUDED from the patch type: the runtime
   *  setter has no branch for it (construction-only knob) — accepting it here would compile a
   *  silent no-op. */
  set3DConfig(patch: Partial<Omit<Chart3DConfig, 'areaGradient'>>): void;
  /** The live depth tunables (the twin of set3DConfig). */
  get3DConfig(): Chart3DConfig;

  // ── GPU intro reveal (entrance animation, off by default) ──
  /** Play a WebGPU entrance reveal of `style` on this instance's OWN series, then hand off to the flat 2D chart
   *  (candles reappear = the GPU's pixel-identical final frame). The 2D candles hide during the reveal. Emits
   *  `'introStart'` (candles hidden, canvas up) and `'introDone'` (handoff) via {@link ChartApi.subscribe}.
   *  Returns false — and fires `onDone` synchronously — when a reveal can't START: WebGPU / the reveal factory
   *  unregistered, one already playing, 3D mode active, or the chart hasn't rendered yet. An unknown `style` falls
   *  back to a default reveal (never throws). NOTE: a `true` return is not absolute — a late async device-acquire
   *  failure still fires `onDone` (no visible reveal), and a line/area series whose visible closes are all
   *  non-finite has nothing to draw on (onDone fires at once, same contract).
   *  The main-series reveal is PER-KIND: `type:'candle'` plays the per-candle transform; `'line'`/`'area'` draw ON
   *  (a left→right prefix over the steady ribbon, the area band sweeping with the stroke head).
   *  `opts.overlays` overrides the style's companion-fold gate (EMA/VOL/MACD lanes): `true` opts a non-fold style
   *  IN, `false` opts page/accordion OUT; omitted → the style's own default. The lanes need a geometry source
   *  (indicator instances on this chart); without one the reveal simply has no companion lanes.
   *  @ctl — it drives the entrance animation. */
  playIntro(style: string, onDone?: () => void, opts?: { overlays?: boolean }): boolean;
  /** Cancel an in-flight intro reveal (its onDone fires → handoff). No-op if none is playing. */
  cancelIntro(): void;
  /** True while the GPU intro reveal is animating. */
  isIntroPlaying(): boolean;

  // ── answer-reveal (price-scale override + partial forward reveal) ──
  /** Pin the price (Y) axis to the RAW [lo,hi] band you pass instead of auto-scanning the visible bars
   *  — drives the game answer-reveal's animating scale (so it lerps instead of jumping), and is reusable
   *  for any pinned-scale chart. The band you pass is what's reported (geom.priceLo/Hi); the ±3% breathing
   *  room is added only in the pixel projection. Pass null/non-finite to resume auto-scale. Forces a full render. */
  setPriceScaleOverride(lo: number | null, hi: number | null): void;
  /** Set a price-band HINT: WIDEN the auto-scanned Y band to AT LEAST include [lo,hi] (so off-screen reference
   *  levels — e.g. a position's SL/TP — stay visible) WITHOUT pinning the scale, so the band still breathes with
   *  the candles. Distinct from {@link ChartApi.setPriceScaleOverride}'s exact pin. Persistent until changed;
   *  pass null/non-finite to clear. Forces a full render (the fast path doesn't re-scan the band). */
  setPriceBandHint(lo: number | null, hi: number | null): void;
  /** §8 panel-sync — pin a time-only crosshair (vertical line + date pill) at the bar nearest
   *  `time` (epoch seconds); null hides. Sticky: it re-derives across renders/pans until a local
   *  pointer gesture reclaims the surface. */
  crosshairAtTime(time: number | null, price?: number | null): void;
  /** §8 panel-sync — window this chart over [tFirst, tLast] epoch seconds through its own time
   *  map (bar indices are per-panel). Inert without a series. */
  setVisibleRangeByTime(tFirst: number, tLast: number): void;
  /** §8 — return to automatic scales: y (default true) clears the manual price pin (autoscale
   *  resumes); x (default false) re-windows over the whole series. */
  resetScales(opts?: { x?: boolean; y?: boolean }): void;
  /** DP-5 P5 "pictures" — replace the set of image marks (textured quads anchored in
   *  (time × price): { id, url|bitmap, t0, t1, pLo, pHi, opacity? }). URLs load async and
   *  paint when ready; an empty array clears. GPU resources for dropped ids are pruned. */
  setImageMarks(marks: Array<{ id: string; url?: string; bitmap?: ImageBitmap; t0: number; t1: number; pLo: number; pHi: number; opacity?: number }>): void;
  /** DP-5 §0 annotations — constant-line (horizontal level) / freeform-line (polyline over
   *  (epoch s × price)), GPU-dashed on the same lane as the VP reference lines. Replaces the
   *  whole set; empty array clears. */
  setAnnotationLines(lines: Array<{ id: string; kind: 'constant' | 'freeform'; price?: number; points?: Array<{ t: number; price: number }>; color?: number[]; dash?: 'solid' | 'dash' | 'dot' }>): void;
  /** ② axis-bands — under-data range shading. y-bands span two PRICES over the full plot
   *  width; x-bands span two TIMESTAMPS (epoch seconds) over the full plot height (trading
   *  sessions). One analytic-AA GPU quad per band, under every series family; default
   *  opacity 0.12. Replaces the whole set; [] clears. No-op on a lean (gpuDisplay:'none') chart. */
  setAnnotationBands(bands: Array<{ id?: string; axis: 'y' | 'x'; from: number; to: number; color?: number[]; opacity?: number }>): void;
  /** Enter forward-reveal mode: subsequent {@link ChartApi.setVisibleRange} growth plays a 'quick'
   *  per-bar entrance on the newly-revealed bars, the live fast path is suppressed, and the
   *  candle-entrance CSS is armed. Idempotent; pair with endReveal(). Under `prefers-reduced-motion`
   *  the entrance CSS is NOT armed (the new bars still appear, statically) — safe even on a page that
   *  also loads training-intros.css (whose umbrella would otherwise zero the pan transform). */
  beginReveal(): void;
  /** Exit forward-reveal mode: strip the entrance CSS, drop reveal mode, and force a final steady
   *  render. Leaves any price override in place (clear it via setPriceScaleOverride(null)). */
  endReveal(): void;

  // ── drawings / tools ──
  /** Arm a drawing tool (null disarms). While a tool is armed, plot clicks DRAW instead of
   *  reaching whatever else listens on the surface. */
  setTool(tool: string | null): void;
  /** DP-3 P5 — whether `setTool(tool)` would be ACCEPTED right now (a `requiresSeriesType` tool off its
   *  type is refused). Every arm surface greys its dead rows/buttons with it — never a silent dead click.
   *  @read — a pure predicate over the current state. */
  canSetTool(tool: string): boolean;
  /** The armed drawing tool id, or null. */
  getTool(): string | null;
  /** Undo the last drawing action; false when the stack was already empty.
   *  @ctl — it writes; the boolean is whether there was anything to undo. */
  undo(): boolean;
  /** Redo the last undone drawing action; false when there was nothing to redo.
   *  @ctl — it writes; the boolean is whether there was anything to redo. */
  redo(): boolean;
  /** Whether an undo would do anything (for disabling the control rather than dead-clicking it). */
  canUndo(): boolean;
  /** Whether a redo would do anything. */
  canRedo(): boolean;
  /** Remove every user drawing from this instance's slot. */
  clearDrawings(): void;

  // ── indicators (instance model) ──
  /** Add an indicator instance by registry type; returns its key (undefined if destroyed).
   *  @ctl — it writes; the string is the key of the instance it just added. */
  addInstance(type: string, cfg?: Record<string, unknown>): string | undefined;
  /** DP-3 T3-F — whether addInstance(id) is accepted under the CURRENT series type (registry `unsupportedOn`:
   *  volume-weighted/typical-price grey out on price-event re-binned types). Unknown ids report true. */
  isIndicatorSupported(type: string): boolean;
  /** Remove an indicator instance by key (unknown key → no-op). */
  removeInstance(key: string): void;
  /** Patch an instance's cfg (period/colors…) and recompute just that instance. */
  updateInstance(key: string, patch: Record<string, unknown>): void;

  // ── events ──
  /** Subscribe to an instance event; the returned function UNsubscribes.
   *  The name is typed ({@link ChartEvent}) rather than a free string: an event bus keyed by
   *  `string` accepts a typo and then stays silent forever, which is the one failure a
   *  subscription cannot debug itself out of.
   *  @read — it only observes — and the function it answers only UNsubscribes. */
  subscribe(event: ChartEvent, cb: (payload?: unknown) => void): () => void;
}

/**
 * Create a chart instance that fills `el`.
 * @param el   host container (sized by the host's CSS)
 * @param config construction options (all optional)
 */
export function createChart(el: Element, config?: ChartConfig): ChartApi;

// ═══════════════════════════════════════════════════════════════════════════════════════
// The NON-CARTESIAN public factories — the same library, their own containers: the radial
// family (pie · donut · sunburst · gauge · bullet · funnel · pyramid · spider · polar),
// the treemap, and the DOM datagrid. Their door PARAMETER types are authored in the
// implementation modules as the public contracts and re-exported here; the Api interfaces
// below are the hand-curated public pins — chart-api.api-check.ts assigns the REAL factory
// returns to them, so any runtime drift fails `npm run typecheck` (a stronger pin than
// prose: conformance is compiler-checked, not kept by review alone).
// ═══════════════════════════════════════════════════════════════════════════════════════

export type {
  RadialConfig, GaugeSpec, StageOpts, SpiderSpec, PolarGridSpec,
  PolarSeriesSpec, PolarSeriesOpts, RadialHit,
} from './radial.ts';
export type { TreemapConfig, TreemapHitInfo } from './treemap.ts';
export type { TreemapNode } from '../chart-render/treemap-layout.ts';
export type { DatagridPort, DatagridApi } from '../chart-ui/datagrid.ts';
export type { GridColumnSpec } from '../chart-render/grid-model.ts';
import type { RadialConfig as _RadialConfig, GaugeSpec as _GaugeSpec, StageOpts as _StageOpts, SpiderSpec as _SpiderSpec, PolarGridSpec as _PolarGridSpec, PolarSeriesSpec as _PolarSeriesSpec, PolarSeriesOpts as _PolarSeriesOpts, RadialHit as _RadialHit } from './radial.ts';
import type { TreemapConfig as _TreemapConfig, TreemapHitInfo as _TreemapHitInfo } from './treemap.ts';
import type { TreemapNode as _TreemapNode } from '../chart-render/treemap-layout.ts';
import type { DatagridApi as _DatagridApi, DatagridPort as _DatagridPort } from '../chart-ui/datagrid.ts';

/** Every radial/treemap data door ANSWERS — errors are returned, never thrown (the setTable
 *  discipline). Wrong-container calls (e.g. setGauge on a pie) THROW at the door instead:
 *  that is a programming error, not a data error. */
export type RadialDoorResult = { ok: true } | { ok: false; errors: readonly { code: string; message: string }[] };
/** The tree doors' error rows carry the offending node ids (duplicate/invalid nodes); the
 *  treemap Table door can also surface bind errors ({code, message}). */
export type TreeDoorResult = { ok: true } | { ok: false; errors: readonly ({ code: string; message: string } | { code: string; ids: string[] })[] };

/**
 * The instance handle returned by {@link createRadialChart}. ONE engine parameterized by
 * `config.type` — each door belongs to a type family and THROWS on the wrong container
 * (a silently-ignored call is the family anti-pattern); data problems come back as
 * `{ok:false, errors}` values.
 */
export interface RadialChartApi {
  /** pie/donut — replace the slice set (labels + values ≥ 0). */
  setData(rows: Array<{ label: string; value: number }>): RadialDoorResult;
  /** pie/donut — the Table door: {label: categorical, value: numeric nonNegative}. */
  setTable(table: Table, binding: { label: string; value: string }): RadialDoorResult;
  /** pie/donut — explode slice(s) by label or index (null clears; offsetFrac of the radius). */
  setExploded(sel: number | string | Array<number | string> | null, offsetFrac?: number): RadialDoorResult;
  /** sunburst — the hierarchy (internal nodes carry NO value: their weight = Σ descendants). */
  setTree(root: _TreemapNode): TreeDoorResult;
  /** gauge/bullet — value + [min,max] + zones/thresholds (the bullet maps the same model
   *  onto a linear track and ignores the angles). */
  setGauge(spec: _GaugeSpec): RadialDoorResult;
  /** funnel/pyramid — ordered stages (top-first). */
  setStages(stages: Array<{ label: string; value: number }>, opts?: _StageOpts): RadialDoorResult;
  /** spider — N ≥ 3 axes × M series on the shared [0, rim] scale. */
  setSpider(spec: _SpiderSpec): RadialDoorResult;
  /** polar — the heat lattice (row-major sectors×rings; NaN cells are holes). */
  setPolarGrid(spec: _PolarGridSpec): RadialDoorResult;
  /** polar — append k sector columns (the streaming ring; scrolls once full). */
  appendPolarColumns(cols: ArrayLike<number>): RadialDoorResult;
  /** polar — repaint the NEWEST column in place (the live tick). */
  updatePolarColumn(col: ArrayLike<number>): RadialDoorResult;
  /** polar — traced series OVER the disc (points/line/area/sector), composing with the grid. */
  setPolarSeries(series: readonly _PolarSeriesSpec[], opts?: _PolarSeriesOpts): RadialDoorResult;
  /** CPU hit voice at a client point (authoritative walk, answers before the first frame). */
  hitTest(clientX: number, clientY: number): _RadialHit | null;
  /** ③ — the BODY-LABEL oracle: every label the last frame handed the GPU text lane. The
   *  radial body labels are GPU glyphs, not `<text>` nodes, so this is how a test or proof
   *  reads them; `kind` separates a per-datum NAME from a tick, a read-out or a value tail.
   *  Display-only observability; empty before the first paint. */
  getTextLabels(): ReadonlyArray<{ text: string; kind?: string; x: number; y: number; sizePx: number; anchor?: 'start' | 'middle' | 'end'; font?: 'num' | 'ui' }>;
  /** Observability snapshot. `renderReady` is the GPU LIVENESS witness: the renderer exists
   *  only once the device→surface→renderer chain came up — a dead GPU cannot fake it. */
  getState(): {
    type: _RadialConfig['type'];
    rings: number;
    slices: number;
    renderReady: boolean;
    pie?: { rIn: number; rOut: number; labeled: boolean; explodePx: number; exploded: number[] } | undefined;
    gauge?: { value: number; min: number; max: number; zone: unknown; scale: 'linear' | 'log' } | undefined;
    stages?: number | undefined;
    spider?: { axes: number; series: number; scaleMax: number; webLevels: number } | undefined;
    polar?: { W: number; H: number; appended: number; headCol: number; domain: { lo: number; hi: number } | null; sectorLabels: readonly string[] | undefined; streamed: boolean } | undefined;
    polarSeries?: { count: number; kinds: string[]; domainMax: number | undefined; scaleMax: number } | undefined;
    anim: { motion: boolean; needleActive: boolean; needleTargetDeg: number | null; zoneFading: boolean; stagesGrowing: boolean; exploding: boolean; polarSweeping: boolean; polarSeriesFading: boolean };
  };
  destroy(): void;
}

/** Create a radial container in `el` (sized by the host's CSS; resize is observed). */
export function createRadialChart(el: HTMLElement, config: _RadialConfig): RadialChartApi;

/** The instance handle returned by {@link createTreemapChart}. */
export interface TreemapChartApi {
  /** Replace the hierarchy (leaves carry `value`; branch weight = Σ descendants, validated). */
  setTree(root: _TreemapNode): TreeDoorResult;
  /** The FLAT Table door: {label: categorical, value: numeric nonNegative} → a one-level map. */
  setTable(table: Table, binding: { label: string; value: string }): TreeDoorResult;
  /** The DEEPEST cell under a client point (pure layout descent — answers pre-first-frame). */
  hitTest(clientX: number, clientY: number): _TreemapHitInfo | null;
  getState(): { type: 'treemap'; treemap: { leaves: number; branches: number; tiling: _TreemapConfig['tiling'] } };
  destroy(): void;
}

/** Create a treemap in `el`. */
export function createTreemapChart(el: HTMLElement, config?: _TreemapConfig): TreemapChartApi;

/**
 * Attach the virtualized DOM datagrid to `host` (the one chart type that deliberately does
 * NOT render on the GPU — native scrolling/selection/a11y/i18n; 10⁶-row tables stay
 * O(visible) nodes). Returns the {@link DatagridApi} authored in chart-ui/datagrid.ts.
 */
export function attachDatagrid(host: HTMLElement, port?: _DatagridPort): _DatagridApi;
