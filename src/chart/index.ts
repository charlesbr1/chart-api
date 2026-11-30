// src/chart/index.ts — `createChart(el, config) → ChartApi`, the Tier-2 instance library
// (docs/CHART-V1-PLAN.md). Owns the instance lifecycle: DOM scaffold, the store/dispatch
// loop over the pure reducer, the data binding, the rAF-coalesced render loop, the
// ResizeObserver, and an exhaustive destroy(). No render math lives here.
//
// MULTI-INSTANCE: every identity slot is per-instance — the candle engine (createChartRender()),
// the indicator model (getIndicators().createInstanceModel()), the log/linear scale mode, and the
// drawing context (the UserAnnotations app via getUserAnnotations(), keyed by svgId) — so N createCharts coexist on one page with
// zero cross-talk (the foundation of the Liquid Layout splits). chart.html still mounts exactly one.

import { createEmitter, initialState, MIN_VIEW_BARS } from './state.ts';
import { getIndicators } from './indicators-registry.ts';   // the tier-safe seam (was getIndicators()) — null on a standalone-lib chart
import { getUserAnnotations } from './user-annotations-registry.ts';   // the tier-safe seam (was window.UserAnnotations) — null on a standalone-lib chart (editor P5b degrade)
import { reduce, clampView } from './reducer.ts';
import { getSettingsPopup } from '../chart-ui/settings-popup-registry.ts';   // the tier-safe seam (was window.SettingsPopup) — null off a popup-bearing page
import { createMainAdapter } from './main-adapter.ts';
import { roleFor } from '../user-annotations/lifecycle.ts';   // #88: freeze the level's role at arm time
import { sentinelEdgeDescs } from '../user-annotations/sentinel.ts';   // #88: per-edge arming (hline/trendline=1, rect/channel=2; axis-aware)
import { calibrationRegister, calibrationVerdict } from '../user-annotations/convict.ts';   // #102: the calibration register (COUNTS) read off the stamped vlines
import * as data from './data.ts';
import { tableSeries, SERIES_DATA_SPECS, BOX_DATA_SPEC, MAX_GRID_DIM, gridStreamSeries } from '../chart-render/table-series.ts';
import { prewarmM4Base, M4_PREWARM_MIN_BARS } from '../chart-render/m4-buckets.ts';   // scale-optim S3: the idle pyramid-base warm for huge BYO series
import { createLatticeStream } from '../chart-render/lattice-stream.ts';
import { tableOf, numericColumn, categoricalColumn } from '../chart-render/table.ts';   // D15: the setBoxes door builds its Table internally (rows-of-objects UX)
import { resolveOverlayMarkers, resolveDataLabels, type OverlayMarkerPoint, type DataLabelPoint } from '../chart-render/overlay-markers.ts';   // D15: the marker-overlay resolution core (outlier composition) + ③ its data-label twin
import { buildSeriesAria, annotationVoice, ARIA_TYPE_NAMES, makeAriaMirrorKeyer } from '../chart-render/chart-aria.ts';
import { renderInto, blankFrame, applyViewTransform, invalidateFrame, applyLiveBar, beginTransition, endTransition, getFrameSnapshot, isTransitionInFlight, getDisplayAnchor, buildDataLabelSet, validateDataLabelStyle, type DataLabelSet, type DataLabelStyle } from './render.ts';
import { listRepresentations, pickRepresentation } from '../chart-render/representations.ts';   // DP-3: setType/config.type validate ids against the registry (the API refuses unknowns; the render path alone keeps the candle fallback). DP-5: pickRepresentation reads the chromeVoice capability (heatmap silences the ohlc legend + badge)
import { candleNodeStyleOfType } from '../chart-render/ohlc-representations.ts';   // DP-3 T2.4 typeMorph: a candle-node→candle-node switch → the outgoing/incoming draw style (heikin = style 0 over the HA store — its switch morphs the DATA axis), or null (non-candle-node → instant re-pack)
import { derivedDisplaySeries, paramsKey, feedsDisplayedIndicators } from './representation-a2.ts';
import { drawingsKey } from '../user-annotations/persist.ts';   // DP-3 T3: slot-change detection on setType (Break #2)
import { TOOL_REGISTRY } from '../chart-ui/tool-registry.ts';    // DP-3 P5: the setTool requiresSeriesType gate (T3→T2, downward)
import { drawingsScopeOf } from './representation-scope.ts';   // DP-3 T3: the ONE drawings-slot scope derivation (shared with the #88 cross-scan caller)
import { bDisplaySeries, isBType } from './representation-b.ts';   // DP-3 T3-E: Class-B display stores (own length/time-map — rebuilt per live generation, never in-place)   // P4.2: the cached A2 transform — displaySeries() routes through it (candle = the raw reference itself); paramsKey feeds the mode3d type-coherence stamp; feedsDisplayedIndicators = the Q4 raw-vs-HA indicator-source gate
import { createCandleReflow, planTransition, morphProgress3D } from './candle-reflow.ts';
import { formatBarDate } from '../chart-render/time-axis.ts';
import { createLiveLayer, createWindowLiveSource } from './live.ts';
import { createDrawingsHost, createGameDrawingsHost, type DrawingSettingsPopup, type ChartFireEffect } from './drawings-host.ts';
import { buildFireItems, FIRE_KINDS } from '../chart-render/fire-lines.ts';   // fire on the chart (not just games)
import { createIndicatorsHost } from './indicators-host.ts';
import { getIntroRevealFactory } from './intro-reveal-registry.ts';   // T3 seam — intro-reveal-boot (T4) self-registers createIntroReveal here (training-only)
import { getSfx } from './sfx-registry.ts';   // T3 seam — the Sfx engine (T4) self-registers here on editor/training; null off them (chart standalone-lib → playSfx no-ops)
import { effectiveLockTf } from './indicators-mtf.ts';   // MTF lock predicate — shared with the host's auto/locked split (no drift)
import { attachPanZoom } from '../chart-ui/widgets/pan-zoom.ts';
import { attachCrosshair } from '../chart-ui/widgets/crosshair.ts';
import { attachXyScale } from '../chart-ui/widgets/xy-scale.ts';
import { attachSeriesTooltip } from '../chart-ui/widgets/series-tooltip.ts';
import { attachOhlcLegend } from '../chart-ui/widgets/ohlc-legend.ts';
import { attachIndicatorLegend, instanceLabel } from '../chart-ui/widgets/indicator-legend.ts';
import { attachCompareLegend } from '../chart-ui/widgets/compare-legend.ts';   // L4: the compare legend (chips · % · eye · × · +) — gated on config.compareUi (opt-in ⇒ default charts unchanged)
import { makeCombo } from '../chart-ui/combo.ts';   // L4: the add-compare picker (the legend's « + ») — the shared ARIA listbox combo
import { getToast } from '../chart-ui/toast-registry.ts';   // L4-3: the tier-safe seam to the app toast notifier (null when a page never loaded toast)
import { createIndicatorParamPopup, hasEditableFields, deriveFields } from '../chart-ui/widgets/indicator-param-popup.ts';
import { attachTouch } from '../chart-ui/widgets/touch.ts';
import { makeRotPort } from '../chart-ui/rot-widget-registry.ts';   // A2b: the twist rides the SAME rotation activation machine as the wheel/ball/roulette
import { snapLayerBox } from '../chart-ui/widgets/box-snap.ts';
import { clampParam } from '../indicators/param-bounds.ts';   // #6 : le garde no-op de updateInstance compare les valeurs EFFECTIVES (clampées), pas brutes
import { createMode3D, defaultChart3DConfig } from '../chart-3d/mode3d.ts';   // optional WebGPU 3D candle mode (additive; OFF by default → 2D byte-identical)
import { getAligned, type CompareInstance } from './compare-store.ts';   // L1: the as-of/LOCF alignment core (identity-cached)
import { resolveCompareLane, compareColor, compareDisplayRanges, compareReadoutsFrom, COMPARE_PALETTE } from './compare-facade.ts';   // L3b/L4: the palette + the getCompares() projection + the %-axis widen ranges + the legend read-out %s (pure)
import { priceToPercent, formatPercent } from '../chart-render/percent-scale.ts';   // L4: the compare legend's live % + the crosshair/price pill % (value vs the shared 0% anchor) — same helper the axis widen + GPU lane use
import { cssColorToRgba, hexToRgb } from '../chart-3d/color-util.ts';   // L3b: the compare CSS colour → GPU [r,g,b] for the lane (hex palette + rgb() opts)
import { makeRendererHostGuard } from '../layout/renderer-host.ts';   // B3: the RendererHost PORT
import { bindInternal, internalOf } from './internal-registry.ts';   // B3-c: the privileged surface registry (capability-by-import)
import type { ChartInternal } from './chart-internal';   // B3: the RendererHost PORT (§2.2/D5) — the ONE lifecycle boundary onto the renderer (invalidate·region·resize·destroy)
import { makeCamera, unprojectPlaneZ0, type CameraConfig } from '../chart-3d/camera.ts';   // A1 crosshair-3D: the pure per-move pick/project pair (event-time only)
import { portGeometryOf } from '../chart-render/geometry.ts';   // P6 S6 T4: the §15 identity-cached coords alias (snapshotCellInput)
import { producesLine3DOverlay } from '../chart-3d/overlay-source.ts';   // eligibility for the per-instance "transparent in 3D" toggle (single source with the 3D LINE classification)
import { buildOverlayGeom } from './overlay-geom-provider.ts';   // P4.4 — the per-instance intro companion-fold geometry source (pixel-space raw polylines + bars)
import * as PriceScale from '../chart-render/price-scale.ts';   // P4 — price-scale imported directly (no window.PriceScale bridge)
import { getDefaultScaleMode, setDefaultScaleMode } from '../chart-render/render-singletons.ts';   // P4 — the persisted scale-mode DEFAULT for a new instance + the persist-on-toggle
import { installScaleModePersistence } from './scale-mode-persist.ts';   // P4 firewall — hydrate/persist the scale-mode default (render-singletons is pure T0; the localStorage lives in this impure boot glue)
import { createChartRender } from '../chart-render/chart-render.ts';   // S5 Slice B: the per-instance candle-engine factory imported directly (the window dual-global died in Slice C, the module-default singleton in P6 S2 — the factory is the ONE export).
import type { ChartAction } from './reducer.ts';   // the action union the reducer accepts (type-only)
import type { BarInput, Chart3DConfig, IndicatorSpec, ScaleMode } from './chart-api';   // the PUBLIC surface types this instance builds toward (chart-api.d.ts)

// P4 firewall: hydrate the persisted scale-mode default at lib load — covers the chart page + editor + games
// (all created via createChart, which loads this module). The training hub loads chart/index only lazily (per
// game) yet reads the default for its scale pill at boot, so it calls installScaleModePersistence() itself.
// Idempotent — the first caller wins.
installScaleModePersistence();

let _instanceSeq = 0;

/** The createChart config. The surface seams (axisSide…markers, onPan*) are the CHART-V1 Phase 7
 *  editor-migration hooks (docs/HANDOFF-editor-p7.md §4): each defaults to the chart page's literal, so an
 *  embedder can render the SAME engine as a different surface profile (the editor: axis-left, no time-axis, a
 *  level-markers host, owner pan-hooks) with NO engine fork. The LEAN seams (indicators/drawings/arcade/gpuDisplay:'none',
 *  §B) suppress CONSTRUCTION of the heavy hosts an embedder doesn't use. Omitting them all = today's chart. */
interface ChartConfig {
  asset?: string; tf?: string; svgId?: string;
  type?: string;   // DP-3: initial main-series representation id ('candle' default; unknown ids fall back to candle — pickSeriesRenderer semantics)
  typeParams?: Record<string, number | string | boolean>;   // W3-2: initial per-type params (the same bag setType takes); dropped when `type` is coerced away — a bag is meaningless without its type
  areaGradient?: boolean;   // P5.2: type:'area' with a per-trend vertical-gradient fill (mini-HTF parity) instead of the flat mint fill

  isBlocked?: (e?: PointerEvent) => boolean; crosshairSuppress?: (e: any) => boolean; getSelfgrade?: () => boolean;
  axisSide?: 'left' | 'right' | 'none'; padT?: number; padB?: number; timeAxis?: boolean; gridWrap?: boolean;   // 'none' = chromeless (no price gutter/ticks — the mini-HTF)
  priceBadge?: 'left' | 'right' | false; bandUsesBuckets?: boolean; fullLevelSeries?: number; overscanBars?: number;
  sizeFromClient?: boolean; preserveAspectRatio?: string; scaleMode?: 'log' | 'linear' | 'percent';
  /** TEXT-UNIFY S-B.3b — the axis-label voice: 'svg' (default, the shipped DOM text) or
   * 'gpu' (labels render through the engine text kernel — the SVG gutters keep their
   * grid lines but emit no <text>; the S-C bake-off gate flips the default). */
  textBackend?: 'svg' | 'gpu';
  markers?: any;
  onPanApplied?: (info: { lg: any, slot: number, viewStart: number, viewEnd: number }) => void;
  onPanSettle?: () => void;
  onPaneLabelDblclick?: (inst: any, label: any) => boolean;
  indicators?: Array<{ type: string, cfg?: object, visible?: boolean }>;
  compareUi?: boolean;   // L4: mount the compare legend (chips + « + » picker) in the top-left chrome. OPT-IN — off ⇒ the widget is never created, so a default chart (games/editor/goldens) emits identical DOM. The trading page sets it true.
  drawings?: any;
  twist3D?: boolean;   // wire the touch pinch-twist orientation gesture (default true; the editor opts out — flat-only authoring, no rotation UI to come back)
  /** The GPU display, in ONE three-valued option: 'active' (default) constructed AND activated at β=0
   *  — the flat chart IS this scene and the only thing that paints the series; 'deferred' constructed
   *  but activated later by set3DMode(true) (the CI/oracle door, tilt-to-activate); 'none' no
   *  controller ever (SVG chrome, no series — the deterministic twin of GPU-unavailable).
   *  It replaced the pair `mode3d` + `default3D`, whose four combinations contained an ILLEGAL one;
   *  both legacy keys are refused LOUDLY at construction. Full contract: chart-api.d.ts.
   *  ⚠ THIS INTERFACE IS A PRIVATE MIRROR of the published ChartConfig — a duplicated classification,
   *  which the repo's own law forbids (one source of truth). It is PRE-EXISTING and out of this
   *  slice's scope; it is named here because this very field's old comment had drifted (it still
   *  claimed "Default false — the library/test default stays 2D-until-tilted", false since PHASE C). */
  gpuDisplay?: 'active' | 'deferred' | 'none';
  /** P6 S5 — cell-sink DI (§3.3): the split-controller's per-cell GPU sink for a DOCKED
   *  chartView pane. Present ⇒ this chart draws into the SHARED scene canvas (mode3d never
   *  registers its own canvas; a null mint stays 2D). Absent ⇒ the legacy own-canvas path
   *  (floats, editor, games — byte-identical). */
  renderSink?: (sz: { cw: number; ch: number; dpr: number }, onMessage: (m: unknown) => void) => unknown;
  localization?: { priceFormatter?: (v: number) => (string | number), timeFormatter?: (timeSec: number, stepSec: number) => (string | number) };
  dataProvider?: import('./data.ts').DataProvider;
  liveSource?: any;   // P5 — the live feed (default: window.LiveCandles + the imported live-reconcile functions)
  convictSettings?: DrawingSettingsPopup | null;   // #102 vline conviction picker — host-injected (chart-boot); absent ⇒ no convict popup (games/editor)
  positionSettings?: DrawingSettingsPopup | null;   // #13/#14/#112 position + ladder popup — host-injected (chart-boot); absent ⇒ no position popup (games/editor)
  lineSettings?: DrawingSettingsPopup | null;   // line cosmetics popup — host-injected (chart-boot); absent ⇒ no line popup (editor; training opens it via its own import)
  textSettings?: DrawingSettingsPopup | null;   // text/note/callout popup — host-injected (chart-boot); absent ⇒ no text popup (editor; training opens it via its own import)
  fireEffect?: ChartFireEffect | null;   // burning-drawing WebGL overlay — host-injected (chart-boot); absent ⇒ no fire (editor); threaded to the drawings-host port + LineSettings opts
  a11y?: boolean;
}

/**
 * @param el  host container (the chart fills it; sized by the host's CSS)
 */
/** The retired GPU-display options, module-level so the presence probe allocates nothing per chart. */
const LEGACY_GPU_KEYS = ['mode3d', 'default3D'] as const;

/** A TOTAL description of a rejected option value — used only on the refusal path, so cost is moot
 *  but totality is not: neither JSON.stringify nor String() is total, and a message builder that
 *  throws reports the wrong failure. */
const describeBadValue = (v: unknown): string => {
  const t = typeof v;
  if (t === 'string') return JSON.stringify(v);
  if (t === 'symbol') return (v as symbol).toString();
  if (t === 'object' || t === 'function') return v === null ? 'null' : Object.prototype.toString.call(v);
  return `${v as number | boolean | bigint | undefined}`;
};

