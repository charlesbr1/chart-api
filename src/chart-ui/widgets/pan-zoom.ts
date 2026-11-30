// src/chart-ui/widgets/pan-zoom.ts — the shared pan/zoom/fit GESTURE MODEL (Tier 2 Phase 1a): pure view
// math (exported, node-tested) + a DOM binder generalizing the editor's chartPress / onChartWheel
// / zoomAround / animateView (editor.js — the P7d migration source). The SOTA trackpad model:
// pinch (ctrl/⌘+wheel) and a plain vertical wheel ZOOM on the cursor; a two-finger horizontal
// swipe (or shift+wheel) PANS the time axis; an axis lock with hysteresis keeps a diagonal
// swipe from oscillating pan↔zoom. Grab-drag pans after a 4px threshold.
//
// DI port: { getView, setView, getTotal, minSpan } — the binder never touches the chart's
// store directly; setView feeds the owner's clamped dispatch. Per-event pixel→bar mapping
// reads the svg's stamped §5A geometry via the pure chart-render cores (call-time, like every
// chart-ui consumer). The OWNER renders (rAF-coalesced) on view changes — the binder only
// mutates the view.

import { readChartGeometry, pixelToBarLegacy } from '../../chart-render/geometry.ts';

interface View { start: number; end: number; }
interface Press { pointerId: number; startX: number; startY: number; startView: View; slot: number; panActive: boolean; horizOnly: boolean; suppressed: boolean; }

export const WHEEL_LINE_PX = 16, WHEEL_PAGE_PX = 400; // deltaMode 1 (lines) / 2 (pages) → pixels (exported: wheelPx's test contract)
const ZOOM_PX_CLAMP = 120;   // cap one event's vertical magnitude so a flick/page-wheel can't jump-zoom
const PAN_PX_CLAMP = 240;    // same idea for pan: a rare page-wheel can't teleport the view
const ZOOM_WHEEL_K = 0.0015; // exp zoom sensitivity: ~20% at a standard 120-unit notch
const WHEEL_GAP_MS = 140;    // quiet gap that ends a gesture (resets the axis lock + pan remainder)
const WHEEL_AXIS_HYST = 2;   // mid-gesture axis switch needs the perpendicular delta to dominate this ×
const DRAG_THRESHOLD_PX = 4; // grab-drag activates past this motion (a sub-4px press stays a tap)

/**
 * deltaMode-normalized wheel pixels.
 */
export function wheelPx(delta: number, mode: number): number {
  return mode === 1 ? delta * WHEEL_LINE_PX : mode === 2 ? delta * WHEEL_PAGE_PX : delta;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * Re-span the window by `factor` keeping `centerBar` fixed under the cursor (the editor's
 * zoomAround). Returns the new view, or null at the zoom floor/ceiling (don't let rounding
 * drift the anchor by a bar).
 */
export function zoomedView(view: View, total: number, centerBar: number, factor: number, minSpan: number): View | null {
  if (total < 2) return null;
  const span = view.end - view.start;
  if (span <= 0) return null;                  // degenerate input view → NaN ratio otherwise (public contract: View|null)
  const newSpan = clamp(Math.round(span * factor), Math.min(minSpan, total - 1), total - 1);
  if (newSpan === span) return null;
  const ratio = (centerBar - view.start) / span;
  let ns = Math.round(centerBar - newSpan * ratio);
  let ne = ns + newSpan;
  if (ns < 0) { ne -= ns; ns = 0; }
  if (ne >= total) { ns -= (ne - (total - 1)); ne = total - 1; }
  return { start: Math.max(0, ns), end: Math.min(total - 1, ne) };
}

/**
 * Shift a window by `barShift` bars, span-preserving and clamped into the data (the editor's
 * grab-drag/wheel-pan clamp; the lo of the end-clamp is capped at total-1 so a window near
 * the series end degrades instead of inverting).
 */
export function shiftedView(view: View, total: number, barShift: number, minSpan: number): View {
  let ns = view.start + barShift, ne = view.end + barShift;
  if (ns < 0) { ne -= ns; ns = 0; }
  if (ne >= total) { ns -= (ne - (total - 1)); ne = total - 1; }
  ns = clamp(ns, 0, Math.max(0, total - 2));
  ne = clamp(ne, Math.min(ns + minSpan, total - 1), total - 1);
  return { start: ns, end: ne };
}

/**
 * Wheel gesture axis lock: commit to the dominant axis, but let a CLEAR direction change
 * switch mid-stream — only flip when the perpendicular delta dominates ≥hyst×, so a wobbly
 * diagonal holds its axis (no pan↔zoom flicker) yet a horizontal swipe right after a
 * vertical zoom isn't stuck zooming.
 */
export function nextWheelAxis(current: 'x' | 'y' | null, dx: number, dy: number, hyst: number = WHEEL_AXIS_HYST): 'x' | 'y' {
  const want = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
  if (!current) return want;
  if (want !== current) {
    const along = current === 'x' ? Math.abs(dx) : Math.abs(dy);
    const perp = current === 'x' ? Math.abs(dy) : Math.abs(dx);
    if (perp > along * hyst) return want;
  }
  return current;
}

/**
 * svg-local point from a pointer/wheel event (the editor's svgPointFromEvent).
 */
function svgPoint(svg: SVGSVGElement, e: { clientX: number, clientY: number }): { x: number, y: number } {
  const rect = svg.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0 };
  const vb = svg.viewBox && svg.viewBox.baseVal;
  const W = vb && vb.width ? vb.width : svg.clientWidth;
  const H = vb && vb.height ? vb.height : svg.clientHeight;
  return { x: ((e.clientX - rect.left) / rect.width) * W, y: ((e.clientY - rect.top) / rect.height) * H };
}

