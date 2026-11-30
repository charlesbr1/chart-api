// src/chart-render/chart-frame.ts — the PURE, DOM-free shared render skeleton both renderChart functions
// delegate to (Tier 1.3). Given the chart size + view + per-surface params, it computes the byte-
// sensitive geometry/strings that training.js (axis-RIGHT) and editor.js (axis-LEFT) previously
// assembled INDEPENDENTLY: viewport math, overscan/LOD, the ±3% price band + py/xb closures, the
// full-precision X transform, the axis ticks, the typed dataset/geom field-set, and the clip/viewBox/
// chart-pan wrapper. Its ONLY STRUCTURAL divergence is `axisSide`; every other difference (padT/padB,
// lowerPaneH, overscan policy, band-scan mode, MM hints/overrides, label thinning, price ctx) is a
// plain opt — no branch on surface identity, no feature-flagged dual path.
//
// It is PURE: it NEVER reads/writes the DOM, NEVER calls renderCandles, NEVER bails / returns
// innerHTML='' / throws, and NEVER reads a cache (LAST_GEOMETRY etc.). The callers keep their size
// preamble (W/H are inputs), their per-surface bail policy, the candles/markers/indicators/intro/
// _arcadeData content, and the impure dataset + writeChartGeometry writes (using `frame.geom`
// restricted to `frame.stampFields`).
//
// Deps are imported DIRECTLY (P4 — no longer read off window.*): the geometry / price-scale /
// y-transform pure helpers, plus the SHARED LOD bucket cache (the WeakMap/LRU mip cache keyed on the
// bars array — NOT a fresh aggregate) + the persisted scale-mode default, from ./render-singletons.ts.
// render-singletons.ts is a single esbuild chunk, so every importer (chart-frame, chart/index, training,
// editor) shares ONE cache. The editor's defensive no-engine degrade stays in the editor CALLER. NOTE:
// `frame.lodBuckets` ALIASES the shared LOD cache — callers MUST treat it (and each bucket's fields)
// as READ-ONLY (mutating it corrupts the process-wide cache).

import { barsKind, type BarStore } from './bar-store.ts';
import * as Geometry from './geometry.ts';
import * as PriceScale from './price-scale.ts';
import { unionDisplayBand, priceToPercent, percentToPrice } from './percent-scale.ts';
import { priceTicks as priceAxisTicks } from './price-axis.ts';
import * as YTransform from './y-transform.ts';
import { lodBuckets as lodBucketsCache, lodVisibleBand, getDefaultScaleMode } from './render-singletons.ts';

// The exact per-surface dataset/geom field-sets, IN THE CURRENT WRITE ORDER (order is load-bearing: the
// golden net captures the raw `{...svg.dataset}`, an insertion-ordered map). The UNION would be a bug
// (§5A readChartGeometry is all-or-nothing; a spurious field surfaces a real number where the legacy
// `+dataset.<absent>` returned NaN). training (RIGHT) stamps chartW, NOT renderStart/renderEnd/lodK/cw/
// ch; editor (LEFT — all 3 surfaces: chart, mini, candles-only) stamps the reverse.
const RIGHT_FIELDS = Object.freeze(['padX', 'padR', 'padT', 'chartH', 'chartW', 'slot', 'viewStart', 'viewEnd', 'priceLo', 'priceHi', 'priceMin', 'priceMax']);
const LEFT_FIELDS = Object.freeze(['padX', 'padR', 'padT', 'chartH', 'slot', 'lodK', 'viewStart', 'viewEnd', 'renderStart', 'renderEnd', 'priceMin', 'priceMax', 'priceLo', 'priceHi', 'cw', 'ch']);

// The per-axis price-scale pads. EXPORTED (imported directly by the callers) so the callers' EARLY BAIL —
// which must compute chartW=W-padX-padR BEFORE calling buildChartFrame to short-circuit a degenerate
// pane — reads the SAME constants the core renders with (single source; no 2-copy drift).
export const AXIS_PADS = Object.freeze({
  left: Object.freeze({ padX: 56, padR: 16 }),   // editor: price scale on the LEFT
  right: Object.freeze({ padX: 16, padR: 56 }),  // training: price scale on the RIGHT
  none: Object.freeze({ padX: 12, padR: 12 }),   // CHROMELESS (P5.2 mini-HTF): symmetric inset, no price-axis gutter, no ticks
});

