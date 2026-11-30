import { isBarStore } from './bar-store.ts';   // the tagged store predicate (DROP S1 guards) — bar-store.js is import-free, no cycle
import type { BarStore } from './bar-store.ts';
import type { ScaleMode } from './price-scale.ts';   // P6 S4: the port-geometry alias carries this chart's mode (§15) — price-scale imports nothing from here, no cycle

/**
 * Pixel-space pan/scale of the `.chart-pan` group (X-only). `sx` is the data→pixel
 * scale, `tx` the X translate; `ty` is always 0 today (kept for forward-compat/parity).
 * `computeTransform` + `transformAttrString` use only `{sx, tx}`; the parse/read/identity
 * accessors carry the full `{tx, ty, sx}`.
 */
export interface Transform { sx: number; tx: number; ty?: number }

/**
 * The svg `dataset` side-channel coordinates the renderer stamps + overlays read back.
 * Every field is a number (NaN when a given producer didn't stamp it). The key set is
 * exactly `CHART_GEOMETRY_FIELDS`; producers write a subset, consumers read a subset.
 */
export interface ChartGeometry {
  padX?: number; padR?: number; padT?: number; chartH?: number; chartW?: number; slot?: number;
  viewStart?: number; viewEnd?: number; renderStart?: number; renderEnd?: number;
  priceLo?: number; priceHi?: number; priceMin?: number; priceMax?: number;
  lodK?: number; cw?: number; ch?: number;
}

/**
 * Columnar (structure-of-arrays) LOD aggregate of OHLCV bars. `B` = bucket count;
 * `lo`/`hi` = absolute first/last raw-bar index per bucket; `o`/`h`/`l`/`c` = per-bucket
 * first-open / max-high / min-low / last-close; `v` = summed volume (null when no volume).
 */
export interface ColumnarBars {
  B: number;
  lo: (Int32Array|null); hi: (Int32Array|null);
  o: (Float64Array|null); h: (Float64Array|null); l: (Float64Array|null); c: (Float64Array|null);
  v: (Float64Array|null);
}

/**
 * Object-array form of a single LOD bucket (materialized from {@link ColumnarBars}).
 */
export interface BucketBar { lo: number; hi: number; o: number; h: number; l: number; c: number; v: number }

export const BAR_WIDTH_DATA = 10;
export const DEFAULT_OVERSCAN_BARS = 100;

export function dataX(barIndex: number): number {
  if (!Number.isFinite(barIndex)) return NaN;
  return (barIndex + 0.5) * BAR_WIDTH_DATA;
}

export function dataBarLeft(barIndex: number): number {
  if (!Number.isFinite(barIndex)) return NaN;
  return barIndex * BAR_WIDTH_DATA;
}

export function dataBarRight(barIndex: number): number {
  if (!Number.isFinite(barIndex)) return NaN;
  return (barIndex + 1) * BAR_WIDTH_DATA;
}

export function computeTransform(viewStart: number, viewportBars: number, chartW_pixel: number, padX_pixel: number): Readonly<Transform>|null {
  if (!Number.isFinite(viewStart) || !Number.isFinite(viewportBars)) return null;
  if (!Number.isFinite(chartW_pixel) || !Number.isFinite(padX_pixel)) return null;
  if (viewportBars <= 0 || chartW_pixel <= 0) return null;
  const sx = chartW_pixel / (viewportBars * BAR_WIDTH_DATA);
  const tx = padX_pixel - viewStart * BAR_WIDTH_DATA * sx;
  return Object.freeze({ sx, tx });
}

export function dataXToPixel(barIndex: number, transform: Transform|null): number {
  if (!transform) return NaN;
  return dataX(barIndex) * transform.sx + transform.tx;
}

export function pixelXToBar(pixelX: number, transform: Transform|null): number {
  if (!transform || !Number.isFinite(pixelX) || transform.sx === 0) return NaN;
  const dataXVal = (pixelX - transform.tx) / transform.sx;
  return (dataXVal / BAR_WIDTH_DATA) - 0.5;
}

export function computeOverscanRange(viewStart: number, viewEnd: number, totalBars: number, overscanBars: number = DEFAULT_OVERSCAN_BARS): Readonly<{ renderStart: number, renderEnd: number }>|null {
  if (!Number.isInteger(viewStart) || !Number.isInteger(viewEnd) || !Number.isInteger(totalBars)) return null;
  if (!Number.isInteger(overscanBars) || overscanBars < 0) return null;
  if (viewStart > viewEnd) return null;
  if (totalBars < 1) return null;
  const renderStart = Math.max(0, viewStart - overscanBars);
  const renderEnd = Math.min(totalBars - 1, viewEnd + overscanBars);
  return Object.freeze({ renderStart, renderEnd });
}

