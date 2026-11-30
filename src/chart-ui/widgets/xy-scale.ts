// src/chart-ui/widgets/xy-scale.ts — the MANUAL SCALE gesture binder (DESIGN-chart-types §8):
// axis-drag rescale (price gutter = Y, time strip = X) · Y wheel-zoom (over the price gutter,
// or alt+wheel in-plot) · shift+drag BOX-ZOOM · double-click reset to autoscale. The numbers
// live in chart-render/scale-zoom.ts (pure, tested); this file owns events + the selection
// rectangle chrome, in the pan-zoom.ts idiom (DI port, per-event stamped-geometry reads).
//
// Composition with the sibling widgets (all on the same host):
// - pan-zoom: wheel — this binder listens in CAPTURE phase and stopPropagation()s ONLY the
//   events it claims (vertical wheel over the price gutter / alt+wheel in-plot), so the X
//   pan/zoom heuristics never see them; pointerdown — the facade's isBlocked gate yields the
//   press to us for shift+drag (box-zoom) and we never claim in-plot plain presses.
// - crosshair: pointer-events chrome only; the box overlay rides the SAME crosshair svg layer
//   (no-viewBox = client px), appended once and translated per move.
// - The Y state machine is the facade's: manual gestures call setOverride (the exact
//   setPriceScaleOverride pin); dblclick calls clearOverride (back to autoscale). X gestures
//   ride the existing view dispatch (span clamps included).
//
// Under 3D tilt (port.isTilted): box-zoom is disabled (a screen rect over a perspective plane
// is ambiguous — the catalog containers are flat) and gutter-drag/wheel anchor at the BAND
// CENTER (the flat y→price read is wrong on a tilted scene; the center needs no cursor).

import { readChartGeometry } from '../../chart-render/geometry.ts';
import { yToPrice, type ScaleMode } from '../../chart-render/price-scale.ts';
import {
  zoomedBand, bandCenterPrice, draggedBandY, draggedSpanFactorX, boxSelection,
  Y_WHEEL_K, type RawBand,
} from '../../chart-render/scale-zoom.ts';
import { wheelPx } from './pan-zoom.ts';

const WHEEL_PX_CLAMP = 120;      // one event's magnitude cap (pan-zoom parity)
const DRAG_THRESHOLD_PX = 4;     // sub-4px press stays a click

interface Geom {
  padX: number; padR: number; padT: number; chartH: number; slot: number;
  viewStart: number; viewEnd: number; priceLo: number; priceHi: number;
  priceMin: number; priceMax: number;
  /** The NATURAL margined projection band (never the union) — the anchor space (MED-1). */
  anchorMin: number; anchorMax: number;
  cw: number; ch: number;
}

export interface XyScalePort {
  /** The exact Y pin (facade setPriceScaleOverride). */
  setOverride: (lo: number, hi: number) => void;
  /** Back to autoscale (facade setPriceScaleOverride(null)). */
  clearOverride: () => void;
  getView: () => { start: number; end: number };
  setView: (start: number, end: number) => void;
  getTotal: () => number;
  minSpan: number;
  getScaleMode: () => ScaleMode;
  /** 'right' | 'left' — which gutter is the price axis (getAxisChrome). */
  getAxisSide: () => 'right' | 'left';
  /** True while the 3D scene is tilted (β≠0 ∨ yaw≠0). */
  isTilted: () => boolean;
  /** Surface occupancy (tf-preview / morph / grab-pan) — §8 pass-4 F3: a Y gesture landing while
   *  a preview holds the render would silently pin the COMMITTED chart to a preview-space band
   *  (the X twin is frozen at the facade; Y must refuse at the door too). */
  isBusy?: () => boolean;
  /** A press another layer owns (armed drawing tool…) — box-zoom yields. */
  isBlocked?: (e: PointerEvent) => boolean;
  /** Total pane-stack height stamped under the plot (svg.dataset.paneH || 0). */
  getPaneH: () => number;
}

type DragKind = 'y-axis' | 'x-axis' | 'box';
interface Drag {
  kind: DragKind;
  pointerId: number;               // the OWNING pointer — window-level move/up ignore other fingers (§8 pass-3)
  startX: number; startY: number;
  pressBand: RawBand;              // y-axis: the band at press
  anchorPrice: number;             // y-axis: fixed anchor
  pressView: { start: number; end: number };
  plotW: number; gutterH: number;
  active: boolean;                 // past the threshold
  local0: { x: number; y: number };  // box: press point, svg-local
}