/** Options for {@link buildChartFrame} — the shared render skeleton both renderChart callers delegate to. */
interface ChartFrameOpts {
  /** THE structural switch (price-axis side). training='right', editor='left', 'none'=chromeless (no gutter/ticks). */
  axisSide: 'left' | 'right' | 'none';
  /** chart pixel width (caller resolves live clientWidth vs drag-cached cw). */
  W: number;
  /** chart pixel height (caller resolves live clientHeight vs cached ch). */
  H: number;
  /** first visible bar index. */
  viewStart: number;
  /** last visible bar index. */
  viewEnd: number;
  /** top gutter (training 40, editor 36 / mini 14). */
  padT: number;
  /** bottom gutter (training 16, editor 16 / mini 10). */
  padB: number;
  /** heights of the lower indicator stack, SUBTRACTED IN ORDER from chartH (training [macdH, macdGap];
   *  editor []). Subtracted serially — NOT pre-summed — to match training's computeViewport
   *  `H-padT-padB-macdH-macdGap` byte-for-byte (IEEE-754 a-b-c ≠ a-(b+c) diverges 1 ULP at integer
   *  H∈{236..240} with a fractional macdH, flipping some toFixed(1) y-coords). */
  lowerPaneParts?: number[];
  /** the runtime bar store; the raw band scan reads the SoA low/high columns (bars.l/bars.h). */
  bars: BarStore;
  /** per-bar volume (training VOLUME; editor null). */
  vol?: ArrayLike<number> | null;
  /** bars.length (overscan clamp). */
  totalBars: number;
  /** caller-resolved policy (0 ⇒ no overscan): training introActive?0:adaptive; editor editor-chart?DEFAULT:0. */
  overscanBars?: number;
  /** anti-flou : scinde .chart-pan (translate seul, couche promue) / .chart-zoom (scale, non promu) — chart+éditeur via le render pass partagé ; le training n'opte pas (arcades parsent l'attr combiné). */
  splitZoomGroup?: boolean;
  /** L1: render the WHOLE LOD level when bounded (geometry.js fullLevelRange) so pans at this zoom never rebuild. Gated on overscanBars>0 + lodK≥2 + the bucket AND point budgets; no-pan surfaces (intros, editor mini) stay on overscan 0 and never widen. */
  fullLevelPan?: boolean;
  /** L1: how many series ride a rebuild (candles + line overlays) — feeds the POINT budget (buckets × series ≤ 65 536). training: 1+EMA+MACD; editor: 1. */
  fullLevelSeries?: number;
  /** device pixel ratio — the physical-texture budget gate (anti-blur overscan cap) + split-mode stroke
   *  snapping compute in DEVICE px. INJECTED: this is a pure T0 module, so it must not read the ambient
   *  window.devicePixelRatio (invariant 4) — an impure caller passes `window.devicePixelRatio || 1`. Omitted
   *  ⇒ 1 (the node / non-retina value the former guarded read produced), so hermetic callers stay byte-stable. */
  dpr?: number;
  /** editor scans LOD buckets for the band; training always scans raw. editor=true, training=false. */
  bandUsesBuckets?: boolean;
  /** MM widen (Math.min). training only. */
  priceLoHint?: number | null;
  /** DP-5 categorical bar (review p1 MED-1): in LINEAR, union the ZERO baseline into the
   *  band — a close-fit band [95,105] truncates bars into a 10-35× lie factor (the classic
   *  dataviz law). Log keeps the pure data band (0 is log-illegal; an explicit-log
   *  positive-only bar chart stays the caller's choice). */
  zeroAnchor?: boolean;
  /** MM widen (Math.max). training only. */
  priceHiHint?: number | null;
  /** reveal-lerp REPLACE (after hint). training only. */
  priceLoOverride?: number | null;
  /** reveal-lerp REPLACE. training only. */
  priceHiOverride?: number | null;
  /** formatPrice 2nd arg (training DEFAULT_PRICE_CTX/undefined; editor _priceCtx). */
  priceCtx?: object;
  /** min vertical px between tick labels (training 0 = no thinning; editor 14). */
  labelThinPx?: number;
  /** S-B.3a (textBackend:'gpu') — false ⇒ the price gutter emits grid <line>s ONLY;
   * the <text> voice moves to the GPU lane (frame.text derives from priceModel /
   * ticksModelAt — the same entries). Default true = the shipped SVG voice. */
  emitPriceLabels?: boolean;
  /** clip-id stem. */
  svgId: string;
  /** per-chart Y-scale mode (classic training/editor callers omit it; the global default applies). */
  scaleMode?: 'log' | 'linear' | 'percent';
  /** percent-mode anchor PRICE (the price that reads 0 %; the render path passes the first VISIBLE bar's
   *  close — the rolling "visible-left" default). Read ONLY when scaleMode==='percent'; null → price axis. */
  percentAnchor?: number | null;
  /** L3b COMPARE %-axis widen: each visible compare's display %-range [min,max] over the visible window. The
   *  GPU widens the main candles to the UNION of every series' display range (one shared % axis); the SVG axis
   *  unions these with the main's OWN natural display range and maps the result back to a widened tick band/py
   *  (the stamped price band — read by mode3d — stays natural, so mode3d widens once). Null/empty ⇒ the natural
   *  percent axis (byte-identical to the pre-compare L2 % axis). Read ONLY when scaleMode==='percent'. */
  compareRanges?: Array<{ min: number; max: number }> | null;
}

/**
 * Centre d'un trait HORS pan posé pour une couverture device PLEINE (vague 3 netteté) : un
 * trait de nDev px device est net centré sur la grille si nDev est PAIR, sur la DEMI-grille
 * (k+0,5 px device) s'il est IMPAIR — sinon il s'étale sur nDev+1 px à couverture partielle
 * (mesuré live : grid-lines en loterie 90/10 vs 30/70 ligne à ligne, ligne de prix en
 * 3 rangées 50/100/50 au lieu de 2 pleines). Pure ; consommée via frame.snapLine (gated
 * split) par les émetteurs pixel-space : grid-lines prix (stroke 0.5), time-grid (0.5),
 * ligne de prix live (1), refLines macd-zero (1) — largeurs = le contrat CSS de chart.css.
 * @param v  coordonnée du centre (px CSS)
 * @param strokeCss  largeur de trait CSS
 * @param dpr  devicePixelRatio
 */
export function snapStrokeCenter(v: number, strokeCss: number, dpr: number): number {
  const nDev = Math.max(1, Math.round(strokeCss * dpr));
  return (nDev % 2) ? (Math.floor(v * dpr) + 0.5) / dpr : Math.round(v * dpr) / dpr;
}

/**
 * L3 — construit la grille de prix (grid-lines + labels d'axe) pour une bande donnée. PUR, réutilisé
 * par buildChartFrame (au build) ET par le fast path Y-follow (chart/render.js), qui le ré-émet par
 * frame sur la bande qui DÉRIVE → l'axe SUIT en continu (modèle TradingView). Même bande ⟹ mêmes bytes
 * des deux côtés. niceTicks/formatPrice via the imported price-scale module (lo/hi RAW post hint/override).
 * @param lo @param hi  bornes RAW pour niceTicks
 * @param py  mapping prix→pixel CLAMPÉ de la bande courante
 * @param left  axe à gauche (éditeur) vs droite (chart)
 * @param snapLine  centreur de trait gated split (null = brut)
 */
// TEXT-UNIFY S-B.1 — the price-gutter MODEL + serializer split (one source, two
// backends): positions/strengths computed ONCE; the SVG string derives FROM the model
// (byte-identical — same numbers, same toFixed); the S-B.2 GPU text backend maps the
// kept labels to TextLabel[] (labels only — grid LINES stay SVG at every backend).
export interface PriceTicksModel {
  /** label anchor X (number) + its serialized form + the SVG text-anchor side. */
  labelX: number; labelXStr: string; textAnchor: 'start' | 'end';
  x2Str: string; // the gridline right edge, pre-formatted
  entries: Array<{
    /** snapped gridline Y (number) + serialized; labelY = baseline (yLn + 4). */
    yLn: number; yStr: string;
    labelY: number; labelYStr: string;
    strength: 0 | 1 | 2;
    keptLabel: boolean;
    label: string;
  }>;
}

