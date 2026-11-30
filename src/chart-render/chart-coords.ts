// chart-coords.ts — the training page's chart coordinate-transform facade.
//
// The handful of pure transforms that map between a rendered chart's screen pixels, its viewBox units, and
// the data space (bar index + price). They wrap the chart engine's pure geometry / price-scale cores
// (chart-render/geometry.ts, chart-render/price-scale.ts, imported directly) and are the shared seam every
// overlay consumer reads through: the training page itself, the GPU intro driver (chartCoords), and — via
// the TrainingMain DI bag — the drawings host, the OHLC snap, and the user-annotations overlay
// (main/_main/port.main.{chartCoords,barToX,priceToY,makePriceToY,pixelToData}). Behaviour is preserved
// exactly; this just gives the facade a real type.
//
// The price transforms resolve the active scale mode from render-singletons.getDefaultScaleMode() — the
// process-wide persisted default a single-chart training page follows. (A createChart instance threads its
// OWN per-chart mode instead; that path lives in chart/main-adapter.ts.) The module-level singleton is a
// shared esbuild chunk, so this facade reads the SAME default the renderer does.

import { legacyPixelX, pixelToBarLegacy, readChartGeometry } from './geometry.ts';
import { priceToY as psPriceToY, yToPrice as psYToPrice, makePriceToY as psMakePriceToY } from './price-scale.ts';
import { getDefaultScaleMode } from './render-singletons.ts';

/** A rendered chart's resolved geometry frame (the fields the transforms need). */
export interface ChartCoords {
  svg: SVGSVGElement;
  padX: number;
  padR: number;
  padT: number;
  chartH: number;
  slot: number;
  viewStart: number;
  viewEnd: number;
  priceMin: number;
  priceMax: number;
}

/** The viewport-coordinate bits of a pointer/mouse event that svgPointFromEvent reads. */
interface ClientPoint {
  clientX: number;
  clientY: number;
}

/** Map a pointer event to the svg's viewBox-space point (0,0 when the svg has no layout box yet). */
export function svgPointFromEvent(svg: SVGSVGElement, e: ClientPoint): { x: number; y: number } {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0 };
  const vb = svg.viewBox && svg.viewBox.baseVal;
  const W = vb && vb.width  ? vb.width  : svg.clientWidth;
  const H = vb && vb.height ? vb.height : svg.clientHeight;
  return {
    x: ((e.clientX - rect.left) / rect.width)  * W,
    y: ((e.clientY - rect.top)  / rect.height) * H,
  };
}

/** Pixel (viewBox-space) → data: bar index (shared X-axis inverse) + price (active scale mode). */
export function pixelToData(c: ChartCoords, x: number, y: number): { bar: number; price: number } {
  const bar = pixelToBarLegacy(x, c.viewStart, c.padX, c.slot); // §5B: shared X-axis inverse
  return { bar, price: psYToPrice(y, c.priceMin, c.priceMax, c.padT, c.chartH, getDefaultScaleMode()) };
}

/** Bar index → x pixel (shared X-axis projection). */
export function barToX(c: ChartCoords, bar: number): number {
  return legacyPixelX(bar, c.viewStart, c.padX, c.slot); // §5B: shared X-axis projection
}

// priceToY uses the active scale mode (the global default). In LOG mode a corrupt non-positive/non-finite
// price → NaN (element won't draw) instead of a misplaced line, for every overlay caller (incl.
// user-annotations via _main.priceToY). In LINEAR mode only non-finite → NaN (≤0 is a valid linear y,
// just off-screen below the band → clipped by the overlay).
export function priceToY(c: ChartCoords, price: number): number {
  return psPriceToY(price, c.priceMin, c.priceMax, c.padT, c.chartH, getDefaultScaleMode());
}

// Prepared price→y closure for the annotation overlay hot path. Built ONCE per overlay render from the
// chart geometry, it resolves the scale mode at build time and sheds the per-point indirection priceToY
// pays — the difference that matters at thousands of drawings (Phase-3 LOD). BYTE-IDENTICAL to priceToY
// (chart-render/price-scale.ts makePriceToY proof) → the arcade snapshot / renderchart-golden are
// unaffected by routing the overlay through it.
export function makePriceToY(c: ChartCoords): (price: number) => number {
  return psMakePriceToY(c.priceMin, c.priceMax, c.padT, c.chartH, getDefaultScaleMode());
}

/**
 * Build `chartCoords(svgId)` bound to the page's element resolver (`$`). Resolves the rendered chart's
 * geometry (typed stash, else dataset) and returns the frame — or null before the first render
 * (the `!Number.isFinite(g.padX)` pre-render guard ≡ legacy `!svg.dataset.padX`).
 */
export function makeChartCoords(getEl: (id: string) => Element | null) {
  return function chartCoords(svgId: string): ChartCoords | null {
    const svg = getEl(svgId) as SVGSVGElement | null;
    const g = readChartGeometry(svg); // §5A: typed geometry (stash, else dataset)
    if (!g || !Number.isFinite(g.padX)) return null;       // pre-render guard (≡ legacy !svg.dataset.padX)
    return {
      svg: svg as SVGSVGElement,
      padX: g.padX, padR: g.padR, padT: g.padT,
      chartH: g.chartH, slot: g.slot,
      viewStart: g.viewStart, viewEnd: g.viewEnd,
      priceMin: g.priceMin, priceMax: g.priceMax,
    };
  };
}