// Phase 6 slow-path opt: adaptive overscan sizing based on recent pan velocity.
// Goal: anticipate future pan direction, keep more bars in DOM so shouldRerender
// stays under threshold for longer. Discontinuous jumps (question changes,
// programmatic resets) detected via shift > jumpThreshold → fall back to base.
export function adaptiveOverscanBars(recentShift: number, opts: { base?: number, max?: number, jumpThreshold?: number, multiplier?: number } = {}): number {
  const { base = 300, max = 800, jumpThreshold = 200, multiplier = 10 } = opts;
  if (!Number.isFinite(recentShift) || recentShift < 0) return base;
  const isJump = recentShift > jumpThreshold;
  const effectiveShift = isJump ? 0 : recentShift;
  return Math.min(max, Math.max(base, Math.floor(effectiveShift * multiplier)));
}

// OPT-1b: overlay-aware overscan widening. When N indicator series ride every structural
// rebuild, a rebuild costs ~N× more per point — widening the pan margin ×F amortizes it
// across ~F× more transform-only pan frames (the rebuild grows by only the extra overscan
// bars, a fraction of the window, while its frequency drops ×F — measured net win in the
// PART-2 bench from 50 series up). Below the series threshold the margin is returned
// UNCHANGED: the production training chart (4 EMAs + 2 MACD paths = 6) deliberately sits
// under it — overlays that cheap don't buy back an F×-bigger candle DOM. COMPOSES with the
// surface's own policy (training's adaptiveOverscanBars, the editor's DEFAULT_OVERSCAN_BARS,
// chart-v1's future registry renderer): pass the policy's output through this, no fork.
export const OVERLAY_OVERSCAN_FACTOR = 4;
export const OVERLAY_OVERSCAN_MIN_SERIES = 8;
export function overlayAwareOverscan(overscanBars: number, overlaySeries: number): number {
  if (!Number.isInteger(overscanBars) || overscanBars < 0) return overscanBars;
  return (Number.isInteger(overlaySeries) && overlaySeries >= OVERLAY_OVERSCAN_MIN_SERIES)
    ? overscanBars * OVERLAY_OVERSCAN_FACTOR
    : overscanBars;
}

// `totalBars` (optional, L1 opt-in) makes the margin checks EDGE-AWARE: a margin shortfall
// against a range edge that already sits on a SERIES edge (renderStart 0 / renderEnd n−1)
// cannot be improved by re-rendering — the rebuild would reproduce the exact same range, so
// demanding one forces a rebuild EVERY pan frame while the view hugs a series edge (and with
// a full-level range, renderStart===0 ∧ renderEnd===n−1, it would mean rebuilding always —
// defeating the point). Omitted → byte-for-byte the legacy logic (un-migrated callers, e.g.
// chart-v1's applyViewTransform, keep their exact behavior until they opt in).
export function shouldRerender(viewStart: number, viewEnd: number, renderStart: number, renderEnd: number, threshold: number = Math.floor(DEFAULT_OVERSCAN_BARS / 2), totalBars?: number): boolean {
  if (!Number.isInteger(viewStart) || !Number.isInteger(viewEnd)) return true;
  if (!Number.isInteger(renderStart) || !Number.isInteger(renderEnd)) return true;
  if (viewStart < renderStart) return true;
  if (viewEnd > renderEnd) return true;
  const tb = typeof totalBars === 'number' ? totalBars : NaN;   // narrow the optional param: undefined → NaN (fails both isInteger and >0, exactly like the former Number.isInteger(undefined))
  const edgeAware = Number.isInteger(tb) && tb > 0;
  if (viewStart - renderStart < threshold && !(edgeAware && renderStart === 0)) return true;
  if (renderEnd - viewEnd < threshold && !(edgeAware && renderEnd === tb - 1)) return true;
  return false;
}

// ── Anti-flou : budget de texture de la couche composited (le bug L1×OPT-2) ────────────────
// La texture du layer .chart-pan (will-change) suit la bbox de son CONTENU ; au-delà du cap
// GPU (16384 px PHYSIQUES — dpr compte, un retina divise le budget CSS par 2) Chromium
// DOWNSCALE la texture entière → toutes les bougies/EMA visibles deviennent floues. Deux
// chemins y mènent : un render élargi (full-level L1 — gated dans buildChartFrame) ET un
// zoom-in à K constant sur le FAST PATH qui scale un DOM large sans jamais re-passer le gate
// du full render (trouvé par la review pass 1 : l'interaction molette primaire). Les DEUX
// doivent tester ce budget.
export const LAYER_TEXTURE_BUDGET_PX = 16384 * 0.9;   // marge 10 % sous le cap Chromium
export function layerExtentOverBudget(renderStart: number, renderEnd: number, viewStart: number, viewEnd: number, chartW: number, dpr: number): boolean {
  const nBars = viewEnd - viewStart + 1;
  if (!(nBars > 0) || !(chartW > 0)) return false;
  const scale = (Number.isFinite(dpr) && dpr > 0) ? dpr : 1;
  return ((renderEnd - renderStart + 1) / nBars) * chartW * scale > LAYER_TEXTURE_BUDGET_PX;
}