export function priceTicksModel(lo: number, hi: number, py: (v: number) => number, padX: number, padR: number, W: number, left: boolean, labelThinPx: number, snapLine: ((v: number, strokeCss: number) => number) | null, priceCtx?: object, percentAnchor?: number | null, mode: PriceScale.ScaleMode = 'linear', heightPx?: number): PriceTicksModel {
  const labelX = left ? padX - 6 : W - padR + 6;
  // WHICH × WHERE — the shared price-axis model (price-axis.ts, DESIGN-axes §2): nice ladder /
  // per-decade log (wide spans) / the percent %-space contract, thinned strongest-first on the
  // POSITIONED coordinate (py here = the flat band affine; the 3D tracker passes the camera
  // projection into the same model). `mode` defaults 'linear' = the historical WHICH for callers
  // that predate the seam; `heightPx` opts into the height-adaptive density (absent → fixed 4).
  const ticks = priceAxisTicks({ lo, hi, posY: py, mode, heightPx, labelGapPx: labelThinPx, priceCtx: priceCtx as PriceScale.PriceCtx | undefined, percentAnchor });
  const entries: PriceTicksModel['entries'] = [];
  for (const t of ticks) {
    // §8 ph.4 — gridlines styled by §2 strength: 2 = the emphasized zero baseline (solid,
    // snapped at its OWN stroke width), 1 = major (a hair stronger), 0 = the historical minor.
    const zero = t.strength === 2;
    const yLn = snapLine ? snapLine(t.y, zero ? 1 : 0.5) : t.y;
    const yStr = snapLine ? yLn.toFixed(2) : t.y.toFixed(1);
    const labelY = (snapLine ? yLn : t.y) + 4;
    const labelYStr = snapLine ? labelY.toFixed(2) : labelY.toFixed(1);
    entries.push({ yLn, yStr, labelY, labelYStr, strength: (t.strength ?? 0) as 0 | 1 | 2, keptLabel: !!t.keptLabel, label: t.label });
  }
  return { labelX, labelXStr: labelX.toFixed(1), textAnchor: left ? 'end' : 'start', x2Str: (W - padR).toFixed(1), entries };
}

/** the model's SVG serializer — the ONE string template (S-B.3a: exported so the
 * build path, the Y-follow fast path AND the tests share it). `emitLabels:false` =
 * the textBackend:'gpu' voice — the grid <line>s stay SVG, the <text> nodes are the
 * GPU lane's (the frame.text labels derive from the SAME model). */
export function serializePriceTicks(m: PriceTicksModel, padX: number, emitLabels = true): string {
  let s = '';
  for (const e of m.entries) {
    const cls = e.strength === 2 ? 'grid-line grid-line--zero' : e.strength === 1 ? 'grid-line grid-line--major' : 'grid-line';
    s += `<line class="${cls}" x1="${padX}" y1="${e.yStr}" x2="${m.x2Str}" y2="${e.yStr}"/>`;
    if (emitLabels && e.keptLabel) {
      s += `<text class="price-label" x="${m.labelXStr}" y="${e.labelYStr}" text-anchor="${m.textAnchor}">${e.label}</text>`;
    }
  }
  return s;
}

export function buildPriceTicks(lo: number, hi: number, py: (v: number) => number, padX: number, padR: number, W: number, left: boolean, labelThinPx: number, snapLine: ((v: number, strokeCss: number) => number) | null, priceCtx?: object, percentAnchor?: number | null, mode: PriceScale.ScaleMode = 'linear', heightPx?: number): string {
  return serializePriceTicks(priceTicksModel(lo, hi, py, padX, padR, W, left, labelThinPx, snapLine, priceCtx, percentAnchor, mode, heightPx), padX);
}

/**
 * Build the shared chart frame. Pure; see the module header for the caller boundary.
 * @param opts
 */