/**
 * Bind the gesture model onto a chart surface.
 * @param el   the listener target (the chart host; wheel + grab both land here)
 * @param svg  the rendered chart (stamped §5A geometry = the pixel↔bar map)
 * @param port
 *   isBlocked (optional): a press another interaction layer will claim (an armed drawing
 *   tool, a hovered/dragged annotation) — the grab-pan yields; wheel stays unaffected.
 *   horizontalPanOnly (optional): when it returns true (the 3D tilt mode shares this host
 *   with a vertical rotate-drag), only a HORIZONTAL-dominant grab pans — a vertical-dominant
 *   press is the other layer's tilt gesture and never pans, decided ONCE per press. Wheel
 *   zoom/pan is unaffected.
 */
export function attachPanZoom(el: HTMLElement, svg: SVGSVGElement, port: {
  getView: () => View, setView: (start: number, end: number) => void,
  getTotal: () => number, minSpan: number,
  isBlocked?: (e?: PointerEvent) => boolean,
  horizontalPanOnly?: () => boolean,
}): {
  zoomAround: (centerBar: number, factor: number) => void,
  panBy: (bars: number) => void,
  animateTo: (target: View, dur?: number) => void,
  cancelPress: () => void,
  dispose: () => void,
} {
  const coords = () => {
    const g = readChartGeometry(svg);
    return (g && Number.isFinite(g.padX)) ? g : null;
  };

  let panAccum = 0;          // fractional-bar remainder so sub-bar touchpad deltas accumulate
  let wheelAxis = (null as 'x' | 'y' | null);
  let wheelGapTimer = (0 as ReturnType<typeof setTimeout> | 0);
  let press = (null as Press | null);          // active grab-drag {startX, startY, startView, slot, panActive}
  let fitRaf = 0;            // in-flight fit/recenter tween

  function cancelFit() { if (fitRaf) { cancelAnimationFrame(fitRaf); fitRaf = 0; } }

  function zoomAround(centerBar: number, factor: number) {
    const z = zoomedView(port.getView(), port.getTotal(), centerBar, factor, port.minSpan);
    if (z) port.setView(z.start, z.end);
  }
  function panBy(bars: number) {
    if (!bars) return;
    const v = shiftedView(port.getView(), port.getTotal(), bars, port.minSpan);
    port.setView(v.start, v.end);
  }
  // Wheel-pan in pixels with the fractional accumulator. Surface-scroll sign (swipe-left /
  // +dx → forward in time) — the grab-drag below is content-grab (drag-right → backward).
  function panByWheelPx(dxPx: number, slot: number) {
    if (!slot) return;
    panAccum += clamp(dxPx, -PAN_PX_CLAMP, PAN_PX_CLAMP) / slot;
    const whole = Math.trunc(panAccum);
    if (!whole) return;
    panAccum -= whole;
    const before = port.getView();
    panBy(whole);
    const after = port.getView();
    if (after.start === before.start && after.end === before.end) panAccum = 0; // pinned at a bound — drop the remainder
  }

  function onWheel(e: WheelEvent) {
    e.preventDefault();
    if (!e.deltaX && !e.deltaY) return; // a no-scroll wheel tick (e.g. a modifier press) — don't even cancel a tween
    cancelFit();
    const c = coords(); if (!c) return;
    // Modifiers override THIS event only (releasing returns to the heuristic).
    let axis: 'x' | 'y';
    if (e.ctrlKey || e.metaKey) axis = 'y';
    else if (e.shiftKey) axis = 'x';
    else axis = wheelAxis = nextWheelAxis(wheelAxis, e.deltaX, e.deltaY);
    clearTimeout(wheelGapTimer);
    wheelGapTimer = setTimeout(() => { wheelAxis = null; panAccum = 0; }, WHEEL_GAP_MS);
    if (axis === 'x') {
      // Pan needs no cursor anchor → it works even over the price-axis gutter. shift+wheel on
      // a mouse carries the scroll on deltaY (no deltaX); a trackpad swipe uses deltaX.
      const dx = e.shiftKey ? (e.deltaX || e.deltaY) : e.deltaX;
      panByWheelPx(wheelPx(dx, e.deltaMode), c.slot);
    } else {
      // Zoom anchors on the bar under the cursor → require the pointer inside the plot horizontally.
      const local = svgPoint(svg, e);
      const cw = c.cw || svg.clientWidth;
      if (local.x < c.padX || local.x > cw - c.padR) return;
      const px = clamp(wheelPx(e.deltaY, e.deltaMode), -ZOOM_PX_CLAMP, ZOOM_PX_CLAMP);
      zoomAround(pixelToBarLegacy(local.x, c.viewStart, c.padX, c.slot), Math.exp(px * ZOOM_WHEEL_K)); // px<0 (scroll up) → factor<1 → zoom in
      panAccum = 0;
    }
  }

  function onPointerDown(e: PointerEvent) {
    if (e.button !== 0 || !e.isPrimary || press) return;
    if (port.isBlocked && port.isBlocked(e)) return;            // another layer owns this press (drawings / editor handles+chrome)
    const c = coords(); if (!c) return;
    const local = svgPoint(svg, e);
    const cw = c.cw || svg.clientWidth;
    if (local.x < c.padX || local.x > cw - c.padR) return;
    if (local.y < c.padT || local.y > c.padT + c.chartH) return;
    cancelFit();
    press = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, startView: port.getView(), slot: c.slot, panActive: false,
      horizOnly: !!(port.horizontalPanOnly && port.horizontalPanOnly()), suppressed: false };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
  }
  function onPointerMove(e: PointerEvent) {
    if (!press || e.pointerId !== press.pointerId) return;   // window-level: a second finger's moves are not this drag's deltas (the xy-scale ownership rule)
    const dx = e.clientX - press.startX, dy = e.clientY - press.startY;
    if (!press.panActive && (Math.abs(dx) > DRAG_THRESHOLD_PX || Math.abs(dy) > DRAG_THRESHOLD_PX)) {
      press.panActive = true;
      // shared-host arbitration: when another layer claims vertical-dominant drags (the 3D tilt
      // gesture), a vertical-dominant press is theirs — decide ONCE so a later horizontal drift
      // can't start panning mid-rotation (matches controls-3d's axis lock: |dy|>|dx| ⇒ tilt).
      press.suppressed = press.horizOnly && Math.abs(dy) > Math.abs(dx);
      if (!press.suppressed) document.body.classList.add('chart-dragging');
    }
    if (!press.panActive || press.suppressed) return;
    // content-grab: total-dx based (not incremental) so the view tracks the press anchor exactly
    const barShift = -Math.round(dx / press.slot);
    const v = shiftedView(press.startView, port.getTotal(), barShift, port.minSpan);
    port.setView(v.start, v.end);
  }
  function onPointerUp(e?: PointerEvent) {
    // only the OWNING pointer's lift/cancel ends the grab (a foreign up would end the pan and
    // swallow a click the user never completed); dispose calls with no event = force-teardown
    if (press && e && e.pointerId !== press.pointerId) return;
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
    const panned = !!(press && press.panActive && !press.suppressed);
    press = null;
    document.body.classList.remove('chart-dragging');
    // a completed grab-pan still emits a browser `click` — swallow that ONE click in the
    // capture phase so a click-driven layer (drawing tools) can't place a point on release.
    // The click (if any) fires synchronously after pointerup; if the release landed OUTSIDE
    // the element NO click follows — drop the trap on the next tick so it can't eat a later
    // legitimate click.
    if (panned) {
      const swallow = (ce: Event) => { ce.stopPropagation(); ce.preventDefault(); };
      el.addEventListener('click', swallow, { capture: true, once: true });
      setTimeout(() => el.removeEventListener('click', swallow, { capture: true }), 0);
    }
  }

  // Smooth recenter: ease-in-out tween of the view to `target` (the editor's animateView).
  // Cancel-safe (a new call or any user gesture supersedes it); reduced-motion jumps.
  function animateTo(target: View, dur: number = 380) {
    cancelFit();
    if (!target) return;
    const from = port.getView();
    const reduce = (() => { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; } })();
    if (reduce || (from.start === target.start && from.end === target.end)) { port.setView(target.start, target.end); return; }
    const t0 = performance.now();
    const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / dur);
      const k = ease(p);
      port.setView(Math.round(from.start + (target.start - from.start) * k),
                   Math.round(from.end + (target.end - from.end) * k));
      fitRaf = p < 1 ? requestAnimationFrame(tick) : 0;
    };
    fitRaf = requestAnimationFrame(tick);
  }

  el.addEventListener('wheel', onWheel, { passive: false });
  el.addEventListener('pointerdown', onPointerDown);

  return {
    zoomAround, panBy, animateTo,
    /** Abort the in-flight grab WITHOUT the release click-trap (a pinch's second finger
     * takes over the gesture — chart-ui/touch.js calls this at pinch start). */
    cancelPress() {
      cancelFit();                             // a pinch never wants an in-flight fit tween ticking under it
      if (!press) return;
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
      press = null;
      document.body.classList.remove('chart-dragging');
    },
    dispose() {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('pointerdown', onPointerDown);
      onPointerUp();                 // also strips the window listeners of an in-flight drag
      clearTimeout(wheelGapTimer);
      cancelFit();
    },
  };
}
