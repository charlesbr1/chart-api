// src/chart-ui/widgets/touch.ts — the TOUCH gesture layer (Tier 2 Phase 6): pointer arbitration on top
// of the pan-zoom model. Single-finger drags already pan through chart-ui/pan-zoom.js's
// pointer handlers (and yield to the drawing layer via its isBlocked seam — same gates as
// the mouse); this module adds what pointers alone can't express:
//   · PINCH (2 touch pointers): orientation-agnostic anchored zoom — the finger-pair
//     distance ratio scales the time axis and the bar under the pair's midpoint stays
//     under it (the TradingView model; a vertical pinch zooms like a horizontal one).
//     A pure solver (pinchView) computes the window; a ratio≈1 two-finger drag falls out
//     as a pure translate. Pinch START cancels pan-zoom's in-flight press (port.cancelPan)
//     so the first finger's grab-pan can't fight the gesture.
//   · pinch → one finger lifted: hands off to a single-finger CONTINUATION pan (the
//     remaining finger keeps dragging the chart — no dead gesture until re-press).
//   · TWIST (the same 2 pointers, A2b): the finger-pair VECTOR's angle drives the 3D yaw when the
//     owner supplies the optional getYaw/setYaw port pair — composable with the zoom (distance and
//     angle are independent), behind an 8° engage DETENT so a plain pinch-zoom's angular jitter
//     never rotates the chart. Pure tracker (makeTwistTracker), node-tested. The pair is OPTIONAL
//     so a future twist-less surface can omit it; today's sole caller (createChart) always wires it
//     through the rotation activation machine, which no-ops it on lean/no-GPU instances.
//   · TAP (short, still, single, no tool armed): places the crosshair (port.onTap) — touch
//     has no hover, so the cross is tap-driven and sticky.
// The browser's own gestures stay off the surface via the host's `touch-action: none`.

import { readChartGeometry } from '../../chart-render/geometry.ts';

const TAP_MS = 350, TAP_SLOP_PX = 8;

/** The §5A chart geometry this layer reads back (the subset of CHART_GEOMETRY_FIELDS the
 * pixel↔bar map needs; readChartGeometry returns a Record<string, number>). */
interface ChartGeo {
  slot: number; padX: number; padR: number;
  viewStart: number; viewEnd: number; cw: number;
}

/** A clamped view window (bar indices), as fed to port.setView. */
interface View { start: number; end: number; }

/** Pure tap classifier (unit-tested): a press qualifies as a tap iff it was short,
 * stayed within the slop circle, and never grew a second pointer. */
export function isTap({ durMs, dx, dy, maxPointers }: { durMs: number; dx: number; dy: number; maxPointers: number }): boolean {
  return durMs <= TAP_MS && maxPointers === 1 && (dx * dx + dy * dy) <= TAP_SLOP_PX * TAP_SLOP_PX;
}

/**
 * The pinch solver (PURE) — the TradingView model, orientation-agnostic: the finger-pair
 * DISTANCE ratio scales the time axis (a vertical pinch zooms exactly like a horizontal
 * one), and the bar anchored under the pair's MIDPOINT at gesture start stays under the
 * midpoint as it drifts (so a ratio≈1 two-finger drag is a pure translate).
 * Bar-centre convention: x = padX + (bar - start + 0.5) * slot.
 * Returns null on a degenerate gesture (collapsed pair / exploded zoom-out): the caller
 * holds the current view.
 */
export function pinchView(g: {
  d0: number; d1: number;            // finger-pair distance at start / now (px)
  xMid: number;                      // the pair midpoint's CURRENT plot x
  bMid: number;                      // the bar under the midpoint at gesture START
  slot0: number;                     // px/bar at gesture start
  padX: number; plotW: number; total: number;
}): { start: number; end: number } | null {
  if (!(g.d0 > 1) || !(g.d1 > 1) || !(g.slot0 > 0)) return null;
  const slot = g.slot0 * (g.d1 / g.d0);          // spread → bigger slot → fewer bars = zoom IN
  const nBars = g.plotW / slot;
  if (!(nBars >= 1) || nBars > g.total * 4) return null;       // exploded zoom-out — hold (clampView caps the rest)
  const start = g.bMid + 0.5 - (g.xMid - g.padX) / slot;
  return { start: Math.round(start), end: Math.round(start + nBars - 1) };
}

// ── the TWIST half of the pinch (A2b — pinch-to-rotate): the finger-pair VECTOR's angle → yaw ──