export function buildChartFrame(opts: ChartFrameOpts) {
  const CG: any = Geometry, PS: any = PriceScale, YT: any = YTransform;
  const {
    axisSide, W, H, viewStart, viewEnd, padT, padB, lowerPaneParts = [],
    bars, vol = null, totalBars,
    overscanBars = 0, bandUsesBuckets = false,
    priceLoHint = null, priceHiHint = null, priceLoOverride = null, priceHiOverride = null,
    priceCtx, labelThinPx = 0, svgId,
  } = opts;
  const left = axisSide === 'left';

  // 1. VIEWPORT — padX/padR from the shared per-axis pads (AXIS_PADS, also read by the callers' early bail
  //    → single source). Math.max(0,…) is training's clamp (a no-op for editor, which bails on ≤0 first).
  //    The lower-pane parts are subtracted SERIALLY (matching training's `H-padT-padB-macdH-macdGap`, NOT a
  //    pre-summed lowerPaneH — see lowerPaneParts doc), INSIDE Math.max.
  const { padX, padR } = AXIS_PADS[axisSide];
  const chartW = Math.max(0, W - padX - padR);
  let chartHraw = H - padT - padB;
  for (let k = 0; k < lowerPaneParts.length; k++) chartHraw = chartHraw - lowerPaneParts[k];
  const chartH = Math.max(0, chartHraw);
  const nBars = viewEnd - viewStart + 1;
  const slot = nBars > 0 ? chartW / nBars : 0;             // keep the ternary → NaN-free even when the caller will bail
  const bwPixel = Math.max(1.5, slot * 0.7);               // PIXEL-mode bar width; only training's intro-pixel candles read it

  // 2. TRANSFORM — full precision (rounding desyncs the arcade transform stash). transform===null is the
  //    degeneracy SIGNAL; the callers own the bail. On null, emit editor's literal identity fallback.
  const transform = CG.computeTransform(viewStart, nBars, chartW, padX);
  let transformAttr, sx;
  if (transform) { transformAttr = CG.transformAttrString(transform); sx = transform.sx; }
  else { transformAttr = 'translate(0 0) scale(1 1)'; sx = 1; }   // NOT transformAttrString(null) (which is '')
  const bwData = Math.max(1.5 / sx, CG.BAR_WIDTH_DATA * 0.7);     // DATA-space bar width (= 7 when sx=1)
  const pxFromBar = (b: number) => CG.dataXToPixel(b, transform);

  // 3. OVERSCAN + LOD — the `overscanBars &&` short-circuit reproduces both callers' gates (they pass 0
  //    to disable). lodK keys on the VISIBLE nBars; lodBuckets spans the OVERSCAN range, via the cache.
  //    L1 (opts.fullLevelPan): when the WHOLE series at this LOD level fits the bucket budget
  //    (geometry.js fullLevelRange — needs K≥2 AND an overscan-wanting surface), render the entire
  //    level instead of view+overscan: panning at this zoom never leaves the rendered range, so the
  //    edge-aware shouldRerender (callers pass totalBars) never rebuilds until K changes. The level
  //    data is already cached whole (lod-cache); the widened markup is a bounded one-time cost.
  // Anti-flou (pass 1, 2e racine) : à zoom profond + overscan large (OPT-1b ×4) + retina,
  // la plage OVERSCAN elle-même peut dépasser le budget de texture du layer composited →
  // cap l'overscan effectif pour que (nBars + 2·ov)/nBars × chartW × dpr ≤ budget. Un ov
  // réduit sous le seuil du fast path = full render par pan (correct, et jamais flou).
  const dprX = opts.dpr ?? 1;   // injected (pure tier — no ambient window.devicePixelRatio)
  const budgetCss = CG.LAYER_TEXTURE_BUDGET_PX / dprX;
  const ovCap = Math.max(0, Math.floor((budgetCss * nBars / chartW - nBars) / 2));
  const effOverscan = Math.min(overscanBars, ovCap);
  const range = (effOverscan && CG.computeOverscanRange(viewStart, viewEnd, totalBars, effOverscan)) || null;
  // DP-3 T3-D (Break #1, made STRUCTURAL): a 'column' store (Renko/P&F — price-event re-binned, x=ordinal)
  // NEVER decimates — lodK is pinned 1 at the SOURCE, so every downstream consumer is coherent at once: the
  // band scan takes the raw branch, frame.lodK→coords.lodK→the GPU pack recipes emit 1:1 (no representative-
  // bar striding across X/O alternation), and the bucket cache is never consulted. The min/max OHLC mip is
  // information-preserving for TIME bars only — blind-bucketing columns collapses alternation into one
  // false-direction body (DESIGN-price-representations §3). Column COUNTS are bounded at the transform
  // (each B transform clamps columnCount ≪ raw — its own guard), so K=1 is not a perf hazard; a future
  // dense-B decimator would plug at the descriptor's `reduce` hook, gated HERE.
  const lodK = barsKind(bars) === 'ohlc' ? CG.lodStep(nBars, CG.lodTarget(chartW)) : 1;
  // L1 X-EXTENT GATE (the blur bug's second dimension): the full level spans
  // (totalBars/nBars)·chartW px after the pan transform — past the GPU texture cap the
  // composited layer DOWNSCALES and everything on screen blurs. Physical px = CSS × dpr
  // (retina halves the CSS budget — why the bug showed on dsf2 first). 0.9 = safety margin.
  // Over budget → the overscan path (still OPT-2 translated, just periodic rebuilds).
  const fullLevelFitsX = !CG.layerExtentOverBudget(0, totalBars - 1, viewStart, viewEnd, chartW, dprX);
  const fullLevel = (opts.fullLevelPan && range && fullLevelFitsX) ? CG.fullLevelRange(totalBars, lodK, opts.fullLevelSeries ?? 1) : null;
  const renderStart = fullLevel ? fullLevel.renderStart : (range ? range.renderStart : viewStart);
  const renderEnd = fullLevel ? fullLevel.renderEnd : (range ? range.renderEnd : viewEnd);
  // F5 seriesKind fence, now subsumed by the lodK derivation above: `lodK > 1` PROVES an 'ohlc' store
  // (columns pin lodK=1 at the source), so the cache is only ever consulted for time bars. Every
  // present-day store is 'ohlc' (kind absent) ⇒ byte-identical to the pre-T3 gate.
  const lodBuckets = lodK > 1 ? lodBucketsCache(bars, vol as Float64Array | null, lodK, renderStart, renderEnd) : null;

  // 4. PRICE BAND + py + xbPixel — scan (raw bars, or editor's LOD buckets) → hint WIDENS → override
  //    REPLACES (after hint) → logBand. bk.lo/bk.hi = INDEX bounds (overlap filter); bk.l/bk.h = PRICE.
  let lo = Infinity, hi = -Infinity;
  if (bandUsesBuckets && lodBuckets) {
    for (let b = 0; b < lodBuckets.length; b++) { const bk = lodBuckets[b]; if (bk.hi < viewStart || bk.lo > viewEnd) continue; if (bk.l < lo) lo = bk.l; if (bk.h > hi) hi = bk.h; }
  } else {
    // scale-optim S1: at K>1 the band is served from the cached level (interior whole buckets +
    // raw edge partials — byte-identical lo/hi to the raw scan below, O(buckets) not O(bars));
    // the raw per-bar scan remains the K=1 path AND the fallback when the cache can't serve.
    const served = lodK > 1 ? lodVisibleBand(bars, vol as Float64Array | null, lodK, viewStart, viewEnd) : null;
    if (served) { lo = served.lo; hi = served.hi; }
    else {
      const lCol = bars.l, hCol = bars.h;                          // Tier 1.4: SoA low/high columns bound once (the raw per-bar band scan, was bars[i][2]/[1])
      for (let i = viewStart; i <= viewEnd; i++) { if (lCol[i] < lo) lo = lCol[i]; if (hCol[i] > hi) hi = hCol[i]; }
    }
  }
  // DP-5 bar MED-1: the zero-anchored band (BEFORE hints/overrides — they still widen/replace)
  if (opts.zeroAnchor && (((opts && opts.scaleMode) || getDefaultScaleMode()) === 'linear')) {
    if (lo > 0) lo = 0;
    if (hi < 0) hi = 0;
  }
  if (priceLoHint != null) lo = Math.min(lo, priceLoHint);
  if (priceHiHint != null) hi = Math.max(hi, priceHiHint);
  if (priceLoOverride != null) lo = priceLoOverride;
  if (priceHiOverride != null) hi = priceHiOverride;
  const mode = (opts && opts.scaleMode) || getDefaultScaleMode();     // #3: this chart's scale mode (default = global pref)
  // Percent axis: the anchor PRICE the % labels reference (only in percent mode; null otherwise → the price
  // axis path is byte-identical). The candle band/py are UNCHANGED — percent positions are linear-in-price
  // (proven); only the axis tick values/labels become %. See buildPriceTicks.
  const pctAnchor = mode === 'percent' ? (opts.percentAnchor ?? null) : null;
  const { priceMin, priceMax } = PS.logBand(lo, hi, undefined, mode);   // ±3% MARGIN_MAIN; mode = this chart's
  // The prepared hot-path closure (mode-injected; byte-identical to priceToY) — CLAMPED to
  // ±2·chartH outside the pane. WHY (the L1 blur bug, 2026-06-10): a widened render range
  // carries buckets whose prices sit far outside the visible band — unclamped they map to
  // ±tens of thousands of px, the composited .chart-pan layer's texture follows its CONTENT
  // bbox, and past the GPU texture cap (16384 physical px — HALF that in CSS px on retina)
  // Chromium DOWNSCALES the whole layer → every candle/EMA on screen goes blurry (worse on
  // small timeframes = more history per level). The clamp bounds the layer's Y extent to
  // ≤5·chartH by construction; clamp bounds sit far outside the viewport clip, so every
  // VISIBLE pixel is byte-identical — only fully-clipped offscreen geometry flattens.
  const pyRaw = PS.makePriceToY(priceMin, priceMax, padT, chartH, mode);
  const pyLo = padT - 2 * chartH, pyHi = padT + 3 * chartH;
  const py = (price: number) => { const y = pyRaw(price); return y < pyLo ? pyLo : (y > pyHi ? pyHi : y); };
  const xbPixel = (i: number) => padX + (i - viewStart + 0.5) * slot;     // PIXEL space (uses slot, not sx); markers/intro consume it

  // split + dpr hoistés ici (consommés par les ticks §5 ET l'émission bornée §7) : le mode
  // split (anti-flou chart/éditeur) gate TOUT le snapping — le training (non-split) reste
  // byte-identique sur chaque chemin.
  const split = !!opts.splitZoomGroup && !!transform;
  const dprE = opts.dpr ?? 1;   // injected (same value as dprX; pure tier — no ambient window.devicePixelRatio)
  // vague 3 : centreur de traits du chrome pixel-space (null hors split → émission brute).
  const snapLine = split ? (v: number, strokeCss: number) => snapStrokeCenter(v, strokeCss, dprE) : null;

  // L3b — the COMPARE %-axis widen (DESIGN §4). In percent mode WITH compares the GPU widens the main
  // candles to the UNION display %-range (all series share one % axis). The SVG axis must span the SAME
  // union or its labels/grid won't line up with the widened candles: union the MARGINED band's display range
  // [priceToPercent(priceMin), priceToPercent(priceMax)] with each compare's display %-range, then map back to
  // a WIDENED price band + py for the TICKS ONLY (the stamped band §6, read by mode3d/crosshair, stays natural
  // ⇒ mode3d widens once, L3a). ⚠ We union from the ±3%-MARGINED band — the EXACT band mode3d reads off
  // chartCoords and widens the candles to — NOT the raw `lo2/hi2`; a raw union would leave the axis ±MARGIN off
  // the candles when the compares sit within the main's range (seal finding). We derive it via `logBand(lo2,
  // hi2)` from the PASSED band (NOT the captured build-time priceMin/priceMax): the Y-FOLLOW fast path re-stamps
  // chartCoords with band.priceMin/priceMax = logBand(band.lo/hi) (render.ts) and re-calls buildTicks(lo, hi,
  // pyNow) with the drifted raw band — so logBand(lo2,hi2) reproduces the SAME margined band mode3d reads that
  // frame, and the SVG axis FOLLOWS the candles frame-by-frame instead of freezing at the build band. At the
  // full-render call logBand(lo,hi) ≡ the build priceMin/priceMax (the margin fix holds). Absent/empty ranges ⇒
  // the inputs pass through unchanged (byte-identical to the pre-compare L2 percent axis).
  const cmpRanges = pctAnchor != null && (pctAnchor as number) > 0 ? (opts.compareRanges || null) : null;
  // `ranges`/`anchor` are the compare inputs: they DEFAULT to the build-time captured values (the full-render
  // path), but the Y-follow closure passes the FRESH per-frame ones from applyViewTransform — a pan changes the
  // visible window ⇒ the compare display-ranges AND the rolling anchor move, and the GPU (redrawCamera) re-widens
  // to the fresh union every frame, so the SVG axis must too or it desyncs mid-gesture (seal MEDIUM). Gated on
  // the PASSED anchor (>0, percent) so a null-compare / non-percent frame passes through unchanged (byte-identical).
  const widenAxis = (lo2: number, hi2: number, py2: (v: number) => number, ranges: Array<{ min: number; max: number }> | null = cmpRanges, anchor: number | null = pctAnchor): [number, number, (v: number) => number] => {
    if (!ranges || !ranges.length || anchor == null || !(anchor > 0)) return [lo2, hi2, py2];
    // widen p1 LOW-4 — adjudicated NO-CHANGE: a WITHIN-range compare MUST still stamp. The GPU
    // lane packs the candles at the margined-band union whenever a compare is active
    // (compare-lane), so the axis/display stamp must follow or it reads ±MARGIN off the candles
    // — the SEAL finding pinned by chart-frame-percent-axis.test. The ≈natural round-tripped
    // stamp is the price of that alignment. THE UNION ITSELF is the factored
    // percent-scale.unionDisplayBand — the ONE implementation the 3D lane also delegates to
    // (widen-consumers factorization; the divergence pin guards the wrappers' plumbing).
    const mb = PS.logBand(lo2, hi2, undefined, mode);   // the CURRENT margined band (== mode3d's candle band this frame); follows the Y-drift on the fast path
    const w = unionDisplayBand(mb.priceMin, mb.priceMax, anchor, ranges);
    if (!w) return [lo2, hi2, py2];
    const wRaw = PS.makePriceToY(w.priceMin, w.priceMax, padT, chartH, mode);
    return [w.priceMin, w.priceMax, (price: number) => { const y = wRaw(price); return y < pyLo ? pyLo : (y > pyHi ? pyHi : y); }];
  };

  // 5. TICKS — niceTicks fed RAW lo/hi (post-hint/override). Grid <line> ALWAYS emitted; the LABEL is
  //    thinned to ≥labelThinPx apart (training 0 ⇒ every tick — y strictly decreases ⇒ always passes).
  //    x1 is RAW padX ("16"/"56", never "16.0"); label x/anchor are axis-side.
  //    En split : centre snappé parité (stroke 0.5 css — contrat chart.css .grid-line) +
  //    toFixed(2) (la demi-grille dsf2 = quarts de px CSS, irreprésentables en 1 décimale) ;
  //    le label reste accroché à la ligne snappée (y+4).
  // §5 ticks — extrait en helper PUR (buildPriceTicks) réutilisé par le fast path Y-follow, qui le
  // ré-émet par frame sur la bande qui dérive ⟹ l'axe SUIT. Build et fast path : MÊMES bytes/bande.
  const [aLo, aHi, aPy] = widenAxis(lo, hi, py);   // L3b: widen the tick band/py to the compare union (natural when no compares)
  // S-B.3a — the model is computed ONCE; the SVG string derives from it and the caller
  // may consume it for the GPU text lane (frame.text). emitPriceLabels:false = the
  // textBackend:'gpu' voice (grid lines stay, <text> nodes move to the GPU).
  const emitLabels = opts.emitPriceLabels !== false;
  const priceModel = axisSide === 'none' ? null : priceTicksModel(aLo, aHi, aPy, padX, padR, W, left, labelThinPx, snapLine, priceCtx, pctAnchor, mode, chartH);   // chromeless (mini-HTF): no price ticks/labels; mode+chartH = the WHICH seam (per-decade wide-log + height-adaptive density)
  const priceTicks = priceModel === null ? '' : serializePriceTicks(priceModel, padX, emitLabels);
  // L3b — the DISPLAY band: the band the WIDENED display is actually packed at (the ticks above AND the
  // GPU lane, which derives the SAME union from the natural stamp — mode3d buildCompareLane). Non-null
  // EXACTLY when the widen fired: widenAxis returns a FRESH py closure then, and `py` ITSELF on every
  // passthrough (no ranges / no anchor / degenerate union) — so the identity test is the precise gate.
  // The caller stamps it BESIDE the natural band (data-display-price-min/max): the stamped priceMin/
  // priceMax must stay natural (mode3d reads them and widens ONCE — L3a; a widened stamp would
  // double-widen), while cursor-y chrome (crosshair pill, tooltip, xy-scale anchors) inverts through
  // the display pair — the FLAT twin of the §8 camera seam's `cam.priceBand` ("the band the TILTED
  // scene is packed at"): this is the band the FLAT display is packed at.
  const displayBand = aPy === py ? null : { priceMin: aLo, priceMax: aHi };

  // 6. GEOM — all stampable fields as full-precision numbers (priceLo:lo/priceHi:hi/cw:W/ch:H renames).
  //    The caller writes only `stampFields` (its surface's subset, IN ORDER) to dataset + writeChartGeometry.
  const geom = {
    padX, padR, padT, chartH, chartW, slot, lodK, viewStart, viewEnd, renderStart, renderEnd,
    priceLo: lo, priceHi: hi, priceMin, priceMax, cw: W, ch: H,
  };
  const stampFields = left ? LEFT_FIELDS : RIGHT_FIELDS;

  // 7. CLIP + SVGBOX + chart-pan wrapper. clipId is two FORMATS (not a value swap); the clip-rect height
  //    precision is axis-keyed (right toFixed(0), left toFixed(1)). chartPanClose is exactly two tags —
  //    the inner `<g class="candles">…</g>` is caller content slotted between Open/Close.
  const viewBoxAttr = `0 0 ${W} ${H}`;
  const clipId = left ? `${svgId}-clip` : `viewport-clip-pixel-${svgId}`;
  const viewportClipDefs = `<defs><clipPath id="${clipId}"><rect x="${padX.toFixed(1)}" y="0" width="${chartW.toFixed(1)}" height="${left ? H.toFixed(1) : H.toFixed(0)}"/></clipPath></defs>`;
  // splitZoomGroup (anti-flou raster-scale, opt-in chart-v1/éditeur) : Chrome dégrade
  // l'échelle de raster d'une couche will-change dont le transform porte un scale (sx
  // data-space→px, minuscule au dezoom petit UT) et ne re-rasterise jamais à l'idéale →
  // flou permanent (mesuré ×2-3 vs WebKit, qui re-rasterise toujours). Scindé : l'EXTERNE
  // .chart-pan ne porte que la translation (couche promue rasterisée à dpr, nette) ;
  // l'INTERNE .chart-zoom porte le scale et n'est PAS promu → le scale s'applique au moment
  // du raster, à la résolution finale. Le transform LOGIQUE combiné (transform/transformAttr/
  // stash typé writeChartTransform) reste celui d'aujourd'hui — seul le DOM diffère. Le
  // training n'opte PAS (ses arcades sonic/lemmings parsent l'attr .chart-pan combiné).
  // NB : `split` et `dprE` sont déclarés AVANT les ticks (§5) — hoistés vague 3.
  // ÉMISSION BORNÉE (anti-code-barre, fait partie du mode split) : les d-strings du pan en
  // data-space brut montent à ~11M d'unités en 5m full-out (1,1M barres × BWD) — le raster
  // Chrome S'EFFONDRE sur ces magnitudes (silhouette remplacée par ~25 lignes pleine hauteur,
  // repro user ; WebKit insensible). On émet donc TOUT le contenu du pan en coordonnées
  // REBASÉES-ÉCHELLÉES : emitX(d) = (d − renderStart·BWD)·sxBuild → borné par le budget
  // texture (≲16k unités à TOUT zoom). Compensation exacte : externe
  // translate(padX − (viewStart−renderStart)·BWD·sx) [petit], interne scale(sx/sxBuild)
  // [=1 au build ; ≠1 seulement pendant un zoom K-constant du fast path]. Le transform
  // LOGIQUE (stash writeChartTransform) reste {tx, sx} data-space — consommateurs inchangés.
  // ×10 = déci-pixels : le contrat d'émission historique arrondit au DIXIÈME d'unité
  // (toFixed(1) partout + encodeMultiRel en dixièmes entiers) — à l'échelle pixel brute ce
  // serait 0,1 px de quantization par colonne (décalages mesurés 15-25 % de pixels en vue
  // large) ; en déci-pixels c'est 0,01 px (sous-pixel). Bornes : ≤ ~164k unités (budget
  // texture ×10), eps f32 ≈ 0,0156 unité = 0,0016 px — toujours très loin de l'effondrement.
  const EMIT_PX_FACTOR = 10;
  const emitScale = split ? sx * EMIT_PX_FACTOR : 1;
  const emitOriginData = split ? renderStart * CG.BAR_WIDTH_DATA : 0;
  const emitXOf = (b: number) => (CG.dataX(b) - emitOriginData) * emitScale;     // barre (fractionnaire OK) → x émis
  const emitBw = bwData * emitScale;
  const emitSlot = CG.BAR_WIDTH_DATA * emitScale;
  // La scale du groupe .chart-zoom au BUILD — single-source : le fast path doit reproduire
  // EXACTEMENT ces bytes sur un pan pur (ratio sx/sxBuild calculé D'ABORD : x/x === 1 en
  // IEEE-754, PAS sx/(sxBuild·10) qui double-arrondit → « 0.09999999999999999 »).
  const emitZoomScale = split ? 1 / EMIT_PX_FACTOR : 1;
  // txOuter SNAPPÉ au pixel device : le snapping des rects (moteur, snapUnit) n'est efficace
  // que si la grille émise atterrit sur la grille device après composite — un translate
  // fractionnaire déphaserait tout (décalage global ≤ 0,5/dpr px : invisible).
  const panOuterTxRaw = split ? padX - (viewStart - renderStart) * CG.BAR_WIDTH_DATA * sx : 0;
  const panOuterTx = split ? Math.round(panOuterTxRaw * dprE) / dprE : 0;
  const snapUnit = split ? EMIT_PX_FACTOR / dprE : 0;             // unités émises par pixel device
  // Quantum Y (netteté §11) : les y du pan sont émis en PIXELS CSS (sorties py/yOf — le
  // transform du pan ne scale que X) → le quantum device Y est 1/dpr px CSS, PAS snapUnit
  // (qui est en unités émises ×10). Consommé par les écrivains collapse (corps/mèches du
  // moteur + vol/macd-hist) ; 0 hors split (training byte-identique).
  const snapYUnit = split ? 1 / dprE : 0;
  // L3 — repère Y CANONIQUE (origin/syBuild) sur la plage de RENDU [renderStart, renderEnd], PAS sur
  // la bande visible : window-déterministe (ne dépend QUE de rs/re/mode/chartH/data) → la même émission
  // côté prebuild et côté render ⟶ la bande de prix peut SORTIR de la clé L2 (preKey band-free, Commit D).
  // Le sous-groupe .price-space porte translate(0 ty) scale(1 syZoom) : un autoscale pendant le pan ne
  // bouge QUE ce transform (zéro rebuild, comportement TradingView). Émission déci-pixel ×EMIT (idiome
  // emitXOf) ⟶ quantum écran sous-pixel. Marges logBand (0.97/1.03) ⟶ spanRef>0 même sur plage plate.
  // Gaté split (training non-split : emitE = py pixel, byte-identique). emitE(price) = drop-in de py
  // (même signature/NaN), localE borné ±K·chartH (band-free ; étendue écran ≤ ~5·chartH, cf. test).
  let yTy = 0, ySyZoom = 1, yInvSyZoom = 1, yOrigin = 0, ySyBuild = 0, ySpanRef = 0;
  let priceSpaceAttr = 'translate(0 0) scale(1 1)';
  let emitE = py;
  if (split && transform && YT) {
    let rlo = Infinity, rhi = -Infinity;
    // scale-optim S1 (review p2 LOW-2): the .price-space Y-reference band rides the cached level
    // at K>1 exactly like the price band above (O(render buckets), byte-identical lo/hi — this was
    // the LAST O(render range) raw walk in the frame build); K=1 + a cache miss keep the raw pass.
    const servedRef = lodK > 1 ? lodVisibleBand(bars, vol as Float64Array | null, lodK, renderStart, renderEnd) : null;
    if (servedRef) { rlo = servedRef.lo; rhi = servedRef.hi; }
    else {
      const lC2 = bars.l, hC2 = bars.h;
      for (let i = renderStart; i <= renderEnd; i++) { if (lC2[i] < rlo) rlo = lC2[i]; if (hC2[i] > rhi) rhi = hC2[i]; }
    }
    const ref = PS.logBand(rlo, rhi, undefined, mode);        // marges ±3% ⟹ bornes distinctes même si rlo===rhi (anti /0)
    ySpanRef = ref.priceMax - ref.priceMin;
    const tf = ySpanRef > 0 ? YT.makeYTransform(priceMin, priceMax, padT, chartH, (ref.priceMin + ref.priceMax) / 2) : null;
    if (tf) {
      yOrigin = (ref.priceMin + ref.priceMax) / 2;
      ySyBuild = chartH / ySpanRef;
      const emitSyY = ySyBuild * EMIT_PX_FACTOR;              // facteur d'émission Y (déci-pixel)
      yTy = tf.ty;
      ySyZoom = tf.sy / emitSyY;                              // scale Y de .price-space (≠ 1 au build : syBuild vient de [rs,re])
      yInvSyZoom = emitSyY / tf.sy;                           // = 1/ySyZoom — converti px→localE des bougies (moteur)
      priceSpaceAttr = `translate(0 ${yTy}) scale(1 ${ySyZoom})`;
      const fwdLog = mode === 'log';   // percent emits in LINEAR units (candles are linear) — only log takes Math.log
      const K_E = 12 * chartH;                                // clamp localE band-free (K=12) — borne l'étendue de couche
      emitE = (price: number) => { const v = fwdLog ? Math.log(price) : price; const e = (yOrigin - v) * emitSyY; return e < -K_E ? -K_E : (e > K_E ? K_E : e); };
    }
  }
  const chartPanOpen = split
    ? `<g class="chart-pan-clip" clip-path="url(#${clipId})"><g class="chart-pan" transform="translate(${panOuterTx} 0) scale(1 1)"><g class="chart-zoom" transform="scale(${emitZoomScale} 1)">`
    : `<g class="chart-pan-clip" clip-path="url(#${clipId})"><g class="chart-pan" transform="${transformAttr}">`;
  const chartPanClose = split ? `</g></g></g>` : `</g></g>`;

  return {
    // viewport
    padX, padR, padT, padB, chartW, chartH, nBars, slot, bwPixel,
    // overscan / LOD
    renderStart, renderEnd, lodK, lodBuckets, fullLevel: !!fullLevel,
    // price band + closures
    lo, hi, priceMin, priceMax, py, xbPixel, scaleMode: mode,   // #3: this chart's mode — read by render.js (lg)/indicators-host (NOT stamped to the dataset)
    // transform
    transform, transformAttr, sx, bwData, pxFromBar,
    // émission bornée (identité hors split) — la SEULE source des x/largeurs émis dans le pan ;
    // emitSx = px par unité ÉMISE (le « sx » que le moteur doit recevoir : ses conversions
    // px↔unités — largeurs de mèches, clamps min, gating des ombres — sont en unités d'émission)
    emitXOf, emitScale, emitBw, emitSlot, emitSx: sx / emitScale, snapUnit, snapYUnit, emitZoomScale,
    // vague 3 : centreur de traits du chrome pixel-space (null hors split) — consommé par
    // le time-axis/ligne de prix (chart/render.js) et les refLines (indicators-host)
    snapLine,
    // L3 — suivi d'autoscale Y : priceSpaceAttr = transform du sous-groupe .price-space (build) ;
    // emitE = émetteur localE des overlays prix (band/cloud/ema/markers — = py hors split) ; tyBuild/
    // invSyZoom = scalaires de conversion px→localE des bougies (moteur, identité hors split) ;
    // origin/syBuild/spanRef/syZoom = repère canonique stashé pour le recalcul du transform au fast path.
    priceSpaceAttr, emitE, tyBuild: yTy, invSyZoom: yInvSyZoom,
    yOrigin, ySyBuild, ySpanRef, ySyZoom,
    // ticks — la chaîne au build + un builder lié (chrome figé : padX/padR/W/left/labelThin/snapLine/
    // priceCtx) que le fast path Y-follow appelle avec (lo, hi, py) de la bande courante pour re-émettre
    // la grille de prix qui SUIT l'autoscale.
    priceTicks,
    // S-B.3a — the build-time price-axis MODEL (null when axisSide 'none'): the GPU text
    // lane derives its TextLabel[] from the SAME entries the SVG string serialized.
    priceModel,
    // L3b: the Y-follow fast path re-emits the axis with the FRESH per-frame compare inputs render.ts computed
    // for the moved window (ranges2/anchor2) — a pan changes the union AND the rolling anchor, and the GPU
    // re-widens every frame, so the SVG axis follows in lockstep (seal MEDIUM). Absent (no-compare charts, or the
    // node test's 3-arg call) ⇒ the build-time captured cmpRanges/pctAnchor (byte-identical to the pre-compare axis).
    // S-B.3a: string + model share ONE computation per call (ticksModelAt is the seam the
    // fast-path GPU text lane reads; buildTicks keeps its shipped string signature).
    ticksModelAt: (lo2: number, hi2: number, py2: (v: number) => number, ranges2?: Array<{ min: number; max: number }> | null, anchor2?: number | null): PriceTicksModel => {
      const a = (anchor2 != null) ? anchor2 : pctAnchor;
      const [wLo, wHi, wPy] = widenAxis(lo2, hi2, py2, (ranges2 !== undefined) ? ranges2 : cmpRanges, a);
      return priceTicksModel(wLo, wHi, wPy, padX, padR, W, left, labelThinPx, snapLine, priceCtx, a, mode, chartH);   // same WHICH seam as the build emit — the Y-follow axis regenerates on the drifted band with identical density/mode
    },
    buildTicks: (lo2: number, hi2: number, py2: (v: number) => number, ranges2?: Array<{ min: number; max: number }> | null, anchor2?: number | null) => {
      const a = (anchor2 != null) ? anchor2 : pctAnchor;
      const [wLo, wHi, wPy] = widenAxis(lo2, hi2, py2, (ranges2 !== undefined) ? ranges2 : cmpRanges, a);
      return serializePriceTicks(priceTicksModel(wLo, wHi, wPy, padX, padR, W, left, labelThinPx, snapLine, priceCtx, a, mode, chartH), padX, emitLabels);
    },
    // L3b display-band seam (§8 pass-7): `displayBand` + its CLAMPED py for the caller's stamp/price-line
    // (aPy ≡ py when no widen — every non-compare render is byte-identical); `widenBand` is the Y-FOLLOW
    // twin of buildTicks (SAME defaulting: absent args ⇒ the build-time captured ranges/anchor) — the fast
    // path re-derives the display band for the drifted window + fresh per-frame ranges and re-stamps, so
    // cursor-y chrome keeps inverting through what's on screen mid-gesture. null ⇒ no widen this frame.
    displayBand, displayPy: aPy,
    widenBand: (lo2: number, hi2: number, ranges2?: Array<{ min: number; max: number }> | null, anchor2?: number | null): { priceMin: number; priceMax: number } | null => {
      const a = (anchor2 != null) ? anchor2 : pctAnchor;
      const [wLo, wHi, wPy] = widenAxis(lo2, hi2, py, (ranges2 !== undefined) ? ranges2 : cmpRanges, a);
      return wPy === py ? null : { priceMin: wLo, priceMax: wHi };
    },
    // dataset / stash
    geom, stampFields,
    // clip / svg box / wrapper
    viewBoxAttr, clipId, viewportClipDefs, chartPanOpen, chartPanClose,
  };
}