export function attachXyScale(el: HTMLElement, svg: SVGSVGElement, layer: SVGSVGElement, port: XyScalePort): { dispose: () => void } {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const boxRect = document.createElementNS(SVG_NS, 'rect');
  boxRect.setAttribute('class', 'xy-boxzoom');
  boxRect.setAttribute('display', 'none');
  layer.append(boxRect);

  const coords = (): Geom | null => {
    const g = readChartGeometry(svg);
    if (!g || !Number.isFinite(g.padX) || !(g.chartH > 0)) return null;
    // L3b widen side-channel (§8 pass-7): when a percent+compare widen is active the pixels are PACKED
    // at the UNION band (data-display-price-min/max) — priceMin/priceMax here mean "the margined
    // projection band the pixels are packed at" (the BoxGeom contract), so the display pair replaces
    // them for boxSelection ONLY. anchorMin/anchorMax stay the NATURAL margined projection (widen p1
    // MED-1): the wheel/drag anchor feeds zoomedBand/draggedBandY, which transform the NATURAL
    // rawBand — a union-space anchor would pivot a [95,130] band about ≈250 and throw the override
    // off-space in the widened region. priceLo/priceHi (the RAW override/autoscale extremes) stay
    // natural: the Y state machine pins the MAIN band, never the union.
    const dMin = Number(svg.dataset.displayPriceMin), dMax = Number(svg.dataset.displayPriceMax);
    const widened = Number.isFinite(dMin) && Number.isFinite(dMax);
    return {
      padX: g.padX, padR: g.padR, padT: g.padT, chartH: g.chartH, slot: g.slot,
      viewStart: g.viewStart, viewEnd: g.viewEnd,
      priceLo: g.priceLo, priceHi: g.priceHi,
      priceMin: widened ? dMin : g.priceMin, priceMax: widened ? dMax : g.priceMax,
      anchorMin: g.priceMin, anchorMax: g.priceMax,
      cw: g.cw || svg.clientWidth, ch: g.ch || svg.clientHeight,
    };
  };
  const localPoint = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };
  /** The RAW band the pixels are packed at right now (override or autoscale — geometry is the
   *  single truth either way). */
  const rawBand = (c: Geom): RawBand | null =>
    (Number.isFinite(c.priceLo) && Number.isFinite(c.priceHi) && c.priceHi > c.priceLo)
      ? { lo: c.priceLo, hi: c.priceHi } : null;

  /** Region tests (svg-local px). The price gutter = the AXIS side band beside the plot; the
   *  time strip = below the plot AND below any stacked indicator panes. */
  const inPlot = (c: Geom, p: { x: number; y: number }): boolean =>
    p.x >= c.padX && p.x <= c.cw - c.padR && p.y >= c.padT && p.y <= c.padT + c.chartH;
  const inPriceGutter = (c: Geom, p: { x: number; y: number }): boolean => {
    if (p.y < c.padT || p.y > c.padT + c.chartH) return false;
    return port.getAxisSide() === 'left' ? p.x >= 0 && p.x < c.padX : p.x > c.cw - c.padR && p.x <= c.cw;
  };
  const inTimeStrip = (c: Geom, p: { x: number; y: number }): boolean =>
    p.y > c.padT + c.chartH + port.getPaneH() && p.y <= c.ch && p.x >= c.padX && p.x <= c.cw - c.padR;

  /** The drag/wheel anchor price: the price under the cursor when flat, the band center when
   *  tilted (the flat y→price map is wrong on a tilted scene). Reads the NATURAL projection
   *  (anchorMin/anchorMax) — the transforms it feeds pivot the NATURAL rawBand (MED-1). */
  const anchorAt = (c: Geom, band: RawBand, y: number, mode: ScaleMode): number =>
    port.isTilted() ? bandCenterPrice(band, mode) : yToPrice(y, c.anchorMin, c.anchorMax, c.padT, c.chartH, mode);

  // ── wheel: Y zoom over the price gutter, alt+wheel in-plot (capture — claim before pan-zoom) ──
  function onWheel(e: WheelEvent): void {
    if (!e.deltaY || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;   // vertical-dominant only
    const c = coords(); if (!c) return;
    const p = localPoint(e);
    if (port.isBusy && port.isBusy()) return;                            // surface owned by a preview/morph/pan — no silent band pin (pass-4 F3)
    const overGutter = inPriceGutter(c, p);
    if (!overGutter && !(e.altKey && inPlot(c, p))) return;              // not ours — pan-zoom's event
    const band = rawBand(c); if (!band) return;
    e.preventDefault(); e.stopPropagation();
    const mode = port.getScaleMode();
    const px = Math.max(-WHEEL_PX_CLAMP, Math.min(WHEEL_PX_CLAMP, wheelPx(e.deltaY, e.deltaMode)));
    const z = zoomedBand(band, anchorAt(c, band, p.y, mode), Math.exp(px * Y_WHEEL_K), mode);   // scroll down (px>0) widens = zoom out
    if (z) port.setOverride(z.lo, z.hi);
  }

  // ── pointer: axis drags + shift box-zoom ──
  let drag: Drag | null = null;

  function onPointerDown(e: PointerEvent): void {
    if (e.button !== 0 || !e.isPrimary || drag) return;
    if (port.isBusy && port.isBusy()) return;                // no drags start while the surface is owned (pass-4 F3)
    const c = coords(); if (!c) return;
    const p = localPoint(e);
    let kind: DragKind | null = null;
    if (inPriceGutter(c, p)) kind = 'y-axis';
    else if (inTimeStrip(c, p)) kind = 'x-axis';
    else if (e.shiftKey && inPlot(c, p) && !port.isTilted() && !(port.isBlocked && port.isBlocked(e))) kind = 'box';
    if (!kind) return;
    const band = rawBand(c);
    if (kind === 'y-axis' && !band) return;
    const mode = port.getScaleMode();
    e.preventDefault();
    drag = {
      kind,
      pointerId: e.pointerId,
      startX: e.clientX, startY: e.clientY,
      pressBand: band || { lo: 0, hi: 1 },
      anchorPrice: band ? anchorAt(c, band, p.y, mode) : NaN,
      pressView: port.getView(),
      plotW: Math.max(1, c.cw - c.padX - c.padR),
      gutterH: c.chartH,
      active: false,
      local0: p,
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  }

  function onPointerMove(e: PointerEvent): void {
    if (!drag || e.pointerId !== drag.pointerId) return;   // a second finger's moves are not this drag's deltas
    const dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
    if (!drag.active && Math.abs(dx) <= DRAG_THRESHOLD_PX && Math.abs(dy) <= DRAG_THRESHOLD_PX) return;
    if (!drag.active) {
      drag.active = true;
      document.body.classList.add(drag.kind === 'box' ? 'chart-boxzoom' : 'chart-axis-scaling');
    }
    if (drag.kind === 'y-axis') {
      const z = draggedBandY(drag.pressBand, dy, drag.gutterH, drag.anchorPrice, port.getScaleMode());
      if (z) port.setOverride(z.lo, z.hi);
      else if (dy === 0) port.setOverride(drag.pressBand.lo, drag.pressBand.hi);   // back at the press point = the press band
    } else if (drag.kind === 'x-axis') {
      // anchor the RIGHT edge (trading convention): keep end, re-span from the press view
      const total = port.getTotal();
      const span0 = drag.pressView.end - drag.pressView.start;
      const factor = draggedSpanFactorX(dx, drag.plotW);
      const span = Math.max(port.minSpan, Math.min(total - 1, Math.round(span0 * factor)));
      const end = drag.pressView.end;
      port.setView(Math.max(0, end - span), end);
    } else {
      const p1 = localPoint(e);
      const x = Math.min(drag.local0.x, p1.x), y = Math.min(drag.local0.y, p1.y);
      boxRect.setAttribute('x', x.toFixed(1)); boxRect.setAttribute('y', y.toFixed(1));
      boxRect.setAttribute('width', Math.abs(p1.x - drag.local0.x).toFixed(1));
      boxRect.setAttribute('height', Math.abs(p1.y - drag.local0.y).toFixed(1));
      boxRect.removeAttribute('display');
    }
  }

  function onPointerUp(e: PointerEvent): void {
    if (drag && e.pointerId !== drag.pointerId) return;    // only the owning pointer's lift/cancel ends the drag (a foreign up would commit a never-selected box)
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
    document.body.classList.remove('chart-axis-scaling', 'chart-boxzoom');
    const d = drag; drag = null;
    boxRect.setAttribute('display', 'none');
    if (!d || !d.active) return;
    if (d.kind === 'box' && e.type === 'pointerup') {
      const c = coords(); if (!c) return;
      const p1 = localPoint(e);
      const sel = boxSelection(d.local0.x, d.local0.y, p1.x, p1.y, c, port.getScaleMode());
      if (!sel) return;
      // clamp like pan-zoom's zoomedView: span ∈ [minSpan, total−1], window inside the data
      const total = port.getTotal();
      if (total < 2) return;
      const span = Math.max(port.minSpan, Math.min(total - 1, sel.end - sel.start));
      let start = Math.max(0, Math.min(sel.start, total - 1 - span));
      // Y first (the override forces a full render), then the X window — one composite gesture
      port.setOverride(sel.band.lo, sel.band.hi);
      port.setView(start, start + span);
    }
    // a completed drag still emits a click — swallow it so click-layers don't fire (pan-zoom idiom)
    const swallow = (ce: Event) => { ce.stopPropagation(); ce.preventDefault(); };
    el.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => el.removeEventListener('click', swallow, { capture: true }), 0);
  }

  // ── double-click: back to autoscale (in-plot or on the price gutter). The pane-label
  //    dblclick handler stopPropagation()s before this bubble listener — composition-safe. ──
  function onDblClick(e: MouseEvent): void {
    if (port.isBusy && port.isBusy()) return;                // a mid-preview reset would silently drop the committed pin (pass-4 F3)
    const c = coords(); if (!c) return;
    const p = localPoint(e);
    if (inPlot(c, p) || inPriceGutter(c, p)) port.clearOverride();
  }

  el.addEventListener('wheel', onWheel, { passive: false, capture: true });
  el.addEventListener('pointerdown', onPointerDown);
  el.addEventListener('dblclick', onDblClick);

  return {
    dispose() {
      el.removeEventListener('wheel', onWheel, { capture: true } as EventListenerOptions);
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('dblclick', onDblClick);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      document.body.classList.remove('chart-axis-scaling', 'chart-boxzoom');
      boxRect.remove();
    },
  };
}