/** Signed angle (degrees) of the finger-pair vector a→b. Coincident points → 0 (atan2(0,0) = 0). */
export function pairAngleDeg(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
}

/** Wrap a degree delta to [−180, 180) — the increment between two CONSECUTIVE pair angles, so a
 *  pair rotating through the atan2 seam (±180°) accumulates continuously instead of glitching ±360.
 *  (An exact 180° single-step increment is inherently sign-ambiguous; this maps it to −180. Real
 *  per-frame twist increments are a few degrees, so the boundary never bites in practice.) */
export function wrapDeg180(d: number): number {
  return ((d + 540) % 360) - 180;
}

/** How far the pair must twist before rotation ENGAGES (anti-jitter: a plain pinch-zoom's angular
 *  noise stays well under this; a deliberate twist crosses it in a beat). */
export const TWIST_DETENT_DEG = 8;

/**
 * The two-finger TWIST tracker (PURE state machine — node-tested): feed the pair angle at gesture
 * start, then per move; `move` returns the yaw DELTA to apply. 0 until the CUMULATIVE twist passes
 * the engage detent; once engaged it stays engaged for the gesture (hysteresis) and tracks 1:1 with
 * a FIXED offset = the detent at the ENGAGE sign — subtracting a fixed offset (not sign(cum)·detent)
 * keeps the output continuous both at engage (no jump) and through later 0-crossings (a live sign
 * would step ±2·detent there). Wrap-safe via incremental wrapDeg180.
 * @param detentDeg  engage threshold (degrees); default TWIST_DETENT_DEG
 */
export function makeTwistTracker(detentDeg: number = TWIST_DETENT_DEG): {
  start: (angDeg: number) => void;
  move: (angDeg: number) => number;
  engaged: () => boolean;
} {
  let last = 0, cum = 0, offset: number | null = null;
  return {
    start(angDeg) { last = angDeg; cum = 0; offset = null; },
    move(angDeg) {
      cum += wrapDeg180(angDeg - last);
      last = angDeg;
      if (offset === null && Math.abs(cum) > detentDeg) offset = Math.sign(cum) * detentDeg;
      return offset === null ? 0 : cum - offset;
    },
    engaged: () => offset !== null,
  };
}