// ── L1 : full-LOD-level rendering (pan with ZERO rebuilds on bounded levels) ──────────────
// At LOD K≥2 the WHOLE series collapses to ceil(n/K) buckets. When that count fits the budget,
// rendering the entire level (renderStart 0 … renderEnd n−1) instead of view+overscan makes
// every subsequent pan at this zoom a pure chart-pan transform: shouldRerender (edge-aware,
// above) never fires until K changes. The level data is already cached whole by lod-cache.js,
// so the widened build only pays the extra DOM/markup once per K-level entry. The off-screen
// majority is clipped by the chart viewport clip-path; with the OPT-2 composited layer the
// compositor tiles/rasters around the visible area on demand. The budget bounds the one-time
// markup cost (~2× a 16K full-out render at worst); K≥2 keeps zoomed-in views (huge raw
// windows) on the overscan path, and callers gate it on their own overscan policy (a surface
// that never pans — intros, the editor mini — keeps overscanBars 0 and never widens).
// TWO budgets, both required (measured 2026-06-10, harness A/B):
//   • BUCKETS — bounds the candle markup/DOM of one level (×4.1-4.4 fps, 0 rebuilds when it fits).
//   • POINTS (buckets × series) — bounds the TOTAL geometry riding every rebuild AND the composited
//     layer's content. Without it, 400 overlay series × 5000 buckets = 2M points → a ~800 ms render
//     hitch and a ×0.6 pan REGRESSION (giant layer). With it, the heavy-series case stays on the
//     overscan path (1b's widened margin + the worker pre-build), which is the right trade there.
//     The production chart (candles + 4 EMAs + 2 MACD = 7 series on a ~2,7k-bucket level ≈ 19k
//     points) sits comfortably inside.
export const FULL_LEVEL_BUDGET_BUCKETS = 8192;
export const FULL_LEVEL_BUDGET_POINTS = 65536;
export function fullLevelRange(totalBars: number, lodK: number, seriesCount: number = 1): Readonly<{ renderStart: number, renderEnd: number }>|null {
  if (!Number.isInteger(totalBars) || totalBars < 1) return null;
  if (!Number.isInteger(lodK) || lodK < 2) return null;
  if (!Number.isInteger(seriesCount) || seriesCount < 1) return null;
  const B = Math.ceil(totalBars / lodK);
  if (B > FULL_LEVEL_BUDGET_BUCKETS) return null;
  if (B * seriesCount > FULL_LEVEL_BUDGET_POINTS) return null;
  return Object.freeze({ renderStart: 0, renderEnd: totalBars - 1 });
}

export function transformAttrString(transform: Transform|null): string {
  if (!transform) return '';
  // FULL PRECISION (no toFixed): the .chart-pan transform is the SINGLE source of truth
  // shared by the renderer (browser-applied → candle screen positions) and the arcade
  // (reads it via the typed stash, Tier 1.2c). Rounding here would desync the two by
  // |data-x|·Δsx (∝ data-x — ~2.5px at 500k bars). The browser reparses this string back
  // to the exact same f64 (Number→String→parseFloat round-trips per the ECMAScript spec),
  // so the rendered candles ≡ the stashed transform bit-for-bit at any zoom/bar count.
  return `translate(${transform.tx} 0) scale(${transform.sx} 1)`;
}

