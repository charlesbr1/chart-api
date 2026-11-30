// src/chart/main-adapter.ts — the chart-local `main` seam each createChart binds into its OWN per-instance
// candle engine (`createChartRender().bind(main)`). The DRAWING HOST (chart/drawings-host.ts) is what
// registers this same `main` with the drawing app via `UserAnnotations.init({ main })` — NOT this module; the
// `main` here is the shared coordinate provider both consume, keyed per-svgId. The engine only dereferences the fields a render
// path actually uses: with `introAnimate:false` + no indicator panes that is `marketData`
// (bars store + length); `ACCORDION_PLEATS` is a legacy intro slot the engine no longer
// reads (kept on the shape). The drawing app reads the COORDINATE closures — each one calling the pure
// chart-render cores directly (geometry.legacyPixelX / pixelToBarLegacy + price-scale.priceToY/
// yToPrice with THIS chart's scale mode), so hit-tests and placed anchors are byte-coherent with
// the training/editor formulas. The bind() reference stays stable for the chart's lifetime.
//
// Mirrors editor.js's `editorMain` + training's TrainingMain coordinate surface.

import { legacyPixelX, pixelToBarLegacy, readChartGeometry } from '../chart-render/geometry.ts';
import { priceToY as psPriceToY, yToPrice as psYToPrice, makePriceToY as psMakePriceToY, formatPrice as psFormatPrice, type ScaleMode } from '../chart-render/price-scale.ts';

// The fib retracement's level set (ratio/label/key) — training.js's FIB_AUX_LEVELS verbatim;
// the drawing scene keys its fib geometry/hit-extent off these ratios.
const FIB_AUX_LEVELS = [
  { ratio: 0, label: '0%', cls: 'lvl-0' },
  { ratio: 0.236, label: '23.6%', cls: 'lvl-236' },
  { ratio: 0.382, label: '38.2%', cls: 'lvl-382' },
  { ratio: 1, label: '100%', cls: 'lvl-100' },
  { ratio: 1.618, label: '1.618', cls: 'lvl-1618', key: true },
  { ratio: 2, label: '2.0', cls: 'lvl-2', key: true },
];

/**
 * The per-call coordinate snapshot the drawing app threads into barToX/priceToY/pixelToData/makePriceToY —
 * the §5A geometry read off the live svg by {@link createMainAdapter}'s `chartCoords`.
 */
interface MainCoords {
  svg: Element | null;
  padX: number; padR: number; padT: number;
  chartH: number; slot: number;
  viewStart: number; viewEnd: number;
  priceMin: number; priceMax: number;
  /** widen-consumers: the STAMPED display band (percent+compare union) when a widen is
   *  active - price-anchored CHROME maps through it so it sticks to the widened GPU
   *  candles; the natural pair above stays untouched (mode3d reads it and widens ONCE,
   *  the sealed L3a contract - a field override here would double-widen the 3D). */
  displayPriceMin?: number; displayPriceMax?: number;
  cw: number; ch: number;
}

export function createMainAdapter(): { main: any, setSeries: (ser: { bars: any, length: number }) => void } {
  const main = {
    marketData: ({ bars: null, length: 0 } as { bars: any, length: number }),
    ACCORDION_PLEATS: 6,
    FIB_AUX_LEVELS,
    // ── the drawing app's coordinate surface (read the stamped §5A geometry per call) ──
    chartCoords(svgId: string): MainCoords | null {
      const svg = document.getElementById(svgId);
      const g = svg && readChartGeometry(svg);                    // §5A geometry (a Record<string,number>; MainCoords is the read subset)
      if (!g || !Number.isFinite(g.padX)) return null;           // pre-render / blanked guard
      // widen-consumers: carry the stamped display band BESIDE the natural pair (dataset-only
      // - readChartGeometry's field set is natural by design); both-finite or absent, never half
      const dLo = Number((svg as unknown as { dataset: Record<string, string> }).dataset?.displayPriceMin);
      const dHi = Number((svg as unknown as { dataset: Record<string, string> }).dataset?.displayPriceMax);
      const disp = Number.isFinite(dLo) && Number.isFinite(dHi) ? { displayPriceMin: dLo, displayPriceMax: dHi } : null;
      return {
        svg,
        padX: g.padX, padR: g.padR, padT: g.padT,
        chartH: g.chartH, slot: g.slot,
        viewStart: g.viewStart, viewEnd: g.viewEnd,
        priceMin: g.priceMin, priceMax: g.priceMax,
        ...(disp ?? {}),
        cw: g.cw || svg.clientWidth, ch: g.ch || svg.clientHeight,
      };
    },
    svgPointFromEvent(svg: SVGSVGElement, e: MouseEvent) {
      const rect = svg.getBoundingClientRect();
      if (!rect.width || !rect.height) return { x: 0, y: 0 };
      const vb = svg.viewBox && svg.viewBox.baseVal;
      const W = vb && vb.width ? vb.width : svg.clientWidth;
      const H = vb && vb.height ? vb.height : svg.clientHeight;
      return { x: ((e.clientX - rect.left) / rect.width) * W, y: ((e.clientY - rect.top) / rect.height) * H };
    },
    // The coordinate closures below call the pure chart-render cores directly (geometry + price-scale),
    // with THIS chart's per-instance scale mode (main._scaleMode) so hit-tests follow the same band the
    // renderer draws — no window bridge.
    barToX(c: MainCoords, bar: number) { return legacyPixelX(bar, c.viewStart, c.padX, c.slot); },
    // widen-consumers: EVERY mapping closure below is display-aware - under a compare widen
    // the GPU candles pack at the union band, so price-anchored chrome (drawings, OHLC
    // magnet, overlays) must map/invert through the SAME band or it floats off the candles
    // at beta=0 (the graved MED-3 defect). No widen: display fields absent, byte-identical.
    priceToY(c: MainCoords, price: number) { return psPriceToY(price, c.displayPriceMin ?? c.priceMin, c.displayPriceMax ?? c.priceMax, c.padT, c.chartH, main._scaleMode); },
    /** Prepared price→y closure for the scene's render pass (this chart's scale mode). */
    makePriceToY(c: MainCoords) { return psMakePriceToY(c.displayPriceMin ?? c.priceMin, c.displayPriceMax ?? c.priceMax, c.padT, c.chartH, main._scaleMode); },
    pixelToData(c: MainCoords, x: number, y: number) {
      return {
        bar: pixelToBarLegacy(x, c.viewStart, c.padX, c.slot),
        price: psYToPrice(y, c.displayPriceMin ?? c.priceMin, c.displayPriceMax ?? c.priceMax, c.padT, c.chartH, main._scaleMode),
      };
    },
    /** Price labels on annotations (fib levels, hline tags) — $ context refreshed by the owner. */
    formatPrice(v: number) { return psFormatPrice(v, main._priceCtx); },
    _priceCtx: { isFx: false, decimals: 0 },
    _scaleMode: 'log' as ScaleMode,   // #3: this chart's scale mode (set by createChart; default = the global pref) — hit-tests follow it
  };
  return {
    main,
    /** Rebind the active series (same-instance swap on setAsset/setTimeframe/live/preview). */
    setSeries(ser) {
      main.marketData.bars = ser.bars;
      main.marketData.length = ser.length;
    },
  };
}