export function attachTouch(el: HTMLElement, svg: SVGSVGElement, port: {
  setView: (s: number, e: number) => void; getTotal: () => number;
  isToolActive: () => boolean;
  cancelPan: () => void; onTap: (p: { clientX: number; clientY: number }) => void;
  // A2b pinch-to-rotate (optional pair — BOTH or neither): the pinch's TWIST drives the 3D yaw.
  // yaw0 is captured at pinch start; past the engage detent the target = yaw0 + tracked delta.
  // The consumer's setter owns clamping + change events (the chart routes api.set3DYaw).
  getYaw?: () => number; setYaw?: (deg: number) => void;
}): { dispose: () => void } {
  const pts = new Map<number, { x: number; y: number }>();
  let pinch: { idA: number; idB: number; d0: number; bMid: number; slot0: number; tw: ReturnType<typeof makeTwistTracker> | null; yaw0: number } | null = null;      // the gesture-start reference frame (+ the twist tracker when the port rotates)
  let pan1: { id: number; bar: number } | null = null;       // { id, bar } — post-pinch single-finger continuation
  let press: { id: number; t0: number; x0: number; y0: number; maxPointers: number } | null = null;      // tap bookkeeping: { id, t0, x0, y0, maxPointers }
  let raf = 0;
  let pending: View | null = null;

  const geo = (): ChartGeo | null => {
    const g = readChartGeometry(svg);   // a Record<string, number> bag; ChartGeo is the read subset
    return g ? { slot: g.slot, padX: g.padX, padR: g.padR, viewStart: g.viewStart, viewEnd: g.viewEnd, cw: g.cw } : null;
  };
  const localX = (clientX: number) => {
    const r = svg.getBoundingClientRect();
    return r.width ? ((clientX - r.left) / r.width) * (svg.viewBox.baseVal.width || svg.clientWidth) : 0;
  };
  const barAt = (c: ChartGeo, x: number) => c.viewStart + (x - c.padX) / c.slot - 0.5;
  const plotW = (c: ChartGeo) => (c.cw || svg.clientWidth) - c.padX - c.padR;

  function flush() {
    raf = 0;
    if (!pending) return;
    port.setView(pending.start, pending.end);
    pending = null;
  }
  const queueView = (v: View) => { pending = v; if (!raf) raf = requestAnimationFrame(flush); };

  const dist = (p: { x: number; y: number }, q: { x: number; y: number }) => Math.hypot(q.x - p.x, q.y - p.y);

  function startPinch() {
    const c = geo();
    if (!c || !Number.isFinite(c.slot) || !(c.slot > 0)) return;
    const [a, b] = [...pts.entries()];
    port.cancelPan();                          // the first finger's grab-pan yields to the pinch
    const twistable = !!(port.getYaw && port.setYaw);   // the optional rotate pair — createChart wires it iff config.twist3D !== false (the editor opts out: flat-only authoring)
    const tw = twistable ? makeTwistTracker() : null;
    if (tw) tw.start(pairAngleDeg(a[1], b[1]));
    pinch = {
      idA: a[0], idB: b[0],
      d0: dist(a[1], b[1]),
      bMid: barAt(c, localX((a[1].x + b[1].x) / 2)),
      slot0: c.slot,
      tw, yaw0: twistable ? (port.getYaw as () => number)() : 0,
    };
    pan1 = null;
  }

  function onDown(e: PointerEvent) {
    if (e.pointerType !== 'touch') return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) press = { id: e.pointerId, t0: performance.now(), x0: e.clientX, y0: e.clientY, maxPointers: 1 };
    else if (press) press.maxPointers = Math.max(press.maxPointers, pts.size);
    if (pts.size === 2) startPinch();
    else if (pts.size > 2) { pinch = null; pan1 = null; }       // 3+ fingers: hold
  }

  function onMove(e: PointerEvent) {
    if (e.pointerType !== 'touch' || !pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const A = pinch && pts.get(pinch.idA), B = pinch && pts.get(pinch.idB);
    if (pinch && A && B) {
      const c = geo();
      if (!c) return;
      const v = pinchView({
        d0: pinch.d0, d1: dist(A, B),
        xMid: localX((A.x + B.x) / 2), bMid: pinch.bMid, slot0: pinch.slot0,
        padX: c.padX, plotW: plotW(c), total: port.getTotal(),
      });
      if (v) queueView(v);
      // TWIST → yaw (composes with the zoom: distance and pair-angle are independent). Every
      // engaged move re-targets — including a delta back through 0 — so the plane follows the
      // fingers 1:1 past the detent; the consumer's setter clamps + emits its change event.
      // Degenerate pair (<1px — the same floor pinchView bails on): the angle of a near-coincident
      // pair is noise (a ±0.5px wobble swings atan2 arbitrarily) — skip the frame ENTIRELY (the
      // tracker's `last` stays at the previous valid angle, keeping increments meaningful).
      if (pinch.tw && dist(A, B) > 1) {
        const dYaw = pinch.tw.move(pairAngleDeg(A, B));
        if (pinch.tw.engaged()) (port.setYaw as (deg: number) => void)(pinch.yaw0 + dYaw);
      }
    } else if (pan1 && e.pointerId === pan1.id) {
      const c = geo();
      if (!c || !(c.slot > 0)) return;
      // translate so the anchored bar follows the finger (slot unchanged)
      const start = pan1.bar + 0.5 - (localX(e.clientX) - c.padX) / c.slot;
      const span = c.viewEnd - c.viewStart;
      queueView({ start: Math.round(start), end: Math.round(start) + span });
    }
  }

  function onUp(e: PointerEvent) {
    if (e.pointerType !== 'touch') return;
    const had = pts.delete(e.pointerId);
    if (!had) return;
    if (pinch && (e.pointerId === pinch.idA || e.pointerId === pinch.idB)) {
      pinch = null;
      if (pts.size === 1) {                    // hand off to the continuation pan
        const c = geo();
        const [id, p] = [...pts.entries()][0];
        if (c && c.slot > 0) pan1 = { id, bar: barAt(c, localX(p.x)) };
      }
    }
    if (pan1 && e.pointerId === pan1.id) pan1 = null;
    if (press && e.pointerId === press.id) {
      const tap = isTap({
        durMs: performance.now() - press.t0,
        dx: e.clientX - press.x0, dy: e.clientY - press.y0,
        maxPointers: press.maxPointers,
      });
      press = null;
      if (tap && e.type === 'pointerup' && !port.isToolActive()) port.onTap({ clientX: e.clientX, clientY: e.clientY });
    }
    if (!pts.size) { pinch = null; pan1 = null; }
  }

  el.addEventListener('pointerdown', onDown);
  el.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
  return {
    dispose() {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      if (raf) cancelAnimationFrame(raf);
      pts.clear(); pinch = null; pan1 = null; press = null;
    },
  };
}