// ── Typed chart-pan transform accessor (inverse of transformAttrString) ───────
// The `.chart-pan` group's `transform` attr is the cross-subsystem coordinate
// side-channel: producers (training/editor renderChart + the live fast path) emit
// it via transformAttrString; consumers (arcade/helpers.js, …) need {tx, ty, sx}
// back to project DATA-space element coords to SCREEN space (screenX = x*sx + tx).
// Owning the parse HERE, next to the emitter, gives the wire format ONE owner and
// lets consumers stop re-implementing a brittle regex. The transform is PIXEL-space;
// ty is always 0 today (X-only pan) but kept for forward-compat + contract parity.
const _TRANSFORM_RE = /translate\(\s*(-?[\d.]+)[\s,]+(-?[\d.]+)/;
const _SCALE_RE = /scale\(\s*(-?[\d.]+)/;

// Identity (no pan/scale). Frozen + shared: callers destructure {tx,ty,sx}, never mutate.
export const IDENTITY_TRANSFORM = Object.freeze({ tx: 0, ty: 0, sx: 1 });

// Parse a transform attr string → {tx, ty, sx}, or null if it carries no translate.
// Accepts the production whitespace form `translate(N 0) scale(s 1)` AND a legacy/
// hand-written comma form (tests). sx defaults to 1 when no scale() is present;
// non-finite tx/ty → 0, non-finite or non-positive sx → 1 (matches the former
// arcade/helpers.js guards exactly, so consumers rewire byte-identically).
export function parseTransformAttr(attr: unknown): { tx: number, ty: number, sx: number }|null {
  if (typeof attr !== 'string') return null;
  const m = _TRANSFORM_RE.exec(attr);
  if (!m) return null;
  const tx = parseFloat(m[1]);
  const ty = parseFloat(m[2]);
  const sm = _SCALE_RE.exec(attr);
  const sx = sm ? parseFloat(sm[1]) : 1;
  return {
    tx: Number.isFinite(tx) ? tx : 0,
    ty: Number.isFinite(ty) ? ty : 0,
    sx: Number.isFinite(sx) && sx > 0 ? sx : 1,
  };
}

// ── Realm-pure structural hosts (P7 ancre) ──
// layout/port.ts aliase PortGeometry dans le programme tsc WEBWORKER (lib sans dom) : ce
// module ne peut plus nommer Element/DOMStringMap. Il n'en a jamais eu besoin — il ne lit
// que l'identité (clé WeakMap), les stash expando et un getAttribute/dataset GARDÉS : un
// vrai Element/SVGElement satisfait ces formes structurellement, et les membres optionnels
// getAttribute/dataset donnent l'overlap qui garde le weak-type check des appelants DOM.
export type ChartTransformHost = { _chartTransform?: Transform; getAttribute?(name: string): string | null };
export type ChartGeometryHost = {
  _chartGeometry?: Readonly<Record<string, number>> | null;
  dataset?: Readonly<Record<string, string | undefined>>;
  getAttribute?(name: string): string | null;        // ancre d'overlap : `dataset` manque au Element NU (mixin HTMLOrSVGElement) — getAttribute est sur TOUT Element
};

// Stash the typed transform on the chart-pan element so reads skip the per-read regex
// parse of the attr (transformAttrString now emits full precision, so the stash and the
// attr carry the SAME f64 — reads stay bit-identical to the rendered candles). Call right
// after setting the transform attr, stashing the object that MATCHES the attr you
// just wrote: IDENTITY_TRANSFORM during the pixel-space intro (when the attr is the
// hardcoded `translate(0 0) scale(1 1)`), the data-space {tx, sx} otherwise — else a
// reader's intro check (`sx===1 && tx===0`, arcade/manager.ts) would misfire. Treat
// the stashed object as immutable (readChartTransform returns a fresh snapshot, but a
// later mutation would be observed by the next read).
export function writeChartTransform(chartPanEl: ChartTransformHost|null|undefined, transform: Transform|null|undefined): void {
  if (chartPanEl && transform) chartPanEl._chartTransform = transform;
}

// Read a chart-pan element's transform as {tx, ty, sx}. Prefers the stashed typed
// object (writeChartTransform); falls back to parsing the attr; identity when
// neither is present (no element, mid-render race, empty/legacy attr).
export function readChartTransform(chartPanEl: ChartTransformHost|null|undefined): { tx: number, ty: number, sx: number } {
  if (!chartPanEl) return IDENTITY_TRANSFORM;
  const t = chartPanEl._chartTransform;
  if (t && Number.isFinite(t.sx) && t.sx > 0) {
    return { tx: Number.isFinite(t.tx) ? t.tx : 0, ty: Number.isFinite(t.ty) ? t.ty! : 0, sx: t.sx };   // ty? is optional; Number.isFinite(t.ty) being true proves it's a finite number (not undefined)
  }
  const attr = chartPanEl.getAttribute && chartPanEl.getAttribute('transform');
  return parseTransformAttr(attr) || IDENTITY_TRANSFORM;
}

// ── Typed chart-geometry accessor (the dataset side-channel's non-transform half) ──
// Besides the .chart-pan transform (above), the renderer stamps a set of scalar coordinates
// on the chart svg.dataset — the padding (padX/padR/padT), the chart box (chartH/chartW, and
// the editor's cached cw/ch), the visible + overscan bar ranges (viewStart/viewEnd/
// renderStart/renderEnd), the LOD step (lodK) and the log price band (priceLo/priceHi/
// priceMin/priceMax) — that overlays read back to project coords. Like the transform, that
// contract was stringly-typed: producers write `svg.dataset.X = n` (coerced to a string),
// consumers `+svg.dataset.X` (back to a number, or NaN if absent). This mirrors the transform
// stash — a typed object on the svg, written beside the dataset and read in preference to it —
// so a renderer tweak can't silently drift an overlay, and hot readers (the per-frame arcade
// viewport filter) skip the dataset string→number parse. The dataset writes STAY: un-migrated
// readers (the arcade games' chartH/padT reads), the "is it rendered yet" presence guards, and
// devtools all still read them.
//
// The field set is the UNION across both producers (training + editor renderChart and their
// live fast paths); each consumer destructures the subset it needs. A field a given producer
// never stamps reads back as NaN — byte-identical to `+svg.dataset.<absent>`.
export const CHART_GEOMETRY_FIELDS = Object.freeze([
  'padX', 'padR', 'padT', 'chartH', 'chartW', 'slot',
  'viewStart', 'viewEnd', 'renderStart', 'renderEnd',
  'priceLo', 'priceHi', 'priceMin', 'priceMax',
  'lodK', 'cw', 'ch',
]);

// Stash the typed geometry on the chart svg, MERGING onto any prior stash. The merge is not
// incidental: it mirrors how the svg.dataset itself behaves — renderChart stamps the full field
// set, but the live fast path overwrites only the few keys it changes (viewStart/viewEnd, +slot in
// the editor), leaving the rest in place. Call it right after the dataset writes with the SAME
// values, so the typed stash and the dataset can't drift. Numbers are stored full-precision (no
// String round-trip); since Number(String(n)) recovers every finite f64 the dataset can hold (the
// ±0 collapse aside, which no producer stamps), a read off the stash equals a read off the dataset
// bit-for-bit (pinned by the §5A conformance test). The stash is frozen and readChartGeometry
// returns a fresh snapshot, so callers mutate the result, never the stash. Producers must keep their
// stamped keys ⊆ CHART_GEOMETRY_FIELDS (any other key is stashed but never surfaced). An empty geom
// is guarded out so it can never shadow a populated dataset with an all-NaN read.
export function writeChartGeometry(svg: { _chartGeometry?: Readonly<ChartGeometry>|null; dataset?: Readonly<Record<string, string | undefined>> }|null|undefined, geom: ChartGeometry): void {
  if (!svg || !geom || Object.keys(geom).length === 0) return;
  svg._chartGeometry = Object.freeze({ ...svg._chartGeometry, ...geom });
}

// Read a chart svg's geometry as a typed object: prefers the stash (writeChartGeometry), else
// parses the dataset. Every union field is `+`-coerced — present → number, absent → NaN — so the
// stash path and the dataset path are byte-identical to the legacy `+svg.dataset.X`. Stash
// preference is all-or-nothing (whole stash else whole dataset, like readChartTransform): a field
// missing from a present stash reads NaN — it does NOT fall back to the dataset per-field. That is
// safe because a producer always writes the stash and the dataset together (and clears both
// together). Returns null ONLY when there is genuinely nothing to read: no element, or an element
// with neither a stash nor a `.dataset`. A REAL DOM <svg> always has a (DOMStringMap) `.dataset`,
// so an existing-but-unrendered svg returns an all-NaN object, NOT null — migrated consumers keep a
// sentinel-field guard (e.g. `!Number.isFinite(geom.padX)`, the same condition as the legacy
// `!svg.dataset.padX`), they do not rely on a null return.
export function readChartGeometry(svg: ChartGeometryHost|null|undefined): Record<string, number>|null {
  if (!svg) return null;
  const stash = svg._chartGeometry;
  const ds = stash ? null : svg.dataset;
  if (!stash && !ds) return null;
  const out: Record<string, number> = {};
  // ds! : in the !stash branch the guard above (if !stash && !ds → return null) guarantees ds is present.
  // `as ...`: a DOMStringMap value is string|undefined when the key is absent; the contract here is
  // exactly `+svg.dataset.<absent>` → NaN, so the cast is type-only and the absent→NaN read is preserved.
  for (const f of CHART_GEOMETRY_FIELDS) out[f] = +((stash ? stash[f] : ds![f]) as string | number);
  return out;
}

// ── P6 S4 — the §15 PORT-GEOMETRY alias seam ─────────────────────────────────────────────────
// « Le PORT géométrie EST le snapshot » : port.geometry() must hand back THE frozen per-cell
// coords object — never a re-projection, never a per-poll copy (the crosshair polls per
// pointermove; a copy per poll would also break consumer identity-caching). The producer already
// retains a FROZEN full-precision stash (`svg._chartGeometry`, REPLACED — new identity — on every
// write: renderInto's full stamp + the autoscale/view-transform merges), so the alias derives
// LAZILY from it, cached by (stash identity × meta identity):
//   · zero work on the live hot path (a tick that only merges the stash allocates NOTHING here —
//     the data-path zero-alloc law; the rebuild lands on the NEXT poll, consumer-cadence);
//   · identity-stable across polls while geometry is unchanged — and a NEW frozen object exactly
//     when it changed (consumers can use identity as their own dirty flag);
//   · byte-parity: every CHART_GEOMETRY_FIELDS value is the stash's, `+`-coerced (absent → NaN),
//     ⊕ paneH ⊕ scaleMode (the two reads §15 says the inherited set was missing).
// `notePortGeometryMeta` is called by renderInto co-located with its paneH stamp (the ONE
// writeChartGeometry full-stamp producer), with the FRAME-resolved scaleMode — the same value the
// live fast path reads. A stash without a note (a foreign producer that never ran renderInto —
// e.g. the legacy training monolith stamps dataset only) aliases NOTHING: null = not-ready.

/** The per-cell frame-snapshot coords (§10.2/§15): the inherited CHART_GEOMETRY_FIELDS set —
 *  every field PRESENT (NaN when the producer never stamps it) — extended with paneH + scaleMode.
 *  The CANONICAL definition; layout/port.ts re-exports it (one source of truth). */
export type PortGeometry = Readonly<Required<ChartGeometry>> & { readonly paneH: number; readonly scaleMode: ScaleMode };

const _portMeta = new WeakMap<object, Readonly<{ paneH: number; scaleMode: ScaleMode }>>();
const _portCache = new WeakMap<object, { src: object; meta: object; obj: PortGeometry }>();

/** Producer-side note (renderInto, next to the paneH stamp): the two fields the stash lacks. */
export function notePortGeometryMeta(svg: ChartGeometryHost | null | undefined, paneH: number, scaleMode: ScaleMode): void {
  if (!svg) return;
  const prev = _portMeta.get(svg);
  if (prev && prev.paneH === paneH && prev.scaleMode === scaleMode) return;   // unchanged meta keeps its identity (the cache key stays warm across live merges)
  _portMeta.set(svg, Object.freeze({ paneH, scaleMode }));
}

/** The §15 alias: THE frozen PortGeometry for this chart's current stamped geometry — identity-
 *  stable until the geometry actually changes; null while not-ready (no stash / no note). */
export function portGeometryOf(svg: ChartGeometryHost | null | undefined): PortGeometry | null {
  if (!svg) return null;
  const stash = svg._chartGeometry;
  if (!stash) return null;                               // no stamped render yet (or blanked) — not-ready
  const meta = _portMeta.get(svg);
  if (!meta) return null;                                // a foreign stash (no renderInto note) — the port has no business aliasing it
  const c = _portCache.get(svg);
  if (c && c.src === stash && c.meta === meta) return c.obj;
  const out: Record<string, number | string> = {};
  for (const f of CHART_GEOMETRY_FIELDS) out[f] = +(stash[f] as number);   // present → number, absent → NaN — byte-identical to readChartGeometry's stash path
  out.paneH = meta.paneH;
  out.scaleMode = meta.scaleMode;
  const obj = Object.freeze(out) as unknown as PortGeometry;
  _portCache.set(svg, { src: stash, meta, obj });
  return obj;
}

// Drop the typed stash — used when the chart is blanked (editor.js renderEmptyEditor) so a later
// readChartGeometry falls back to the dataset (whose sentinel field is cleared in the same spot) and
// the consumer's presence guard fires. Keeps the stash⟺dataset invariant: never leave a populated
// stash beside a cleared dataset (else a stale read would survive the blank).
export function clearChartGeometry(svg: ChartGeometryHost | null | undefined): void {
  if (svg) svg._chartGeometry = null;
}

// The slot-space X-axis projection: bar index → screen pixelX. SINGLE source for the overlay
// coordinate one-liner that training.js + editor.js each inlined verbatim as `barToX(c, bar)` (§5B
// dedup). (The HOT per-bar render loops keep their own local `xb` closure — same formula, but a
// per-candle function call would cost; this serves the bounded overlay/hit-test callers.)
export function legacyPixelX(barIndex: number, viewStart: number, padX_pixel: number, slot: number): number {
  return padX_pixel + (barIndex - viewStart + 0.5) * slot;
}

// Inverse of legacyPixelX: screen pixelX → fractional bar index. The same one-liner training.js
// (pixelToData bar-half) + editor.js (`xToBar`) inlined verbatim (§5B). Exact algebraic inverse:
// legacyPixelX(bar) = padX + (bar - viewStart + 0.5)·slot ⇒ bar = (pixelX - padX)/slot + viewStart - 0.5.
export function pixelToBarLegacy(pixelX: number, viewStart: number, padX_pixel: number, slot: number): number {
  return (pixelX - padX_pixel) / slot + viewStart - 0.5;
}

// ── Level-of-detail (candle decimation) ──────────────────────────────────────
// The X-axis overscan above bounds the OFF-screen margin; it does nothing when
// the view spans the whole series (full zoom-out), where visibleBars reaches the
// raw count (15m crypto/FX: 300k–575k). One SVG <g> per bar then explodes to
// >1M nodes and freezes. LOD collapses K raw bars → 1 display candle so the node
// count stays bounded at any zoom/timeframe. At that density bars are sub-pixel,
// so the aggregate (min/max silhouette) is visually identical to drawing each.
//
// CRITICAL: this decimates the VISUAL primitives only — the coordinate system
// stays raw-bar-indexed (x = dataX(rawIndex)), so every overlay (levels,
// trendlines, fib, phases, range/reveal bands, events) needs no change, and the
// K=1 path is byte-identical to pre-LOD.
//
// ALGORITHM. The aggregate is OHLC bucketing — open=first, high=max, low=min,
// close=last, volume=sum — i.e. exactly how a higher timeframe is built from a
// lower one, the information-preserving reduction for candles (you cannot show K
// bars in one bar more faithfully, so line-oriented schemes like LTTB don't
// apply). Buckets are built on the fly, O(render-range) per render. For the full-
// zoom-out path on huge series that O(N) scan repeats on every structural rebuild,
// so it is memoized as a stable mip level by lod-cache.js (the boundaries below are
// what make a level a reusable slice). The bucketing loop itself lives here.
export const LOD_MAX_STEP = 1 << 30;  // correctness ceiling on K, NOT a working cap: 2^30 one-bar buckets is
                                      // beyond any allocatable series, so the target loop is the real bound.
                                      // (The old 2^12 cap — sized for the ~575k-bar prod ceiling — silently
                                      // broke the "decimate to ~screen width" law at bench scale: a 100M-bar
                                      // fit-all view emitted ~97k points instead of ~1k, scale-optim S1.)

// The bucket-count budget a cached FULL-SERIES level may occupy (shared by lod-cache + the M4
// sidecar — one formula, never two drifting caps). The historical absolute floor (32768 — a
// 16K-wide chart's full-zoom-out level at prod scales; byte-identical behavior below ~33.5M bars)
// grows n-proportionally above it so a bench-scale fit-all level is CACHEABLE instead of degrading
// to O(N) raw walks per render: at ceil(n/1024) buckets a columnar level retains ≤ 48 B × n/1024
// ≈ 0.047 B/bar ≈ 1/683 of the raw 4-column store per level (≈1/114 at the 6-level LRU worst
// case) — bounded RELATIVE memory, not an absolute wall.
export function lodMaxBuckets(n: number): number {
  return Math.max(32768, Math.ceil(n / 1024));
}

// Candle-count target for a chart of pixel width chartW: purely dynamic, no fixed floor.
// A candle needs ~LOD_BAR_SPACING_PX (≈2px = 1px body + 1px gap) to be a DISTINGUISHABLE
// candle; packed tighter it aliases into an indistinguishable wall. So bucket only when
// visibleBars would exceed chartW / 2 — i.e. exactly when individual candles stop being
// resolvable — and never otherwise. (Matches Highcharts' ~2px dataGrouping; TradingView
// instead keeps all bars as thin lines because canvas drawing is free.) A fixed minimum
// would do the OPPOSITE of help: it would force sub-pixel walls onto narrow/mobile panes.
// Degenerate widths (0 / NaN, e.g. pre-layout) yield a target < 1 / NaN, for which lodStep
// already returns K=1 (no bucketing) — so no guard is needed here.
// Single source for both runtime (training.js) and editor (editor.js).
export const LOD_BAR_SPACING_PX = 2;
export function lodTarget(chartW: number): number {
  return Math.round(chartW / LOD_BAR_SPACING_PX);
}

// Smallest power-of-two K such that visibleBars / K ≤ targetCandles.
// Power-of-two + absolute-index bucket alignment (see aggregateBars) = mip-stable
// boundaries: panning never re-buckets (no shimmer); only zoom steps change K.
export function lodStep(visibleBars: number, targetCandles: number): number {
  if (!Number.isFinite(visibleBars) || !Number.isFinite(targetCandles)) return 1;
  if (targetCandles < 1 || visibleBars <= targetCandles) return 1;
  let K = 1;
  while (K < LOD_MAX_STEP && visibleBars / K > targetCandles) K *= 2;
  return K;
}

// Aggregate raw OHLCV bars into K-sized buckets over [renderStart, renderEnd] — COMPACT
// columnar form (structure-of-arrays). Buckets are anchored to ABSOLUTE bar index (bucket b
// spans [b*K, b*K+K-1]) so they are identical regardless of the pan offset — only K (zoom)
// changes them. Whole buckets are emitted even when they overhang the view edges; the chart's
// clip-path trims the overhang, and full buckets keep boundaries pan-stable.
//
// Returns { B, lo, hi, o, h, l, c, v } where B = bucket count, lo/hi = Int32Array of absolute
// first/last raw-bar index per bucket, o/h/l/c = Float64Array (first-open / max-high / min-low /
// last-close), v = Float64Array of summed volume (null when vol is null). 48 B/bucket vs ~110 B
// for an object — and off the GC's object graph, which is why the LOD cache stores this form.
// Float64 is mandatory for prices (BTC ~1e5 with sub-cent ticks exceeds Float32's ~7 digits).
const EMPTY_COLUMNAR = Object.freeze({ B: 0, lo: null, hi: null, o: null, h: null, l: null, c: null, v: null });
/**
 * @param bars  the runtime bar store — the hot 1M-iter scan reads the SoA o/h/l/c columns
 * @param vol  the per-bar volume column (null → no volume bucket emitted)
 * @param K  bucket size (raw bars per display candle)
 * @param renderStart  inclusive first raw-bar index of the range
 * @param renderEnd  inclusive last raw-bar index of the range
 */
export function aggregateBarsColumnar(bars: BarStore, vol: Float64Array|null, K: number, renderStart: number, renderEnd: number): ColumnarBars {
  if (!isBarStore(bars) || !Number.isInteger(K) || K < 1) return EMPTY_COLUMNAR;   // DROP S1: store-tag guard (was Array.isArray) — works for the tagged Array (coexistence) AND the cols-only object store (post-DROP)
  const n = bars.length;
  if (n < 1) return EMPTY_COLUMNAR;
  const s = Math.max(0, Math.trunc(renderStart));
  const e = Math.min(n - 1, Math.trunc(renderEnd));
  if (!(s <= e)) return EMPTY_COLUMNAR;   // also rejects NaN ranges (old object form returned [])
  const bStart = Math.floor(s / K), bLast = Math.floor(e / K);
  const B = bLast - bStart + 1;
  const lo = new Int32Array(B), hi = new Int32Array(B);
  const o = new Float64Array(B), h = new Float64Array(B), l = new Float64Array(B), c = new Float64Array(B);
  const v = vol ? new Float64Array(B) : null;
  const oCol = bars.o, hCol = bars.h, lCol = bars.l, cCol = bars.c;   // Tier 1.4: bind the SoA columns ONCE — this is THE 1M-iter LOD scan; a per-bar tuple deref would deopt the locality win
  for (let bi = 0; bi < B; bi++) {
    const b = bStart + bi;
    const loIdx = Math.max(0, b * K);
    const hiIdx = Math.min(n - 1, b * K + K - 1);
    let H = hCol[loIdx], L = lCol[loIdx], V = vol ? (vol[loIdx] || 0) : 0;
    for (let i = loIdx + 1; i <= hiIdx; i++) {
      if (hCol[i] > H) H = hCol[i];
      if (lCol[i] < L) L = lCol[i];
      if (vol) V += vol[i] || 0;
    }
    lo[bi] = loIdx; hi[bi] = hiIdx;
    o[bi] = oCol[loIdx]; h[bi] = H; l[bi] = L; c[bi] = cCol[hiIdx];   // first-open / max-high / min-low / last-close
    if (v) v[bi] = V;
  }
  return { B, lo, hi, o, h, l, c, v };
}

// Object-array form: [{ lo, hi, o, h, l, c, v }], v = 0 when vol is null. Single source of truth
// (materialized from the columnar builder) so the two forms can never diverge. Used by the LOD
// cache's resilience fallback and by callers/tests that want the legacy object shape.
/**
 * @param bars  the runtime bar store (delegates to aggregateBarsColumnar)
 * @param vol  the per-bar volume column (null → v = 0 in each bucket)
 * @param K  bucket size (raw bars per display candle)
 * @param renderStart  inclusive first raw-bar index of the range
 * @param renderEnd  inclusive last raw-bar index of the range
 */
export function aggregateBars(bars: BarStore, vol: Float64Array|null, K: number, renderStart: number, renderEnd: number): BucketBar[] {
  const col = aggregateBarsColumnar(bars, vol, K, renderStart, renderEnd);
  const out = new Array(col.B);
  const { lo, hi, o, h, l, c, v } = col;
  // The OHLC columns are non-null exactly when B>0 (only EMPTY_COLUMNAR, B=0, carries nulls);
  // the loop below runs only when B>0, so this guard both narrows them and short-circuits the
  // B=0 case (out is already an empty array) — behavior-identical to the prior col.lo[i] reads.
  if (!lo || !hi || !o || !h || !l || !c) return out;
  for (let i = 0; i < col.B; i++) {
    out[i] = { lo: lo[i], hi: hi[i], o: o[i], h: h[i], l: l[i], c: c[i], v: v ? v[i] : 0 };
  }
  return out;
}