export function createChart(el: HTMLElement, config: ChartConfig = {}) {
  if (!el || !(el instanceof Element)) throw new Error('createChart: host element requis');

  // ── THE GPU DISPLAY: one three-valued option, resolved FIRST ───────────────────────────────
  // Resolved before ANY other config read, on purpose: `initialType` below already consults it
  // (a lean instance coerces non-candle to candle), and a config read that can see an unvalidated
  // value is a rule a reader has to hold in their head. Validate once, up front, and every later
  // read is of a value known to be one of three.
  //
  // `gpuDisplay` replaced the pair `mode3d` + `default3D`. Two booleans are FOUR states and one of
  // them is illegal ("no controller, but activate it") — which is exactly the slippage that let
  // `mode3d:true, default3D:false` read as "2D" when it means "nothing will paint the series".
  // REFUSE the legacy keys LOUDLY rather than ignore them: an unknown option is dropped in silence,
  // so a caller left un-migrated would keep its old spelling, silently take the new default, and a
  // spec pinning the old behaviour would go GREEN while testing something else. A gate cannot see
  // the non-TS callers (a copied .js, an inline <script>), so the refusal is the belt that can.
  // Keyed on PRESENCE (`in`), not truthiness: `default3D: undefined` is still a caller left behind.
  // An INDEX loop, not `.find(cb)` and not `for…of`: the callback would close over `config` (one
  // allocation per construction) and `for…of` invokes Symbol.iterator, which allocates an Array
  // Iterator that only escape analysis may elide. Nil either way at construction time — but 0-alloc
  // is a standing law here, and a comment claiming a guarantee it does not have is how the idiom
  // reaches a hot path on false authority.
  let legacyGpuKey: string | undefined;
  for (let i = 0; i < LEGACY_GPU_KEYS.length; i++) {
    if (LEGACY_GPU_KEYS[i] in (config as Record<string, unknown>)) { legacyGpuKey = LEGACY_GPU_KEYS[i]; break; }
  }
  if (legacyGpuKey !== undefined) {
    throw new Error(`createChart: \`${legacyGpuKey}\` was replaced by \`gpuDisplay: 'active' | 'deferred' | 'none'\`. `
      + `'active' (the default) = constructed AND activated at β=0; 'deferred' = constructed, activated later by set3DMode(true); `
      + `'none' = no controller ever. The old pair could express "no controller, but activate it", which is why it is gone.`);
  }
  // `??` would be WRONG here and the belt's own test caught it: `null` is not an omission, it is an
  // explicit non-value someone wrote (`gpuDisplay: cfg.mode || null`), and `?? 'active'` would take
  // the default in silence — the very failure this whole refusal exists to prevent. `undefined` IS
  // treated as absent, because that is what spreading an absent optional produces and it carries no
  // intent. So: undefined ≡ omitted; anything else must be one of the three.
  const gpuDisplay = config.gpuDisplay === undefined ? 'active' : config.gpuDisplay;
  if (gpuDisplay !== 'active' && gpuDisplay !== 'deferred' && gpuDisplay !== 'none') {
    // The formatter must be TOTAL — a refusal that dies while building its own message reports the
    // wrong failure. JSON.stringify throws on a BigInt and on a circular object and renders a Symbol
    // as `undefined` (reading as "omitted" for a value that was written); and String() is NOT total
    // either — it throws on a null-prototype object and on `{toString:null, valueOf:null}`. This
    // covers every type: the tag for objects and functions, an explicit branch for symbols, and a
    // template for the remaining primitives, which are all safe in one.
    throw new Error(`createChart: gpuDisplay must be 'active', 'deferred' or 'none' — got ${typeof gpuDisplay} ${describeBadValue(gpuDisplay)}.`);
  }
  const enable3D = gpuDisplay !== 'none';
  // PHASE C of the drop-SVG flip, finished (owner 2026-06-30 « webgpu is mandatory, our code is for
  // new devices », re-ratified 2026-07-26): the GPU display activates UNCONDITIONALLY at β=0. The
  // opt-in ramp is over — `'deferred'` is an explicit OPT-OUT for the surfaces that activate later
  // (the CI/oracle door, a tilt-to-activate fixture), never a product mode.
  // WHY THE DEFAULT HAD TO MOVE: since P5.4/b8 the SVG candle series only emits under `svgSeries`
  // (one sanctioned caller, the editor mini — check-svg-series-fence.mjs), so a chart that never
  // activated showed NO candles at all, and the ⑥ text-voice defect was the same hole one layer up.
  // The 2D chart is not a mode: it is this scene at β=0, and it is always on.
  const activateAtBoot = gpuDisplay === 'active';

  const emitter = createEmitter();
  // config.type validates against the registry AT CONSTRUCTION (unknown → candle, the pickSeriesRenderer
  // fallback semantics) so state.type never names a representation the dispatchers can't resolve.
  // A LEAN instance (gpuDisplay:'none' — no GPU controller, ever) coerces non-candle to candle: the
  // non-candle visual is GPU-owned (the SVG emits chrome only, §2.3) — booting one would show NOTHING.
  const initialType = config.type && listRepresentations().includes(config.type)
    && (config.type === 'candle' || enable3D) ? config.type : 'candle';
  // W3-2: the initial param bag rides ONLY when the requested type landed (a coerced type drops it — the
  // bag keys belong to the requested type; state.ts freezes its own copy, so the caller's object is safe).
  let state = initialState({ asset: config.asset || 'btc', tf: config.tf || '1d', type: initialType, typeParams: initialType === config.type ? config.typeParams : undefined });
  // localization seam (B3-F): a TradingView-shape { priceFormatter?, timeFormatter? }. Both default to the
  // chart's native formatting (formatPrice/formatPriceFull + the ISO formatBarDate date pill) → omitting
  // `config.localization` is byte-identical (the goldens don't move). priceFormatter rides the priceCtx that
  // already threads to every price label; timeFormatter is read at the crosshair date-pill site below.
  const localization = config.localization || {};
  // one chokepoint for bar-time → label: timeFormatter override (B3-F) or the native ISO formatBarDate (the
  // default kept for the date pill AND the a11y summary, so both honour the seam consistently).
  const fmtBarTime = (timeSec: number, stepSec: number) => localization.timeFormatter ? String(localization.timeFormatter(timeSec, stepSec)) : formatBarDate(timeSec, stepSec);
  let series: any = null;   // the committed Series (chart-api.d.ts Series shape; `any` here — its many call sites read fields the local code doesn't re-declare)
  let priceCtx: any = { isFx: false, decimals: 0, priceFormatter: localization.priceFormatter };
  let storedTfs: string[] = [];       // the active asset's STORED base tfs (manifest keys) — set in load() from assetMeta;
                            // the MTF lock-popup derives its TF options from this (docs/DESIGN-mtf-indicator-lock.md §5)
  let magnet = false;       // OHLC magnet (#2): a chrome MODE (not a tool) — anchors snap to candle O/H/L/C
  let destroyed = false;
  let gpuDead = false;   // latched by on3DUnavailable (WebGPU failure/worker death, pass-C minor 1), UN-latched by on3DReady's painted-frame proof (pass-D f1 — transients are retry-able by design): non-candle types are GPU-owned — setType refuses them while the GPU is known-dead
  let _fireCtxMenu: ((e: MouseEvent) => void) | null = null;  // the right-click fire toggle on `el` (the caller's host outlives destroy → must be removed)
  let _a11yKeydown: ((e: KeyboardEvent) => void) | null = null;  // the opt-in keyboard-nav handler on `el` (same reason — removed in destroy)
  let _a11yLive: HTMLSpanElement | null = null;     // the opt-in screen-reader live region (child of `el` — removed in destroy)
  let _a11yMirror: HTMLDivElement | null = null;    // DP-5 §8: the catalog data-mirror table (child of `el` — removed in destroy)
  // ── lean-instance config seams (docs/HANDOFF-editor-p7.md §B) : an embedder composes a purpose-fit chart.
  // Each defaults to the FULL engine (today's chart page) → omitting them is byte-identical; the editor opts
  // OUT of the heavy hosts it doesn't use (the drawings annotation app + its WebGL fire canvas, the arcade
  // producer, the 3D candle controller) so they're never CONSTRUCTED, not merely left idle.
  const enableDrawings = config.drawings !== false;
  // config.drawings = { hooks, dataHost? } (an OBJECT, not `true`) → GAME-OWNED drawing: the instance hosts the
  // annotation app for its svgId but the embedder (training) injects the game's hooks + owns persistence/grading.
  // A lean createGameDrawingsHost replaces the chart.html persistence/fire/popup host. (true → chart.html host.)
  const gameDrawings = (enableDrawings && config.drawings && typeof config.drawings === 'object') ? config.drawings : null;
  const twist3D = enable3D && config.twist3D !== false;      // B6: the touch pinch-twist pair is only wired when the instance wants orientation gestures (the editor opts out — flat-only authoring)
  // Data-source seam (P3): this instance's data path goes through an injected provider, defaulted to
  // the window-backed adapter (asset-series.js + data-provider.js). Omitting config.dataProvider is
  // behaviour-identical to the hard-wired globals; passing one feeds the chart from any source (the
  // standalone-library seam). Covers the committed load (loadSeries), the sync reflow/preview probe
  // (resolve), and the MTF-lock TF chrome (stepSec/availableTfs/formatTf) — each optional member
  // degrades gracefully when a minimal provider omits it. For the simplest case, ChartApi.setData
  // pushes caller bars directly (no provider). NOT yet routed (separate, larger subsystem seams,
  // tracked follow-ups): the MTF-lock locked-series COMPUTE (indicators-host/indicators-mtf) and the
  // sentinel cross-scan still source window.AssetSeries directly; the asset-switcher combo list lives
  // in the app host (chart-boot.js). See chart/data.ts DataProvider + buildSeries.
  const dataProvider = config.dataProvider || data.createWindowDataProvider();
  // P5 — the LIVE FEED, injectable (the live twin of dataProvider); defaults to the window adapter
  // (window.LiveCandles bound at call time + the imported live-reconcile functions). Omit config.liveSource → identical to today.
  const liveSource = config.liveSource || createWindowLiveSource();
  let readyEmitted = false;
  let raf = 0;
  let prewarmIdle = 0;                       // scale-optim S3: the pending idle M4-base prewarm (0 = none; superseded/destroy cancels)
  let mode3d: ReturnType<typeof createMode3D> | null = null;   // the optional 3D-mode controller (constructed below, after the crosshair)
  // Paint the 3D canvas at the tail of every render path when the mode is active — it reads the SAME
  // stamped geometry the SVG just wrote (chartCoords), so 3D is always one frame consistent with 2D.
  function paint3D() { if (mode3d) mode3d.render(); }
  // Live-tick variant: the O(1) last-candle 3D update (no re-pack) for the live fast path.
  function paintLive3D() { if (mode3d) mode3d.renderLive(); }
  let forceFull = false;   // settle-resnap (vague 3) : le prochain render saute le fast path (sinon il re-validerait le ratio ≠ 1 en boucle)
  let priceOverride: { lo: number; hi: number } | null = null;   // B2/P2: a RAW [lo,hi] band override (game answer-reveal's animating Y axis); null = auto-scan
  let dataLabels: DataLabelSet | null = null;                    // ③ setDataLabels: the resolved per-datum CONTENT labels; null = none (the key never reaches the render opts, byte-identical frames)
  let _imageMarksGen = 0;                                        // DP-5 P5 pictures: supersede in-flight bitmap loads
  const _imageMarkBitmaps = new Map<string, { bitmap: ImageBitmap; src: string; version: number }>();   // per-id bitmap cache + upload version
  let priceBandHint: { lo: number; hi: number } | null = null;   // P3 (money-management): a [lo,hi] band HINT — WIDEN the auto-scanned band to AT LEAST include [lo,hi] (keeps off-screen SL/TP refs visible); distinct from the EXACT priceOverride; null = pure auto-scan
  let reveal: { prevEnd: number; animate: boolean } | null = null;          // B2/P2: forward-reveal mode — animates newly-grown bars (animate:false under reduced-motion → steady grow) + suppresses the live fast path
  let loadSeq = 0;   // belt for stale loads (the reducer's asset:tf match is the suspenders)
  let previewSer: any = null;   // a NON-COMMITTED timeframe preview is on screen (tf-slider drag) — a Series (chart-api.d.ts)
  let previewTf: string | null = null;
  let previewView: { start: number; end: number } | null = null;  // the preview's own window (committed era mapped onto the preview series)

  // ── DOM scaffold: the chart svg + its dedicated crosshair layer (pointer-events:none,
  // NO viewBox → 1 unit = 1 client px; never wiped by renders) ──
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  // 'wosc-N', NOT 'woschart-N': the annotation app's overlayIdFor() strips a literal 'chart-' substring from
  // the svgId — an id containing it would desync the overlay pairing. An embedder MAY name the svg via
  // config.svgId (the editor reuses its existing '#editor-chart' id so its ~25 geometry consumers + chartCoords
  // resolve UNCHANGED) — SAFE only for a lean drawings:false instance (no annotation overlay to pair).
  svg.id = config.svgId || ('wosc-' + (++_instanceSeq));
  if (enableDrawings && config.svgId && config.svgId.includes('chart-')) console.warn(`createChart: svgId "${config.svgId}" contains "chart-" → the annotation overlay pairing would desync; pass drawings:false or rename`);
  svg.setAttribute('class', 'chart-svg');
  // P7 editor parity: an embedder whose viewBox WON'T equal its CSS box (config.sizeFromClient below — a
  // ROUNDED client size over a fractional layout box) needs preserveAspectRatio:none so the frame stretches
  // to the box instead of meet-rescaling (the editor's static #editor-chart carried this attr). Default
  // undefined → no attr set → byte-identical to the chart page (whose box-snapped viewBox == its box, meet==1).
  if (config.preserveAspectRatio) svg.setAttribute('preserveAspectRatio', config.preserveAspectRatio);
  // netteté vague 4 : marqueur lu par indicators/css-vars.js — couleurs d'EMA opaques sur
  // la page chart (propriété JS, PAS dataset : les goldens capturent le dataset brut)
  (svg as any)._indSolid = true;
  el.appendChild(svg);
  // the drawings overlay the annotation app renders into (overlayIdFor: 'overlay-<svgId>')
  const overlay = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  overlay.id = 'overlay-' + svg.id;
  // 'overlay-svg' is the class EVERY drawing style keys on (.overlay-svg .user-line …) —
  // without it the layer paints as stroke-less black defaults (training.js sets it too)
  overlay.setAttribute('class', 'chart-overlay overlay-svg');
  el.appendChild(overlay);
  const xhLayer = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  xhLayer.setAttribute('class', 'chart-crosshair');
  xhLayer.setAttribute('aria-hidden', 'true');
  el.appendChild(xhLayer);
  const livePill = document.createElement('div');
  livePill.className = 'chart-live-pill';
  livePill.textContent = '● LIVE';
  livePill.title = 'Flux temps réel connecté';
  el.appendChild(livePill);

  // ── engine context ──
  const adapter = createMainAdapter();
  // Per-instance candle engine — its `_main` slot is ISOLATED (no process-wide singleton
  // `_main` since P6 S2), so this instance never shares OHLC context with another chart.
  const engine = createChartRender();
  if (engine && engine.bind) engine.bind(adapter.main);
  // Per-instance indicator model — its OWN ordered list + key counter (no cross-chart sharing). The
  // host + the ChartApi operate on THIS model ; getIndicators() stays the SHARED registry/keys.
  // Falls back to the shared default model if a stale indicators bundle predates the factory (#4a).
  const _ind0 = getIndicators();
  const indModel = (_ind0 && _ind0.createInstanceModel) ? _ind0.createInstanceModel() : _ind0;
  // #3: this chart's Y-scale mode (log/linear). Default = the global persisted pref; the setter
  // re-renders THIS chart + persists the global DEFAULT. Per-instance → two charts can differ.
  let scaleMode: ScaleMode = (config.scaleMode === 'linear' || config.scaleMode === 'log' || config.scaleMode === 'percent') ? config.scaleMode
    // DP-5 categorical bar: 0-anchored + sign-partitioned BY SEMANTICS — the finance log
    // default would NaN-poison the band on the first negative value (ln(neg) → a silently
    // blank chart). Creation defaults to linear; an EXPLICIT config still wins (positive-only
    // log bars stay the caller's legitimate choice).
    : (config.type === 'bar' || config.type === 'box') ? 'linear'
    : getDefaultScaleMode();
  // review p2 LOW-1: the mode the RUNTIME bar-flip coerced away - restored on LEAVING 'bar'
  // unless the user explicitly re-chose in between (setScaleMode clears it). Distinguishes
  // "the chart coerced linear" from "the user chose linear" - the compare-flip stash pattern.
  let barScaleCoerced: ScaleMode | null = null;
  adapter.main._scaleMode = scaleMode;   // the hit-test path (drawings/crosshair) follows this chart's mode

  // ── L3b COMPARE state (DESIGN-compare-series §6). The compare list is ordered (draw + legend order); keys
  // are MONOTONIC ('cmp#N', never reused — the sealed residency doctrine). `compareAnchorT`: the shared 0%
  // reference — null = ROLLING (the first visible bar, ≡ L2's percentAnchor), else a pinned epoch-sec
  // (setScaleAnchor). `prevScaleMode`: the mode to restore when the LAST compare leaves (the first compare
  // flips the chart to percent). The pure derivation (getCompares() projection) lives in compare-facade.ts;
  // this file owns the async load, the flip/restore, and routing every mutation through mode3d.invalidate()
  // (the seal-1 contract: a compare add/remove/recolor/re-anchor/visibility re-seeds via a full frame, never
  // a bare redraw — the L3a rebuild path reuses the resident pack/colour cache).
  let compares: CompareInstance[] = [];
  let compareAnchorT: number | null = null;
  let prevScaleMode: ScaleMode | null = null;
  let cmpKeySeq = 0;
  let compareFlipToPercent = false;   // set only around addCompare's internal first-compare flip so setScaleMode can tell it apart from a USER 'percent' request (which figes prevScaleMode ⇒ the explicit choice survives the last-compare removal)
  let _renderLane: ReturnType<typeof resolveCompareLane> = null;   // the lane resolveLane() produced for THIS render (stashed by compareAxis) — reused by compareReadouts so the legend % costs no extra resolve per frame
  let _renderLaneMain: any = null;   // the displayed main `_renderLane` was resolved against — compareReadouts reuses the lane ONLY while this still matches displaySeries() (else a preview / async switch to a different main would read the stale aligned column at a wrong time)
  let comparePickerCount = 0;   // the add-compare picker's ADDABLE-asset count (catalogue minus main minus compared) — the « + » is disabled when 0 so it never looks clickable with nothing to add (empty/failed catalogue, or a tiny universe)
  let compareCatalogueLoaded = false;   // false until the async asset catalogue resolves (or fails) — gates the « no addable asset » hint so a disabled « + » DURING the load doesn't misread as « empty »
  let compareLegend: ReturnType<typeof attachCompareLegend> | null = null;   // L4: attached later (only when config.compareUi); a `let` so liveFastTail + the crosshair port (both defined earlier) can drive it without a TDZ/order hazard
  let compareCombo: ReturnType<typeof makeCombo> | null = null;   // L4: the « + » add-compare picker (disposed in teardown to drop its document/window listeners)
  const MAX_COMPARES = COMPARE_PALETTE.length;   // cap the compare lanes at the palette size ⇒ every live compare gets a DISTINCT colorblind-safe colour (legend readability + GPU 'cmp:'+key stream budget)
  const cmpToRgb = (css: string): number[] => { const h = hexToRgb(css); if (h) return h; const v = cssColorToRgba(css); return v ? [v[0], v[1], v[2]] : [1, 1, 1]; };   // hex (the palette) OR rgb() (user opts.color); white only as a last resort — else every default compare drew white (cssColorToRgba is rgb()-only)
  // The 0% anchor BAR index: the rolling first-visible bar (≡ L2 percentAnchor ⇒ the SVG axis + the GPU widen
  // agree by construction) or a pinned time via the raw main's idxAt. Clamped into range by resolveCompareLane.
  function compareAnchorIdx(main: any): number { return compareAnchorT == null ? (state.view.start | 0) : (main.idxAt ? main.idxAt(compareAnchorT) | 0 : -1); }
  // The seal-1 residency contract in one place: a compare mutation must re-seed the lane via a FULL frame
  // (mode3d.invalidate ⇒ bumpRenderGeneration + drop caches + scheduleFull), NEVER a bare redraw (the L3a
  // rebuild path reuses the resident pack/colour cache). scheduleRender() re-fits the 2D %-axis in lockstep.
  function invalidateCompareLane() { _renderLane = null; invalidateFrame(svg); if (mode3d) mode3d.invalidate(); scheduleRender(); }   // drop the stashed lane FIRST (a compare mutation — add/reload land, remove, visibility, re-anchor — changes it; a sync 'compareChanged'→compareReadouts before the scheduled render must resolve FRESH, never reuse the pre-mutation lane). invalidateFrame next (seal HIGH): the SVG %-axis widen+anchor are computed only in renderInto → without dropping the fast-path frame cache, scheduleRender takes applyViewTransform and the axis goes STALE while mode3d re-renders the GPU with the fresh lane (the setScaleMode precedent)
  // The shared compare resolution (the L3a getCompares seam AND the 2D %-axis widen read it): null unless
  // percent mode WITH a resolvable compare. `alignedOf` = the L1 identity-cached as-of join against the RAW
  // main (a reload → cache miss → auto-recompute). Called each render; getAligned's cache makes it ~free.
  function resolveLane(): ReturnType<typeof resolveCompareLane> {
    if (!mode3d || !mode3d.isActive() || scaleMode !== 'percent' || compares.length === 0 || previewSer) return null;   // compares are a WebGPU lane: no mode3d / 3D off ⇒ can't draw. previewSer (uncommitted tf-slider drag): the compares are loaded at the COMMITTED tf + anchored at the committed view ⇒ suppress on BOTH surfaces (GPU getCompares + SVG axis) so a preview never draws widened candles under a natural axis, nor aligns against the preview series (seal MEDIUM); they resume on commit/clear
    const main = displaySeries();   // the DISPLAYED main (== mode3d's getSeries + render's percentAnchor series) so the compare 0% anchor matches the axis + the GPU candles for value-changing types (Heikin) (seal LOW)
    if (!main || !main.bars || !main.bars.c) return null;
    return resolveCompareLane(compares, main.bars.c, compareAnchorIdx(main), (c) => (c.series ? getAligned(main, c.series) : null), cmpToRgb);
  }
  // The visible compares' display %-ranges → the SVG %-axis widens to the shared union band (buildChartFrame),
  // matching the GPU-widened candles. null ⇒ the natural axis (byte-identical to the pre-compare L2 % axis).
  // The SVG %-axis's compare inputs (ONE resolveLane call): the display %-RANGES the axis widens to + the shared
  // 0% ANCHOR (aMain — the rolling first-visible close, or a pinned setScaleAnchor close). null when no compare
  // draws (⇒ the natural axis, byte-identical). The GPU lane (mode3d) rebases to the SAME aMain, so the axis +
  // the candles agree — including under a pinned anchor (fixes the setScaleAnchor axis-vs-candle desync).
  function compareAxis(): { ranges: Array<{ min: number; max: number }> | null; anchor: number } | null {
    const lane = resolveLane();
    _renderLane = lane;   // stash for compareReadouts (the legend %) to REUSE this frame ⇒ ONE resolveLane per render, not a 2nd on each 'rendered'/crosshair (valid between renders: every lane-affecting change routes through a render that re-runs compareAxis)
    _renderLaneMain = lane ? displaySeries() : null;   // stamp the main it aligns against (resolveLane read the same displaySeries()) so a stale reuse is caught
    if (!lane) return null;
    const r = compareDisplayRanges(lane.list, state.view.start, state.view.end);
    return { ranges: r.length ? r : null, anchor: lane.aMain };
  }
  // L4 — each compare's live % at `bar` (< 0 ⇒ idle = the live edge), for the legend chip read-out. REUSES the
  // lane compareAxis() resolved THIS render (`_renderLane`, not a fresh resolveLane) so the chip % is the EXACT
  // number the GPU lane draws AND there's one resolve per frame. null percent = no drawable lane (2D/preview),
  // not loaded, or a hole at the bar ⇒ the chip shows « — ». Keyed by every compare so a dropped/unloaded one
  // still gets a row (a just-added compare reads « — » for one frame, until the scheduled render re-resolves).
  function compareReadouts(bar: number): Array<{ key: string; percent: number | null }> {
    const main = displaySeries();
    // reuse the render's stashed lane on the COMMON path (same displayed main object — every ordinary
    // 'rendered'/crosshair/forming-tick frame, since compareAxis just resolved against this same main). On a
    // MISMATCH (a tf-preview or the deferred window of an async asset/tf switch changed the displayed main
    // between renders) resolve FRESH against the current main, so aligned[i] is never read at a wrong time
    // (η seal LOW: a shorter new main would slip a stale finite %). The extra resolve fires only on those rare
    // off-render frames, so the per-frame single-resolve the perf fix bought still holds.
    const lane = (_renderLane && main === _renderLaneMain) ? _renderLane : resolveLane();
    const len = main ? main.length : 0;
    const i = bar >= 0 ? Math.min(bar | 0, len - 1) : len - 1;   // -1 = idle → the newest displayed bar
    const byKey = new Map((lane ? compareReadoutsFrom(lane.list, i) : []).map((r) => [r.key, r.percent]));   // the pure %-math (out-of-range / hole → null)
    return compares.map((c) => ({ key: c.key, percent: byKey.has(c.key) ? (byKey.get(c.key) as number | null) : null }));   // every compare gets a row; one absent from the lane (dropped / unloaded) reads « — »
  }
  // L3b — reload every compare whose series was loaded at a DIFFERENT tf than the chart's current one. A main TF
  // switch re-loads the main at the new tf; the compares must follow (a daily compare on an hourly main would
  // draw as a step function). Hooked to 'dataChanged' + self-gated on loadedTf ⇒ it fires ONLY on a real tf
  // change: a live appendBars (same tf) and a pure ASSET switch (same tf — getAligned auto-realigns against the
  // new main via its identity cache) are no-ops. Each reload lands independently; a compare removed meanwhile,
  // or a further tf switch (state.tf moved again), is skipped — the newest switch's reload wins (convergent).
  function reloadCompares(): void {
    const tf = state.tf;
    for (const c of compares) {
      if (c.loadedTf === tf) continue;                     // already loaded/loading/FAILED at tf (loadedTf is OPTIMISTIC, set below) — a live appendBars (same tf) is a true no-op EVEN for an unloaded/failed compare; only a genuine tf change re-attempts (was: an unloaded compare re-fired loadSeries + 'error' on every closed bar — the reload storm)
      const inst = c;
      inst.loadedTf = tf;                                  // OPTIMISTIC: mark "attempting at tf" BEFORE the async so (a) a bar closing mid-load spawns no duplicate load, (b) a FAILED load doesn't retry-spam every dataChanged. A genuine tf switch (loadedTf ≠ newTf) re-attempts.
      // new Promise(executor) so a SYNCHRONOUS throw from loadSeries (the contract allows a sync ChartSeries
      // return ⇒ a sync throw is possible) becomes a REJECTION caught below — not an escape into the
      // dataChanged emit chain (addCompare's await/try-catch already absorbs this; keep the two consistent).
      new Promise<Awaited<ReturnType<typeof dataProvider.loadSeries>>>((res) => res(dataProvider.loadSeries(inst.asset, tf))).then((ser) => {
        if (destroyed || !compares.includes(inst) || state.tf !== tf) return;   // torn down, removed, or a newer tf switch owns the outcome
        inst.series = ser;
        invalidateCompareLane();
        emitter.emit('compareChanged', { list: api.listCompares() });
      }).catch((e) => {
        if (destroyed || !compares.includes(inst) || state.tf !== tf) return;   // stale/removed/torn-down reject: a newer reload owns the outcome — no series drop, no spurious 'error' toast
        // the CURRENT reload failed: drop the stale old-tf series AND re-seed the lane (mirror the success path) —
        // else the resident GPU pack keeps redrawing the wrong-resolution line on pans/live ticks and the chip
        // % stays stale, contradicting the toast. invalidateCompareLane drops the pack + nulls _renderLane; the
        // compareChanged repaints the chip to « — »; then the toast surfaces. loadedTf=tf gates a retry until a real tf switch.
        inst.series = null;
        invalidateCompareLane();
        emitter.emit('compareChanged', { list: api.listCompares() });
        emitter.emit('error', { scope: 'compare', asset: inst.asset, tf, error: e });
      });
    }
  }

  // ── store ──
  /** @returns true when the state changed */
  function dispatch(action: ChartAction): boolean {
    const next = reduce(state, action);
    if (next === state) return false;
    state = next;
    return true;
  }

  // ── editor-surface render seams (docs/HANDOFF-editor-p7.md §4 — CHART-V1 Phase 7, Phase A) ──
  // The geometry/axis PROFILE forwarded into render.js on every render path. Each key defaults to
  // `undefined`, which renderInto/applyViewTransform read as the chart page's literal (axis-right,
  // time-axis on, grid-wrapped, right price-badge, overlay-aware overscan, indicator-count level
  // series) — so a createChart() with NO surface config emits byte-identical frames (the gate is
  // tests/chart/chart-instance-golden). The markers host + the pan owner-hooks differ per render path
  // (the asset-switch morph SEED gets NEITHER — the morph drives the candle DOM directly; markers
  // re-emit on the settle full render), so they're passed per-site below, not bundled here.
  const surfaceCfg = {
    engine,                          // per-instance candle engine — renderInto prefers opts.engine over the global
    scaleMode,                       // #3: per-chart scale mode — buildChartFrame reads it; setScaleMode updates it
    seriesType: state.type,          // DP-3: the main-series representation id — pickSeriesRenderer reads it (render.ts); setType updates it (mirror of scaleMode)
    axisSide: config.axisSide,
    padT: config.padT,
    padB: config.padB,
    timeAxis: config.timeAxis,
    gridWrap: config.gridWrap,
    priceBadge: pickRepresentation(state.type).capabilities.chromeVoice === 'none' ? (false as const) : config.priceBadge,   // DP-5: heatmap's c = a packing artifact — no last-price badge/snap-line
    bandUsesBuckets: config.bandUsesBuckets,
    fullLevelSeries: config.fullLevelSeries,
    overscanBars: config.overscanBars,
  };
  // markers + the pan owner-hooks are snapshotted here as well (surface config is fixed at construction — a
  // dynamic swap would be an api method, not config mutation), but they're applied PER-SITE rather than
  // folded into surfaceCfg's spread: the markers host renders on committed + tf-preview frames but NOT the
  // asset-morph seed (the morph drives the candle DOM directly; markers re-emit on the settle full render).
  // onPanApplied fires per applied fast-pan frame; onPanSettle is composed AFTER the chart's own resnap.
  const markersHost = config.markers || undefined;
  const onPanApplied = config.onPanApplied;
  const onPanSettle = config.onPanSettle;

  // ── TEXT-UNIFY S-C — the GPU axis-label voice, ONE source for every 2D render site ──
  // Shared by the COMMITTED and TF-PREVIEW renders (S-B p2: the preview spread surfaceCfg alone, so
  // renderInto ran the SVG voice without re-handing labels and paint3D mounted the STALE committed
  // set over preview candles). The morph SEED deliberately stays SVG-voiced: a morph draws no GPU
  // text (renderFull/redrawCamera bail), so reflow onStart clears the mode3d stash instead — the
  // mid-morph relabels then keep the seed's fresh <text> alive rather than stripping them blank.
  // p1 MED-2: lean instances ignore the flag — enable3D gates the lane at the source (without a GPU
  // display there is no consumer, and a muted SVG voice would leave the axes blank-labelled).
  // 'svg'/absent ⇒ both fields undefined — byte-identical opts for every shipped caller.
  let textFallback = false;   // S-C LOW-2: latched when the worker's chrome webfonts are terminally down
  /**
   * ⑥ — THE VOICE FOLLOWS THE PAINT. The defect this closes, measured on `createChart(host, {})`:
   * the GPU voice was claimed, the SVG `<text>` went mute, SIXTEEN labels were computed and handed
   * over, and NOTHING painted them — the price-axis gutter carried 884 ink pixels in 7 colours
   * against 9025 in 581 on an active chart. Unlabelled axes out of the library's own defaults.
   *
   * THE CAUSE was one layer down and is fixed there (see `gpuDisplay` / `activateAtBoot` above — PHASE C): a chart that
   * never activated its GPU display had no candles either. So in the shipped configuration this
   * predicate is now ALWAYS true at construction, and the DOM of a chart never changes voice
   * mid-life — which is what the 20-red measurement of the `3dReady`-only gate was telling us.
   *
   * This stays as the BELT for the surfaces that legitimately paint nothing at first: a chart that
   * opted OUT of the GPU display keeps its SVG axis labels (mute them and it has no consumer at
   * all), and one that activates LATER — the rot-widget's legacy tilt-to-activate calls set3DMode
   * whenever it likes, and no instant can prove "never" — takes the GPU voice at its first painted
   * frame. Forward only, and visually inert since the S-D badge payment made both voices mirror
   * face, weight, size and colour (the bake-off holds that at 6/6).
   */
  let gpuTextPainted = false;
  /** ⑥ — the voice the DOM is CURRENTLY speaking, read from the stamp `renderInto` maintains in both
   *  directions (its LOW-1 fix). Reading it beats mirroring it in a local: the preview and morph-seed
   *  renders emit chrome too, and a mirror updated only on the committed path would go stale against
   *  them, which is exactly how a DOM ends up holding one voice while the lane speaks the other. */
  const domVoice = (): 'gpu' | undefined => (svg.dataset.textBackend === 'gpu' ? 'gpu' : undefined);
  const handAxisLabels = (labels: unknown[]) => { if (mode3d) mode3d.setChromeText(labels as never); };
  // S-D.1 — the S-C sink-mode structural gate is LIFTED: labels stay CHART-LOCAL css and the
  // cell path maps them through the CELL viewport (setRegion makes the cell rect the GPU
  // viewport; drawTextLabels scales its pixel-ortho by the cell dims — renderer.ts). A cell
  // chart's text rides its seed/delta frames exactly like a float's.
  // S-E — THE LIB DEFAULT FLIP: the GPU voice is the default on every 3D-capable chart
  // ('svg' is the explicit opt-out; lean/2D instances still ignore the flag via enable3D;
  // textFallback still forces the SVG voice for the session). Gated by the S-C bake-off
  // (6/6 no-regress) + the S-B..S-D proof chain.
  /**
   * ⑥ (review p1 MED-3) — WHO CAN PAINT, which is NOT the same question as "is 3D active". Both
   * branches are MEASURED, headed, on the real surfaces:
   *  · an instance that owns its canvas gets `style.display = 'none'` on it while deactivated
   *    (mode3d.setActive), so NOTHING can paint its chrome text — measured on a hand-made instance:
   *    canvas display 'none', zero axis `<text>` in the DOM. The 7 games release flat 3D once per
   *    question to replay their reveal (training-game-arcade), so muting the SVG voice there would
   *    leave the axes unlabelled for the reveal's whole duration — the ⑥ defect in a window.
   *  · a `renderSink` instance (the workspace cells) owns NO canvas: the hub's shared scene canvas
   *    keeps compositing. Measured on the product page, headed: the price gutter reads 1933 ink px
   *    in 319 colours ACTIVE and 1933 in 319 DEACTIVATED, canvas display 'block' throughout. Its
   *    voice must NOT flip — this is the surface the earlier "the lane keeps painting once the
   *    surface is up" measurement was taken on, and it was right THERE and over-generalised.
   * So: before the first paint the DECLARATION decides (no boot flip; the on3DUnavailable funnel
   * repairs a failed activation), and after it the PAINTER decides.
   */
  /** ⑥ — the lane must never keep a label set nobody will refresh: when the voice goes DOWN, drop it.
   *  Called at the head of EVERY render path (committed and tf-preview), because the next activation
   *  paints its first frame from that stash and the view may have moved meanwhile. Idempotent: a second
   *  call while already down re-assigns the same null. */
  const syncVoiceDown = () => { if (textVoice().textBackend === undefined && mode3d) mode3d.setChromeText(null); };
  const gpuVoiceHasPainter = () => (!gpuTextPainted
    ? activateAtBoot
    : ((mode3d !== null && mode3d.isActive()) || config.renderSink !== undefined));
  // ⑥ (review p1″ MED-1) — THERE IS NO THIRD CLAUSE, and the reason is worth keeping. A
  // `set3DMode(false, {forIntro})` release — the mini-HTF's per-question hand-off to a reveal that
  // repaints the same surface — briefly had one, on the argument that flipping the voice there swaps
  // nothing and saves a full render. The first half is true (that caller is chromeless: axisSide
  // 'none', no time axis, no badge, no indicators) and the second is FALSE: the mini pins a
  // `priceOverride` on every drive (setPriceScaleOverride), and the fast path requires `!priceOverride`,
  // so both frames are full renders either way. What the clause really saved was one dataset write, one
  // `setChromeText(null)` field assignment, and — in the SVG voice — the label build plus
  // resolveAxisTextColors' two-node probe (append + two getComputedStyle + remove), which makes the
  // deletion net CHEAPER on that surface, not merely free (p1‴ NIT-2: the first count omitted the probe,
  // and the omission ran against the clause it was defending) — against widening this predicate with a state where the
  // GPU voice is held with NO painter, which is the ⑥ defect's own class, kept unreachable only by
  // there being a single caller and an untyped options bag. Three review passes spent a finding each on
  // justifying it; deleting it is cheaper than describing it, and it costs the mini nothing.
  const textVoice = () => (enable3D && gpuVoiceHasPainter() && !textFallback && (config.textBackend ?? 'gpu') === 'gpu'
    ? { textBackend: 'gpu' as const, onAxisLabels: handAxisLabels }
    : { textBackend: undefined, onAxisLabels: undefined });
  // S-C LOW-2 (generalized S-D.1) — the GPU text lane is TERMINALLY silent for this session:
  // the worker capped its chrome-font retries, OR a cell sink minted null (C6 — a dead sink
  // never falls through). Either way the lane would run PERMANENTLY blank axes where the SVG
  // voice still works. Fall back for the session: the voice fields go inert, the (now false)
  // witness stamp is dropped, and one full render re-emits the SVG <text>. mode3d cleared its
  // own stash before invoking this callback, so no stale GPU labels can mount in between.
  function onTextVoiceLost() {
    if (textFallback || destroyed) return;
    textFallback = true;
    delete svg.dataset.textBackend;
    forceFull = true; scheduleRender();
  }

  // ── render loop (rAF-coalesced) ──
  function scheduleRender() {
    if (raf || destroyed) return;
    raf = requestAnimationFrame(() => { raf = 0; renderNow(); });
  }
  // The indicators host to feed renderInto. The host EXISTS even on a lean instance (config.indicators:[]), so
  // passing it would make render.js stamp dataset.paneH="0" — a foreign field the EDITOR surface must not grow
  // (its goldens capture the raw insertion-ordered dataset; the legacy no-indicators editor had none). A surface
  // with ZERO instances has no panes, so treat it as no-indicators: pass undefined → renderInto skips the (empty)
  // indicator content AND the paneH stamp. Byte-neutral for the chart page (it always carries vol+macd →
  // instances present → the host is passed exactly as before).
  function indForRender() { return (indModel && indModel.instances.length) ? indicators : undefined; }   // .instances = the raw array (zero-alloc length read per frame; listInstances() would map a fresh copy)
  function renderNow() {
    if (destroyed) return;
    if (isTransitionInFlight(svg)) return;   // a reflow morph owns the surface — it drives the candle DOM directly (the seriesLen===0 blank below would otherwise wipe the seed mid-morph)
    // ⑥ (seal p2 LOW-2) — THE VOICE-DOWN STASH DROP BELONGS TO EVERY renderInto CALLER, not just the
    // committed one. `syncVoiceDown()` is hoisted above the tf-preview branch because that branch
    // RETURNS before the self-heal below, so a voice that went down while a preview was armed used to
    // leave the lane holding a label set nobody would refresh — and `previewSer` survives an arbitrary
    // set3DMode(false)/set3DMode(true) pair (it is cleared only by dropPreview), so mode3d's own rAF
    // could post that stale set one frame ahead of the fresh hand-over. Two published doors reach it;
    // no product surface drives it, which is why the seal rated it LOW — but "no future path can
    // forget" is a claim the code now actually keeps.
    syncVoiceDown();
    if (previewSer && previewView) {
      forceFull = false;   // étanchéité : un settle-resnap armé juste avant un tf-preview ne doit pas forcer le render post-commit (le clear/commit re-rend déjà en full)
      // an uncommitted tf preview owns the surface (slider drag) — a resize/state render
      // mid-gesture re-draws the PREVIEW, never the committed series (the editor's
      // _tfPreviewActive freeze, instance-shaped). Indicators render too: IND recomputes
      // for the preview store (identity-keyed) and the MACD pane keeps its height — no
      // plot jump mid-drag; the committed store recomputes the same way on clear/commit.
      // Re-point the instance's candle context (engine._main === adapter.main) at previewSer before reading it: the
      // candle engine reads OHLC from _main.marketData, and this per-frame preview re-render relies on _main
      // still holding previewSer from the establishing previewTimeframe(). Byte-neutral on the chart page
      // (_main already === previewSer here), but it closes the embedder window where a foreign-series render
      // between establishment and a coalesced preview render would otherwise leak foreign candles into the
      // preview frame — making the self-heal invariant ("every renderInto path re-points _main first") total.
      const ps = displaySeries();              // = derived(previewSer) under a non-candle type; previewSer itself under candle (rawDisplaySeries puts the preview first)
      adapter.setSeries(ps);
      indicators.precompute(feedsDisplayedIndicators(state.type) ? ps : previewSer, previewSer);   // D3: the RAW preview series — Q4 exception: heikin feeds the HA of the preview for VALUES (else MAs jump raw→HA on commit); previewSer stays the RAW color/direction source
      renderInto(svg, { ...surfaceCfg, ...textVoice(), markers: markersHost, series: ps, viewStart: previewView.start, viewEnd: previewView.end, priceCtx, indicators: indForRender(), size: boxSize || undefined });
      crosshair.sync();
      seriesTooltip.sync();
      legend.refresh();    // the preview series owns the screen → read-out shows ITS last bar
      paint3D();
      return;
    }
    if (!series || state.seriesLen === 0) { blankFrame(svg); legend.refresh(); indicators.clearPaneRenders(); paint3D(); return; }   // étape 5: a blank frame has no panes — drop the stale set BEFORE paint3D reads it (render() didn't run to reset it)
    const s = displaySeries();                 // live-extended when the feed is on (DERIVED under a non-candle type)
    adapter.setSeries(s);                      // the candle engine renders whatever the frame renders
    // D3: indicators compute on the RAW instrument OHLC for the close-fit family (a derived o=h=l=c store degenerates
    // ATR/stoch AND drops the host's live stamps). Q4 EXCEPTION: a value-changing type with REAL derived OHLC
    // (Heikin-Ashi, indicatorSource:'displayed') feeds the DISPLAYED HA store for VALUES — MAs/ATR on HA closes
    // (TradingView) — whose transform forwards the __liveGen/__committedSrc/__committedN stamps the host reads. The
    // COLOR/DIRECTION channels (volume/VPVR up-down, flux barColors) stay on the RAW series (D3, 2nd arg) so they never
    // read the HA direction — matching the 3D volume-fold's getRawSeries. Non-HA types: both args are the raw series.
    const rawSer = rawDisplaySeries();
    indicators.precompute(feedsDisplayedIndicators(state.type) ? displaySeries() : rawSer, rawSer);
    // size = la box device-snappée (box-snap.js) : le viewBox émis == la box CSS réelle des
    // couches (possiblement fractionnaire, ex. 683,5) → scale meet exactement 1, le snapping
    // device-pixel §11 atterrit pixel-exact. Fallback clientWidth (lecture arrondie) tant que
    // le ResizeObserver n'a pas livré la première mesure.
    // B2/P2 answer-reveal hints. A reveal grows the view and plays the 'quick' per-bar entrance on the
    // bars revealed since the last full render (introFromBar = the first not-yet-shown bar); priceOverride
    // pins the Y band so it lerps instead of jumping. Both force a FULL render (gated below) — the fast
    // path neither re-scans the band nor emits the per-<g> animatable candles. Null/false on every normal
    // render ⇒ byte-identical.
    const revealFromBar = (reveal && reveal.animate && state.view.end > reveal.prevEnd) ? Math.max(state.view.start, reveal.prevEnd + 1) : null;
    const cmpAxis = compareAxis();
    const opts = {
      ...surfaceCfg, markers: markersHost,
      series: s, viewStart: state.view.start, viewEnd: state.view.end, priceCtx, indicators: indForRender(), size: boxSize || undefined,
      compareRanges: cmpAxis ? cmpAxis.ranges : null,   // L3b: the % axis widens to the compare union band (null ⇒ natural, byte-identical)
      compareAnchor: cmpAxis ? cmpAxis.anchor : null,   // L3b: the % axis 0% anchor = the GPU lane's aMain (honors a pinned setScaleAnchor); null ⇒ render.ts's rolling first-visible default (byte-identical)
      priceLoOverride: priceOverride ? priceOverride.lo : null,
      priceHiOverride: priceOverride ? priceOverride.hi : null,
      priceLoHint: priceBandHint ? priceBandHint.lo : null,   // P3 mm: widen-to-include (chart-frame priceLoHint/priceHiHint) — keeps SL/TP visible without pinning the band
      priceHiHint: priceBandHint ? priceBandHint.hi : null,
      introAnimate: revealFromBar != null ? 'quick' : false,
      introFromBar: revealFromBar != null ? revealFromBar : undefined,
      // owner pan-hook (P7 §4) : undefined sur la page chart → le `if (onApplied)` d'applyViewTransform
      // no-op (byte-identique) ; l'éditeur y branche le re-positionnement de sa couche de zones (Phase B).
      onApplied: onPanApplied,
      // settle-resnap (vague 3 netteté) : un zoom resté sur le fast path laisse la grille
      // déphasée au repos — 200 ms après le geste le pass demande UN full render re-snappé.
      // (P7) le hook embedder est composé APRÈS le resnap natif : config.onPanSettle undefined sur le
      // chart ⇒ comportement identique ; un embedder (l'éditeur) y ajoute son re-pose de grille.
      onSettleResnap: () => { forceFull = true; scheduleRender(); if (onPanSettle) onPanSettle(); },
      // TEXT-UNIFY S-B.3b — the GPU axis-label voice: the 2D pass (full render OR gesture
      // relabel) hands fresh labels here BEFORE the 3D paint that follows in this same
      // handler, so the very next frame/redraw mounts them (zero frames of lag). The
      // fields come from the ONE textVoice() source above (S-C: shared with tf-preview).
      ...textVoice(),
      // ③ — the per-datum CONTENT labels ride the SAME opts both render paths read, so the
      // full render and the gesture fast path bake the same set against their own band.
      dataLabels,
    };
    // ⑥ SELF-HEALING VOICE: a voice change can only be carried by a FULL render — the fast path mutates
    // transforms and can neither add nor remove `<text>` nodes. The DOWN half (dropping the lane's stash)
    // is `syncVoiceDown()` at the head of renderNow, so the tf-preview path shares it (seal p2 LOW-2).
    if (opts.textBackend !== domVoice()) forceFull = true;
    // transform-only fast path first (pan / K-preserving zoom rides the overscan margin);
    // any failed gate falls back to the full frame rebuild.
    const drawn = (!forceFull && !priceOverride && !reveal && applyViewTransform(svg, opts)) || renderInto(svg, opts);
    forceFull = false;
    if (!drawn) { paint3D(); return; }   // degenerate frame blanked the geometry → 3D clears (chartCoords null)
    if (reveal) reveal.prevEnd = state.view.end;   // advance the reveal baseline past the bars this full render just animated
    { const _i = getIndicators(); if (_i) _i.applyIndicatorCssVars(svg); }  // memoized theming (colors + hide classes)
    { const _ua = getUserAnnotations(); if (enableDrawings && _ua) _ua.rerender(svg.id); } // pixel-anchored → re-project per frame (virtualized scene, bounded; owns the overlay viewBox) — window-drop: seam (null on a standalone-lib chart)
    crosshair.sync();      // geometry moved under a stationary cursor → re-place cross + pills
    seriesTooltip.sync();  // §8 live/replay re-solve: the tooltip re-snaps to the moved data
    legend.refresh();      // idle read-out tracks the NEWEST displayed bar (live ticks included)
    // lodK = the zoom aggregation step (K raw bars → 1 drawn candle), surfaced by render.js on a
    // private prop (the axis-RIGHT chart's dataset omits lodK). Correct after BOTH paths — the full
    // render just wrote it, and the transform fast path bails to a full render whenever K changes.
    emitter.emit('rendered', { viewStart: state.view.start, viewEnd: state.view.end, lodK: (svg as any)._lodK || 1 });
    // re-anchor the mounted arcade (SYNC arcade/constants.js ARCADE_EVENT_CHART_RENDERED): the manager
    // invalidates its helper cache + re-runs onChartChanged after every committed frame (full OR fast-pan).
    if (!readyEmitted) { readyEmitted = true; emitter.emit('ready', { asset: state.asset, tf: state.tf }); }
    paint3D();   // the 3D canvas reads the geometry the SVG just stamped (no-op when 3D mode is off)
  }

  // ── data binding ──
  /** The visible era as TIMESTAMPS (committed series + view) — captured BEFORE a switch
   * empties the view, mapped onto the new series by load() (annotations/era survive a
   * timeframe change; bar indices never do). */
  function captureAnchor() {
    if (!series || state.seriesLen === 0) return null;
    // the view indexes the DISPLAYED (live-extended) series — under a Class-B type that is the COLUMN
    // commit-epoch map (pass-8: the raw map at a column index anchored the tf switch/preview to an early
    // era instead of the on-screen bricks). The emitted epochs are REAL bar times either way, so the
    // downstream `ser.idxAt(...)` remaps (load :~405, previewTimeframe) stay correct unchanged.
    const s = isBType(state.type) ? committedDisplaySeries() : (liveLayer.series() || series);
    return s ? { tFirst: s.timeAt(state.view.start), tLast: s.timeAt(state.view.end) } : null;
  }
  /** @param {{tFirst:number,tLast:number}|null} [anchor]  era re-anchor by timestamp (setTimeframe)
   *  @param {number} [spanBars]  reflow span-preservation: pin the view to the last `spanBars`
   *  bars (right-aligned), the slot-correspondence the morph re-homes into (asset switch). */
  async function load(anchor?: { tFirst: number; tLast: number } | null, spanBars?: number) {
    const { asset, tf } = state;
    const seq = ++loadSeq;
    try {
      const [ser, meta] = await Promise.all([dataProvider.loadSeries(asset, tf), dataProvider.assetMeta(asset)]);
      if (destroyed || seq !== loadSeq) return;
      const anchorBars = (spanBars && ser.length)
        ? { start: Math.max(0, ser.length - spanBars), end: ser.length - 1 }
        : ((anchor && ser.length)
          ? { start: ser.idxAt(anchor.tFirst), end: ser.idxAt(anchor.tLast) }
          : undefined);
      if (!dispatch({ type: 'seriesLoaded', asset, tf, length: ser.length, anchor: anchorBars })) return; // stale (selection moved on)
      crosshair.unpin();   // a foreign time pin is bar-indexed — meaningless on the new series (§8 pass-1)
      crosshair.unstick(); seriesTooltip.unstick();   // §8 pass-4 F2: touch-sticky anchors are pixel-anchored with no finger present — on the new identity they'd resurrect at a bar the user never tapped (mouse hover survives, blessed)
      series = ser;
      priceCtx = { ...data.priceCtx(ser, meta), priceFormatter: localization.priceFormatter };   // re-attach the localization formatter across the asset-driven rebuild (B3-F)
      storedTfs = (meta && Array.isArray(meta.tfs) && meta.tfs.length) ? meta.tfs : ['1d']; // MTF lock-popup TF options source
      adapter.main._priceCtx = priceCtx;       // annotation price labels follow the asset's $ context
      adapter.setSeries(ser);
      liveLayer.sync(asset, (meta ? meta.class : null) as string, ser);    // crypto ≤1d subscribes; everything else resets (sync treats any non-'crypto', incl. null, as reset — its param is under-typed `string` in live.js, which this file can't edit)
      syncDisplayedLen();                        // DP-3 T3 (review pass-4 HIGH): AFTER the series+liveLayer rebind — displaySeries() must read the FRESH store (a pre-bind sync read the OLD/null one: renko asset switches kept raw-unit lengths, the view pointing past the columns)
      // DP-3 T4-P0: era preservation under a Class-B type — anchorBars re-anchored the era in RAW bar
      // units, but the view axis is DISPLAY units (columns): syncDisplayedLen's displayLenChanged
      // right-aligns/holds in column space, losing the anchored era. Re-map the anchor EPOCHS through
      // the DISPLAY wrapper's idxAt (the pass-10 preview pattern applied to the committed path). The
      // view lands WITH the load (no viewportChange — the anchorBars/seriesLoaded convention); A-types
      // skip (their raw anchor indices are already exact — byte-identical behavior).
      if (anchor && isBType(state.type)) {
        const ds = committedDisplaySeries();
        if (ds && ds.length) dispatch({ type: 'setVisibleRange', start: ds.idxAt(anchor.tFirst), end: ds.idxAt(anchor.tLast) });
      }
      emitter.emit('dataChanged', { asset, tf, idxToTime: ser.timeAt });
      scheduleRender();
    } catch (e) {
      if (destroyed || seq !== loadSeq) return;
      console.error('[chart] load', asset, tf, e);
      emitter.emit('error', { asset, tf, error: e });
    }
  }

  // ── resize ──
  // invalidate FIRST: the shared fast paths no longer read clientWidth (B2 prereq 2 — a
  // layout read per drag frame/live tick was the editor's #1 reflow), so a resize must
  // drop the snapshot or the fast path would apply stale geometry at the new size.
  // reBox : re-snappe les couches sur la grille device à chaque (re)layout du host (le RO
  // fire aussi à l'observe initial → boxSize est posé avant le premier render utile). On ne
  // style que les ENFANTS du host observé → muter ici ne re-déclenche pas le RO.
  let boxSize: { W: number; H: number } | null = null;
  // config.sizeFromClient (P7 editor parity): feed renderInto the ROUNDED svg client box (svg.clientWidth/Height,
  // integers) instead of snapLayerBox's device-grid FLOOR — and DON'T size the layers (they stay CSS inset:0).
  // This reproduces the legacy editor's exact size read (renderEditorSurface read svg.clientWidth/Height), so a
  // fractional layout box that box-snap would floor (524.8125→524) stays the editor's 525 → byte-parity. Default
  // (false) → snapLayerBox (the chart page's device-exact anti-flou path), unchanged.
  function reBox() {
    boxSize = config.sizeFromClient
      ? ((svg.clientWidth > 0 && svg.clientHeight > 0) ? { W: svg.clientWidth, H: svg.clientHeight } : null)
      : snapLayerBox(el, [svg, overlay, xhLayer]);
  }
  // A resize/dpr change invalidates the morph's captured geometry → abort it and settle at the new
  // size (the morph's `reflow` const is defined below, but these callbacks only ever fire async).
  // hostRelayout = the ONE re-measure+redraw cascade: the ResizeObserver, the dpr watch, AND the
  // RendererHost port's `resize` provider all run it — so api.resize() is a true D5 `layout()`
  // relayout hook (it re-measures; an ancestor scroll/transform change the RO cannot see is
  // exactly what an embedder calls resize() for).
  function hostRelayout() { if (reflow.isActive()) reflow.abort(); reBox(); invalidateFrame(svg); scheduleRender(); }
  const ro = new ResizeObserver(hostRelayout);
  ro.observe(el);
  // Changement de dpr SANS resize CSS (fenêtre déplacée vers un écran d'une autre densité) :
  // la grille device change → re-snap + full re-render (les quanta snapUnit/snapYUnit du
  // frame relisent devicePixelRatio au build). matchMedia ré-armé à chaque transition (le
  // listener d'une résolution donnée ne fire qu'en la quittant).
  let dprMq: MediaQueryList | null = null;
  function armDprWatch() {
    if (dprMq) dprMq.removeEventListener('change', onDprChange);
    dprMq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    dprMq.addEventListener('change', onDprChange);
  }
  function onDprChange() { armDprWatch(); hostRelayout(); }
  armDprWatch();
  const prefersReducedMotion = () => { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } };

  /** Reset the preview triple + rebind the committed series (no render — callers schedule). */
  function dropPreview() {
    previewSer = null; previewTf = null; previewView = null;
    if (series) adapter.setSeries(series);
  }

  // ── live tick layer (crypto, st ≤ 1d; graceful no-op everywhere else) ──
  /** The series the surface DISPLAYS: tf preview > live-extended > committed. */
  function rawDisplaySeries() { return previewSer || liveLayer.series() || series; }
  // DP-3/A2 (P4.2): the DISPLAYED series is the representation's transform of the raw one — cached
  // + identity-disciplined (representation-a2: one wrapper per asset:tf:type, stable across live
  // ticks, rebuilt on raw-store identity change). Under 'candle' this IS the raw reference (the
  // byte-identity contract). Chrome that must read REAL OHLC (indicators D3, legend/crosshair
  // readout, drawings snap, the live layer) stays on rawDisplaySeries().
  function displaySeries() { const raw = rawDisplaySeries(); if (!raw) return raw; return isBType(state.type) ? bDisplaySeries(raw, state.type, state.typeParams) : derivedDisplaySeries(raw, state.type, state.typeParams); }   // DP-3 T3-E: B types route through the Class-B cache (their wrapper owns length/timeAt/idxAt)
  // The COMMITTED display series — displaySeries WITHOUT the preview head (review pass-5 MEDIUM): the live
  // seams must track the COMMITTED axis (state.seriesLen/view) while a frozen tf-preview shadows the display;
  // dispatching a preview length into liveExtended slid the committed view into preview-space. A-types return
  // exactly the committed store's length (preview-immune, byte-identical); B-types its column count.
  function committedDisplaySeries() { const raw = liveLayer.series() || series; if (!raw) return raw; return isBType(state.type) ? bDisplaySeries(raw, state.type, state.typeParams) : derivedDisplaySeries(raw, state.type, state.typeParams); }
  // DP-3 T3-E: the view state is DISPLAY-UNIT space — under a Class-B type the displayed length is the
  // COLUMN count, not the raw bar count. Re-sync after anything that can move it (a type switch, a data
  // load under a B type, a B live rebuild). A-types are an exact no-op (displayed length == seriesLen).
  function syncDisplayedLen() {
    const s = displaySeries();
    if (s && s.length !== state.seriesLen) dispatch({ type: 'displayLenChanged', length: s.length });
  }
  // The BYO-data commit tail shared by setData (bars → buildSeries) and setTable (Table →
  // table-series): supersede morphs/loads, rebind the store + price ctx + live layer, notify.
  // `build(asset, tf)` runs AFTER the label dispatches so the series carries the final labels.
  function commitByoSeries(build: (asset: string, tf: string) => any, opts: { asset?: string; tf?: string } = {}) {
    if (reflow.isActive()) reflow.abort();                    // a racing morph's onCommit would re-load and clobber these bars
    if (mode3d) mode3d.cancelTypeMorph();                     // DP-3 T2.4 Phase B: caller-supplied data rebinds the store — supersede a type morph (same rule as setAsset/setTimeframe)
    const asset = opts.asset || state.asset;
    const tf = opts.tf || state.tf;
    drawings.flush();                                          // in-place popup edits persist under the OLD key
    if (asset !== state.asset) dispatch({ type: 'setAsset', asset });
    if (tf !== state.tf) dispatch({ type: 'setTf', tf });
    dropPreview();
    const ser = build(asset, tf);
    loadSeq++;                                                // supersede any in-flight provider load (load() bails on the seq mismatch)
    if (!dispatch({ type: 'seriesLoaded', asset, tf, length: ser.length, anchor: undefined })) return;
    crosshair.unpin();   // §8 pass-1: bar-indexed pins don't survive a series identity change
    crosshair.unstick(); seriesTooltip.unstick();   // §8 pass-4 F2: nor do touch-sticky pixel anchors (BYO commit door)
    series = ser;
    priceCtx = { ...data.priceCtx(ser, null), priceFormatter: localization.priceFormatter };
    storedTfs = [tf];
    adapter.main._priceCtx = priceCtx;
    adapter.setSeries(ser);
    liveLayer.sync(asset, null as unknown as string, ser);    // BYO-data has no live class → resets the live layer (sync treats null as reset; its param is under-typed `string` in live.js)
    syncDisplayedLen();                        // DP-3 T3 (review pass-4 HIGH): AFTER the rebind — a different-length setData read the OLD series pre-fix and fired displayLenChanged(oldLen), locking the newest bars out (reaches the training games' per-round setData)
    emitter.emit('dataChanged', { asset, tf, idxToTime: ser.timeAt });
    scheduleRender();
    // scale-optim S3: prewarm the M4 pyramid BASE for a huge BYO series in IDLE time (off the
    // TTFP path) — the first zoom-out then derives its level by O(B) merge cascade instead of
    // paying the O(N) scan inside a gesture frame. The DISPLAYED store is the render's key (the
    // A2 derived close-store, memoised per (raw bars, type:params), so the warmed store IS the one
    // the render later keys on); prewarmM4Base no-ops below 2M bars, so provider-fed prod series
    // (≤~575k) never schedule work here. A newer commit that REACHES this point cancels a stale
    // pending warm; an earlier `return` above leaves it armed on purpose — the series did not
    // change, so the pending warm is still aimed at the right store (and the callback re-reads
    // displaySeries() at fire time, so it can never warm a superseded one either way).
    if (prewarmIdle !== 0 && typeof cancelIdleCallback === 'function') cancelIdleCallback(prewarmIdle);
    prewarmIdle = 0;
    if (ser.length >= M4_PREWARM_MIN_BARS && typeof requestIdleCallback === 'function') {
      // RETENTION, stated (review p6): this closure reads displaySeries(), so it holds the chart and
      // its store alive until it fires or is cancelled. destroy() cancels it; a caller that DROPS a
      // ≥2M-bar chart without destroying it pins that store for the life of the pending callback.
      // Same contract as every other listener this instance registers — but the object retained here
      // is the biggest one the engine owns, so it is named rather than left to be discovered.
      let rearms = 0;
      const warm = (deadline: IdleDeadline) => {
        prewarmIdle = 0;
        const bars = displaySeries()?.bars;
        // `o === c` is the cheap identity test for "this store's close column IS the whole story":
        // it admits the A2 derived close-store and the h/l/c store — the shapes whose LINE emitter
        // and (for the fully-aliased one) whose lod-cache columnar derivation read the M4 pyramid —
        // and excludes a real OHLC store, where under the DEFAULT candle type the warm would be a
        // full O(N) scan for a level no code path ever reads (measured 25 ms at 10M). Review p1 F5.
        if (!bars || bars.o !== bars.c) return;
        // The scan is ONE indivisible column pass (~1.2 ms per M bars, measured) — it cannot honour a
        // deadline mid-flight, so the belt is to not START it in an already-spent idle slice. The
        // re-arm is bounded so a chronically short slice degrades to "warm anyway" instead of never.
        if (deadline.timeRemaining() < 8 && rearms++ < 8) {
          prewarmIdle = requestIdleCallback(warm);
          return;
        }
        prewarmM4Base(bars);
      };
      prewarmIdle = requestIdleCallback(warm);
    }
  }
  // The live fast-path TAIL — the in-place forming-tick render, shared by the feed's onUpdate branch and the
  // debug3DLiveTick e2e seam so the two can never drift: 2D SVG last-bar rewrite → legend → the O(1) 3D live
  // path → the arcade re-anchor. Returns whether applyLiveBar LANDED (false ⇒ the caller falls back to a full
  // scheduleRender — applyLiveBar's own gates refused the in-place rewrite).
  function liveFastTail(): boolean {
    if (!applyLiveBar(svg, displaySeries(), priceCtx, undefined, engine)) return false;   // the DERIVED wrapper under a non-candle type — _lastGeom keyed on the RENDERED store's identity (:437); raw `ls` there would silently full-render every tick
    legend.refresh(); if (compareLegend) compareLegend.refresh();   // L4: the live tick moved the last bar → repaint the compare % (this fast path emits no 'rendered')
    paintLive3D();
    // the forming candle moved in place → re-anchor the mounted arcade (applyLiveBar re-stashed its
    // single _arcadeData entry; this invalidates the helper cache + onChartChanged via the manager).
    return true;
  }
  const liveLayer = createLiveLayer({
    onStatus(live) {
      if (destroyed) return;                   // liveLayer.dispose() in destroy() resets → no spurious 'liveStatus' after teardown
      livePill.classList.toggle('on', live);
      emitter.emit('liveStatus', { live });
    },
    onUpdate({ grew, fastEligible }) {
      // Suppress the WHOLE callback during a reflow morph — not just the render. A `liveExtended`
      // dispatch here would slide state.view/seriesLen mid-morph, so the settle render would read a
      // live-extended displaySeries() (+1 bar) at a shifted view and NO LONGER match the morph's
      // frozen t=1 geometry (a one-bar pop at the settle seam, breaking the t=1==settle invariant).
      // The feed re-arms cleanly: onSettle→renderNow reads the live-extended series once the gate clears.
      if (destroyed || !series || isTransitionInFlight(svg)) return;
      const ls = liveLayer.series(); if (!ls) return;
      // DP-3 T3 (review pass-3): the view state is DISPLAY-UNIT space — under a Class-B type liveExtended
      // MUST carry the DISPLAYED length (a raw-length dispatch clamps a column-unit view into the smaller
      // raw index space when columns > raw bars, destroying the position AND fabricating 'pinned').
      // A-types: displayed length == ls.length, byte-identical behavior.
      { const dl = committedDisplaySeries(); dispatch({ type: 'liveExtended', length: dl ? dl.length : ls.length }); }   // right-edge follow when pinned — the COMMITTED axis (a frozen tf-preview must not leak its length here)
      drawings.restampPf();                                    // DP-3 P5: a P&F vertical count on the trailing provisional column follows its growing pole (null-grid no-op off pf; memo-skips a quiet tick)
      if (previewSer) return;                                  // frozen on a tf preview; clear/commit re-renders the latest
      // forming tick in place when possible: no new bar, no derived-tf seam reshape, no
      // view change racing the DOM (pending rAF = stale geometry → full render instead)
      // — the read-out re-reads the mutated bar too (dedupe-keyed: no churn when H/L/C held).
      // INDICATORS intentionally hold their last full-render values during an in-place forming
      // tick: applyLiveBar updates ONLY the candle + the live-price line, not the overlay/pane
      // series (recomputing every indicator per intra-bar tick would erase the fast-path's whole
      // perf win). They refresh on bar close, a derived-tf seam, or any full render (scheduleRender
      // below) — a documented tradeoff (same precedent as #4), not an oversight. Do NOT gate the
      // fast path on visible-indicator count to "fix" this — that regresses the common case.
      // !reveal: during a forward reveal the last candle carries the entrance class + orb, which applyLiveBar's
      // in-place update assumes absent (chart-render.js updateLastBar precondition) → fall through to a full render.
      if (!grew && fastEligible && !raf && !reveal && liveFastTail()) return;
      scheduleRender();
    },
  }, liveSource);

  // ── public API ──
  const api: any = {
    /** Switch asset (and optionally timeframe). When possible the candles REFLOW into the new
     * asset (chart/candle-reflow.ts): the latest N bars morph in place into the new asset's latest
     * N, at the same zoom — no blank, no pop. Falls back to the blank+load path (which resets to
     * the default window) when a morph isn't eligible (no prior frame, reduced motion, the target
     * series isn't cached yet, or the LOD level / bar count wouldn't match). */
    async setAsset(asset: string, tf?: string) {
      // An asset switch SUPERSEDES an in-flight timeframe gesture: announce it synchronously BEFORE the switch so a
      // control (the toolbar tf-control) can abort a glide / debounced wheel-key commit that would otherwise land a
      // stale tf from the OLD asset's ladder onto the new asset. Fires for EVERY entry point (combo, the #88 digest,
      // URL, console) — the removed header onPickAsset cancelGlide() only ever covered the combo.
      if (asset && asset !== state.asset) emitter.emit('assetWillChange', { asset });
      drawings.flush();                        // in-place popup edits persist under the OLD key
      // Capture the OUTGOING frame + view BEFORE the dispatch empties the view (and BEFORE dropPreview
      // nulls previewSer — a preview's series/view wouldn't match the committed srcView).
      const hadPreview = !!previewSer;
      const srcSnap = getFrameSnapshot(svg);
      const srcSeries = displaySeries();
      const srcView = state.view;
      // PRESERVE THE ZOOM across the switch (right-aligned, "latest N reshape into the new asset's
      // latest N") — the morph paths pin the settle view to this span; the legacy/fallback paths must
      // too, else a dezoomed view collapses back to the 240-bar default (clamped to the target length).
      const srcSpan = (srcView && srcView.end >= srcView.start) ? (srcView.end - srcView.start + 1) : undefined;
      const reflowWasActive = reflow.isActive();
      if (reflowWasActive) reflow.abort();     // rapid re-switch: take the safe path (P3 chains smoothly)
      let changed = dispatch({ type: 'setAsset', asset });
      if (tf) changed = dispatch({ type: 'setTf', tf }) || changed;
      if (!changed) return;
      // dedup parity with addCompare's self-guard: if the new MAIN is an asset we were comparing, that lane
      // is now redundant (it would draw as a flat 0% line over the main) — drop it. removeCompare restores the
      // pre-compare scale mode if it was the last one (back to a plain chart, since nothing distinct is compared).
      const selfCmp = compares.find((c) => c.asset === state.asset);
      if (selfCmp) api.removeCompare(selfCmp.key);
      if (mode3d) mode3d.cancelTypeMorph();    // DP-3 T2.4 Phase B: an ASSET rebind supersedes a type morph — its fromSeries/
                                               // fromStyle captured the OLD asset (a residual clock would draw the new asset at
                                               // the stale outgoing style, or cross-blend two assets on a length coincidence).
                                               // The reflow path re-cancels via beginMorph (idempotent); this covers EVERY path.
      dropPreview();
      const nextTf = tf || state.tf;
      // Eligibility for a reflow: a prior rendered frame, a live source, motion allowed, and NOT in a
      // rapid re-switch or over a tf-preview (its own series/view wouldn't match srcView). The morph
      // is LOD-agnostic (it reads the rendered seeds), so mobile/narrow bucketed views qualify.
      const onSettle = () => { invalidateFrame(svg); renderNow(); };   // full render of the committed target + re-arm crosshair/legend/live (overlay restored by onEnd)
      // The promise CONTRACT (B3 seal): setAsset resolves when the switch LANDED (series bound,
      // dataChanged fired) — not merely when the morph animation settled. onCommit fires load()
      // mid-morph fire-and-forget; capture its promise and await it after the run, so a caller's
      // `await setAsset(...)` really is the streaming-safe point (the appendBars label gate
      // relies on it). An ABORTED morph never fires onCommit → commitLoad stays undefined → the
      // superseding op owns the outcome (resolve without the landing — correct).
      let commitLoad: Promise<void> | undefined;
      let fellBack = false;                     // runDeferred's onFallback took ownership (its load ran — SUCCESS OR FAILURE)
      // P4.2: the reflow morph is CANDLE-ONLY machinery (per-<g> SVG candle glide + the 3D
      // captureMorphTgt candle bake) — a non-candle type takes the legacy instant path below
      // (same-zoom preserved via srcSpan; DECISIONS D4: type-adjacent transitions are instant).
      if (state.type === 'candle' && !reflowWasActive && !hadPreview && srcSnap && srcSeries && srcSeries.length > 0 && dataProvider.resolve && !prefersReducedMotion()) {
        const cached = dataProvider.resolve(asset, nextTf);            // SYNC cache probe
        if (cached && cached.length > 0) {
          const plan = planTransition({ srcView, targetLen: cached.length });
          if (plan.canMorph) {                                         // Regime A — target in hand, morph now
            overlay.style.opacity = '0';                              // hide drawings during the morph (load's restore swaps the new key invisibly)
            if (mode3d && mode3d.isActive()) mode3d.beginMorph();     // T1: capture the OUTGOING 3D pack before load commits the target
            await reflow.run({ srcSnap, srcSeries, srcView, targetSeries: cached, plan,
              onCommit: () => { commitLoad = load(undefined, plan.nS); }, onSettle });
            if (commitLoad) { await commitLoad; return; }
            await landAbortedSwitch();
            return;
          }
        } else {
          // Regime B — target NOT cached: hold the old candles (no blank) while fetching, then morph;
          // a slow/failed fetch falls back to the legacy blank+load (never worse than today).
          overlay.style.opacity = '0';
          if (mode3d && mode3d.isActive()) mode3d.beginMorph();       // T1: capture the OUTGOING 3D pack (held on screen during the fetch)
          let span = 0;
          await reflow.runDeferred({
            srcSnap, srcSeries, srcView,
            fetchTarget: () => dataProvider.loadSeries(asset, nextTf),
            planFor: (ser) => { const p = planTransition({ srcView, targetLen: ser.length }); span = p.nS; return p; },
            onCommit: () => { commitLoad = load(undefined, span); }, onSettle,
            onFallback: () => { fellBack = true; if (mode3d && mode3d.isActive()) setTiltChrome(true, Math.max(Math.abs(mode3d.getRotation()), Math.abs(mode3d.getYaw()))); else overlay.style.opacity = ''; if (mode3d) mode3d.endMorph(); series = null; scheduleRender(); return load(undefined, srcSpan); },
          });
          if (commitLoad) { await commitLoad; return; }
          await landAbortedSwitch();
          return;
        }
      }
      // Not eligible (or a cached-but-count-mismatched target): the legacy blank+load — still PRESERVE
      // the zoom span (srcSpan), so a dezoomed switch doesn't snap back to the 240-bar default.
      series = null;
      scheduleRender();        // blank while loading (no stale candles under a new label)
      await load(undefined, srcSpan);

      /** A morph ABORTED before its commit (a relayout/dpr tick invalidated the captured geometry —
       * hostRelayout's abort is COSMETIC) must not strand the SEMANTIC switch: land it by the legacy
       * path — unless another path already owned the outcome. Three distinct guards (seal round 2):
       * `fellBack` — runDeferred's onFallback ran its OWN load, success OR FAILURE (a failed load
       * nulls `series`, so the landed-series guard below cannot see it — re-landing here would
       * double-load and double-emit 'error'); the label guard — a superseding op moved the chart
       * off this switch; the landed guard — a concurrent same-label op (setData) bound its series.
       * Pre-B3 this window left the chart stranded at state=next/series=old forever (probe: a
       * ResizeObserver tick during the hold). load() still self-gates on loadSeq. */
      async function landAbortedSwitch() {
        if (fellBack) return;                                                               // onFallback owns the outcome (even a FAILED load — no retry, no second 'error')
        if (destroyed || state.asset !== asset || state.tf !== nextTf) return;              // a newer op owns the chart
        if (series && series.asset === state.asset && series.tf === state.tf) return;       // already landed (a concurrent same-label op)
        series = null;
        scheduleRender();
        await load(undefined, srcSpan);
      }
    },
    /** Switch timeframe (canonical or synthetic token — asset-series grammar). The visible
     * ERA survives: the window is re-anchored by timestamp onto the new series. */
    async setTimeframe(tf: string) {
      drawings.flush();                        // in-place popup edits persist under the OLD key
      const anchor = captureAnchor();          // BEFORE the dispatch empties the view
      if (!dispatch({ type: 'setTf', tf })) { api.clearTimeframePreview(); return; } // same tf: a preview may still be on screen
      if (mode3d) mode3d.cancelTypeMorph();    // DP-3 T2.4 Phase B: a TF rebind mints a new store — same supersede rule as setAsset
      dropPreview();
      series = null;
      scheduleRender();
      await load(anchor);
    },
    /** Bring-your-own-data: render caller-supplied OHLC bars directly, bypassing the data provider.
     * Builds a Series (chart/data.ts buildSeries), aligns the reducer's asset/tf labels, and renders.
     * Supersedes any in-flight provider load. The simplest embedding path — no provider needed.
     * @param {Array<{time:number,open:number,high:number,low:number,close:number,volume?:number}>} bars  ascending by time (epoch s)
     * @param {{asset?:string, tf?:string, priceDecimals?:number}} [opts] */
    setData(bars: any, opts: { asset?: string; tf?: string; priceDecimals?: number } = {}) {
      if (destroyed) return;
      commitByoSeries((asset, tf) => data.buildSeries(bars, { asset, tf, priceDecimals: opts.priceDecimals }), opts);
    },
    /**
     * DP-5 phase 1 — bind a columnar Table ({x, y} channels) and render it through the CURRENT
     * type (the cartesian XY set — line/area/step-line/line-markers/columns/scatter). Validation
     * happens ONCE at bind (table-series.ts): kind/constraint/X-order errors are RETURNED as a
     * full list, never thrown, never silently coerced. Same feed rules as setData. A destroyed
     * chart returns { ok: false, errors: [] }.
     */
    setTable(table: any, binding: any, opts: { asset?: string; tf?: string; priceDecimals?: number } = {}) {
      if (destroyed) return { ok: false as const, errors: [] };
      const r = tableSeries(table, binding, { spec: SERIES_DATA_SPECS[state.type], asset: opts.asset, tf: opts.tf, priceDecimals: opts.priceDecimals });   // per-type contract (area-range = {x,lo,hi}); absent → the generic XY {x,y}
      if (!r.ok) return { ok: false as const, errors: r.errors };
      commitByoSeries(() => r.series, opts);
      return { ok: true as const };
    },
    /**
     * D15 — set the box-plot data. ONE door: the five-number summary IS the row (§6.10 —
     * apichart splits it across figure setters, the recorded fault). LOUD row-sampled
     * validation through BOX_DATA_SPEC (finite five-number, min ≤ q1 ≤ median ≤ q3 ≤ max,
     * one box per category) — {ok:false, errors[]} with the FULL list, never a throw, never
     * a silent repair (charter #7). AUTO-sets the type to 'box' (the door names the type —
     * one-call UX, charter #0). An EMPTY rows array is a valid stream start (charter #2:
     * a static set is a stream filled in one call — and a stream starts empty). Outliers
     * are NOT a field (charter #4): compose them as a marker overlay on the same axes.
     */
    setBoxes(rows: Array<{ category: string; min: number; q1: number; median: number; q3: number; max: number }>) {
      if (destroyed) return { ok: false as const, errors: [] };
      if (!Array.isArray(rows)) {
        return { ok: false as const, errors: [{ channel: 'rows', code: 'bad-shape' as const, message: 'setBoxes expects an array of { category, min, q1, median, q3, max } rows' }] };
      }
      const table = tableOf([
        categoricalColumn('category', rows.map((r) => (r ? r.category : null))),
        numericColumn('min', rows.map((r) => (r ? r.min : NaN))),
        numericColumn('q1', rows.map((r) => (r ? r.q1 : NaN))),
        numericColumn('median', rows.map((r) => (r ? r.median : NaN))),
        numericColumn('q3', rows.map((r) => (r ? r.q3 : NaN))),
        numericColumn('max', rows.map((r) => (r ? r.max : NaN))),
      ]);
      const r = tableSeries(table, { x: 'category', min: 'min', q1: 'q1', median: 'median', q3: 'q3', max: 'max' }, { spec: BOX_DATA_SPEC });
      if (!r.ok) return { ok: false as const, errors: r.errors };
      if (state.type !== 'box') api.setType('box');
      commitByoSeries(() => r.series, {});
      return { ok: true as const };
    },
    /**
     * D15 — repaint the NEWEST box in place (the candle-live twin for distributions,
     * charter #2 universal verbs). STRICTER than setBoxes on NaN: a live verb wants a finite,
     * ordered five-number and refuses LOUD (setBoxes accepts NaN rows as holes); `category`
     * omitted = unchanged, provided = a rename (dupe-checked LOUD). The repaint rides the
     * columns-family live contract (full render of the visible pack — O(visible)).
     */
    updateLastBox(row: { category?: string; min: number; q1: number; median: number; q3: number; max: number }) {
      if (destroyed) return { ok: false as const, errors: [] };
      if (state.type !== 'box') {
        return { ok: false as const, errors: [{ channel: 'type', code: 'bad-shape' as const, message: 'updateLastBox: the chart is not a box plot — call setBoxes first' }] };
      }
      const s = series as unknown as { length: number; bars: { o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array }; aux?: Record<string, Float64Array>; categories?: readonly string[] } | null;
      if (!s || !s.length || !s.aux || !s.aux.q1 || !s.aux.q3) {
        return { ok: false as const, errors: [{ channel: 'rows', code: 'bad-shape' as const, message: 'updateLastBox: no boxes yet — setBoxes first (a stream starts with its set door)' }] };
      }
      const vals = [row?.min, row?.q1, row?.median, row?.q3, row?.max];
      if (!vals.every((v) => Number.isFinite(v))) {
        return { ok: false as const, errors: [{ channel: 'min≤q1≤median≤q3≤max', code: 'bad-shape' as const, message: 'updateLastBox: the five-number must be finite' }] };
      }
      for (let k = 1; k < 5; k++) {
        if (!((vals[k] as number) >= (vals[k - 1] as number))) {
          return { ok: false as const, errors: [{ channel: 'min≤q1≤median≤q3≤max', code: 'unordered-row' as const, rows: [s.length - 1], message: 'updateLastBox: rows must satisfy min ≤ q1 ≤ median ≤ q3 ≤ max — the chart never silently sorts or clamps a summary' }] };
        }
      }
      const i = s.length - 1;
      if (row.category != null) {
        const name = String(row.category);
        const cats = s.categories as string[] | undefined;
        if (cats) {
          for (let k = 0; k < cats.length - 1; k++) {
            if (cats[k] === name) {
              return { ok: false as const, errors: [{ channel: 'x', code: 'duplicate-category' as const, rows: [i], message: `updateLastBox: category "${name}" already exists — one box per category` }] };
            }
          }
          cats[i] = name;
        }
      }
      s.bars.l[i] = row.min; s.aux.q1[i] = row.q1; s.bars.c[i] = row.median; s.bars.o[i] = row.median; s.aux.q3[i] = row.q3; s.bars.h[i] = row.max;
      emitter.emit('dataChanged', { asset: state.asset, tf: state.tf, idxToTime: (series as { timeAt: (i: number) => number }).timeAt });
      scheduleRender();
      return { ok: true as const };
    },
    /**
     * D15 — the MARKER OVERLAY (outlier composition, charter #4: one concern per series — box
     * outliers are a scatter overlay on the SAME axes, never a field of setBoxes; also generic:
     * event dots, signals). x = a category name (resolved against the CURRENT series — LOUD
     * unknown-category; re-call after a data change) or a raw bar index. Replace-the-set
     * semantics (the overlay-door contract); an EMPTY array clears.
     */
    setOverlayMarkers(points: readonly OverlayMarkerPoint[]) {
      if (destroyed) return { ok: false as const, errors: [] };
      const s = series as unknown as { length?: number; categories?: readonly string[] } | null;
      const r = resolveOverlayMarkers(points, s?.categories ?? null, s?.length ?? 0);
      if (!r.ok) return { ok: false as const, errors: r.errors };
      if (mode3d) mode3d.setOverlayMarkers(r.resolved);
      forceFull = true; scheduleRender();
      return { ok: true as const };
    },
    /**
     * ③ — the DATA LABEL overlay: per-datum CONTENT text anchored to (x, price). The
     * setOverlayMarkers TWIN — same x resolution (category name or bar index, LOUD on an
     * unknown category, re-call after a data change), replace-the-set, empty clears — plus
     * a `text` channel (LOUD on a blank one). DISPLAY-ONLY: the labels are drawn through
     * the ① GPU text emitter in the site sans, and an anchor that falls outside the plot
     * rect is CLIPPED (they never paint over the axis gutters). v1 is author-placed with NO
     * auto-dodge: overlapping labels overlap — `dy` is the knob.
     *
     * BUDGET (know it before annotating a million bars): author text is the proportional voice,
     * so every DISTINCT string is one whole-run atlas slot — unlike the chrome's numerals, which
     * compose per-cluster from a handful of prebaked digits. At the default 10 px on a 2× display
     * a ~6-character label occupies ≈1.9k texels, so the 8×512² R8 budget holds on the order of a
     * thousand distinct strings before the pager starts recycling. The plot-rect cull means only
     * what is ON SCREEN ever reaches the atlas, which is what keeps a large set affordable; a set
     * whose VISIBLE portion exceeds that budget re-bakes per frame instead of degrading gently.
     */
    setDataLabels(points: readonly DataLabelPoint[], opts?: DataLabelStyle) {
      if (destroyed) return { ok: false as const, errors: [] };
      const s = series as unknown as { length?: number; categories?: readonly string[] } | null;
      const r = resolveDataLabels(points, s?.categories ?? null, s?.length ?? 0);
      // rows AND style in ONE verdict: a call that is wrong in both places says so once,
      // rather than making the caller fix a row to discover the anchor was also bad.
      const styleErrors = validateDataLabelStyle(opts);
      if (!r.ok || styleErrors.length) return { ok: false as const, errors: [...(r.ok ? [] : r.errors), ...styleErrors] };
      dataLabels = r.resolved.length ? buildDataLabelSet(r.resolved, opts) : null;
      forceFull = true; scheduleRender();   // ② seal F1: the right-sized trigger — a label-only change must not drop the worker residency
      return { ok: true as const };
    },
    /**
     * D16-full (§6.11) — the STREAMING heat-lattice door: `values` (row-major rows×columns,
     * row 0 = the LOWEST level) fill a W-column RING in one call (head lands on 0 — the
     * static case IS the streaming storage; the append/update verbs scroll it). LOUD on bad
     * dims/length/band/domain (the family contract); NaN cells are HOLES. X = logical column
     * indices (the window repaints in place); Y = level0 + k·pitch price levels (bars' l/h
     * span the band — autoscale frames the map). `domain` FIXES the color normalization (the
     * streaming anti-flicker knob, setPolarGrid parity) — absent = the exact sliding window.
     * Auto-types 'heatmap' (setType('surface') views the SAME lattice as relief).
     */
    setHeatGrid(spec: { values: ArrayLike<number>; columns: number; rows: number; level0?: number; pitch?: number; domain?: { lo: number; hi: number } }) {
      if (destroyed) return { ok: false as const, errors: [] };
      const errors: Array<{ channel: string; code: 'bad-shape'; message: string }> = [];
      const W = spec ? spec.columns : NaN, H = spec ? spec.rows : NaN;
      if (!Number.isInteger(W) || !Number.isInteger(H) || W < 1 || H < 1) {
        errors.push({ channel: 'dims', code: 'bad-shape', message: `setHeatGrid: columns/rows must be integers ≥ 1 (got ${W}×${H})` });
      } else if (W > MAX_GRID_DIM || H > MAX_GRID_DIM) {
        errors.push({ channel: 'dims', code: 'bad-shape', message: `setHeatGrid: the lattice is ${W}×${H} — the GPU texture ceiling is ${MAX_GRID_DIM}` });
      } else if (spec.values == null || typeof spec.values.length !== 'number' || spec.values.length !== W * H) {
        errors.push({ channel: 'values', code: 'bad-shape', message: `setHeatGrid: values carries rows×columns = ${W * H} cells row-major (got ${spec.values == null ? 'nothing' : spec.values.length})` });
      }
      const level0 = spec?.level0 ?? 0.5, pitch = spec?.pitch ?? 1;
      if (!Number.isFinite(level0) || !Number.isFinite(pitch) || !(pitch > 0)) {
        errors.push({ channel: 'band', code: 'bad-shape', message: `setHeatGrid: level0 must be finite and pitch finite > 0 (got ${level0}, ${pitch})` });
      }
      if (spec?.domain != null && (!Number.isFinite(spec.domain.lo) || !Number.isFinite(spec.domain.hi) || !(spec.domain.hi > spec.domain.lo))) {
        errors.push({ channel: 'domain', code: 'bad-shape', message: `setHeatGrid: a fixed domain needs finite hi > lo (got ${spec.domain?.lo}, ${spec.domain?.hi})` });
      }
      if (errors.length) return { ok: false as const, errors };
      const stream = createLatticeStream(W, H);
      const col = new Float64Array(H);
      for (let k = 0; k < W; k++) {
        for (let r2 = 0; r2 < H; r2++) col[r2] = Number(spec.values[r2 * W + k]);
        stream.appendColumn(col);                            // head lands back on 0 (appended === W)
      }
      const s = gridStreamSeries(stream, level0, pitch);
      if (spec.domain) (s.aux as Record<string, Float64Array>)['heatDomain'] = Float64Array.from([spec.domain.lo, spec.domain.hi]);
      if (state.type !== 'heatmap' && state.type !== 'surface') api.setType('heatmap');
      commitByoSeries(() => s, {});
      return { ok: true as const };
    },
    /**
     * D16-full — append k columns (each = `rows` values, level-ascending, oldest→newest).
     * The ring SCROLLS once full (the window repaints in place — the scrolling-lattice
     * reading); uploads are incremental (the (gridId, writes) gate — only the written
     * columns ship, ≤ 2 strided regions once wrapped). The mirror deliberately does NOT
     * re-voice per append (the setPolarGrid streaming stance — a 60 Hz live region is
     * hostile to screen readers; the SET voice stands).
     */
    appendHeatColumns(cols: ArrayLike<number>) {
      if (destroyed) return { ok: false as const, errors: [] };
      const stream = (series as unknown as { heatStream?: import('../chart-render/lattice-stream.ts').LatticeStream } | null)?.heatStream;
      if (!stream) {
        return { ok: false as const, errors: [{ channel: 'grid', code: 'bad-shape' as const, message: 'appendHeatColumns before setHeatGrid — no ring to feed' }] };
      }
      const H = stream.H;
      if (cols == null || typeof cols.length !== 'number' || cols.length === 0 || cols.length % H !== 0) {
        return { ok: false as const, errors: [{ channel: 'columns', code: 'bad-shape' as const, message: `appendHeatColumns takes k×${H} values (level-ascending columns, got ${cols == null ? 'nothing' : cols.length})` }] };
      }
      const col = new Float64Array(H);
      for (let k = 0; k < cols.length / H; k++) {
        for (let r2 = 0; r2 < H; r2++) col[r2] = Number(cols[k * H + r2]);
        stream.appendColumn(col);
      }
      emitter.emit('dataChanged', { asset: state.asset, tf: state.tf, idxToTime: (series as { timeAt: (i: number) => number }).timeAt });
      forceFull = true; scheduleRender();
      return { ok: true as const };
    },
    /**
     * D16-full — repaint the NEWEST column in place (the live tick, charter #2 universal
     * verbs). Rides OUTSIDE the deques (the lattice-stream contract: a pure O(rows) refold
     * — the domain stays exact); never advances the ring.
     */
    updateHeatColumn(col: ArrayLike<number>) {
      if (destroyed) return { ok: false as const, errors: [] };
      const stream = (series as unknown as { heatStream?: import('../chart-render/lattice-stream.ts').LatticeStream } | null)?.heatStream;
      if (!stream) {
        return { ok: false as const, errors: [{ channel: 'grid', code: 'bad-shape' as const, message: 'updateHeatColumn before setHeatGrid — no ring to repaint' }] };
      }
      if (col == null || typeof col.length !== 'number' || col.length !== stream.H) {
        return { ok: false as const, errors: [{ channel: 'column', code: 'bad-shape' as const, message: `updateHeatColumn takes ${stream.H} values (one level-ascending column, got ${col == null ? 'nothing' : col.length})` }] };
      }
      stream.updateLastColumn(col);                          // never throws here: setHeatGrid always fills ≥ 1 column
      emitter.emit('dataChanged', { asset: state.asset, tf: state.tf, idxToTime: (series as { timeAt: (i: number) => number }).timeAt });
      forceFull = true; scheduleRender();
      return { ok: true as const };
    },
    /**
     * Append NEW trailing bars to the current series (§7.9 BYO-streaming — beyond one-shot
     * setData). Bar times must be strictly increasing and strictly after the last bar — a
     * violation THROWS (a producer bug, never smoothed over). On an EMPTY chart the first batch
     * IS the load (delegates to setData). The view follows the right edge iff pinned there
     * (the reducer's 'liveExtended' — TradingView behavior); a panned-back view holds position.
     * Emits 'barsAppended' {start, end} (the §7.9 change-range seam the partial-upload path
     * consumes) then 'dataChanged' (indicators/levels/legend recompute over the grown series).
     * An empty array is a no-op. An active tf-preview keeps the surface (the committed series
     * grows underneath; the preview's own store is untouched — the setVisibleRange freeze rule).
     * Interleaving with asset/tf switches: a MID-SWITCH append (state labels ≠ the series' —
     * the switch dispatched but its series hasn't landed) THROWS (await setAsset/setTimeframe
     * first); past that gate the two setData-mirror guards close the label-matched windows —
     * an in-flight reflow morph is aborted (its onCommit re-load would silently clobber the
     * appended bars + reset the view) and loadSeq bumps (a resolving provider load supersedes).
     * Resets any active internal (crypto) live feed, exactly like setData — manual streaming
     * does not coexist with the built-in feed.
     */
    appendBars(bars: BarInput[]) {
      if (destroyed) return;
      const src = Array.isArray(bars) ? bars : [];
      if (!src.length) return;
      if (!series || !series.length) { api.setData(src); return; }   // first batch on an empty chart = the load
      // LABEL GATE (seal finding): during an asset/tf SWITCH the state labels advance before the
      // new series lands (the morph path dispatches early; the provider load resolves later) —
      // appending onto the OUTGOING series while events would claim the incoming one is a state
      // tear with no correct answer. Refuse LOUDLY; the switch (which returns a Promise) is the
      // embedder's await point. Past the gate, the two setData-mirror guards below close the
      // label-MATCHED windows (a settling same-asset morph; a stale re-load).
      if (series.asset !== state.asset || series.tf !== state.tf) {
        throw new Error(`appendBars: an asset/tf switch is in flight (series ${series.asset}:${series.tf} != state ${state.asset}:${state.tf}) — await setAsset/setTimeframe before streaming`);
      }
      if (reflow.isActive()) reflow.abort();   // a racing morph's onCommit would re-load and clobber these bars (also kills the mid-morph liveExtended pop)
      loadSeq++;                               // supersede any in-flight provider load (load() bails on the seq mismatch)
      let prev = series.timeAt(series.length - 1);
      for (let i = 0; i < src.length; i++) {
        const bt = +(src[i] && src[i].time);
        if (!Number.isFinite(bt) || bt <= prev) {
          throw new Error(`appendBars: bar times must be strictly increasing and after the last bar (bar ${i}: ${src[i] && src[i].time} <= ${prev})`);
        }
        prev = bt;
      }
      const oldLen = series.length;
      const grown = data.appendToSeries(series, src);
      series = grown;
      adapter.setSeries(grown);
      liveLayer.sync(state.asset, null as unknown as string, grown);    // re-base the live wrapper on the grown series (reset semantics, same as setData)
      { const dl = committedDisplaySeries(); dispatch({ type: 'liveExtended', length: dl ? dl.length : grown.length }); }   // follow-iff-pinned view semantics — DISPLAY units of the COMMITTED axis (see the onUpdate seam note)
      drawings.restampPf();                                    // DP-3 P5: the same live seam for BYO streaming (§7.9) — the pf counts follow the appended bars' pole
      // SNAPSHOT the payloads BEFORE emitting (seal R4: a 'barsAppended' listener may re-enter
      // destroy() — teardownChart nulls the module `series`, so reading it after the first emit
      // crashed the in-flight call; setData is immune only by its accidental local capture). The
      // post-destroy second emit delivers to nobody (teardown clears the emitter) and the port
      // invalidate is a guard no-op — the call FINISHES cleanly, the node battery's bar.
      const appendedRange = { start: oldLen, end: grown.length - 1 };
      const dataChangedPayload = { asset: state.asset, tf: state.tf, idxToTime: grown.timeAt };
      emitter.emit('barsAppended', appendedRange);
      emitter.emit('dataChanged', dataChangedPayload);
      rendererHost.invalidate();
    },
    /** Clamped visible window (inclusive bar indices). Inert while a tf preview holds the
     * surface: the render is frozen on the preview, so a wheel/pan slipping through here
     * would silently mutate the COMMITTED view (and skew the commit's timestamp anchor)
     * behind the user's back — the editor gates its view paths on _tfPreviewActive too. */
    setVisibleRange(start: number, end: number) {
      if (previewSer) return;
      if (!dispatch({ type: 'setVisibleRange', start, end })) return;
      // tFirst/tLast (epoch s) ride along for cross-panel interval sync (§8 panel-sync — bar
      // indices are per-panel; time is the shared coordinate). null while no series is loaded.
      const vds = displaySeries();
      emitter.emit('viewportChange', {
        viewStart: state.view.start, viewEnd: state.view.end,
        tFirst: vds ? vds.timeAt(state.view.start) : null,
        tLast: vds ? vds.timeAt(state.view.end) : null,
      });
      scheduleRender();
    },
    /** B2/P2 — pin the price (Y) axis to the RAW [lo,hi] band you pass instead of auto-scanning the visible
     *  bars (the band is reported raw in geom.priceLo/Hi; the ±3% margin is added only in the pixel
     *  projection via logBand). Drives the game answer-reveal's animating scale so it lerps instead of
     *  jumping; reusable for any pinned-scale chart. Pass null/non-finite to resume auto-scale. Forces a
     *  full render (the fast path doesn't re-scan the band). */
    setPriceScaleOverride(lo: number | null, hi: number | null) {
      // Inert while a tf preview holds the surface — the X twin's rationale (setVisibleRange
      // above) applies verbatim: the render is frozen on the preview, so a Y pin slipping
      // through would silently re-scale the COMMITTED chart behind the user's back (§8 pass-4 F3).
      if (previewSer) return;
      priceOverride = (Number.isFinite(lo) && Number.isFinite(hi)) ? { lo: lo as number, hi: hi as number } : null;
      forceFull = true; scheduleRender();
    },
    /** P3 (money-management) — set a price-band HINT: the next renders WIDEN the auto-scanned Y band to AT LEAST
     *  include [lo,hi] (chart-frame priceLoHint/priceHiHint: lo=min(scan,lo), hi=max(scan,hi)), so off-screen
     *  reference levels (SL/TP) stay visible without PINNING the scale (the band still breathes with the candles).
     *  Distinct from setPriceScaleOverride's exact pin. Persistent until changed; null/non-finite clears it. Forces a
     *  full render (the fast path doesn't re-scan the band); the hint then rides subsequent full renders. */
    setPriceBandHint(lo: number | null, hi: number | null) {
      priceBandHint = (Number.isFinite(lo) && Number.isFinite(hi)) ? { lo: lo as number, hi: hi as number } : null;
      forceFull = true; scheduleRender();
    },
    /** §8 panel-sync — pin a time-only crosshair (vertical line + date pill) at the bar nearest
     *  `time` (epoch s); null hides. The pin is sticky and re-derives across renders/pans.
     *  P6 S7 U2: `price` (optional) switches to the group-sync ECHO voice — attenuated pin,
     *  plus an H line + price pill at that price when finite (null = time-only echo). */
    crosshairAtTime(time: number | null, price?: number | null) {
      if (time == null || !Number.isFinite(time)) {
        // U2: an ECHO-voiced clear (price arg present) is SCOPED — it never extinguishes a
        // LIVE local cross the user is driving on this pane (the A-hides-while-user-hovers-B
        // fan-out); the bare legacy clear keeps its full hide.
        if (price !== undefined) { crosshair.clearEcho(); return; }
        crosshair.hide(); seriesTooltip.hide(); return;
      }
      if (surfaceBusy()) return;                 // a preview/morph owns the surface — a foreign pin would date-map through the COMMITTED series over preview candles (§8 pass-1)
      const s = displaySeries();
      if (!s || !s.length) return;
      // P6 S7 U2 (S7-R2): the OPTIONAL price arg routes to the group-sync ECHO voice
      // (attenuated pin + H line/price pill at the SOURCE price, projected through THIS
      // chart's own axis mapping — every scale mode correct by construction). Without it,
      // the call is the learning pages' panel-sync showAtBar, byte-untouched.
      if (price === undefined) { crosshair.showAtBar(s.idxAt(time)); return; }
      let y: number | null = null;
      if (price !== null && Number.isFinite(price)) {
        const c = adapter.main.chartCoords(svg.id);
        const py = c !== null ? adapter.main.priceToY(c, price) : NaN;
        y = Number.isFinite(py) ? py : null;
      }
      crosshair.showEchoAt(s.idxAt(time), y);
    },
    /** §8 panel-sync — window this panel over [tFirst, tLast] epoch seconds (per-panel idxAt;
     *  inert without a series). Rides the normal clamped setVisibleRange dispatch. */
    setVisibleRangeByTime(tFirst: number, tLast: number) {
      if (!Number.isFinite(tFirst) || !Number.isFinite(tLast) || !(tLast > tFirst)) return;
      const s = displaySeries();
      if (!s || !s.length) return;
      const a = s.idxAt(tFirst), b = s.idxAt(tLast);
      if (b > a) api.setVisibleRange(a, b);
    },
    /** §8 — back to automatic scales: y (default) clears the manual price pin (autoscale
     *  resumes); x re-windows over the whole series (opt-in — X reset mid-navigation is hostile). */
    resetScales(opts?: { x?: boolean; y?: boolean }) {
      if (!opts || opts.y !== false) api.setPriceScaleOverride(null, null);
      if (opts && opts.x && state.seriesLen > 1) api.setVisibleRange(0, state.seriesLen - 1);
    },
    /** DP-5 P5 "pictures" — replace the image-mark set: data-anchored textured quads
     *  ({ id, url|bitmap, t0, t1, pLo, pHi, opacity? } — epoch-second × price corners). URLs
     *  load async (createImageBitmap) and paint when ready; a re-set with the same id + a new
     *  url/bitmap re-uploads (version bump). Empty array clears (GPU resources pruned). */
    setImageMarks(marks: Array<{ id: string; url?: string; bitmap?: ImageBitmap; t0: number; t1: number; pLo: number; pHi: number; opacity?: number }>) {
      if (!mode3d) return;
      const list = Array.isArray(marks) ? marks : [];
      const gen = ++_imageMarksGen;                        // a later call supersedes in-flight loads
      const resolve = async () => {
        const out: Array<{ id: string; version: number; bitmap: ImageBitmap; t0: number; t1: number; pLo: number; pHi: number; opacity?: number }> = [];
        for (const m of list) {
          let bmp = m.bitmap || null;
          if (!bmp && m.url) {
            const cached = _imageMarkBitmaps.get(m.id);
            if (cached && cached.src === m.url) bmp = cached.bitmap;
            else {
              try {
                const blob = await (await fetch(m.url)).blob();
                bmp = await createImageBitmap(blob);
              } catch { bmp = null; }                      // a failed load renders nothing for that mark (stated, not thrown — marks are decor)
            }
          }
          if (!bmp) continue;
          const prev = _imageMarkBitmaps.get(m.id);
          const version = prev && prev.bitmap === bmp ? prev.version : ((prev ? prev.version : 0) + 1);
          _imageMarkBitmaps.set(m.id, { bitmap: bmp, src: m.url || '', version });
          out.push({ id: m.id, version, bitmap: bmp, t0: m.t0, t1: m.t1, pLo: m.pLo, pHi: m.pHi, opacity: m.opacity });
        }
        if (gen !== _imageMarksGen || destroyed) return;   // superseded mid-load
        for (const id of [..._imageMarkBitmaps.keys()]) if (!list.some((m) => m.id === id)) _imageMarkBitmaps.delete(id);
        mode3d!.setImageMarks(out);
        forceFull = true; scheduleRender();
      };
      void resolve();
    },
    /** DP-5 §0 annotations — constant/freeform lines (data-anchored, GPU-dashed): replace the
     *  whole set ({id, kind:'constant', price} | {id, kind:'freeform', points:[{t, price},…]},
     *  color? rgba 0..1, dash? solid|dash|dot). Empty array clears. Non-finite price OR time
     *  anchors HOLE their segments (§9.6 pr.7 — never a silent clamp). PERCENT/compare scale:
     *  raw-price lines follow the BAND mapping, not the % viewport affine (shared with the VP
     *  pixel path; the P4 data-space bake is the named upgrade). One line = one GPU dispatch —
     *  no cap, so a pathological caller pays N dispatches/frame (documented, like every
     *  overlay family). */
    setAnnotationLines(lines: Array<{ id: string; kind: 'constant' | 'freeform'; price?: number; points?: Array<{ t: number; price: number }>; color?: number[]; dash?: 'solid' | 'dash' | 'dot' }>) {
      if (!mode3d) return;
      mode3d.setAnnotationLines(Array.isArray(lines) ? lines : []);
      forceFull = true; scheduleRender();
    },
    /** ② axis-bands — under-data range shading: y-bands between two PRICES (full plot width),
     * x-bands between two TIMESTAMPS (epoch s; full plot height — trading sessions). One
     * analytic-AA GPU quad per band, drawn under every series family. No-op on a lean instance. */
    setAnnotationBands(bands: Array<{ id?: string; axis: 'y' | 'x'; from: number; to: number; color?: number[]; opacity?: number }>) {
      if (destroyed || !mode3d) return;
      mode3d.setAnnotationBands(Array.isArray(bands) ? bands : []);
      forceFull = true; scheduleRender();   // ② seal F1: the right-sized trigger (the setAnnotationLines mirror) — invalidate() dropped the whole worker residency for a band-only change
    },
    /** B2/P2 — enter forward-reveal mode: subsequent setVisibleRange growth plays the 'quick' per-bar
     *  entrance on the bars revealed since the last render, the live fast path is suppressed, and the
     *  candle-entrance CSS is armed. Idempotent; pair with endReveal(). Does not itself render.
     *  Under prefers-reduced-motion the entrance CSS is NOT armed (the new bars still appear, statically) —
     *  a structural self-defence, since on a page that also loads training-intros.css its umbrella
     *  `.chart-svg.intro *{transform:none}` would otherwise zero this instance's pan transform. */
    beginReveal() {
      if (destroyed || reveal) return;
      const reduceMotion = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      // animate:false under reduced-motion → the forward grow renders STEADY candles (no .cdl.anim, no orb)
      // and we don't arm the .intro class (avoiding the training-intros.css umbrella that zeroes the pan).
      reveal = { prevEnd: state.view.end, animate: !reduceMotion };
      if (reveal.animate) svg.classList.add('intro', 'intro-quick');
    },
    /** B2/P2 — exit forward-reveal mode: strip the entrance CSS, drop reveal mode, and force a final
     *  steady (merged-path) render so the last candle sheds its entrance class before live resumes. Leaves
     *  any price override in place — clear it via setPriceScaleOverride(null) to restore auto-scale. */
    endReveal() {
      if (destroyed || !reveal) return;
      reveal = null;
      svg.classList.remove('intro', 'intro-quick');
      forceFull = true; scheduleRender();
    },
    /** RE-MEASURE the host box then re-render (the D5 `layout()` relayout hook: an ancestor
     * scroll/transform change the ResizeObserver misses — call this). Routes through the
     * RendererHost port; the provider is hostRelayout, the SAME cascade the RO runs. */
    resize() { rendererHost.resize(); },
    /** LIVE, NON-COMMITTED timeframe preview (the tf-slider's per-detent re-aggregation):
     * renders `tf`'s series over the SAME ERA as the committed view, without touching the
     * store, the URL, or the data bindings. clearTimeframePreview() restores; setTimeframe()
     * commits. A not-yet-cached base fetches async and re-applies if the preview still holds. */
    previewTimeframe(tf: string) {
      if (destroyed || !series || state.seriesLen === 0) return;
      if (tf === previewTf) return;                              // same magnetic detent
      if (tf === state.tf) { api.clearTimeframePreview(); return; } // back on the committed stop
      if (!dataProvider.resolve) return;                         // a provider without a sync probe has no preview
      const ser = dataProvider.resolve(state.asset, tf);         // SYNC: cache hit / derive-from-cached-base
      if (!ser || !ser.length) {
        previewTf = tf;                                          // remember the intent across the fetch
        (dataProvider.loadSeries(state.asset, tf) as Promise<any>)
          .then(() => { if (!destroyed && previewTf === tf) { previewTf = null; api.previewTimeframe(tf); } })
          .catch(() => { if (previewTf === tf) previewTf = null; });
        return;
      }
      const a = captureAnchor()!;                                // committed era (stable for the whole gesture); non-null by invariant: captureAnchor returns null only when !series||seriesLen===0, both already excluded by the early return above
      // the SAME clamp the commit's reducer applies (span grown to MIN_VIEW_BARS) — the
      // preview must show exactly what a release would commit. DP-3 T3 (pass-10): the preview RENDER draws
      // the DISPLAYED store (displaySeries() of previewSer — the COLUMN store under a Class-B type), so the
      // view must be mapped in the SAME display space: a raw-index previewView over a 76-column store scans
      // out-of-bounds into an Infinity/NaN band (a blank preview for the whole slider gesture).
      const dser = isBType(state.type) ? bDisplaySeries(ser, state.type, state.typeParams) : ser;
      const v = clampView(dser.idxAt(a.tFirst), dser.idxAt(a.tLast), dser.length) || { start: 0, end: dser.length - 1 };
      previewSer = ser; previewTf = tf; previewView = v;
      // §8 pass-2/3: a held foreign pin is bar-indexed against the COMMITTED grid, and a sticky
      // LOCAL cross would re-solve through PREVIEW geometry each frame and re-broadcast
      // committed-map times off preview pixels (pass-3 F2). A preview is a local gesture and
      // local gestures take the cross down (the onMove rule) — dismiss() drops pin AND sticky
      // state, loud when shown so linked panels unpin; the source re-pins on its next move after
      // settle (crosshairAtTime refuses new pins while the preview owns the surface).
      crosshair.dismiss();
      // §8 pass-5 F1: the PAIR takes the surface down together — a tooltip anchor placed BEFORE
      // the preview (the busy gate only refuses NEW taps) would survive establish merely hidden
      // per-frame, then resurrect ORPHANED at preview CANCEL (the commit door unsticks; the
      // cancel door restores committed geometry and sync() re-solves the stale tap pixel).
      seriesTooltip.dismiss();
      adapter.setSeries(ser);                                    // the candle engine reads the bound series
      renderNow();
    },
    /** Drop an uncommitted preview and restore the committed chart. */
    clearTimeframePreview() {
      if (!previewSer) { previewTf = null; return; }
      dropPreview();
      scheduleRender();
    },
    /** Time-axis navigation surface (TradingView shape): programmatic pan/zoom/fit. */
    timeScale() {
      return {
        setVisibleRange: api.setVisibleRange,
        panBy: (bars: number) => panZoom.panBy(bars),
        zoomAround: (centerBar: number, factor: number) => panZoom.zoomAround(centerBar, factor),
        fit: () => { if (state.seriesLen > 0) panZoom.animateTo({ start: 0, end: state.seriesLen - 1 }); },
      };
    },
    /** Animated fit of the WHOLE series into view. */
    fitContent() { api.timeScale().fit(); },
    /** Y-scale mode (log/linear/percent) — PER-INSTANCE (#3): sets THIS chart's mode, re-renders + emits.
     * log/linear persist as the GLOBAL DEFAULT (new instances + reload); 'percent' is a TRANSIENT,
     * compare-driven display mode — it does NOT touch the persisted default (so log/linear survives a
     * detour through percent). Two charts differ. */
    setScaleMode(mode: ScaleMode) {
      // L3b compare-LOCK: while compares are active the chart is pinned to percent (Compare requires a % axis).
      // A user toggle to log/linear is REMEMBERED as the restore target (applied when the last compare leaves)
      // but does not take effect now. The first-compare flip below calls this with 'percent' ⇒ the lock passes.
      if (compares.length > 0 && mode !== 'percent') { prevScaleMode = mode === 'linear' ? 'linear' : 'log'; return scaleMode; }
      // A USER 'percent' request while comparing (not the internal first-compare flip) makes percent the
      // EXPLICIT choice: drop the stashed restore target so removing the last compare STAYS in percent
      // (else it would snap back to the pre-compare log/linear, ignoring the user's deliberate pick).
      if (mode === 'percent' && compares.length > 0 && !compareFlipToPercent) prevScaleMode = null;
      const next: ScaleMode = mode === 'linear' ? 'linear' : mode === 'percent' ? 'percent' : 'log';
      barScaleCoerced = null;                  // review p2 LOW-1: an explicit user choice supersedes the bar coercion
      scaleMode = next;                        // THIS chart's mode
      surfaceCfg.scaleMode = next;             // the render config follows
      adapter.main._scaleMode = next;          // the hit-test path follows
      if (next !== 'percent') setDefaultScaleMode(next);    // persist log/linear as the global default; percent is transient
      if (reflow.isActive()) reflow.abort();   // the morph's py closures captured the OLD mode → abort, settle in the new one (no pop)
      if (mode3d) mode3d.cancelTypeMorph();    // DP-3 T2.4 Phase B: same rationale for the 3D type morph — its fromBand/lerp
                                               // state is scale-space; a mid-morph log↔linear toggle would lerp across two
                                               // coordinate spaces (candles off-band until settle). Cancel ⇒ instant commit.
      invalidateFrame(svg);                    // mode lives outside the fast-path gates → force a full re-fit
      scheduleRender();
      emitter.emit('scaleModeChange', { mode: next });
      return next;
    },
    getScaleMode() { return scaleMode; },
    // ── L3b COMPARE API (DESIGN-compare-series §6): overlay another asset's normalized %-line on the chart.
    /** Add a compare overlay (another asset, aligned to the main's time axis via the L1 as-of join). Returns the
     *  monotonic key, or null on a no-op (same asset as the main). The FIRST compare flips the chart to percent;
     *  the series loads async through the shared (LRU) DataProvider and the line appears on land. */
    async addCompare(asset: string, opts?: { color?: string; visible?: boolean }): Promise<string | null> {
      if (!asset || asset === state.asset) return null;   // a compare of the main against itself is a no-op (L4 toasts)
      if (compares.some((c) => c.asset === asset)) return null;   // already comparing this asset (TV parity — no duplicate lane)
      if (compares.length >= MAX_COMPARES) return null;   // cap the lane count (legend readability + GPU stream budget; L4 toasts the limit)
      const key = `cmp#${cmpKeySeq++}`;                    // monotonic — never reused (the residency doctrine)
      const rgbKey = (css: string) => cmpToRgb(css).join(',');   // canonical PARSED-colour key — dedups '#E69F00' vs '#e69f00' vs 'rgb(230,159,0)' (a raw-string Set would let a user opts.color re-collide with a later auto pick)
      const usedRgb = new Set(compares.map((c) => rgbKey(c.color)));   // the FIRST-UNUSED palette colour ⇒ two LIVE compares never share a hue (compareColor(seq) alone wraps + collides after add/removes); capped ≤ palette so one is always free
      const paletteColor = () => COMPARE_PALETTE.find((h) => !usedRgb.has(rgbKey(h))) || compareColor(cmpKeySeq - 1);
      // opts.color is used only if it PARSES to a colour (hex or rgb()) — a named/hsl/garbage string would render
      // WHITE (cmpToRgb's last resort), so fall back to a distinct palette hue instead (visible, not white).
      const color = (opts?.color && (hexToRgb(opts.color) || cssColorToRgba(opts.color))) ? opts.color : paletteColor();
      const inst: CompareInstance = { key, asset, color, visible: opts?.visible !== false, series: null, aligned: null, anchorVal: null };
      const wasEmpty = compares.length === 0;
      compares.push(inst);
      if (wasEmpty && scaleMode !== 'percent') { prevScaleMode = scaleMode; compareFlipToPercent = true; try { api.setScaleMode('percent'); } finally { compareFlipToPercent = false; } }   // first compare ⇒ flip to percent (stash the restore target; the flag tells setScaleMode this is the INTERNAL flip, so it preserves prevScaleMode; finally ⇒ a throwing scaleModeChange listener can't wedge the flag true)
      emitter.emit('compareChanged', { list: api.listCompares() });
      const tf = state.tf;
      inst.loadedTf = tf;                                  // OPTIMISTIC (before the await): marks "attempting at tf" so reloadCompares (dataChanged/appendBars) doesn't spawn a duplicate load nor retry-spam a failed one
      try {
        const ser = await dataProvider.loadSeries(asset, tf);
        if (destroyed || !compares.includes(inst) || state.tf !== tf) return key;   // torn down, removed while loading, OR a tf switch happened mid-load → drop the stale-tf land (reloadCompares owns the new tf)
        inst.series = ser;                                 // getCompares() aligns lazily via getAligned (L1 identity cache)
        invalidateCompareLane();
        emitter.emit('compareChanged', { list: api.listCompares() });
      } catch (e) {
        if (destroyed || !compares.includes(inst) || state.tf !== tf) return key;   // stale/removed/torn-down reject → no spurious 'error' toast (a newer load, or the reload, owns the outcome)
        emitter.emit('error', { scope: 'compare', asset, tf, error: e });    // the CURRENT load failed: surface it (scope:'compare' ⇒ the L4 toast, distinct from a MAIN-asset load error); the data-less instance stays (loaded:false, loadedTf=tf gates a retry until a genuine tf switch) until removed
      }
      return key;
    },
    /** Remove a compare by key. Removing the LAST compare restores the pre-compare scale mode. */
    removeCompare(key: string): boolean {
      const idx = compares.findIndex((c) => c.key === key);
      if (idx < 0) return false;
      compares.splice(idx, 1);
      if (compares.length === 0) compareAnchorT = null;   // the shared anchor is meaningless with no compares — clear it UNCONDITIONALLY so a pinned anchor never leaks into the next add (even when the chart was already percent ⇒ prevScaleMode null ⇒ the restore branch below doesn't run)
      if (compares.length === 0 && prevScaleMode) { const restore = prevScaleMode; prevScaleMode = null; api.setScaleMode(restore); }   // last compare ⇒ restore the pre-compare mode (setScaleMode re-renders)
      else invalidateCompareLane();
      emitter.emit('compareChanged', { list: api.listCompares() });
      return true;
    },
    /** The current compares (a read-only projection for the legend / persistence). */
    listCompares(): ReadonlyArray<{ key: string; asset: string; color: string; visible: boolean; loaded: boolean }> {
      return compares.map((c) => ({ key: c.key, asset: c.asset, color: c.color, visible: c.visible, loaded: !!c.series }));
    },
    /** Toggle a compare's visibility (kept in the list; the line hides). No-op if unchanged. */
    setCompareVisible(key: string, on: boolean): boolean {
      const c = compares.find((x) => x.key === key);
      if (!c || c.visible === !!on) return false;
      c.visible = !!on;
      invalidateCompareLane();
      emitter.emit('compareChanged', { list: api.listCompares() });
      return true;
    },
    /** Set the shared 0% anchor: a pinned epoch-sec, or 'visible-left' for the rolling first-visible bar (default). */
    setScaleAnchor(t: number | 'visible-left'): void {
      compareAnchorT = (t === 'visible-left') ? null : (Number.isFinite(t as number) ? (t as number) : compareAnchorT);
      invalidateCompareLane();
      emitter.emit('compareChanged', { list: api.listCompares() });
    },
    /** Main-series representation (DP-3: candle in P4.1; line/area follow). PER-INSTANCE swap over
     * the SAME series: drawings survive (shared-A slot — identical time map), indicators keep the
     * RAW series (D3), the view stays put on A↔A (a Class-B crossing re-anchors the visible ERA
     * through the incoming display map — T4-P0); the swap is an INSTANT transition (D4 — no morph).
     * Refuses (returns the CURRENT type unchanged) on: a destroyed instance, an arcade mounted on
     * this instance (arcade × non-candle never co-occur — D5), an unknown registry id (the
     * render-path candle fallback is for mid-frame safety, never API semantics), or a non-candle
     * target when the GPU can NEVER display it — a LEAN instance (gpuDisplay:'none') or a
     * hard-failed GPU (the on3DUnavailable latch): the non-candle visual is GPU-owned, the SVG
     * emits chrome only; an invisible series is refused, not rendered. A mid-intro call cancels
     * the intro first; a mid-reflow call aborts the morph; a tf-preview is dropped.
     * Returns the APPLIED type (the setScaleMode convention). */
    setType(type: string, typeParams?: Record<string, number | string | boolean>) {
      if (!api.canSetType(type)) return state.type;   // refused (see canSetType): torn-down / arcade (D5) / unknown id / non-candle while the GPU can't display it (a lean instance, or a currently-dead GPU)
      const fromType = state.type;   // DP-3 T2.4 typeMorph: the OUTGOING type, captured BEFORE dispatch commits the new one
      // Phase B (the DATA axis): a switch with heikin on either side changes the displayed VALUE store — capture the
      // outgoing display store BEFORE dispatch rebinds it (raw for candle/ohlc/hollow/hi-low — identity transforms;
      // the cached HA store for heikin). Both ends stay LIVE references (ticks mid-morph keep flowing into them).
      // Gated on heikin so the common style-only switches never touch the A2 cache.
      const dataAxis = fromType === 'heikin' || type === 'heikin';
      const fromDisplay = dataAxis ? displaySeries() : null;
      // DP-3 T3 (Break #2): flush under the OUTGOING slot key BEFORE the dispatch rebinds it (mirror
      // setAsset). Pre-T3 this sat after the dispatch as a belt (shared-A ⇒ same key both sides); with
      // own-slot types the post-dispatch key is the INCOMING slot — flushing there would cross-write.
      // On a no-op call the write is byte-idempotent (same lines, same key) and fires no event — the
      // "idempotent call is fully INERT" contract below concerns observable effects (events/renders).
      const fromSlotKey = drawingsKey(state.asset, state.tf, drawingsScopeOf(fromType, state.typeParams));
      // DP-3 T4-P0: era preservation across a DISPLAY-SPACE change (a Class-B type on either side, incl.
      // a B param regrid): capture the visible era as EPOCHS through the OUTGOING type's display map
      // BEFORE dispatch (the captureAnchor discipline — state.type is still fromType here), re-anchor
      // through the INCOMING map after syncDisplayedLen. A→A pairs skip both ends (view untouched).
      const eraAnchor = (isBType(fromType) || isBType(type)) ? captureAnchor() : null;
      drawings.flush();
      // the no-op check comes FIRST: an idempotent call is fully INERT (no intro cancel, no preview drop,
      // no render, no event — the .d.ts contract "emits when the type actually changed" taken literally)
      if (!dispatch({ type: 'setType', seriesType: type, typeParams })) return state.type;
      // DP-5 bar (review p1 MED-2): the creation-time linear default must survive the RUNTIME
      // switch too — entering 'bar' under log would NaN-poison the band on the first negative
      // value (a silently blank chart) and draw log-length bars whose lengths mean nothing.
      // INTERNAL flip only (the three fields setScaleMode's core sets) — the user's persisted
      // global default preference is deliberately untouched.
      const toCatLinear = type === 'bar' || type === 'box';        // the categorical family reads linear (log distributions are meaningless)
      const fromCatLinear = fromType === 'bar' || fromType === 'box';
      if (toCatLinear && scaleMode === 'log') {
        barScaleCoerced = scaleMode;                       // review p2 LOW-1: remember for the leave-restore
        scaleMode = 'linear';
        surfaceCfg.scaleMode = 'linear';
        adapter.main._scaleMode = 'linear';
      } else if (fromCatLinear && !toCatLinear && barScaleCoerced && scaleMode === 'linear') {
        // review p2 LOW-1: LEAVING bar with the coercion still in effect (no explicit
        // setScaleMode since) - restore the user's mode; linear was never their choice
        scaleMode = barScaleCoerced;
        surfaceCfg.scaleMode = barScaleCoerced;
        adapter.main._scaleMode = barScaleCoerced;
        barScaleCoerced = null;
      }
      api.cancelIntro();                        // D4: a mid-intro setType cancels the intro first (no-op if none)
      if (reflow.isActive()) reflow.abort();    // morph closures captured the OLD type's DOM/pack shapes
      dropPreview();                            // a frozen tf-preview would keep rendering the old type
      // P4.2 SCAFFOLDING: the D4 render/live gate around the swap. In P4.1 the block is synchronous (no
      // yield point — the gate protects nothing yet); the P4.2 derived-store rebind lands between these
      // markers and makes it load-bearing (a live tick during the store swap would race the rebind).
      beginTransition(svg);
      try {
        surfaceCfg.seriesType = state.type;     // the SVG dispatch follows (render.ts pickSeriesRenderer — mirror of scaleMode :778)
        // (P4.2: the derived-store rebind — the descriptor's transform() output becomes the displayed store — lands here)
      } finally { endTransition(svg); }
      syncDisplayedLen();                       // DP-3 T3-E: a B type displays COLUMNS — re-fit the view to the displayed length (A-types no-op)
      // DP-3 T4-P0: re-anchor the captured era in the INCOMING display space (columns for A→B / a B
      // regrid, raw bars for B→A) — syncDisplayedLen alone right-aligns/holds NUMERIC indices across
      // the space change, stranding the view on an unrelated era. Same no-event convention as load().
      if (eraAnchor) {
        const ds = committedDisplaySeries();
        if (ds && ds.length) dispatch({ type: 'setVisibleRange', start: ds.idxAt(eraAnchor.tFirst), end: ds.idxAt(eraAnchor.tLast) });
      }
      // §8 pass-2: a held foreign pin (panel-sync) is a DISPLAY index — a Class-B side (incl. a
      // B-param regrid) re-grids that space, so the same index lands on a DIFFERENT date (a silent
      // time teleport). Drop it quietly; A→A pairs keep it (per-bar transforms preserve the space).
      // Pass-4 F2: touch-sticky pixel anchors drop under the same condition (the re-gridded pixel
      // is a different date; no finger is present to re-anchor).
      if (isBType(fromType) || isBType(state.type)) { crosshair.unpin(); crosshair.unstick(); seriesTooltip.unstick(); }
      invalidateFrame(svg);                     // the type lives outside the fast-path gates → force a full re-fit
      forceFull = true;
      // DP-3 T3 (Break #2): the drawings slot CHANGED (shared-A↔own-slot, or a grid-param re-scope) → load the
      // incoming slot (baseline reset; the digest is dropped — a type switch on the same symbol is not an
      // absence brief). Same-slot switches (all A1/A2 pairs) skip — their lines are already live.
      if (drawingsKey(state.asset, state.tf, drawingsScopeOf(state.type, state.typeParams)) !== fromSlotKey) drawings.restore();
      // DP-3 T2.4 typeMorph: a candle-node→candle-node switch animates on ONE blend clock over two orthogonal axes —
      // STYLE (candle/ohlc/hollow/hi-low shapes: a per-draw shader uniform on the shared prism pack) × DATA (raw↔HA
      // values: a per-tick series+band lerp in mode3d.renderFull). candle↔ohlc = style-only; candle↔heikin = data-only
      // (both style 0 — the XOR routes it); ohlc↔heikin composes both. mode3d.typeMorphTo owns the transient + the
      // steady commit (its renderFull re-packs each tick, so no separate invalidate is needed). Everything else (a
      // non-candle-node, or 2D where the SVG is authority) keeps the instant re-pack.
      const fromStyle = candleNodeStyleOfType(fromType), toStyle = candleNodeStyleOfType(state.type);
      const isDataMorph = (fromType === 'heikin') !== (state.type === 'heikin');   // XOR — the displayed value store differs on exactly one side
      if (mode3d && mode3d.isActive() && fromStyle != null && toStyle != null && (fromStyle !== toStyle || isDataMorph))
        mode3d.typeMorphTo(fromStyle, toStyle, isDataMorph ? fromDisplay : null);
      // DP-3 T3-B — the director's catch-all rung: any OTHER pair (a pack KIND change — candle↔renko/line —,
      // path↔path, a B-param regrid) rides the CROSSFADE (src @ 1−t under its own affine, tgt @ t). It
      // self-degrades (reduced-motion / inactive / no posted frame → false) to the instant invalidate.
      else if (mode3d && mode3d.isActive() && mode3d.crossfadeTo()) { /* the xfade owns the transient; its settle re-seeds */ }
      else if (mode3d) mode3d.invalidate();     // pass-B f1 belt: the GPU display re-packs NOW (the dataChanged precedent) — mode3d's own type-coherence stamp is the structural net for every other path
      scheduleRender();
      // DP-3 P5 (review pass-4 MEDIUM): the arm gate must be TWO-SIDED — a grid-ordinal tool armed under
      // its type survives the switch otherwise, and a click off-pf would pose an unstampable drawing into
      // the WRONG slot (an "undefined×undefined" label + a degenerate zero-ordinal record persisted in the
      // candle slot, never re-hydrated). Disarm here — the type-change convergence point every host shares.
      { const armed = drawings.getTool(); if (armed) { const def = TOOL_REGISTRY[armed]; if (def && def.requiresSeriesType && state.type !== def.requiresSeriesType) drawings.setTool(null); } }
      emitter.emit('typeChange', { type: state.type, typeParams: state.typeParams });   // params ride along: a params-only change re-emits the SAME id — consumers keying on the id alone would miss it (review pass-2 finding 2)
      return state.type;
    },
    /** DP-3 T3-F — whether `addInstance(id)` is ACCEPTED under the CURRENT series type: the registry's
     *  per-indicator `unsupportedOn` list (volume-weighted/typical-price greys out on the price-event
     *  re-binned types, TradingView-style). Unknown ids report true — addInstance's own registry gate
     *  throws on them (one source of truth per concern). The picker reads this to grey dead rows. */
    isIndicatorSupported(type: string) {
      const I = getIndicators();
      const def = I ? I.INDICATOR_REGISTRY[type] : null;
      return !(def && Array.isArray(def.unsupportedOn) && def.unsupportedOn.includes(state.type));
    },
    /** The active main-series representation id. */
    getType() { return state.type; },
    /** Whether setType(type) would be ACCEPTED right now — the same refusals setType applies: a torn-down
     *  chart, a mounted arcade (D5: arcade × non-candle never co-occur), an unknown registry id, or a
     *  non-candle target while the GPU can't display it (a LEAN instance with no controller, or a
     *  hard-failed GPU — the on3DUnavailable latch). The toolbar's series-type segment reads it to DISABLE
     *  a dead click (never offer a type setType would silently refuse). Excludes the idempotent no-op. */
    canSetType(type: string) {
      if (destroyed) return false;
      if (!listRepresentations().includes(type)) return false;
      if (type !== 'candle' && (!mode3d || gpuDead)) return false;
      return true;
    },
    // ── optional WebGPU 3D candle mode (chart-3d/) — additive; OFF by default (the 2D path is
    //    byte-identical when never enabled). The SVG stays the geometry/navigation authority while
    //    3D is on (its layers go visibility:hidden, so pan/zoom/touch keep working); the canvas is
    //    the presentation layer. Returns whether 3D is being ATTEMPTED (false when WebGPU is unavailable). ──
    set3DMode(on: boolean, opts?: any) {
      if (!mode3d || destroyed) return false;
      // D5-style both-ways gate (pass-B finding 2): deactivating the GPU display while a NON-CANDLE
      // type is displayed would leave NO main series anywhere (the SVG emits chrome only under
      // non-candle) — refuse, keep 3D on, return true (still attempted). setType('candle') first.
      // EXCEPTION (opts.forIntro): the mini-htf area instance releasing flat 3D so its per-question WebGPU intro
      // reveal can replay (mini-htf/instance.ts, mirroring the candle games' set3DMode(false)→playIntro). The
      // reveal canvas (re)draws the area through the release gap (synchronous release → microtask onStart on a
      // warm device covers it, no paint), and the boot-activation 'introDone' listener re-activates flat 3D at hand-off
      // → the area is NEVER blank. This bypass is INTERNAL to that reveal pairing; a BARE set3DMode(false) (no
      // opts.forIntro) on a non-candle stays refused, so the invariant (a non-candle keeps a visible main series)
      // holds for every other path.
      if (!on && state.type !== 'candle' && mode3d.isActive() && !(opts && opts.forIntro)) return true;
      // setActive returns whether 3D is being ATTEMPTED (WebGPU acquires the device asynchronously, so a true
      // here is OPTIMISTIC — the first frame paints a beat later). NON-DESTRUCTIVE compositing: the 2D SVG stays
      // fully visible (grid/axes/indicators/sub-panes) and the candle group is hidden ONLY once 3D actually
      // paints (on3DReady adds .chart-3d-on) — so the async init never flashes blank candles. A hard failure
      // after the optimistic toggle fires on3DUnavailable, which reverts.
      const applied = mode3d.setActive(!!on, opts);
      if (!applied) {                          // OFF, or rejected synchronously (no WebGPU) → restore/keep the 2D candles now
        el.classList.remove('chart-3d-on');
        setTiltChrome(false, 0);
        scheduleRender();
        emitter.emit('3dModeChange', { on: false });
        return false;
      }
      setTiltChrome(true, Math.max(Math.abs(mode3d.getRotation()), Math.abs(mode3d.getYaw())));
      scheduleRender();                        // kick the first 3D frame (on3DReady hides the 2D candles when it lands)
      emitter.emit('3dModeChange', { on: true });
      return true;
    },
    get3DMode() { return !!(mode3d && mode3d.isActive()); },
    // rotation: pitch (set3DRotation) + yaw (set3DYaw) — the 2 axes the rotation-control family drives. Both
    // emit '3dRotationChange' {deg,yaw} (so any control style re-syncs) + fade the drawings by the combined tilt.
    set3DRotation(deg: number) { if (mode3d) mode3d.setRotation(deg); emit3dOrient(); return mode3d ? mode3d.getRotation() : 0; },
    get3DRotation() { return mode3d ? mode3d.getRotation() : 0; },
    set3DYaw(deg: number) { if (mode3d) mode3d.setYaw(deg); emit3dOrient(); return mode3d ? mode3d.getYaw() : 0; },
    get3DYaw() { return mode3d ? mode3d.getYaw() : 0; },
    /** Count of candle boxes the last 3D frame packed (LOD buckets when decimated, else raw bars) — for tests/debug. */
    get3DCandleCount() { return mode3d ? mode3d.debugLastCount() : 0; },

    /** True while a 3D asset-switch candle reflow is in flight (T1) — for tests/debug. */
    is3DMorphing() { return !!(mode3d && mode3d.isMorphing()); },
    is3DTypeMorphing() { return !!(mode3d && mode3d.isTypeMorphing()); },   // DP-3 T2.4: a candle-node type-switch morph (style and/or data axis) is in flight (tests/debug)
    list3DZSources() { return mode3d ? mode3d.listZSources() : []; },
    set3DZSource(id: string) { if (mode3d) { mode3d.setZSource(id); emitter.emit('3dConfigChange', { zSource: id }); } },
    get3DZSource() { return mode3d ? mode3d.getZSource() : 'volume'; },
    /** Patch the 3D depth config (every key mode3d.setConfig reads — all driven by the depth panel). */
    set3DConfig(patch: Partial<Chart3DConfig>) { if (mode3d) { mode3d.setConfig(patch); emitter.emit('3dConfigChange', patch || {}); } },
    get3DConfig() { return mode3d ? mode3d.getConfig() : defaultChart3DConfig(); },   // lean (gpuDisplay:'none'): the DEFAULTS, never `{}` — the public Chart3DConfig contract holds on every instance (p1 MED)
    /** Arm a drawing tool: 'trendline'|'hline'|'fib'|'rect'|'channel'|'text'|'erase', or
     * null to disarm (select/pan mode). While armed, the grab-pan yields to the tool. */
    setTool(tool: string | null) {
      // DP-3 P5: a grid-ordinal tool (requiresSeriesType) is meaningless off its type — REFUSE the arm here,
      // the ONE point every arm surface (palette / pinned buttons / group flyout / keyboard) converges
      // through. Every one of those surfaces ALSO greys via canSetTool, so a refusal is never a dead click.
      if (tool && !api.canSetTool(tool)) return;
      drawings.setTool(tool);
    },
    /** Whether `setTool(tool)` would be ACCEPTED right now — the same refusal setTool applies (today: a tool
     *  whose `requiresSeriesType` does not match the displayed series type, e.g. the P&F count/45° tools off
     *  the pf type). The mirror of `canSetType`: every arm SURFACE reads it to grey a dead row/button rather
     *  than offer a click that silently does nothing. Unknown ids report true (setTool's own registry lookup
     *  is the one source for those). */
    canSetTool(tool: string) {
      const def = TOOL_REGISTRY[tool];
      return !(def && def.requiresSeriesType && state.type !== def.requiresSeriesType);
    },
    getTool() { return drawings.getTool(); },
    undo() { return drawings.undo(); },
    redo() { return drawings.redo(); },
    canUndo() { return drawings.canUndo(); },
    canRedo() { return drawings.canRedo(); },
    clearDrawings() { drawings.clearAll(); },
    /** Add an INSTANCE of a registry indicator (registry-gated — unknown type THROWS).
     * `cfg` is a shallow patch over the registry defaults (all registry cfgs are FLAT). The
     * instance boots VISIBLE and is computed against the RENDERED bars (preview-aware:
     * adapter.main holds the preview store mid-gesture). Returns its KEY. */
    addInstance(type: string, cfg?: Record<string, unknown>) {
      const I = indModel;
      if (!I) throw new Error('addInstance: indicateurs non chargés');
      if (destroyed) return undefined;           // post-destroy : don't touch this instance's model
      if (!api.isIndicatorSupported(type)) throw new Error(`addInstance: '${type}' non supporté sous le type '${state.type}' (unsupportedOn)`);   // DP-3 T3-F: the registry's per-indicator gate (the picker greys the same ids)
      const inst = I.addInstance(type, cfg);     // throws on unknown type
      // the compute engine picks the new instance up on the reRender below (render() mirrors the instance set
      // into the engine + cold-computes it against the rendered bundle — preview-aware: precompute() fed the
      // engine the preview store). No IND precompute on the chart.
      indicators.reRender();
      emitter.emit('instancesChanged');      // legend/picker refresh — sync, independent of the (rAF + morph-gated) render
      return inst.key;
    },
    /** Remove an instance by key (unknown key → no-op). Its IND series are dropped. */
    removeInstance(key: string) {
      const I = indModel;
      if (!I || destroyed) return;
      if (I.removeInstance(key)) { indicators.reRender(); emitter.emit('instancesChanged'); }
    },
    /** Patch an instance's cfg (period/colors…) and recompute JUST that instance (preview-
     * aware). Unknown key / no-op patch → no-op. (Registry cfgs are flat — shallow merge.) */
    updateInstance(key: string, patch: Record<string, unknown>) {
      const I = indModel;
      if (!I || destroyed) return;
      const inst = I.getInstance(key);
      if (!inst) return;
      // no-op patch (re-typing the same value, a colour-drag landing back on its start) → skip the
      // recompute + the 'instancesChanged' emit ; nothing on screen changed. #6 : on compare les
      // valeurs EFFECTIVES (clampées aux bornes du registre) — un edit qui se clampe sur la valeur
      // courante (ex. fast=99999 alors qu'on est déjà à 200) ne déclenche plus de recompute gâché.
      // Chemin rapide = égalité BRUTE d'abord (bon marché, couvre couleurs/booléens) ; on ne paie le
      // compare clampé que si le brut diffère. def via le pattern d'accès registre établi du fichier.
      if (!patch || !Object.keys(patch).length) return;
      const _indDef = getIndicators(); const def = _indDef && _indDef.INDICATOR_REGISTRY[inst.type];
      if (Object.keys(patch).every((k) => inst.cfg[k] === patch[k]
        || clampParam(def, k, patch[k]) === clampParam(def, k, inst.cfg[k]))) return;
      I.updateInstance(key, patch);
      // the edited cfg is picked up by the reRender below: render() mirrors the instance set into the compute
      // engine, which re-cold-computes JUST the changed instance (setInstances diffs by cfg) and bumps its gen +
      // indGen → any stale overlay prebuild is gen-fenced out. No IND precompute on the chart.
      indicators.reRender();
      emitter.emit('instancesChanged');      // label/colour may have changed → legend/picker refresh
    },
    /** Instance event bus: 'ready' | 'rendered' | 'dataChanged' | 'instancesChanged'
     * | 'viewportChange' | 'crosshairMove' | 'scaleModeChange' | 'typeChange' | 'liveStatus'
     * | 'drawingsChanged' | 'drawToolChange' | 'sentinelReview' | 'error'.
     * 'rendered' carries { viewStart, viewEnd, lodK } — lodK is the zoom aggregation step
     * (1 = raw bars; >1 = K raw bars per drawn candle), so a consumer can surface the
     * effective resolution (stepSec(tf)×K) when zoomed out.
     * 'instancesChanged' fires on add/remove/update/applyLayout (instance-set or cfg
     * change) — emitted synchronously, so a listener refreshes even when the next render
     * is rAF-deferred or morph-gated.
     * @returns {() => void} unsubscribe */
    subscribe(event: string, cb: (payload?: unknown) => void) { return emitter.on(event, cb); },
    /** Snapshot of the immutable instance state (asset/tf/seriesLen/view). */
    getState() { return state; },
    /** Exhaustive tear-down: rAF, observer, listeners, DOM, the engine slot stays rebindable.
     * Delegates to the RendererHost port — destroy() is idempotent THERE (the guard's flag flips
     * first), and every teardown path (embedder destroy, LM dispose at P-layout) shares the ONE
     * cascade (`teardownChart` below). */
    destroy() { rendererHost.destroy(); },
  };

  /** The one teardown cascade — the RendererHost `destroy` provider (B3). Idempotence lives in
   * the guard; the `destroyed` flag here is the belt the 78 api members gate on. */
  function teardownChart() {
    if (destroyed) return;
    destroyed = true;
    reflow.abort();        // cancel an in-flight morph (its rAF is the controller's, not `raf`)
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (prewarmIdle !== 0 && typeof cancelIdleCallback === 'function') { cancelIdleCallback(prewarmIdle); prewarmIdle = 0; }
    liveLayer.dispose();
    panZoom.dispose();
    touch.dispose();
    legend.dispose();    // before the crosshair: its dispose() fires onHide → a legend render
    indicatorLegend.dispose();
    if (compareCombo) { compareCombo.dispose(); compareCombo = null; }   // L4: drop the picker's document/window listeners
    if (compareLegend) { compareLegend.dispose(); compareLegend = null; }
    if (mode3d) mode3d.dispose();   // GL teardown + canvas removal — BEFORE indicators (its zSeries reads the host engine)
    // B7 boundary teardown (symmetric with the other host-owned layers): a chart destroyed while in the
    // GPU-unsupported state must not leave the stale panel/class behind on a reused host element.
    el.classList.remove('chart-gpu-unsupported');
    const boundaryPanel = el.querySelector(':scope > .chart-gpu-boundary');
    if (boundaryPanel) boundaryPanel.remove();
    if (introReveal) { introReveal.dispose(); introReveal = null; }   // GPU intro-reveal teardown (own device + canvas)
    if (introFoldStyle) { introFoldStyle.remove(); introFoldStyle = null; }   // the injected fold-hide <style> rides `el` (embedder-owned, not removed here) → take it down so a create→destroy→create on the SAME host doesn't accumulate empty <style> nodes (mode3d.ts:1934 pattern)
    indicators.dispose();   // terminate the path-prebuilder's module Worker (else it leaks per create→pan→destroy)
    if (paramPopup) paramPopup.dispose();
    if (canonProbe) { canonProbe.remove(); canonProbe = null; }
    crosshair.dispose();
    seriesTooltip.dispose();
    xyScale.dispose();
    drawings.dispose();
    if (enableDrawings && !gameDrawings && config.fireEffect) config.fireEffect.detach(svg.id);   // remove the fire canvas + its ResizeObserver/GL (game mode: training owns fire on its chart — never attached here)
    if (_fireCtxMenu) { el.removeEventListener('contextmenu', _fireCtxMenu); _fireCtxMenu = null; }
    if (_a11yKeydown) {
      el.removeEventListener('keydown', _a11yKeydown); _a11yKeydown = null;
      for (const a of ['role', 'aria-roledescription', 'aria-keyshortcuts', 'aria-label', 'tabindex']) el.removeAttribute(a);
    }
    if (_a11yLive) { _a11yLive.remove(); _a11yLive = null; }
    if (_a11yMirror) { _a11yMirror.remove(); _a11yMirror = null; }
    ro.disconnect();
    if (dprMq) { dprMq.removeEventListener('change', onDprChange); dprMq = null; }
    invalidateFrame(svg);                  // stash + timer settle en vol nettoyés (review finale BASSE-1)
    emitter.clear();
    svg.remove();
    overlay.remove();
    xhLayer.remove();
    livePill.remove();
    tlChrome.remove();     // the top-left chrome column (its legend children removed by their dispose())
    // clear THIS instance's indicator model on destroy (drop its series; a sibling chart's model is
    // untouched). Calls the model directly — internal.applyLayout is destroyed-guarded.
    if (indModel) indModel.applyLayout([]);
    compares.length = 0;   // drop the compare instances so a load resolving after destroy() finds !includes(inst) (belt to the `destroyed` guard on the resolution paths)
    series = null;
  }

  // ── the RendererHost PORT (B3 · DESIGN-display §2.2 + §14 D5): the small, role-scoped window
  //    onto the renderer — dependency-inverted (the interface lives at T1; this host composes it
  //    over chart-3d + its own scheduler). The guard is the ONE source of the post-destroy
  //    semantics (commands no-op, region throws, destroy once) — node-pinned in src/layout.
  //    `invalidate` = the rAF-latched scheduleRender (already coalesced + destroyed-gated);
  //    `resize` = hostRelayout, the RE-MEASURE cascade the RO/dpr handlers also run (renderNow
  //    reads the CACHED boxSize — a size notification must reBox, then render);
  //    `region` = the F4 layout-cell assignment routed to the
  //    live sink (worker message / local renderer); `destroy` = the full teardown cascade above. ──
  const rendererHost = makeRendererHostGuard({
    invalidate: scheduleRender,
    resize: hostRelayout,
    region: (list) => {
      if (!mode3d) throw new Error('rendererHost.region: no GPU renderer (3D mode not initialized)');
      mode3d.setRegions(list);
    },
    destroy: teardownChart,
  });

  // P5 S7 — the spatial seam (rendererHost sibling): resolved PER CALL so a late 3D init or
  // teardown is always honoured; null degrade keeps the LM session dormant. The DATA AFFINE
  // lives HERE (this chart's per-instance adapter + scale mode — no window bridge): the LM
  // session converts anchors event-time through these, and the camera projects the result
  // (never a double projection — the affine is the FLAT chart plane, β=0 world px).
  const spatialPort = (): {
    cameraParams(): unknown;
    setSpatialQuads(list: readonly import('../chart-3d/webgpu/draw-frame.ts').SpatialDraw[] | null): void;
    dataFromWorld(x: number, y: number): { bar: number; price: number } | null;
    worldFromData(bar: number, price: number): { x: number; y: number } | null;
    sparkline(n: number): Float32Array | null;
  } | null => {
    if (!mode3d) return null;
    return {
      cameraParams: () => mode3d!.cameraParams(),
      setSpatialQuads: (list) => { mode3d!.setSpatialQuads(list); },
      dataFromWorld: (x, y) => {
        const c = adapter.main.chartCoords(svg.id);
        if (!c) return null;
        const d = adapter.main.pixelToData(c, x, y);
        return Number.isFinite(d.bar) && Number.isFinite(d.price) ? d : null;
      },
      worldFromData: (bar, price) => {
        const c = adapter.main.chartCoords(svg.id);
        if (!c) return null;
        const x = adapter.main.barToX(c, bar);
        const y = adapter.main.priceToY(c, price);
        return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
      },
      // §8 proxy sparkline: ~n downsampled VISIBLE closes off the live series (title-only
      // when the view is degenerate).
      sparkline: (n) => {
        const c = adapter.main.chartCoords(svg.id);
        const src = liveLayer.series() || series;
        if (!c || !src || src.length === 0) return null;
        const i0 = Math.max(0, Math.floor(c.viewStart));
        const i1 = Math.min(src.length - 1, Math.ceil(c.viewEnd));
        if (i1 <= i0) return null;
        const count = Math.min(n, i1 - i0 + 1);
        const out = new Float32Array(count);
        for (let k = 0; k < count; k++) {
          const idx = i0 + Math.round((k * (i1 - i0)) / Math.max(1, count - 1));
          const bar = src[Math.min(idx, src.length - 1)];
          out[k] = (bar && Number.isFinite(bar.close) ? bar.close : NaN) as number;
        }
        return out;
      },
    };
  };

  // ── the PRIVILEGED INTERNAL surface (B3-c · §2.2/D5): app-chrome seams + engine/debug
  //    observables + the RendererHost port — reachable only via the registry accessors (capability-by-
  //    import, chart-internal.ts). NO property path from the public object (D5 reachability walk
  //    passes by construction). Members are the same closures they always were — only the
  //    surface they hang from moved. Typed by chart-internal.d.ts (pinned pre-mangle). ──
  const internal: ChartInternal = {
    /** Drop the cached frame snapshot so the NEXT render is a FULL renderInto (markers/panes re-emit), not the
     * transform-only fast path. The editor calls this before a forced resize() on a view-UNCHANGED level/zone
     * edit (where the no-move fast path would otherwise skip the marker re-emit). */
    invalidate() { if (!destroyed) invalidateFrame(svg); },
    /** P6 S5 — the TRUE GPU re-seed (seal p1 MED: `invalidate` above is the SVG chrome
     * re-emit and never touches the render path). Routes to mode3d.invalidate: caches
     * dropped, generation bumped (a racing stale-gen redraw can't recompose), and — while
     * 3D is active — a FULL render scheduled, whose renderFull POSTS the seed frame. */
    forceReseed() { if (!destroyed && mode3d) mode3d.invalidate(); },
    /** P6 S6 T4 — the split-controller's per-cell snapshot feed. camera = mode3d.cameraParams()
     * (ONE builder with every frame post — the SHOWN β/yaw, no drift); coords = the §15
     * portGeometryOf alias (identity-stable until the stamped geometry changes — the
     * controller's freshness checkpoint compares it by reference). null while any half is
     * not ready: the S4 assembler skips the cell that rebuild and picks it up on the next
     * traffic/commit checkpoint. */
    snapshotCellInput() {
      if (destroyed || !mode3d) return null;
      const camera = mode3d.cameraParams() as CameraConfig | null;
      const coords = portGeometryOf(svg);
      return camera !== null && coords !== null ? { camera, coords } : null;
    },
    /** The live coordinate context (padX/slot/viewStart/priceMin·Max/chartH/cw…) for chrome overlays that
     * project bar/price → px (#90 HTF levels). null pre-render / when blanked. */
    chartCoords() { return adapter.main.chartCoords(svg.id); },
    // ── drawing manager (#122) ──
    /** Full-precision price formatter for this asset (read-out voice — the manager's hline label). */
    formatPrice(p: number) { return PriceScale.formatPriceFull(p, priceCtx); },
    /** The series chrome should COMPUTE on: the live-extended one when the crypto feed is on (its last
     * bar is the FORMING one — the consumer's lastClosedBar drops it), else the committed series. NOT the
     * tf-preview (transient). #91 recomputes structure on a real bar-close from this (native tfs). */
    liveSeries() { return liveLayer.series() || series; },
    /** A non-committed surface owns the chart (reflow morph mid-flight OR a tf-slider preview): chrome that
     * projects through the stamped price band (#90 HTF) must blank, like the crosshair/legend do. */
    isTransitioning() { return isTransitionInFlight(svg) || previewSer !== null; },
    /** Replace the WHOLE instance set with a layout ({type, cfg?, visible?}[]). Recomputes
     * the visible instances against the rendered bars and re-renders. */
    applyLayout(specs: IndicatorSpec[]) {
      const I = indModel;
      if (!I || destroyed) return;
      I.applyLayout(specs);
      // the new layout is picked up by the reRender below (render() mirrors it into the compute engine + cold-
      // computes the visible instances against the rendered bundle). No IND precompute on the chart.
      indicators.reRender();
      emitter.emit('instancesChanged');
    },
    /** Snapshot of the live instances ({ key, type, cfg, visible }[], render order). */
    listInstances() { return indModel ? indModel.listInstances() : []; },
    /** L2 observabilité (specs/devtools) : compteurs du prebuild des lignes overlay
     * (kicked/landed/consumed + les stats du path-prebuilder). */
    indicatorsPrebuildStats() { return indicators.prebuildStats(); },
    /** The live drawing list (raw line objects; the manager derives kind/label/hidden). */
    listDrawings() { return drawings.lines(); },
    /** Step ④ contextual editor : edit the SELECTED drawing's cosmetics (color / dashStyle). */
    updateDrawing(idx: number, patch: any) { drawings.updateDrawing(idx, patch); },
    /** Delete one drawing by index. */
    removeDrawing(idx: number) { drawings.remove(idx); },
    /** Toggle one drawing's visibility (persisted). */
    setDrawingHidden(idx: number, hidden: boolean) { drawings.setHidden(idx, hidden); },
    /** Frame a drawing: scroll/zoom the view to its bar extent (no-op for the bar-less hline). */
    jumpToDrawing(idx: number) {
      const line = drawings.lines()[idx];
      const ext = line && barExtentOf(line);
      if (!ext) return;                          // hline (or a degenerate line) → nothing to frame
      const span = ext.b1 - ext.b0;
      const pad = Math.max(20, span * 0.6);      // breathing room each side; setVisibleRange clamps to MIN_VIEW_BARS + series
      api.setVisibleRange(Math.floor(ext.b0 - pad), Math.ceil(ext.b1 + pad));
    },
    /** #79 « Auto-évaluation » toggled — clear + re-stamp every trendline/hline grade under the live flag + rerender. */
    restampSelfgrade() { drawings.restampSelfgrade(); },
    /** Arm/disarm a level as a Sentinelle (#88): hline + oblique trendline (1 edge), rect (top/bottom) and
     * channel (base/far) — 2 edges. Arm epoch = the last CLOSED (committed) bar; the lifecycle is evaluated
     * forward on closed bars only. Each edge's role is FROZEN at arm from its WATCHED value at the arm bar
     * (constant for hline/rect edges; the projected line for trendline/channel, axis-aware) vs that bar's
     * close. A degenerate level (vertical trendline, zero-area rect/channel) has no edges → can't be armed. */
    setSentinel(idx: number, on: boolean) {
      const line = drawings.lines()[idx];
      if (!line) return;
      const isLevel = line.kind === 'hline' || line.kind === 'trendline' || line.kind === 'rect' || line.kind === 'channel';
      const isPlan = line.kind === 'position';   // #89 Plan armé — a position arms like a level (same `sentinel` flag) but resolves by entry/stop/cible (plan.js), not edge roles
      if (!isLevel && !isPlan) return;
      if (on && (!series || !series.length)) return;   // no closed bar → no honest arm epoch; REFUSE the arm rather than dispatch armEpoch=undefined (which would let the resolver scan from bar 0 — a causal-honesty gap shared by #88 levels and #89 plans, e.g. arming mid asset/UT switch while series is null)
      let armEpoch, armRole, armRoleB;
      if (on && series && series.length) {
        const last = series.length - 1;
        armEpoch = series.timeAt(last);   // arm bar = last CLOSED bar — both the level lifecycle (sentinel.js) and the plan resolution (plan.js) run FORWARD from here
        if (isLevel) {
          const logScale = scaleMode === 'log';   // #3: this chart's mode
          const edges = sentinelEdgeDescs(line, logScale);
          if (!edges.length) return;   // degenerate → no watchable edge → not armable
          const close = series.bars.c[last];
          const roleOf = (e: any) => roleFor(e.priceAt ? e.priceAt(last) : e.price, close) || 'support';   // freeze now; default support on the exact-on-level degenerate case
          armRole = roleOf(edges[0]);
          if (edges[1]) armRoleB = roleOf(edges[1]);
        }
        // isPlan: armEpoch only — plan.js infers side from the geometry and resolves entry/stop/cible from armBar forward; an upside-down setup is flagged `degenerate` there (never crashes), so no edge gate here.
      }
      drawings.setSentinel(idx, !!on, armEpoch, armRole, armRoleB);
    },
    /** The CALIBRATION REGISTER (#102): COUNTS of every convict-stamped vline by confidence + the
     * sample-guarded calibration verdict. A pure read of the already-stamped `_convict` (no recompute —
     * the host stamps it on a data/drawings change); the register panel renders this. */
    convictRegister() {
      const stamps = [];
      for (const l of drawings.lines()) {
        if (l && l.kind === 'vline' && l._convict) stamps.push({ confidence: l._convict.confidence, state: l._convict.state });
      }
      const register = calibrationRegister(stamps);
      return { ...register, verdict: calibrationVerdict(register) };
    },
    /** The current contextual selection descriptor (drawing | indicator | null) — the toolbar reads it on mount. */
    getSelection() { return currentSelection(); },
    /** OHLC magnet (#2): a snap MODE orthogonal to the armed tool. While on, anchors
     * placed/dragged lock to the nearest candle O/H/L/C within a small radius (soft). */
    setMagnet(on: boolean) { magnet = !!on; },
    getMagnet() { return magnet; },
    get3DInView() { return mode3d ? mode3d.debugInView() : true; },      // B cull: the IntersectionObserver state (false = culled) — tests/debug
    get3DPostCount() { return mode3d ? mode3d.debugPostCount() : 0; },   // B cull: total sink posts (frame/redraw/clear/morph) — FROZEN while the chart is scrolled off-screen (0 worker work) — tests/debug
    get3DMsaaIntentCount() { return mode3d ? mode3d.debugMsaaIntentCount() : 0; },   // F-c3: tilt-intent prefetches fired at the orientation rising edge (once per flat→relief engagement) — tests/debug
    debug3DKillDevice() { return mode3d ? mode3d.debugKillDevice() : false; },   // B7 e2e seam: destroy the LIVE LOCAL device (real device.lost, the recovery path) — false on the worker sink / no device — tests/debug
    debug3DKillWorker() { return mode3d ? mode3d.debugKillWorker() : false; },   // B7 e2e seam: kill the page render worker THROUGH the shared fail() (broadcast 'unavailable' → the boundary on every chart) — false when no worker — tests/debug
    get3DPackStats() { return mode3d ? mode3d.debugPackStats() : { full: 0, fast: 0 }; },   // step-3: {full re-packs, fast cached-reuse frames — autoscale-Y / pan / same-LOD zoom-X} — tests/debug
    get3DPaneStats() { return mode3d ? mode3d.debugPaneStats() : { collect: 0, reuse: 0, lastDraws: 0 }; },   // S5/S6: {sub-pane re-collections, fast-path reuses, lastDraws = the pane-slab draw count the last frame produced (>0 at β>0 = S6 tilt)} — tests/debug
    get3DPaneInfo() { return (indicators && indicators.paneRenders) ? indicators.paneRenders() : []; },   // étape 5: per visible lower-pane {key,top,h,vMin,vMax,paneScale} from the last 2D render (mode3d builds each sub-pane's Viewport from this) — tests/debug
    volumeBand() { return (indicators && indicators.volumeBand) ? indicators.volumeBand() : null; },   // T7.b b3a: {maxV,volBottom,volH} de la bande volume du dernier render — l'overlay flux y projette l'axe volume (yVol)
    get3DVpBinClasses() { return mode3d ? mode3d.debugVpBinClasses() : []; },   // P5-B: the VP bin-group classes of the last overlay collect (['vp-up','vp-dn'] under line/area + updown proves the RAW-direction threading is live) — tests/debug
    get3DDashLevels() { return mode3d ? mode3d.debugDashLevels() : []; },   // W3-3: per-GROUP instance counts at the last collect ([2,1] ⇔ the VA pair + POC routed onto the arc kernel, 2D emit order) — tests/debug
    get3DLastPrice() { return mode3d ? mode3d.debugLastPrice() : null; },   // W3-3: the resident last-price line { y, color } (null = not produced) — tests/debug
    get3DBoxChrome() { return mode3d ? mode3d.debugBoxChrome() : null; },   // D15: the cached box chrome pack summary (null = none) — tests/debug
    /** DP4-1 e2e seam: ONE production-shaped live tick — a close-only rewrite of the forming bar in the raw
     *  cols store (H/L widened to keep OHLC coherent) + the SAME fast-path tail the feed's onUpdate takes
     *  (liveFastTail: applyLiveBar → legend → paintLive3D, where renderLive poses the O(1) partial and
     *  schedules the coalesced redraw). Returns whether the fast path landed; false = fell back to a full
     *  scheduleRender — exactly the production fallback (pending render rAF / forward reveal / refused rewrite). */
    debug3DLiveTick(close: number): boolean {
      if (destroyed || !Number.isFinite(close)) return false;
      const s = liveLayer.series() || series; if (!s || !s.length || previewSer) return false;   // no store / frozen on a tf preview (the onUpdate order: the preview gate precedes any tick render)
      const k = s.length - 1, b = s.bars;
      b.c[k] = close; if (close > b.h[k]) b.h[k] = close; if (close < b.l[k]) b.l[k] = close;
      if (raf || reveal) { scheduleRender(); return false; }   // the onUpdate gates: a pending render rAF = stale geometry, a forward reveal owns the last candle
      if (liveFastTail()) return true;
      scheduleRender(); return false;
    },
    get3DRevealBand() { return mode3d ? mode3d.debugRevealBand() : null; },   // the price band the candles were packed at (committed at β=0; bounded-expanded under a drifting-price reveal) — tests/debug
    /** S-D.1 — the GPU-label ORACLE (tests/debug; the debugRevealBand pattern): the mounted
     * label set {text,x,y,...}[] or null when the lane is silent (svg voice / tilt / fonts
     * fallback). Display-only observability — labels derive from the CPU axis models. */
    getTextLabels() { return mode3d ? mode3d.debugTextLabels() : null; },
    /** In-flight reflow morph info (T1 variety): { plan, pSpread } or null. pSpread>0 ⇒ the chosen deck
     * preset's per-candle stagger reached the GPU this frame (≠ a single linear lockstep) — for tests/debug. */
    get3DMorphInfo() { return mode3d ? mode3d.debugMorph() : null; },
    /** PEAK overlay-draw count of the MOST RECENT reflow morph (tests/debug): persists after the morph settles,
     * so it's race-free vs polling per-tick get3DMorphInfo().ovDraws (which a starvation-collapsed morph can null
     * away before a poller reads it). >0 ⇒ overlays glided during the last morph (weren't snapped at settle). */
    get3DLastMorphOvDraws() { return mode3d ? mode3d.lastMorphOvDraws() : 0; },
    /** Deck plan of the MOST RECENT reflow morph (tests/debug): persists after settle — race-free vs the
     * transient get3DMorphInfo().plan (nulled in the settle microtask). null until a switch morphs with a plan. */
    get3DLastMorphPlan() { return mode3d ? mode3d.lastMorphPlan() : null; },
    /** Per-tick (gt, stagger-span) log of the MOST RECENT reflow morph (tests/debug): { n, ticks } persists after
     * settle. Each entry is the span the instance stream fed the GPU at that gt — verifiable against the analytic
     * morphProgress3D span at the same (gt, n), exact under any rAF timing (the sampling approach it replaces
     * misses the peak under load and sees only the tail on a fast machine). */
    get3DLastMorphProg() { return mode3d ? mode3d.lastMorphProg() : { n: 0, ticks: [] }; },
    /** Committed-slice srcCount of the MOST RECENT reflow morph (tests/debug): persists after settle, so it's
     * race-free vs polling per-tick get3DMorphInfo().srcCount (a starvation-collapsed morph can null before a poll). */
    get3DLastMorphSrcCount() { return mode3d ? mode3d.lastMorphSrcCount() : 0; },
    /** Count of STARTED reflow morphs (tests/debug): bumped when a switch begins a morph — lets a settle-time
     * reader tell "this switch morphed" from "I'm seeing an older morph's persisted plan/log". */
    get3DMorphSeq() { return mode3d ? mode3d.morphSeq() : 0; },
    /** Last 3D frame's overlay batch counts { lines, tubes, slabs, bandEdges, dots, tris, footprints, boxes } (tests/debug):
     * a band draws upper+mid+lower edge strokes (bandEdges ≥3) over its glass tube — confirms the β=0 edge strokes are emitted, not just the tube+mid. */
    get3DOverlayCounts() { return mode3d ? mode3d.debugOverlayCounts() : { lines: 0, tubes: 0, slabs: 0, bandEdges: 0, dots: 0, tris: 0, footprints: 0, boxes: 0, slabFloats: 0 }; },
    /** Last 3D frame's on-chart line-slab border opacities (tests/debug): a flat3d line drops to 0.6, an opaque
     * one keeps ~1 — confirms the per-instance "transparent in 3D" toggle reached the render. */
    get3DSlabAlphas() { return mode3d ? mode3d.debugSlabAlphas() : []; },
    /** Count of SAR-dot billboards the last 3D frame drew (tests/debug): >0 confirms dots render as camera-facing
     * billboards (fixed pixel size at any tilt), not flat-on-plane quads. */
    get3DDotCount() { return mode3d ? mode3d.debugDotCount() : 0; },
    /** Count of Ichimoku cloud depth-shadow footprint batches the last 3D frame built (tests/debug): >0 confirms the
     * footprint is wired (it fades ×depthFactor → invisible at β=0, visible as the cloud lifts on tilt). */
    get3DFootprintCount() { return mode3d ? mode3d.debugFootprintCount() : 0; },
    /** FACILE-overlay data-space parity (tests/debug): max abs vertex diff between the DATA-space footprint/tube/dots/
     * tri families (baked back to px via the cached Viewport) and the PIXEL families — proves the data-space flip is a
     * sub-pixel no-op at the committed view. null when no data-space frame is cached (pixel fallback / 2D). */
    get3DFacileOverlayParity() { return mode3d ? mode3d.debugFacileOverlayParity() : null; },
    /** INTERNAL (B3 — moves to ChartInternal at the facade split): the RendererHost port this
     * instance composed (§2.2/D5). The LM + the facade specs consume it; embedders never do
     * (it is NOT in chart-api.d.ts). NOTE: distinct from `invalidate()` above, which is the SVG
     * CHROME re-emit — the port's invalidate() is the frame scheduler. */
    rendererHost: () => rendererHost,
    spatialPort,
    // #14b tests/debug (chart-internal.d.ts): the u32 barColors column the GPU candle pack renders — exactly
    // `indicators.barColors(series)`, the column `barColorsOf` feeds mode3d — as a plain array (so it carries the
    // live MTF-lock recolor + stacked-last-wins). Restores end-to-end candle-body-barcolor coverage after the b8
    // demolition emptied the `path.body.flux-barcolor` SVG proxy. `indicators` is initialised below (call-time only).
    barColorsForTest: () => {
      if (destroyed || !series) return null;   // D5-c: safe no-op on a torn-down chart (the facade sweep calls EVERY member on a destroyed chart; `series` is null then, and indicators.barColors reads series.tf)
      const bc = (indicators && indicators.barColors) ? indicators.barColors(series) : null;
      return bc ? Array.from(bc) : null;
    },
    // P2 probe (flux editor): windowed pull of an instance's COMPUTED series columns — delegates
    // indicators.zSeries (the exact mode3d/arcade seam, ok-gated on length) + the rendered series
    // length (time-travel bounds). Keys are instSeriesKey(key, name), composed by the caller via
    // getIndicators().instSeriesKey — the key format stays private to the indicators module.
    instanceSeriesWindow: (seriesKeys: string[], a: number, b: number) => {
      if (destroyed || !series) return null;   // D5-c: same torn-down no-op contract as barColorsForTest
      return { n: state.seriesLen, ...indicators.zSeries(seriesKeys, a, b) };
    },
  };
  bindInternal(api, internal);

  // ── gestures (wheel zoom/pan, grab-drag, fit tween) — the shared chart-ui model ──
  const panZoom = attachPanZoom(el, svg, {
    getView: () => state.view,
    setView: (s, e) => api.setVisibleRange(s, e),
    getTotal: () => state.seriesLen,
    minSpan: MIN_VIEW_BARS,
    isBlocked: (e) => (config.isBlocked ? config.isBlocked(e) : false) || drawings.blocksPan()
      || !!(e && e.shiftKey && camera3DSeam() === null),   // §8: a FLAT shift+press is the box-zoom's (xy-scale claims it); tilted shift-presses stay pans (box-zoom is disabled under tilt)
    // config.isBlocked = an embedder's gesture gate (P7: the editor's chartGestureBlocked(e) — handle drags / zoom chrome / annotation hit-targets own the press, hit-tested off e.target) OR an armed tool / hovered line owns the press. The pan-zoom widget passes the pointerdown event (chart-ui/widgets/pan-zoom.ts: port.isBlocked(e)); forward it so an event-based embedder gate can read it. A controllable
    // arcade sprite is claimed by the manager's CAPTURE-phase pointerdown (it stopPropagation's before this
    // pan handler ever sees the press — mouse AND touch), so the pan never starts on a sprite. No seam needed.
    horizontalPanOnly: () => !!(mode3d && mode3d.isActive()),  // 3D shares this host with the vertical tilt-drag → only horizontal grabs pan
  });

  // ── touch layer (pinch zoom anchored, post-pinch continuation pan, tap-crosshair) —
  //    single-finger pans/draw-clicks already flow through pan-zoom + the drawing app ──
  // A2b pinch-to-rotate: the pinch's TWIST drives the 3D yaw through the SAME rotation ACTIVATION
  // MACHINE as the wheel/ball/roulette + the canvas drag (makeRotPort.onOrient — review fix: a raw
  // set3DYaw bypassed it, arming a hidden yaw + relief chrome on a chart whose 3D isn't active).
  // Active → clamp+apply (with the flat-snap detent); inactive + ≥ON_DEG → activate AT the
  // orientation; sync-activation failure undoes the seed. The machine's set3DYaw emits
  // '3dRotationChange' → relief chrome + the crosshair re-sync ride the same event as the controls.
  const { onOrient: twistOrient } = makeRotPort(api);
  const touch = attachTouch(el, svg, {
    setView: (s, e) => api.setVisibleRange(s, e),
    getTotal: () => state.seriesLen,
    isToolActive: () => !!drawings.getTool(),  // armed tool: taps place points, not the cross
    cancelPan: () => panZoom.cancelPress(),
    onTap: (p) => { crosshair.showAt(p.clientX, p.clientY); seriesTooltip.showAt(p.clientX, p.clientY); },   // §8: touch tap places the tooltip beside the cross (both sticky)
    // The yaw pair makes attachTouch twistable — omitted when the instance opts out (twist3D:false, the
    // editor: a twist-yawed chart under the host's 2D authoring overlays would misalign them, and no
    // rotation UI exists there to bring it back; undefined ⇒ touch.ts's twistable=false, gesture inert).
    getYaw: twist3D ? () => api.get3DYaw() : undefined,
    setYaw: twist3D ? (deg: number) => { twistOrient(api.get3DRotation(), deg); } : undefined,
  });

  // ── drawings (the existing annotation app, thinly hosted; persisted per asset:tf) ──
  let _selKind: 'drawing' | 'indicator' | null = null, _selKey: string | null = null, _switchSel = false;   // unified contextual selection (Step ④) — declared before the host so its onSelectionChanged hook can't hit the TDZ
  // Shared across the chart + game hosts: a tool transition repaints the toolbar AND feeds THIS instance's arcade
  // manager's toolActive so the eraser-based game interactions (Pac-Man frightened, Invaders/Xenon targeting,
  // Tron/Sonic kills …) fire like on training. The manager nulls any tool outside its VALID_TOOLS, so the raw
  // tool is safe. No-op when no arcade is mounted. (References `drawings` lazily — only called post-construction.)
  const _onDrawToolChange = () => {
    emitter.emit('drawToolChange', { tool: drawings.getTool() });
  };
  const drawings: any = (!enableDrawings || !getUserAnnotations()) ? noopDrawingsHost()   // lean instance (config.drawings:false) OR no drawing app present (getUserAnnotations() null — P5b standalone-lib graceful degrade): the editor renders its OWN overlay, no annotation app
    : gameDrawings ? createGameDrawingsHost({   // game-owned drawing (config.drawings={hooks}): training injects hooks + owns persistence/grading
        svgId: svg.id, main: adapter.main, drawHooks: gameDrawings.hooks, dataHost: gameDrawings.dataHost, onToolChange: _onDrawToolChange,
        clickable: gameDrawings.clickable,   // an INTERACTIVE-chart game (events/fib/mm: click places markers) passes false → the draw app binds pointerdown+leave only; the game's own handler routes draw-vs-place via drawHandleClick
      })
    : createDrawingsHost({
        svgId: svg.id,
        main: adapter.main,
        getSeries: () => (isBType(state.type) ? committedDisplaySeries() : series),                   // RESTORE decodes against the committed series — a Class-B slot decodes through the COLUMN commit-epoch map (pass-7: raw decode clamped column anchors > rawLen to the last raw epoch, collapsing reloaded drawings)
        getSaveSeries: () => (isBType(state.type) ? committedDisplaySeries() : (liveLayer.series() || series)), // SAVE encodes against the DISPLAYED one (live-edge bar indices need their real timestamps) — Class-B: the committed COLUMN map (the anchors ARE column indices)
        getKey: () => ({ asset: state.asset, tf: state.tf, scope: drawingsScopeOf(state.type, state.typeParams) }),   // DP-3 T3: an own-slot type keys its OWN drawings slot (shared-A ⇒ scope null ⇒ the legacy key, byte-identical)
        getSelfgrade: () => !!(config.getSelfgrade && config.getSelfgrade()),   // #79 « Auto-évaluation » layer flag (the boot owns the localStorage bool)
        getMagnet: () => magnet,                   // OHLC snap source: active only while the magnet is on (#2)
        getSnapSeries: () => (isBType(state.type) ? displaySeries() : rawDisplaySeries()),    // snap against what's ON SCREEN (live-extended / preview) — RAW under A-types (the magnet snaps REAL highs/lows even under a line/area display, D3 chrome-reads-raw); a Class-B display IS the on-screen geometry (brick edges), and a raw read at a COLUMN index would snap an unrelated bar (pass-6)
        onChanged: () => emitter.emit('drawingsChanged', {}),
        onToolChange: _onDrawToolChange,
        onSelectionChanged: (sel) => onDrawingSelection(sel),   // Step ④ : a drawing was selected/cleared on the canvas
        convictSettings: config.convictSettings,   // #102 — the host injects the vline conviction picker (chart page only)
        positionSettings: config.positionSettings,   // #13/#14/#112 — the host injects the position/ladder popup (chart page only)
        lineSettings: config.lineSettings,   // the host injects the line cosmetics popup (chart page only)
        textSettings: config.textSettings,   // the host injects the text/note/callout popup (chart page only)
        fireEffect: config.fireEffect,   // burning-drawing overlay — forwarded to LineSettings.open opts so the pane's « Feu » toggle drives the shared instance
      });
  emitter.on('dataChanged', () => {
    const digest = drawings.restore();       // restores the symbol's drawings + returns its #88 « depuis votre absence » digest
    emitter.emit('sentinelReview', digest || { entries: [], stoppedAt: null });   // fires every load; the host page briefs on the FIRST only
  });
  emitter.on('scaleModeChange', () => drawings.restampSentinels());   // #88: an oblique trendline sentinel re-interprets on a log↔linear toggle

  // ── fire effect on the CHART (ported from the games — not training-only) ──
  // fire-effect.js renders a WebGL flame; buildFireItems (chart-render/fire-lines.js) supplies the on-screen
  // segments for each burning drawing — trendline (incl. the ray/xline line family, CLIPPED to the visible
  // pane so a 1e5px overshoot never spreads the flame), hline, pen (surligneur), text (baseline). `burning`
  // is transient (never persisted); ignite via LineSettings « Feu » or a right-click. resolveLines reads LIVE
  // geometry every frame so the flame tracks pan/drag. The canvas overlays `el`; detached in destroy().
  const fireEffect = config.fireEffect;   // captured const → the narrowing survives into the contextmenu closure below
  if (enableDrawings && !gameDrawings && fireEffect) {   // game mode: training owns FireEffect.attach on its own chart (no double-attach)
    fireEffect.attach(svg.id, el, {
      resolveLines: () => {
        const c = adapter.main.chartCoords(svg.id);
        const _ua = getUserAnnotations();
        const st = _ua && _ua.getState(svg.id);
        return (c && st) ? buildFireItems(st.lines, c, adapter.main, performance.now()) : [];
      },
    });
    _fireCtxMenu = (e: MouseEvent) => {
      const _ua = getUserAnnotations();
      const st = _ua && _ua.getState(svg.id);
      if (!st || st.tool === 'erase' || st.hoverIdx < 0) return;
      const line = st.lines[st.hoverIdx];
      if (!line || !FIRE_KINDS.has(line.kind)) return;
      e.preventDefault();
      fireEffect.toggle(line);
    };
    el.addEventListener('contextmenu', _fireCtxMenu);
  }

  // ── indicators (the shared registry/toggles/cfg modules; geometry changes need a full re-fit) ──
  const indicators = createIndicatorsHost({
    reRender: () => { invalidateFrame(svg); scheduleRender(); },
    getLiveTail: () => liveLayer.tail(),   // the 5m feed tail → MTF live-extends a non-nesting higher lock (#2)
  }, indModel);
  if (indModel) {
    // The chart page's OWN default layout : just volume + MACD (NOT the games' 4 EMAs — a pro
    // charting surface boots clean ; the user adds MAs/oscillators via the picker). listInstances()
    // reflects it. Applied once at construction, before load → the first render feeds the compute engine.
    // config.indicators overrides it (lean seam §B) — the editor passes [] for a candles-only surface.
    indModel.applyLayout(config.indicators || [{ type: 'vol' }, { type: 'macd' }]);
    // NB: the chart does NOT wire the games' UI (bindUi / wireMacdLabel feed the vol/ema/macd-tabbed
    // popup + pills, none of which exist on the chart) — it opens the GENERIC per-instance param popup
    // (§3d) from the legend label + the MACD pane label dblclick (wired below, once paramPopup exists),
    // and its edits recompute via ChartApi.updateInstance directly. The games keep bindUi/wireMacdLabel
    // on training.html.
  }

  // ── asset-switch "Candle Reflow" morph (chart/candle-reflow.ts) ──
  // The seed render lays per-<g> candles for the given series (TARGET then SOURCE) at the current
  // geometry; the controller reads their positions and mutates them toward the incoming asset. It
  // begins/ends the render.js transition gate around its rAF loop.
  const reflow = createCandleReflow({
    svg,
    // BIND the series being rendered first (the same adapter.setSeries → renderInto pattern as
    // renderNow): the candle engine reads OHLC from _main.marketData, NOT from opts.series, so without
    // this bind the TARGET seed would draw the SOURCE's data in the target's band — off-screen/garbage
    // when lengths differ, or NaN (→ the morph aborts) when the target's view index exceeds the source
    // length. The source seed is rendered LAST, so the bound series is restored to the source.
    // precompute(ser) likewise binds the INDICATORS to the rendered series — so the TARGET seed draws
    // the target asset's own EMA/MACD/VOL (the morph reads + glides them; without it they'd be the
    // outgoing asset's stale arrays). The same renderNow pattern (setSeries → precompute → renderInto).
    renderSeed: (ser, vs, ve) => { adapter.setSeries(ser); indicators.precompute(ser); return renderInto(svg, { ...surfaceCfg, series: ser, viewStart: vs, viewEnd: ve, priceCtx, indicators: indForRender(), size: boxSize || undefined, morphSeed: true }); },
    beginTransition: () => beginTransition(svg),
    endTransition: () => endTransition(svg),
    // gate is set → both read isTransitionInFlight: the cross clears, the legend renders blank
    // (no stale source read-out over morphing candles). Restored at settle by renderNow.
    onStart: () => {
      crosshair.hide(); legend.showIdle();
      crosshair.unstick(); seriesTooltip.unstick();   // §8 pass-4 F2: an asset morph is an identity change — touch anchors must not resurrect on the incoming asset (hide() alone leaves lastEvt armed)
      // S-C (S-B p2) — drop the GPU label stash for the morph's whole span: the seed renders
      // SVG-voiced (a morph draws no GPU text), and a mid-morph relabel with gpuVoice still
      // true would strip the seed's fresh <text> while mounting nothing → blank axes. With the
      // stash cleared the relabels keep the SVG voice; the settle render re-hands fresh labels.
      if (mode3d) mode3d.setChromeText(null);
    },
    onEnd: () => {   // restore the drawings overlay + release the 3D morph (settle OR abort)
      if (mode3d && mode3d.isActive()) setTiltChrome(true, Math.max(Math.abs(mode3d.getRotation()), Math.abs(mode3d.getYaw())));   // still tilted → keep the orientation-correct fade (don't snap to full opacity)
      else overlay.style.opacity = '';
      if (mode3d) mode3d.endMorph();
    },
    // T1 — 3D candle reflow: in 3D the 2D candles are hidden, so the 2D morph is invisible; instead the 3D
    // canvas reflows in lockstep. captureMorphTgt fires at the target seed (engine bound to target → target
    // frame + Z); onMorphPlan hands over the chosen deck preset so the 3D candles ripple with the SAME
    // stagger + easing the 2D path drew; onFrame glides src→tgt each tick. No-ops when 3D is OFF.
    onSeedRendered: (kind, ser) => { if (kind === 'target' && mode3d && mode3d.isActive()) mode3d.captureMorphTgt(ser); },
    onMorphPlan: (plan) => { if (mode3d && mode3d.isActive()) mode3d.setMorphPlan(plan, morphProgress3D); },   // inject the wave fn so mode3d needn't import the 2D reflow module
    onFrame: (gt) => { if (mode3d && mode3d.isActive()) mode3d.renderMorph(gt); },
  });

  // ── top-left chrome COLUMN : the OHLCV read-out (row 1) + the per-instance indicator legend
  //    (rows below) stack in one flex column, so the legend always flows UNDER the read-out's real
  //    height (1 line, or 2 when a sub-$1 symbol's long prices wrap) — never overlapping it. ──
  const tlChrome = document.createElement('div');
  tlChrome.className = 'chart-tl-chrome';
  el.appendChild(tlChrome);

  // ── OHLCV read-out (#11): top-left legend following the crosshair bar, reverting to the
  //    last displayed bar (live edge) when the cross hides. Reads whatever is on screen —
  //    committed, live-extended or tf-preview series alike. ──
  // NB the legend reads rawDisplaySeries — the OHLC READOUT shows the real bar values under every
  // display type (TV parity; the derived o=h=l=c store is render-only, D3 chrome-reads-raw).
  const legend = attachOhlcLegend(tlChrome, {
    // series==null = load gap (asset/tf switch): the candles are blanked but the live
    // layer still holds the PREVIOUS asset's combined store until load() resyncs it —
    // showing it would flash the old asset's values over the blank frame
    // blanked during a morph (§7.5): mid-morph `series` still points at the OLD asset (until
    // onCommit→load), and a frozen legend quoting the source asset's OHLC over morphing candles is
    // a read-out lie. Restored at settle by renderNow→legend.refresh().
    getSeries: () => {
      if (pickRepresentation(state.type).capabilities.chromeVoice === 'none') return null;   // DP-5: a lattice has no OHLC voice — the legend stays blank (the tooltip is the read-out)
      return (series && !isTransitionInFlight(svg)) ? (isBType(state.type) ? displaySeries() : rawDisplaySeries()) : null;   // DP-3 T3 (pass-6): the read-out indexes DISPLAY units — a Class-B legend shows the BRICK OHLC (raw indexing with a column index read an unrelated bar); A-types keep D3 chrome-reads-raw
    },
    // FULL precision (native decimals), not the compact axis voice: a read-out where two
    // different bars collapse onto the same « 87k$ » label reads as a data error
    formatPrice: (p) => PriceScale.formatPriceFull(p, priceCtx),
  });

  // ── per-instance indicator legend (multi-instance §3c): top-left list of the live instances,
  //    one row each (colour swatch + label + a « × » that removes that instance). Removal lives
  //    here now (the picker became add-only). canonColor resolves a series class' CSS canonical
  //    stroke (the `var(--ind-color, <canon>)` fallback a 1st-instance monoLine paints) via a
  //    hidden `.chart-svg` probe — so the swatch matches the on-screen hue without reading the
  //    rendered DOM. Memoised per class (the canonical fallback is static). ──
  const _canonCache = new Map<string, string>();
  let canonProbe: HTMLDivElement | null = null;       // a hidden `.chart-svg` ANCESTOR — a <div>, NOT an <svg>, so it never
  let canonProbeSvg: SVGSVGElement | null = null;     //  matches the `svg.chart-svg` selector the host/specs key on
  // a resolved CSS colour, or '' for SVG's "unset" defaults (stroke 'none', opaque/transparent black) —
  // those mean « no rule matched this property » (a fill-only marker has stroke:none; an unmatched fill
  // computes to opaque black), so they map to the legend's neutral swatch fallback.
  const pickColor = (c: string) => (c && c !== 'none' && c !== 'rgb(0, 0, 0)' && c !== 'rgba(0, 0, 0, 0)') ? c : '';
  function canonColor(cssClass: string) {
    if (!cssClass) return '';
    const hit = _canonCache.get(cssClass);
    if (hit !== undefined) return hit;
    if (!canonProbe) {
      canonProbe = document.createElement('div');
      canonProbe.className = 'chart-svg';                // the descendant rules key on `.chart-svg .<cls>`
      canonProbe.setAttribute('aria-hidden', 'true');
      canonProbe.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;opacity:0;pointer-events:none';
      canonProbeSvg = (document.createElementNS('http://www.w3.org/2000/svg', 'svg')) as SVGSVGElement;
      canonProbe.appendChild(canonProbeSvg);
      el.appendChild(canonProbe);
    }
    const probeSvg = canonProbeSvg!;   // non-null: the if-block above just assigned it (first call), or a prior call did (canonProbe + canonProbeSvg are always set together)
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', cssClass);                // no --ind-color → resolves to the canonical fallback
    probeSvg.appendChild(path);
    let color = '';
    try {
      const cs = getComputedStyle(path);
      // a STROKED line (ema/rsi/bollinger…) carries its hue in `stroke` ; a FILL-only marker (SAR dots,
      // fractals — stroke:none) carries it in `fill` → fall back to fill. The probe path IS the on-screen
      // element's class, so this reads its exact painted hue (a categorical ribbon resolves to '' → neutral).
      color = pickColor(cs.stroke) || pickColor(cs.fill);
    } catch (e) { /* jsdom: no computed style */ }
    probeSvg.removeChild(path);
    // cache-all (incl '') : chart.css is RENDER-BLOCKING (loaded before the first probe), so a resolved
    // value is final — no async/lazy-CSS or theme toggle to invalidate it. Caching '' too means re-asking
    // canonColor(cls) for an unresolved class (e.g. a categorical ribbon, re-added) never re-runs the
    // getComputedStyle forced-style-recalc.
    _canonCache.set(cssClass, color);
    return color;
  }
  // ── generic per-instance PARAM popup (§3d) : opened from a legend-row label click (or the MACD pane
  //    label dblclick), fields derived from the instance cfg, each edit → updateInstance(key, patch). ──
  const defOf = (type: string) => { const I = getIndicators(); return I ? I.INDICATOR_REGISTRY[type] : null; };
  // ── MTF indicator lock (docs/DESIGN-mtf-indicator-lock.md §5) : the popup's dynamic « Unité de temps » SELECT +
  //    the legend badge. Both read the CURRENT display TF (state.tf) + the asset's stored bases (storedTfs) at call
  //    time, so they track an asset/TF switch with no extra wiring. A lock is meaningful only for a mtfLockable
  //    indicator and only on a DIFFERENT TF than the chart (same = Auto): a HIGHER lock is held/stepped, a LOWER
  //    lock samples the finer series. lockTf lives on inst.cfg (a meta key). ──
  const mtfLockable = (type: string) => { const d = defOf(type); return !!d && d.mtfLockable !== false; };
  // flat3d ("transparent in 3D") is offered only for indicators that render as an on-chart line slab in 3D
  // (EMA/SMA/VWAP/maChannel/GMMA…) — bands (glass tubes) + marker/step/zigzag/profile overlays + panes ignore it.
  const flat3dEligible = (inst: any) => !!inst && producesLine3DOverlay(defOf(inst.type));
  // SINGLE source of "does this instance's settings popup have ANYTHING to adjust" → the popup opens iff true.
  // A tunable param (period/colour/anchor…), OR an MTF lock (gmma/kst), OR the 3D-transparency toggle (a
  // field-less line like vwap). Used by openParams, the legend's canEdit, AND the flyout's ⚙ gate — they must
  // agree (a divergence hides the only way to reach an affordance on one surface).
  const canEditInst = (inst: any) => !!inst && (hasEditableFields(inst.cfg, defOf(inst.type)) || mtfLockable(inst.type) || flat3dEligible(inst));
  // the DISPLAYED TF the lock predicate references — preview-aware (a tf-slider drag renders previewTf), so the
  // badge + popup options agree with the host's auto/locked split (which reads the displayed series' tf).
  const displayTf = () => previewTf || state.tf;
  const mtfLockOptions = (inst: any) => {
    if (!inst || !mtfLockable(inst.type)) return null;
    const AS = dataProvider;
    // capture the optional TF helpers into non-optional locals once the guard proves them present, so the
    // .filter/.sort/.map callbacks below close over guaranteed-callable refs (TS resets property narrowing inside nested closures)
    const stepSec = AS.stepSec, availableTfs = AS.availableTfs, formatTf = AS.formatTf;
    if (!stepSec || !availableTfs || !formatTf) return null;   // provider without TF helpers → no lock dropdown
    const dStep = stepSec(displayTf()) || 0;
    // every canonical TF EXCEPT the chart's own, small→large : a SMALLER one = a finer indicator sampled on (lower
    // lock, #1) ; a LARGER one = computed on the higher TF + held (higher lock). The chart TF itself = Auto.
    const tfs = (availableTfs(storedTfs.length ? storedTfs : ['1d']) || [])
      .filter((tf) => { const s = stepSec(tf); return s > 0 && s !== dStep; })
      .sort((a, b) => stepSec(a) - stepSec(b));
    const cur = inst.cfg && inst.cfg.lockTf;
    if (cur && stepSec(cur) > 0 && stepSec(cur) !== dStep && !tfs.includes(cur)) tfs.push(cur); // keep a set lock visible even if off-ladder
    return { value: cur || 'auto', options: [{ value: 'auto', label: 'Auto' }, ...tfs.map((tf) => ({ value: tf, label: formatTf(tf) }))] };
  };
  const mtfLockBadge = (inst: any) => {
    // legend-only, display-TF-aware via the SHARED predicate (effectiveLockTf, the SAME one the host's split uses) :
    // « · 1H » ONLY when the lock is ACTIVE (a TF ≠ the displayed one — higher OR lower). A demoted lock
    // (chart TF === lockTf) renders as Auto, so a badge there would lie (honesty = law).
    const AS = dataProvider;
    const stepSec = AS.stepSec, formatTf = AS.formatTf;   // capture into non-optional locals (TS resets property narrowing across the effectiveLockTf call + the return expr below)
    const lt = (stepSec && formatTf) ? effectiveLockTf(inst && inst.cfg, defOf(inst && inst.type), displayTf(), stepSec) : null;
    return lt && formatTf ? '· ' + formatTf(lt) : '';
  };
  const paramPopup = getSettingsPopup() ? createIndicatorParamPopup({
    updateInstance: (key, patch) => api.updateInstance(key, patch),
    defaultsOf: (type) => { const d = defOf(type); return d ? d.defaults : null; },
    labelOf: (inst) => instanceLabel(inst, defOf(inst.type)),
    getDef: (type) => defOf(type) || undefined,   // enum options for a select field (pivot anchor)
    lockOptions: (inst) => mtfLockOptions(inst),  // MTF lock SELECT (Auto + every TF ≠ the chart TF — lower sampled / higher held), dynamic per chart TF
    flat3dField: (inst) => flat3dEligible(inst) ? { value: !!(inst.cfg && inst.cfg.flat3d) } : null,   // "transparent in 3D" toggle, on-chart line indicators only
  }) : null;
  const openParams = (inst: any, anchorEl: Element) => {
    // open when the popup has anything to adjust (a derived field, the MTF lock, OR the 3D-transparency toggle)
    if (!paramPopup || !canEditInst(inst)) return;
    const r = anchorEl.getBoundingClientRect();
    paramPopup.open(inst, { x: r.right, y: r.bottom });
  };

  // ── unified CONTEXTUAL SELECTION (Step ④): ONE editor at a time — a drawing (selected on the canvas, held
  //    in the UA engine) OR an indicator (selected from its legend name, held here). Selecting one supersedes
  //    the other; the toolbar's `selection-settings` item reads the `selectionChanged` event. (The `let` for the
  //    selection state lives ABOVE createDrawingsHost so the onSelectionChanged hook can never read it in the TDZ.) ──
  function clearSelection() { if (_selKind) { _selKind = null; _selKey = null; emitter.emit('selectionChanged', null); } }
  function onDrawingSelection(sel: any) {
    if (_switchSel) return;                                 // an indicator-select is clearing the drawing — suppress the incidental null
    if (sel) { _selKind = 'drawing'; _selKey = null; emitter.emit('selectionChanged', sel); }
    else if (_selKind === 'drawing') clearSelection();      // the drawing was deselected (empty-click / Escape / removed)
    // NB an INDICATOR selection is NOT cleared by a canvas empty-click (it was picked from the legend, not the
    // canvas) — it's sticky: deselect by re-clicking its name, selecting something else, or removing it. Intended.
  }
  const describeIndicator = (inst: any) => ({ kind: 'indicator', key: inst.key, type: inst.type, label: instanceLabel(inst, defOf(inst.type)), fields: deriveFields(inst.cfg, defOf(inst.type)) });
  function selectIndicator(inst: any, rowEl?: Element) {
    if (!inst) return;
    // NON-REGRESSIVE: when nothing consumes the inline editor (no 'selectionChanged' subscriber — e.g. the
    // shipped chart page before the configurable toolbar is wired), the legend click still opens the FULL popup,
    // so overlay indicators (no pane label) stay editable. With an inline editor present, the event drives it.
    if (!emitter.hasListeners('selectionChanged')) { if (rowEl) openParams(inst, rowEl); return; }
    if (_selKind === 'indicator' && _selKey === inst.key) { clearSelection(); return; }   // click the same name again → toggle off
    _switchSel = true; try { drawings.clearSelection(); } finally { _switchSel = false; } // mutual exclusion: drop any canvas selection
    _selKind = 'indicator'; _selKey = inst.key;
    emitter.emit('selectionChanged', describeIndicator(inst));
  }
  const currentSelection = () => {
    if (_selKind === 'drawing') return drawings.getSelection();
    if (_selKind === 'indicator' && _selKey) { const I = indModel; const inst = I && I.getInstance ? I.getInstance(_selKey) : null; return inst ? describeIndicator(inst) : null; }
    return null;
  };
  // The inline selection editor's "all settings" escape hatch: open the FULL param popup for the currently-
  // selected INDICATOR. Overlay indicators (EMA, pivots…) have no pane label to dblclick, so without this the
  // popup would be unreachable once the inline editor consumes the legend click. Drawings keep their own
  // dblclick→full-settings dialog. No-ops (returns false) unless an editable indicator is selected.
  api.openSelectionParams = (anchorEl?: Element) => {
    if (_selKind !== 'indicator' || !_selKey) return false;
    const I = indModel;
    const inst = I && I.getInstance ? I.getInstance(_selKey) : null;
    if (!inst) return false;
    openParams(inst, anchorEl || el);
    return true;
  };
  // open the FULL param popup for a SPECIFIC indicator instance by key (the quick-indicator flyout's ⚙ button).
  api.openInstanceParams = (key: string, anchorEl?: Element) => {
    const I = indModel;
    const inst = I && I.getInstance ? I.getInstance(key) : null;
    if (!inst) return false;
    openParams(inst, anchorEl || el);
    return true;
  };
  // the live indicator instances with display labels (the quick-indicator flyout lists them, like the legend).
  api.indicatorInstances = () => {
    const I = indModel;
    if (!I || !I.listInstances) return [];
    return I.listInstances().map((inst: any) => ({ key: inst.key, type: inst.type, label: instanceLabel(inst, defOf(inst.type)), editable: canEditInst(inst) }));   // editable gates the flyout's ⚙ — SAME predicate as the legend's canEdit + openParams
  };

  const indicatorLegend = attachIndicatorLegend(tlChrome, {
    getInstances: () => internal.listInstances(),
    getDef: (type) => defOf(type) || undefined,
    canonColor,
    // The « × » is destructive and on a coarse pointer chart.css grows it to a 28×28 target sitting
    // INSIDE the plot — so an imprecise tap meant for the chart could delete an indicator that took
    // a dozen edits to tune. The removal is therefore UNDOABLE: it hands the legend a thunk that
    // puts the instance back EXACTLY — the SAME object returns, so the key (which _selKey, the MTF
    // lock and saved layouts all hold), the cfg and the visibility come back with it, at its
    // original rank. The series are DERIVED, not saved: the engine's key-keyed mirror cold-computes
    // the returning key on the reRender below — MEASURED byte-identical to before the removal.
    // (The contextual SELECTION is not re-armed — 'instancesChanged' drops it on removal and the
    // instance returns unselected; one click on its label selects it again.)
    onRemove: (key) => {
      const I = indModel;
      if (!I || destroyed) return null;
      // ⚠ THE STALE-BUNDLE FALLBACK IS OLDER THAN THIS DOOR. `indModel` is the shared namespace
      // itself when the loaded bundle predates `createInstanceModel` (#4a above) — and a bundle that
      // old necessarily predates `takeInstance` too, so re-exporting the pair from the CURRENT
      // namespace cannot serve it. There the « × » degrades to the plain removal it always was: no
      // undo offered (the legend shows no ghost when no thunk comes back), rather than a TypeError.
      if (typeof I.takeInstance !== 'function') { api.removeInstance(key); return null; }
      const taken = I.takeInstance(key);
      if (!taken) return null;
      indicators.reRender(); emitter.emit('instancesChanged');
      return () => {
        if (destroyed || !I.restoreInstance(taken)) return false;   // refused: the chart died, or the key is live again
        indicators.reRender(); emitter.emit('instancesChanged');
        return true;
      };
    },
    onSelect: (inst, rowEl) => selectIndicator(inst, rowEl),   // label click → select for the inline editor, or (no inline consumer) open the full popup
    canEdit: canEditInst,   // a field derives (pivots: anchor), the indicator is MTF-lockable, OR flat3d-eligible — same predicate as openParams + the flyout ⚙
    lockBadge: (inst) => mtfLockBadge(inst),   // MTF « · 1H » suffix (display-TF-aware; '' when Auto/demoted)
  });
  // The legend's content is fully determined by the instance set + their cfgs — which change ONLY
  // via add/remove/update/applyLayout ('instancesChanged', emitted synchronously so a removal mid-
  // morph or pre-rAF still repaints immediately) — plus the initial population + asset switch
  // ('dataChanged'). NOT 'rendered' : a pan/zoom/live-tick never changes a row, so subscribing there
  // would rebuild every frame for nothing. (The content-key dedupe makes the 'dataChanged' refresh a
  // no-op when the instances are unchanged across an asset switch.) A removal also closes the popup
  // if it was editing the now-gone instance.
  emitter.on('instancesChanged', () => {
    indicatorLegend.refresh();
    const insts = indModel ? indModel.listInstances() : [];   // the rich-typed source directly (the internal view is erased for consumers)
    if (paramPopup) paramPopup.closeIfStale(insts);   // removed OR re-minted (applyLayout) → close
    if (_selKind === 'indicator' && _selKey && !insts.some((i: any) => i.key === _selKey)) clearSelection();   // the selected indicator was removed → drop the contextual editor
  });
  emitter.on('dataChanged', () => indicatorLegend.refresh());

  // ── L4 COMPARE legend (opt-in via config.compareUi): a third row in the top-left chrome column — one chip
  //    per compare (colour dot · asset · live % · eye · ×) + a « + » that opens the add-compare picker. When
  //    compareUi is falsy the widget is NEVER created, so a default chart's DOM is unchanged (games/editor/
  //    goldens). Structure repaints on 'compareChanged' (sync, add/remove/visibility/recolour/load); the %
  //    repaints per-frame on 'rendered' (the rolling anchor + live edge shift it under a stable structure) and
  //    follows the crosshair via the port's onMove/onHide (wired in the crosshair below). ──
  if (config.compareUi) {
    compareLegend = attachCompareLegend(tlChrome, {
      list: () => api.listCompares(),
      readouts: (bar) => compareReadouts(bar),
      onToggle: (key, visible) => { api.setCompareVisible(key, visible); },
      onRemove: (key) => { api.removeCompare(key); },
      canAdd: () => compares.length < MAX_COMPARES && comparePickerCount > 0,   // below the cap AND at least one asset left to add (else the trigger is inert — makeCombo won't open an empty menu)
      addHint: () => compares.length >= MAX_COMPARES ? 'Nombre maximum de comparaisons atteint'
        : (compareCatalogueLoaded && comparePickerCount === 0 ? 'Aucun actif à comparer' : ''),   // the disabled « + » tooltip states the ACTUAL reason (cap vs no addable asset), and stays SILENT until the catalogue resolves (a disabled « + » mid-load isn't "empty", just not-yet-known)
    });
    // structural refresh: driven by refreshComparePicker (registered below on 'compareChanged') so the legend
    // repaints ONCE per mutation (not twice); the picker's addable-count + the chips update together.
    emitter.on('rendered', () => compareLegend && compareLegend.refresh());          // per-frame %-only repaint (structure-key skip ⇒ no DOM churn): a pan re-bases the rolling anchor, a live tick moves the edge
    compareLegend.refresh();   // initial paint (the bare « + » with no compares yet)

    // ── the add-compare PICKER: makeCombo on the legend's « + » host. onSelect → addCompare (which dedups /
    //    caps / no-ops self). The catalogue is the INJECTED provider's `assets()` when present, else the
    //    global data.listAssets() (the window universe). Items = the catalogue MINUS the main + the already-
    //    compared, refreshed on 'compareChanged' (a lane came/went) + 'dataChanged' (the main asset switched). ──
    const addHost = compareLegend.addHostEl;
    addHost.id = svg.id + '-cmpadd';   // seeds makeCombo's option ids (svg.id is always set at construction ⇒ unique per chart instance)
    compareCombo = makeCombo(addHost, (asset) => { void api.addCompare(asset); }, { fixedMenu: true });
    let assetCatalogue: Array<{ id: string; label?: string }> = [];
    let lastPickerSig = '\x00';   // the last addable-set signature (≠ any real one ⇒ the first refresh always sets the items)
    const refreshComparePicker = () => {
      if (!compareCombo) return;
      const taken = new Set([state.asset, ...compares.map((c) => c.asset)]);   // never offer the main or a live compare
      const items = assetCatalogue.filter((a) => !taken.has(a.id)).map((a) => ({ value: a.id, label: a.label || a.id }));
      comparePickerCount = items.length;   // drives canAdd → the « + » disabled state
      const sig = items.map((it) => it.value).join('\x1f');
      if (sig !== lastPickerSig) { lastPickerSig = sig; compareCombo.setItems(items); }   // rebuild the menu DOM only when the ADDABLE set actually changed (an asset switch / add / remove) — NOT on a live bar-close 'dataChanged' (same set), whose mid-gesture menu re-render could swallow an in-flight option pick
      if (compareLegend) compareLegend.refresh();   // ONE structural refresh per mutation: the chips + the trigger's disabled/hint (canAdd/addHint) together
    };
    // new Promise(executor) so a SYNCHRONOUS throw from assets()/listAssets() (data.listAssets → getDataProvider().assets()
    // throws when no global provider is registered) becomes a rejection here, not an escape out of createChart (mirrors the D5 reloadCompares hardening).
    new Promise<Array<{ id: string; label?: string }>>((res) => res(dataProvider.assets ? dataProvider.assets() : data.listAssets()))
      .then((list) => { compareCatalogueLoaded = true; if (destroyed) return; assetCatalogue = list || []; refreshComparePicker(); })
      .catch(() => { compareCatalogueLoaded = true; if (compareLegend && !destroyed) compareLegend.refresh(); /* no catalogue (empty / a failed load) → comparePickerCount stays 0 ⇒ the « + » is DISABLED (never a clickable-but-inert trigger) + the hint now reads « Aucun actif à comparer »; the API still adds programmatically */ });
    emitter.on('compareChanged', refreshComparePicker);
    emitter.on('dataChanged', refreshComparePicker);
  }
  // L4-3: a compare that FAILS to load surfaces as a toast (the picked/added lane never appears) — the error
  // affordance for the optimistic add/flip. Registered UNCONDITIONALLY (NOT gated on config.compareUi): the
  // compare API (addCompare) works without the legend UI, and the host (chart-content) swallows scope:'compare'
  // errors expecting THIS toast to exist — gating it on compareUi would silently drop a programmatic compare
  // failure on a legend-less chart. Scoped to compare errors (a MAIN-asset load error is the host's). getToast
  // null-guarded; a chart that never adds a compare never emits scope:'compare', so this is inert on the
  // editor/games/goldens (no render/DOM impact — byte-identity intact).
  emitter.on('error', (e: any) => {
    if (!e || e.scope !== 'compare') return;
    let toast = null; try { toast = getToast(); } catch { /* no provider on this page/graph */ }
    if (toast) try { toast.show(`Échec du chargement de ${String(e.asset || '').toUpperCase()}`, 'error'); } catch { /* a toast failure is non-fatal */ }
  });
  // ANY pane label dblclick → the SAME generic param popup (uniform : every pane indicator, not just MACD —
  // the chart's only settings entry). A host MAY override per-label via config.onPaneLabelDblclick (the training
  // games route it to THEIR tabbed popup instead — gated, opt-in). Delegated on the svg ; the label survives
  // re-renders. The instance is resolved by the label's data-inst-key (correct with multiple instances of one
  // type — two RSIs, two MACDs…).
  svg.addEventListener('dblclick', (e) => {
    const t = (e.target) as Element | null;
    const label = (t && t.closest ? t.closest('text.pane-label') : null) as SVGElement | null;
    if (!label) return;
    const I = indModel;
    if (!I) return;
    const inst = I.getInstance(label.getAttribute('data-inst-key'));
    if (!inst) return;
    e.stopPropagation(); e.preventDefault();
    // Opt-in seam (gated): a host (the training games) can route the on-chart pane-label dblclick to ITS OWN
    // settings UI — the games open their tabbed IndicatorsSettings popup here instead of the generic per-param
    // popup. chart.html / the editor pass no callback → openParams (the generic popup), DOM/goldens unchanged.
    if (config.onPaneLabelDblclick && config.onPaneLabelDblclick(inst, label) === true) return;
    openParams(inst, label);   // openParams no-ops if the instance has no editable field (hasEditableFields)
  });

  // ── shared interaction closures (crosshair + the §8 tooltip/scale widgets read the same
  //    voices/gates — extracted so the three can never disagree) ──
  const readoutPrice = (p: number): string => {
    const a = (scaleMode === 'percent') ? getDisplayAnchor(svg) : null;
    return (a != null && a > 0) ? formatPercent(priceToPercent(p, a)) : PriceScale.formatPriceFull(p, priceCtx);
  };
  const surfaceBusy = (): boolean =>
    document.body.classList.contains('chart-dragging') || document.body.classList.contains('chart-rotating') || previewSer !== null || isTransitionInFlight(svg);
  const camera3DSeam = () => {
    // gated on the FIRST PAINTED 3D frame (.chart-3d-on = onReady), not just isActive(): activation is
    // optimistic-async, and a tilted-before-paint seam would pick against a scene not yet on screen
    // (unreachable via today's activate-at-β=0 boot, but robust-by-construction beats path-gated)
    if (!mode3d || !mode3d.isActive() || !el.classList.contains('chart-3d-on')) return null;
    const deg = mode3d.getRotation(), yaw = mode3d.getYaw();
    if (deg === 0 && yaw === 0) return null;
    const c = adapter.main.chartCoords(svg.id);
    if (!c || !(c.cw > 1) || !(c.chartH > 1)) return null;
    const f = { cw: c.cw, ch: c.ch, padX: c.padX, padR: c.padR, padT: c.padT, chartH: c.chartH, betaDeg: deg, yawDeg: yaw };
    const cam = makeCamera(f);
    return {
      pick: (x: number, y: number) => { const r = unprojectPlaneZ0(f, x, y); return Number.isFinite(r.x) ? { x: r.x, y: r.y } : null; },
      project: (x: number, y: number) => { const p = cam.project(x, y, 0); return { x: p.px, y: p.py }; },
      priceBand: mode3d.debugRevealBand(),
    };
  };

  // ── crosshair (cross + date pill in the gutter + price pill on the right axis) ──
  const crosshair = attachCrosshair(el, svg, xhLayer, {
    suppress: config.crosshairSuppress,   // embedder seam: hide the cross over host chrome (e.g. the editor's zoom buttons)
    dateForBar: (bar) => {
      // DP-3 T3 (pass-6): `bar` is a DISPLAY index — under a Class-B type it maps through the COLUMN
      // commit-epoch time map, never the raw store (a raw read at a column index shows an unrelated
      // early bar). A-types are identical (same time map, live-extended indices when the feed is on).
      const s = isBType(state.type) ? committedDisplaySeries() : (liveLayer.series() || series);
      // localization seam (B3-F): timeFormatter overrides the date pill; DEFAULT stays the ISO formatBarDate
      // (the user confirmed the pill stays ISO — do not switch to FR).
      return s ? fmtBarTime(s.timeAt(bar), s.st) : '—';
    },
    formatPrice: readoutPrice,  // percent mode ⇒ the cursor % vs the axis's CURRENT anchor (getDisplayAnchor = the exact frame.percentAnchor the labels + badge use ⇒ the pill never disagrees with the axis, incl. fast-path-frozen + pinned-no-lane); else the precise cursor VALUE (read-out voice)
    getScaleMode: () => scaleMode,             // #3: the price pill + the crosshairMove event use THIS chart's mode, not the global
    // suppressed during a grab-pan, a 3D tilt-drag (controls-3d marks the body while a vertical
    // rotation drag is live — the cross must not chase a rotating plane), AND while a tf preview
    // owns the surface (the pills map through the COMMITTED series — they'd show the wrong dates
    // over preview candles)
    isPanning: surfaceBusy,  // a morph freezes the cross: its geometry is the source band, but priceCtx/series flip to the target → the pill would be malformed
    // the DISPLAYED total, not the committed one: live-extended bars are on screen and the
    // read-out must reach them (the old state.seriesLen clamp pinned the cursor to the last
    // committed bar over the whole live tail)
    getTotal: () => { const s = displaySeries(); return s ? s.length : 0; },
    onMove: (bar, price) => {
      legend.showBar(bar);                     // the read-out follows the hovered bar
      if (compareLegend) compareLegend.showBar(bar);   // L4: the compare chips' % follow the same bar
      const s = isBType(state.type) ? committedDisplaySeries() : (liveLayer.series() || series);  // the bar indexes the DISPLAYED series — Class-B maps through the COLUMN time map (pass-6)
      emitter.emit('crosshairMove', { bar, price, time: s ? s.timeAt(bar) : null });
    },
    onHide: () => { legend.showIdle(); if (compareLegend) compareLegend.showIdle(); emitter.emit('crosshairHide', {}); },   // cross gone → read-outs back to the live edge; linked panels unpin (§8)
    // §8 pass-2 port split: a foreign pin displaced a live LOCAL cross (tap-sticky) — the local
    // read-outs go idle and the sticky tooltip drops, WITHOUT the crosshairHide broadcast (that
    // fan-out would extinguish the source panel's cross through panel-sync). dismiss(), not
    // hide(): the tooltip's sticky anchor must not re-solve on the next render (§8 pass-3 F1 —
    // an interval-sync re-render resurrected the displaced tap at a re-zoomed position).
    onDisplace: () => { legend.showIdle(); if (compareLegend) compareLegend.showIdle(); seriesTooltip.dismiss(); },
    // A1 crosshair-3D: null while FLAT (β=0 ∧ yaw=0 — the widget's exact 2D path runs, pixel-identical
    // by the β=0 identity), else the per-move pick/project pair over the CURRENT orientation. The pick
    // ray-casts the world chart plane z=0 (unprojectPlaneZ0 — the plane is NOT constant-zR under yaw);
    // the endpoints project through the SAME camera the scene draws with; the price band is the
    // REVEAL-extended band the tilted candles are packed at (mode3d.debugRevealBand), so the read-out
    // agrees with the candles under the cursor, not with the flat axis chrome.
    camera3D: camera3DSeam,   // A1 crosshair-3D (see the shared closure above — the widgets read the same seam)
  });

  // ── §8 catalog interactions: the hover tooltip (nearestPoint snap + per-type voice) and the
  //    manual-scale gestures (axis-drag / Y wheel / box-zoom / dblclick reset). The tooltip is
  //    inert for types outside the interaction registry (the candle family keeps legend+pills). ──
  const seriesTooltip = attachSeriesTooltip(el, svg, {
    getType: () => state.type,
    getSeries: () => (displaySeries() as any) || null,   // the DISPLAYED series (A2-transformed, live-extended) — what the pixels draw is what the voice reads
    formatPrice: readoutPrice,
    getScaleMode: () => scaleMode,
    camera3D: camera3DSeam,
    isPanning: surfaceBusy,
  });
  const xyScale = attachXyScale(el, svg, xhLayer, {
    setOverride: (lo, hi) => api.setPriceScaleOverride(lo, hi),
    clearOverride: () => api.setPriceScaleOverride(null, null),
    isBusy: surfaceBusy,   // §8 pass-4 F3: no Y gestures while a preview/morph/pan owns the surface (belt: setPriceScaleOverride refuses too)
    getView: () => state.view,
    setView: (s, e) => api.setVisibleRange(s, e),
    getTotal: () => state.seriesLen,
    minSpan: MIN_VIEW_BARS,
    getScaleMode: () => scaleMode,
    getAxisSide: () => (config.axisSide === 'left' ? 'left' : 'right'),
    isTilted: () => camera3DSeam() !== null,
    isBlocked: (e) => (config.isBlocked ? config.isBlocked(e) : false) || drawings.blocksPan(),
    getPaneH: () => Number(svg.dataset.paneH) || 0,
  });

  // ── optional 3D candle mode (chart-3d/mode3d.js) — reads the SAME stamped geometry (chartCoords)
  //    the SVG render writes, pulls Z from the indicators host (zSeries → the compute engine), and
  //    draws instanced WebGPU boxes on a canvas above the (headless) SVG. Constructed always, INERT
  //    until set3DMode(true) — so the default 2D chart is untouched. ──
  // Non-destructive 3D chrome: the candles hide via CSS (.chart-3d-on .candles); here we fade the drawings
  // overlay OUT as the plane tilts (and back IN at flat) — a smooth transition is set on .chart-overlay in 3D.
  const DRAW_FADE_DEG = 14;
  function setTiltChrome(active: boolean, mag: number) {                 // `mag` = the combined tilt magnitude (max of |pitch|,|yaw|)
    overlay.style.opacity = active ? String(Math.max(0, 1 - Math.abs(mag) / DRAW_FADE_DEG)) : '';
  }
  // Sync the drawings-fade chrome to the current orientation + broadcast it so any mounted rotation control
  // (wheel/ball/roulette) re-syncs from one event. Called by both set3DRotation and set3DYaw.
  function emit3dOrient() {
    const deg = mode3d ? mode3d.getRotation() : 0, yaw = mode3d ? mode3d.getYaw() : 0;
    if (mode3d && mode3d.isActive()) setTiltChrome(true, Math.max(Math.abs(deg), Math.abs(yaw)));
    emitter.emit('3dRotationChange', { deg, yaw });
  }
  // 3D became visible (the FIRST frame painted) → hide the 2D candle group + scope the overlay-hide. Deferred to
  // here (not the synchronous set3DMode) because WebGPU acquires the device ASYNCHRONOUSLY: the 2D candles stay
  // visible under the transparent 3D canvas until that first frame lands, so the toggle never flashes blank candles.
  function on3DReady() {
    if (destroyed) return;
    gpuDead = false;   // pass-D f1: the SAME painted-frame proof that clears the B7 boundary un-latches the setType refusal — mode3d deliberately keeps transient failures retry-able (mode3d.ts "do NOT latch gpuFailed"), so recovery must re-open non-candle types
    el.classList.add('chart-3d-on');
    // B7 — the boundary's symmetric EXIT: a painted frame PROVES the series renders, so a chart that
    // recovered (a game's per-question re-activation, a chart.html tilt after a cleared local transient)
    // must not sit under a stale « rechargez la page » panel. No-op on the ordinary boot (nothing set).
    el.classList.remove('chart-gpu-unsupported');
    const staleBoundary = el.querySelector(':scope > .chart-gpu-boundary');
    if (staleBoundary) staleBoundary.remove();
    // ⑥ — the painted frame is the proof the lane works: from here the PAINTER decides the voice
    // (gpuVoiceHasPainter). This fires again on every re-activation (readyNotified resets per
    // setActive), which is exactly what carries the voice back after a games-style
    // deactivate → replay → reactivate. Schedule ONLY when the voice actually differs from what the
    // last frame emitted: the render upgrades itself to full, and a gpuDisplay:'active' chart at boot already
    // emitted 'gpu', so the common path costs nothing.
    gpuTextPainted = true;
    if (textVoice().textBackend !== domVoice()) scheduleRender();
    emitter.emit('3dReady', {});   // lets the UI / e2e await the first painted 3D frame
  }
  // WebGPU unavailable — the ONE funnel for every unavailable state (B7): the sync no-navigator.gpu gate,
  // an async adapter/device/surface/renderer failure, a worker hard-init failure, a worker death. On a
  // GPU-MANDATORY instance (gpuDisplay:'active' — the default, every product surface post-B6) this is the TERMINAL
  // GPU-unsupported boundary (§11-1: the SVG series never quietly stands in); on a lean instance
  // (gpuDisplay:'deferred' — a controller exists but nothing activated it: tilt-to-activate fixtures, the oracle
  // door) it keeps the legacy 2D revert.
  function on3DUnavailable() {
    if (destroyed) return;
    gpuDead = true;   // pass-C minor 1: the GPU can never display again on this instance — setType refuses non-candle from here on
    // S-E (the default-flip belt): a dead GPU is a LOST TEXT VOICE too — with the lib default 'gpu'
    // the axis text would stay muted with no lane to paint it. Same idempotent latch as the fonts
    // cap / dead sink.
    // ⑥ NAMED ASYMMETRY (review p1 MED-1 — the inertness is now BUILT, not assumed): `gpuDead`
    // un-latches at the next painted frame (mode3d keeps transient failures retry-able) while
    // `textFallback` is a ONE-WAY session latch by S-C design, so after a device-loss RECOVERY the
    // candles return on the GPU while the axis text keeps the SVG voice. p1 measured that the
    // "the stash was cleared at the loss" justification was FALSE — no loss path cleared it — so a
    // retry painted the PRE-FAILURE labels under the fresh SVG ones. mode3d.notifyUnavailable() now
    // clears `chromeTextIn` (see its note), which makes the single-voice invariant true by
    // construction. Full symmetry would still need a REASON-TAGGED latch (fonts cap and dead sink
    // must stay terminal; only this producer is recoverable) — a change to a sealed mechanism, not
    // this lot's business.
    onTextVoiceLost();
    // pass-G suspicion heal, re-justified under PHASE C: an OPT-OUT instance (the only population
    // left here — every other chart takes the boundary panel below) coerces its displayed type back
    // to candle. NOT because "the SVG series stands in" — since P5.4 it does not, the `.candles`
    // group is empty on every surface but the fenced editor mini — but because a `state.type` the
    // display can never honour is a LIE the api would keep answering (getType, the URL write-through,
    // setType's own refusals all read it). Emits typeChange; 'candle' passes the gpuDead gate.
    if (!activateAtBoot && state.type !== 'candle') api.setType('candle');
    el.classList.remove('chart-3d-on');
    if (mode3d) { mode3d.setRotation(0); mode3d.setYaw(0); }   // reset the seeded tilt so the rotation control + the (now 2D) chart agree — the OPTIMISTIC set3DMode couldn't UNDO synchronously on an async failure
    setTiltChrome(false, 0);
    if (activateAtBoot) {
      // The boundary state class hides the SVG candles (chart.css / the editor's page copy) and the panel
      // says why the plot is empty. SELF-idempotent: notifyUnavailable can deliver more than once and
      // nothing upstream guards re-entry — the class add is idempotent, the panel appends once.
      el.classList.add('chart-gpu-unsupported');
      if (!el.querySelector(':scope > .chart-gpu-boundary')) {
        const panel = document.createElement('div');
        panel.className = 'chart-gpu-boundary';
        panel.innerHTML = '<div class="cgb-title">Graphique indisponible</div>'
          + '<div class="cgb-body">Ce navigateur ne prend pas en charge l’accélération graphique moderne (WebGPU), '
          + 'requise pour l’affichage des graphiques. Essayez un navigateur récent (Chrome, Edge, Safari), '
          + 'ou rechargez la page pour réessayer.</div>';
        el.appendChild(panel);
      }
    }
    scheduleRender();
    emitter.emit('3dRotationChange', { deg: 0, yaw: 0 });      // re-sync any mounted rotation control (wheel/ball/roulette) back to flat
    emitter.emit('3dModeChange', { on: false });
  }
  // MTF: a LOCKED instance is served by the MTF host's ECOLS merge, NOT the main engine, so zSeries (engine.window)
  // can't supply its Z depth — offering it as a 3D Z-source would silently flatten the chart to z=0. Exclude active
  // locks from the 3D Z-source picker + overlay enumeration (display-TF-aware via the SHARED effectiveLockTf, so a
  // DEMOTED lock — lockTf === the chart TF — stays available since it IS engine-served). A locked overlay then renders
  // honestly in 2D instead of failing to a flat line in 3D. (7-pass review: "3D mode cannot serve a LOCKED instance".)
  const lockedFor3D = (inst: any) => { const AS = dataProvider; return !!(AS.stepSec && inst && effectiveLockTf(inst.cfg, defOf(inst.type), displayTf(), AS.stepSec)); };
  mode3d = enable3D ? createMode3D({
    el,
    ...(config.renderSink !== undefined ? { renderSink: config.renderSink } : {}),   // P6 S5 §3.3 — the injected cell sink preempts registerChart (ensureGPU)
    // chartCoords (readChartGeometry) does NOT carry lodK on the runtime path (training stamps a reduced field
    // set); the real decimation factor lives on svg._lodK (chart/render.js). Merge it in so the 3D pack
    // reproduces the SAME LOD buckets the 2D view draws (LOD parity) — without it the 3D ignores decimation.
    getCoords: () => { const c = adapter.main.chartCoords(svg.id); if (c) c.lodK = ((svg as any)._lodK) || 1; return c; },
    // null DURING a 2D asset-switch transition: entering 3D mid-switch would otherwise pack the TARGET series at the
    // SOURCE seed's geometry (a wrong-pack flash). renderFull bails to clearCanvas on null; the settle render owns
    // the first honest frame. (Same guard the legend/crosshair getSeries uses above.)
    getSeries: () => ((series && !isTransitionInFlight(svg)) ? displaySeries() : null),
    getRawSeries: () => ((series && !isTransitionInFlight(svg)) ? rawDisplaySeries() : null),   // D3/pass-H — DIRECTION reads (VP up/down split) see the INSTRUMENT OHLC, never the derived o=h=l=c store
    zSeries: (keys: string[], a: number, b: number) => indicators.zSeries(keys, a, b),
    // flux `color bars:` per-bar u32 override → the GPU candle pack (the SAME producer the SVG path reads at render.ts).
    // Returns null when no barcolor instance is active ⇒ the pack leaves every barColor lane 0 ⇒ mode3d byte-identical.
    barColorsOf: (ser: any) => (indicators && indicators.barColors ? indicators.barColors(ser) : null),
    getInstances: () => internal.listInstances().filter((inst: any) => !lockedFor3D(inst)),
    registryOf: (type: string) => { const I = getIndicators(); return I ? I.INDICATOR_REGISTRY[type] : null; },
    instSeriesKey: (k: string, n: string) => { const I = getIndicators(); return I ? I.instSeriesKey(k, n) : `${k}·${n}`; },
    labelOf: (inst: any) => instanceLabel(inst, defOf(inst.type)),
    getRegistryIds: () => { const I = getIndicators(); return I ? (I.INDICATOR_IDS || Object.keys(I.INDICATOR_REGISTRY || {})) : []; },   // the whole catalog for the depth picker
    setDepthZSource: (type: string, key: string, cfg: any) => indicators.setDepthZSource(type, key, cfg),   // register/clear the hidden engine spec for a non-displayed Z source
    getScaleMode: () => scaleMode,
    // L3b — the COMPARE seam (fills L3a's getCompares opt). Active only in percent mode WITH ≥1 compare; else
    // null ⇒ mode3d skips the whole lane (L2 byte-identical). `alignedOf` = the L1 identity-cached as-of join
    // against the RAW main (a reload → cache miss → auto-recompute). aMain + each anchorVal come from the shared
    // anchor bar (rolling first-visible ≡ the L2 axis anchor, so the SVG %-axis + the GPU widen agree).
    getCompares: () => resolveLane(),
    getSeriesType: () => state.type,   // DP-3: threads into buildFrameInstances' o.seriesType + the live-tail pickRepresentation (P4.1)
    getTypeParams: () => state.typeParams,   // V2-1: the line-style resolver reads the CURRENT params (dashOf — solid absent ⇒ byte-identical)
    getTypeStamp: () => `${state.type}|${paramsKey(state.typeParams)}`,   // the pack-cache coherence stamp (pass-C s1): id + params fingerprint — a params-only setType invalidates every `last` consumer structurally, not just via the invalidate belt
    getPaneInfo: () => ((indicators && indicators.paneRenders) ? indicators.paneRenders() : []),   // étape 5 S3b-2: per visible lower-pane {key,top,h,vMin,vMax,paneScale} (the SAME band/rect the 2D yOf used) → mode3d builds each sub-pane's data-space Viewport + draws its line in WebGPU at β=0
    getAxisChrome: () => ({ side: (config.axisSide || 'right') as 'left' | 'right' | 'none', priceCtx }),   // DESIGN-axes §3: the 3D price-axis tracker's gutter side + price voice (priceCtx is live — reads the current asset's ctx across rebuilds)
    makePriceToY: (min: number, max: number, padT: number, chartH: number, mode: ScaleMode) => PriceScale.makePriceToY(min, max, padT, chartH, mode),
    areaGradient: !!config.areaGradient,   // P5.2: type:'area' with a per-trend vertical-gradient fill (mini-HTF parity)
    onReady: on3DReady,              // first painted 3D frame → hide the 2D candles (seamless: β=0 is pixel-identical)
    onUnavailable: on3DUnavailable,  // WebGPU hard-unavailable after an optimistic toggle → revert to 2D
    onTextVoiceLost,   // S-C LOW-2 + S-D.1: fonts terminally down OR a dead cell sink → the SVG axis voice returns for the session
  }) : null;   // lean instance (gpuDisplay:'none'): no WebGPU 3D controller; every mode3d ref is null-guarded
  // an asset/tf switch or an instance add/remove/cfg edit changes the Z basis → drop the anchored cache.
  emitter.on('dataChanged', () => { if (mode3d) mode3d.invalidate(); });
  emitter.on('dataChanged', () => reloadCompares());   // L3b: a main TF switch reloads the compares at the new tf (self-gated on loadedTf ⇒ appendBars/asset-keep are no-ops)
  emitter.on('instancesChanged', () => { if (mode3d) mode3d.invalidate(); });
  // A2b (closes the A1 seal note): a CONTROL/TWIST rotation moves the plane under a stationary cross —
  // re-pick it (the sticky touch cross included; a hover re-picks on its own next move anyway). Canvas
  // tilt-DRAGS stay suppressed through the same sync (isPanning reads .chart-rotating → hide).
  emitter.on('3dRotationChange', () => { crosshair.sync(); seriesTooltip.sync(); });

  // C (drop-SVG flip) — DEFAULT-ACTIVATE WebGPU FLAT at β=0 on load: the chart renders via WebGPU even flat (no more
  // "tilt to activate"; β=0 is pixel-identical to the 2D candles → seamless). Opt-in (gpuDisplay:'active', the default — chart-boot + the
  // game hosts). `activate` is IDEMPOTENT (the isActive() guard makes a re-fire a no-op) and fires on two triggers:
  //   • chart.html (no intro reveal): after the FIRST render — deferred a microtask so a host's OWN 'rendered' handler
  //     (which may START an intro) runs first and wins the race (createChart's handler is registered earlier). ONE-SHOT
  //     via `firstArmed` — chart.html activates exactly once (no 'introDone' ever follows it).
  //   • a game (an intro reveal owns the candle layer first): the microtask sees isIntroPlaying() → skips; activation
  //     fires on EVERY 'introDone' instead. The games REPLAY playIntro per question (C-slice-2: deactivate→reveal→
  //     reactivate), so each hand-off must (re)activate flat WebGPU — NOT one-shot; isActive() keeps it a no-op when
  //     already flat. The candles are flat WebGPU UNIFORMLY (no arcade special-case): an arcade — a temporary debug
  //     mini-game — is a SEPARATE layer (z-index:6 sprites) ABOVE the z-index:4 WebGPU canvas, so it just floats over
  //     the flat WebGPU candles; nothing to suppress beneath it.
  // A WebGPU-unavailable device never paints (on3DReady never fires) → the funnel fires on3DUnavailable, which on a
  // A gpuDisplay:'active' instance raises the TERMINAL GPU-unsupported boundary (B7, §11-1: the state class HIDES the 2D candles —
  // the SVG series never quietly stands in); that path stays DORMANT as the headless oracle (goldens/SSR) only.
  if (activateAtBoot) {
    const activate = () => {
      if (destroyed || !mode3d || mode3d.isActive()) return;
      if (api.isIntroPlaying && api.isIntroPlaying()) return;   // an intro reveal owns the layer → wait for its 'introDone'
      api.set3DMode(true, { animate: false });   // flat (β=0), no eased entry — seamless with the 2D candles it replaces
    };
    let firstArmed = true;
    const offRendered = emitter.on('rendered', () => { if (firstArmed) { firstArmed = false; offRendered(); queueMicrotask(activate); } });   // first render → activate once (microtask lets a host's playIntro start first)
    emitter.on('introDone', activate);   // EVERY intro hand-off → (re)activate flat WebGPU (the games' per-question reveal → flat)
  }

  // ── GPU intro reveal (chart entrance) — a per-instance entrance animation via the intro-reveal-registry seam ──
  // Reuses the SAME accessor block as mode3d above (per-instance series/coords/scale/price), so the reveal draws
  // THIS instance's series: two instances (e.g. the two compare panes) each reveal their OWN data with zero global
  // coupling — the whole reason the old training compare path can't GPU-intro. The 2D candles hide via
  // .chart-intro-on (CSS, mirrors .chart-3d-on) while the transparent WebGPU canvas owns them, then hand off
  // pixel-identical at t=1. Lazy (built on first playIntro), null on non-WebGPU / factory-unregistered → playIntro
  // then no-ops to an instant chart (fires the caller's onDone, returns false). The factory is null off training
  // (where intro-reveal-boot never loads → nobody registers), which is fine: playIntro is training-only.
  let introReveal: any = null;   // getIntroRevealFactory()(...) → any
  let introFoldBag: any = null;  // THIS play's harvested fold bag (set by getOverlayGeom, reset per playIntro) — drives the injected fold-hide <style> WITHOUT touching the `svg._introOverlayGeom` debug stash (a non-overlay play must leave that stash untouched)
  function ensureIntroReveal() {
    if (introReveal) return introReveal;
    const mk = getIntroRevealFactory();
    if (!mk || typeof navigator === 'undefined' || !navigator.gpu) return null;
    introReveal = mk({
      el,
      getCoords: () => { const c = adapter.main.chartCoords(svg.id); if (c) c.lodK = (svg as any)._lodK || 1; return c; },
      getSeries: () => ((series && !isTransitionInFlight(svg)) ? displaySeries() : null),
      makePriceToY: (min: number, max: number, padT: number, chartH: number, mode: ScaleMode) => PriceScale.makePriceToY(min, max, padT, chartH, mode),
      getScaleMode: () => scaleMode,
      getSeriesType: () => state.type,   // P4.5 — the per-kind main-reveal dispatch (candle transform vs ribbon draw-on), mirroring the mode3d accessor
      barColorsOf: (ser: any) => (indicators && indicators.barColors ? indicators.barColors(ser) : null),   // flux `color bars:` → the reveal candles carry it (no barcolor pop at the intro→steady handoff)
      playSfx: (name: string) => { const s = getSfx(); try { if (s && s.play) s.play(name); } catch (_e) {} },
      // P4.4 — the per-instance overlay-geom PROVIDER: re-derives the fold contract (pixel-space raw polylines +
      // pane-histogram bars) from THIS instance's indicator instances, through the SAME accessor block mode3d
      // consumes above (getInstances minus MTF-locked, registry defs, engine pulls, the committed paneRenders
      // band/rect). PREFERRED over `svg._arcadeData`: the arcade bag is logical-space, lacks the pts fields, and
      // render.ts nulls it per render — it stays only as the fallback when the provider has nothing (a bare
      // arcade instance), preserving that path byte-for-byte. The result is stashed on `svg._introOverlayGeom`
      // (the `svg._*` render-stash idiom, like `_arcadeData`/`_lodK`) so e2e/debug can read the WIRED output
      // without racing the ~1s reveal's pixels.
      getOverlayGeom: () => {
        const g = buildOverlayGeom({
          getCoords: () => { const c = adapter.main.chartCoords(svg.id); if (c) c.lodK = (svg as any)._lodK || 1; return c; },
          getSeries: () => ((series && !isTransitionInFlight(svg)) ? displaySeries() : null),
          getRawSeries: () => ((series && !isTransitionInFlight(svg)) ? rawDisplaySeries() : null),   // D3/pass-H — the fold volume's up/down DIRECTION reads the INSTRUMENT OHLC (line/area: the displayed store is the o=h=l=c alias)
          getInstances: () => internal.listInstances().filter((inst: any) => !lockedFor3D(inst)),
          registryOf: (type: string) => { const I = getIndicators(); return I ? I.INDICATOR_REGISTRY[type] : null; },
          instSeriesKey: (k: string, n: string) => { const I = getIndicators(); return I ? I.instSeriesKey(k, n) : `${k}·${n}`; },
          zSeries: (keys: string[], a: number, b: number) => indicators.zSeries(keys, a, b),
          getPaneInfo: () => ((indicators && indicators.paneRenders) ? indicators.paneRenders() : []),
          makePriceToY: (min: number, max: number, padT: number, chartH: number, mode: ScaleMode) => PriceScale.makePriceToY(min, max, padT, chartH, mode),
          getScaleMode: () => scaleMode,
        }) || ((svg as any)._arcadeData || null);
        (svg as any)._introOverlayGeom = g;   // the debug/e2e stash — written ONLY on a real harvest (a non-overlay play never calls this)
        introFoldBag = g;                      // the stamp source for THIS play (closure var, reset in playIntro)
        return g;
      },
    });
    return introReveal;
  }
  // Play the GPU entrance reveal for `style`, then hand off to the flat 2D chart (candles reappear = the GPU's
  // pixel-identical final frame). The 2D candles hide during the reveal; emits 'introStart' (candles hidden, canvas
  // up) and 'introDone' (handoff), like mode3d's '3dReady'. Returns false — and fires onDone synchronously — when a
  // reveal can't START (no WebGPU/IntroReveal, one already playing, 3D active, or the chart isn't rendered yet) so
  // the caller shows the chart at once. A LATE async device-acquire failure still hands off via onDone even though
  // playIntro returned true (the only case where true doesn't yield a visible reveal).
  // P4.6 hide-set (seal regression finding): while the GPU folds the companion lanes we hide ONLY the SVG twins the
  // provider ACTUALLY folded (`bag.hideKeys` + `.vol` when volume folded) — NEVER a blanket `[data-inst-key]`, which
  // would hide non-folded els (bands / markers / VP / step / a pane LABEL / an MTF-locked instance) that have no GPU
  // copy, vanishing them for the reveal. The hide is an INJECTED `<style>` modelled on mode3d's overlay-hide
  // (mode3d.ts hideSelector/applyOverlayHide), additionally SCOPED to this instance's svg id:
  // `.chart-intro-on #<svg.id> :is([data-inst-key="k"].cls, …, .vol){visibility:hidden}`. The `#<svg.id>` prefix
  // (unique per instance — config.svgId || 'wosc-N', index.ts:190) means a concurrent divergent-fold intro on a
  // SIBLING instance that shares the `.chart-intro-on` host can never cross-hide this one's twins — a hardening
  // beyond mode3d's ancestor-only `.chart-3d-on` gate (the cross-instance `.vol`/key concern the seal tracked as
  // unreachable-but-SOTA). A live CSS rule (not a one-shot class stamp) so a mid-reveal re-render (a resize / live
  // tick that rebuilds the indicator els) keeps them hidden by RE-MATCHING — no stranded double-vision (mechanical
  // seal leg-1 suspicion). Emptied at handoff; the <style> element rides `el` and dies with the instance on destroy.
  let introFoldStyle: HTMLStyleElement | null = null;
  function applyIntroFoldHide() {
    const g = introFoldBag;   // THIS play's harvest only (reset to null in playIntro → a non-overlay play hides nothing)
    const parts: string[] = [];
    if (g) {
      if (g.volume && g.volume.length) parts.push('.vol');   // vol has no data-inst-key (class-only)
      const fk = g.hideKeys;
      if (fk && fk.length) for (const h of fk) parts.push('[data-inst-key="' + String(h.key).replace(/["\\]/g, '\\$&') + '"].' + h.cls);
    }
    const sel = parts.length ? '.chart-intro-on #' + CSS.escape(svg.id) + ' :is(' + parts.join(',') + '){visibility:hidden}' : '';
    if (!introFoldStyle) { introFoldStyle = document.createElement('style'); el.appendChild(introFoldStyle); }
    introFoldStyle.textContent = sel;
  }
  function clearIntroFold() { if (introFoldStyle) introFoldStyle.textContent = ''; }
  api.playIntro = (style: string, onDone?: () => void, opts?: { overlays?: boolean }) => {
    const bail = () => { if (onDone) onDone(); return false; };
    if (destroyed) return bail();
    if (introReveal && introReveal.isPlaying()) return bail();             // no overlapping reveal (would flash + strand the first)
    if (mode3d && mode3d.isActive && mode3d.isActive()) return bail();     // 3D already owns the candle layer (one GPU layer at a time)
    if (reveal) return bail();                                             // a forward reveal (beginReveal) owns the candles → no overlapping entrance
    if (!series || isTransitionInFlight(svg) || !adapter.main.chartCoords(svg.id)) return bail();   // not rendered yet → nothing to reveal
    const drv = ensureIntroReveal();
    if (!drv) return bail();
    introFoldBag = null;   // reset THIS play's stamp source — a NON-overlay intro (getOverlayGeom not called) stamps nothing stale (the `svg._introOverlayGeom` stash is untouched here → a non-harvest play never writes it)
    let started = false;
    try {
      drv.play(
        style,
        () => { if (started) { el.classList.remove('chart-intro-on'); clearIntroFold(); } emitter.emit('introDone', { style }); if (onDone) onDone(); },   // onDone: handoff / device-fail / cancel
        () => { started = true; el.classList.add('chart-intro-on'); applyIntroFoldHide(); emitter.emit('introStart', { style }); },                         // onStart: GPU canvas up → hide the 2D candles + the folded companion twins (live instance-scoped <style>)
        opts,   // P4.5(a) — {overlays} overrides the preset's companion-fold gate (opt-in for non-fold styles, opt-out for page/accordion)
      );
    } catch (e) {                                                          // a synchronous build/pack throw → unstick the candles + report, never strand the caller
      if (started) { el.classList.remove('chart-intro-on'); clearIntroFold(); }
      emitter.emit('error', { where: 'playIntro', error: e });
      return bail();
    }
    return true;
  };
  api.cancelIntro = () => { if (introReveal && introReveal.isPlaying()) introReveal.cancel(); };
  api.isIntroPlaying = () => !!(introReveal && introReveal.isPlaying());

  // ── a11y (B3-F, opt-in via config.a11y; chart-boot enables it). Makes the chart a focusable, labelled,
  // keyboard-operable region — arrows pan, +/− (or ↑/↓) zoom, PageUp/Down jump a screen, Home/End jump to the
  // data edges. Attributes + the keydown handler land on the HOST `el` (NOT the golden-captured svg), so the
  // render goldens are untouched; the editor/other embedders don't opt in so they're unaffected. The aria-label
  // is a live French summary refreshed on every committed frame. Removed in destroy() (el outlives the instance).
  if (config.a11y) {
    el.tabIndex = 0;
    // role="figure" (NOT "img"): #chart-root also holds focusable chrome (the 3D jog-wheel slider, the
    // indicator-legend buttons) — "img" would make that subtree presentational. "figure" labels the plot as a
    // graphic unit while keeping those controls in the a11y tree + the browser's browse mode intact.
    el.setAttribute('role', 'figure');
    el.setAttribute('aria-roledescription', 'graphique de prix');
    el.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight ArrowUp ArrowDown Equal Minus PageUp PageDown Home End');
    // a visually-hidden polite live region: a changed aria-label on an already-focused element is NOT re-announced,
    // so keyboard-driven view changes would be silent — write the new summary here on each handled key (same
    // pattern as the tf widgets). Child of el → removed in destroy(); invisible to the svg render goldens.
    const liveRegion = document.createElement('span');   // local non-null ref the keydown closure reads (the `_a11yLive` field is nulled only in destroy, which also removes this listener)
    _a11yLive = liveRegion;
    // A STABLE identity, not decoration: the host sits inside a workspace that mounts aria-live
    // regions of its own (the liquid layout's `.lm-spatial-announce` announces cell moves), so
    // "the live region under the chart root" is ambiguous in DOCUMENT ORDER — anything addressing
    // this one by [aria-live] alone silently reads whichever the layout happened to mount first.
    liveRegion.className = 'chart-a11y-live';
    liveRegion.setAttribute('aria-live', 'polite');
    liveRegion.style.cssText = 'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;';
    el.appendChild(liveRegion);
    // DP-5 P5 — the heatmap's lattice rides series.aux; when present the aria voice reads
    // columns × levels + the intensity domain instead of the (level-band) l/h store.
    const ariaGridOf = (s: any) => (s && s.aux && s.aux.heatLevels && (s.heatStream || s.aux.heatValues)
      ? { rows: (s.aux.heatLevels as Float64Array).length, values: (s.heatStream ? s.heatStream.values : s.aux.heatValues) as Float64Array, headCol: s.heatStream ? s.heatStream.headCol : 0 } : undefined);   // D16: the stream mirror voices the LIVE ring in LOGICAL order (p1 MED — headCol un-rotates)
    // ③-v2 — the author's annotations, appended to WHICHEVER voice speaks. One wiring point on
    // purpose: the live region already writes a11ySummary() on every handled key, so a positional
    // phrase computed here is announced on every view change for free. See annotationVoice for why
    // it is positional and capped rather than enumerated in the name.
    const annotations = () => annotationVoice(dataLabels ? dataLabels.rows : null, state.view.start, state.view.end);
    const a11ySummary = () => {
      // DP-5 §8: a CATALOG type (scatter/bubble/area-range/spline) announces its DATA voice
      // (type name, point count, value range, freshest value — chart-aria.ts, T0 golden-tested);
      // the trading types keep the candles voice below byte-unchanged.
      if (state.type in ARIA_TYPE_NAMES) {
        const s = displaySeries();
        if (s) return buildSeriesAria({ type: state.type, length: s.length, bars: s.bars, timeAt: s.timeAt, st: s.st, priceCtx, grid: ariaGridOf(s), categories: (s as { categories?: readonly string[] }).categories, aux: (s as { aux?: Record<string, Float64Array> | null }).aux }).label + annotations();
      }
      const s = isBType(state.type) ? committedDisplaySeries() : (liveLayer.series() || series);   // pass-8: the view is DISPLAY-unit — announce the visible columns' epochs, not early raw bars
      const v = state.view;
      const span = v.end - v.start + 1;
      const range = s ? `, du ${fmtBarTime(s.timeAt(v.start), s.st)} au ${fmtBarTime(s.timeAt(v.end), s.st)}` : '';
      return `${String(state.asset).toUpperCase()} en ${state.tf}, ${span} bougies${range}${annotations()}`;
    };
    const refreshA11yLabel = () => el.setAttribute('aria-label', state.type in ARIA_TYPE_NAMES
      ? `Graphique ${a11ySummary()}. Flèches pour défiler, plus et moins pour zoomer.`            // the catalog voice carries its own grammar
      : `Graphique ${a11ySummary()} affichées. Flèches pour défiler, plus et moins pour zoomer.`); // the candles voice, byte-unchanged
    refreshA11yLabel();
    emitter.on('rendered', refreshA11yLabel);
    // DP-5 §8 — the parallel ARIA tree: a GPU catalog series is pixels, invisible to a screen
    // reader; mirror its DATA as a visually-hidden native <table> (real table semantics — browse
    // mode finds it; NOT aria-hidden, being read is its whole job). Rebuilt on dataChanged + on a
    // type switch (memo key), NOT per frame: rows mirror the committed data, the live aria-label
    // above stays the fresh voice. Trading types (no entry in ARIA_TYPE_NAMES) remove the mirror.
    // LATTICE types need a grid term in the memo key (P5+P9 pass-4 LOW): their c[last] is the
    // level-band MID — blind to intensities — so an intensity-only re-bind kept serving the
    // previous grid's rows. The keyer (chart-aria.ts, node-tested) folds an O(1) grid-identity
    // generation into the key.
    const ariaMirror = document.createElement('div');
    ariaMirror.style.cssText = 'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;';
    el.appendChild(ariaMirror);
    _a11yMirror = ariaMirror;
    let mirrorKey = '';
    const mirrorKeyOf = makeAriaMirrorKeyer();
    const refreshAriaMirror = () => {
      const catalog = state.type in ARIA_TYPE_NAMES;
      const s = catalog ? displaySeries() : null;
      const key = mirrorKeyOf(state.type, s as Parameters<typeof mirrorKeyOf>[1], catalog);
      if (key === mirrorKey) return;
      mirrorKey = key;
      if (!catalog || !s) { ariaMirror.textContent = ''; return; }
      const a = buildSeriesAria({ type: state.type, length: s.length, bars: s.bars, timeAt: s.timeAt, st: s.st, priceCtx, grid: ariaGridOf(s), categories: (s as { categories?: readonly string[] }).categories, aux: (s as { aux?: Record<string, Float64Array> | null }).aux });
      const tbl = document.createElement('table');
      const cap = document.createElement('caption');
      cap.textContent = a.truncated ? `${a.label} (données échantillonnées)` : a.label;
      tbl.appendChild(cap);
      for (const row of a.rows) {
        const tr = document.createElement('tr');
        const td = document.createElement('td');
        td.textContent = row;
        tr.appendChild(td); tbl.appendChild(tr);
      }
      ariaMirror.replaceChildren(tbl);
    };
    refreshAriaMirror();
    emitter.on('dataChanged', refreshAriaMirror);
    emitter.on('rendered', refreshAriaMirror);   // catches setType switches (memo-keyed → cheap no-op per frame)
    _a11yKeydown = (e: KeyboardEvent) => {
      if (e.target !== el) return;                              // only when the chart region itself holds focus, not a child control
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      const v = state.view;
      const span = Math.max(1, v.end - v.start);
      const step = Math.max(1, Math.round(span * 0.15));
      const center = (v.start + v.end) / 2;
      let handled = true;
      switch (e.key) {
        case 'ArrowLeft':  panZoom.panBy(-step); break;
        case 'ArrowRight': panZoom.panBy(step); break;
        case 'ArrowUp': case '+': case '=': panZoom.zoomAround(center, 0.8); break;
        case 'ArrowDown': case '-': case '_': panZoom.zoomAround(center, 1.25); break;
        case 'PageUp':   panZoom.panBy(-span); break;
        case 'PageDown': panZoom.panBy(span); break;
        case 'Home': panZoom.panBy(-(state.seriesLen || 1e9)); break;   // shiftedView clamps to the earliest bar
        case 'End':  panZoom.panBy(state.seriesLen || 1e9); break;       // …and to the latest (live) bar
        default: handled = false;
      }
      if (handled) { e.preventDefault(); refreshA11yLabel(); liveRegion.textContent = a11ySummary(); }   // panBy/zoomAround dispatch synchronously → the summary reads the NEW view
    };
    el.addEventListener('keydown', _a11yKeydown);
  }

  load();
  return api;
}

// Bar extent of a drawing for the manager's jump (#122) — pure, from the line's anchors.
// hline has no bar to frame (returns null → jump no-ops); every other kind spans bars.
function barExtentOf(line: any): { b0: number; b1: number } | null {
  if (!line) return null;
  if (line.kind === 'hline') return null;
  if (line.kind === 'vline' || line.kind === 'text' || line.kind === 'marker') return Number.isFinite(line.bar) ? { b0: line.bar, b1: line.bar } : null;   // #annotations marker: single bar anchor (text/vline parity)
  if (line.kind === 'pen' || line.kind === 'poly') {   // #formes poly: vertex array (pen wire shape) → frame the bbox bars
    let lo = Infinity, hi = -Infinity;
    for (const p of (line.points || [])) { if (p.bar < lo) lo = p.bar; if (p.bar > hi) hi = p.bar; }
    return Number.isFinite(lo) ? { b0: lo, b1: hi } : null;
  }
  if (line.p1 && line.p2 && Number.isFinite(line.p1.bar) && Number.isFinite(line.p2.bar)) {
    return { b0: Math.min(line.p1.bar, line.p2.bar), b1: Math.max(line.p1.bar, line.p2.bar) };
  }
  return null;
}

// A no-op drawings host for a LEAN createChart (config.drawings:false): the embedder (the editor) renders its
// OWN overlay and never arms the annotation tools, so the whole annotation app + its WebGL fire canvas are
// skipped (never constructed). It satisfies every drawings.* call site in createChart with inert defaults —
// the SAME method set the real createDrawingsHost exposes to index.js (a lean-instance test exercises the
// drawing api to guard against drift). Registers nothing with the UserAnnotations app/FireEffect.
function noopDrawingsHost() {
  return {
    flush() {}, setTool() {}, getTool(): string | null { return null; }, blocksPan() { return false; },
    undo() { return false; }, redo() { return false; }, canUndo() { return false; }, canRedo() { return false; },
    clearAll() {}, updateDrawing() {}, lines(): any[] { return []; }, restampSelfgrade() {},
    setHidden() {}, remove() {}, setSentinel() {}, restore(): any { return null; }, restampSentinels() {}, restampPf() {},
    clearSelection() {}, getSelection(): any { return null; }, dispose() {},
  };
}

// Library entry for non-module consumers (the Tier-2 public surface — see globals.d.ts).
// The window slot's signature now matches the impl (el: HTMLElement, config?: ChartConfig); the handle is `any`
// (it carries extra internal members beyond ChartApi, which is assignable), so no bridge cast is needed.
if (typeof window !== 'undefined') { window.createChart = createChart; window.chartInternalOf = internalOf; }   // the page that can CREATE can RESOLVE (B3-c: same bridge, same doctrine)
