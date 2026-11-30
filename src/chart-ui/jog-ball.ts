// src/chart-ui/jog-ball.ts — a TRACKBALL for 3D chart rotation: a polished metal sphere (same theme as the
// jog-wheel) you grab and spin on TWO axes — drag / 2-finger swipe → PITCH (vertical) + YAW (horizontal).
// A wireframe globe (meridians + parallels, mint equator + prime-meridian) rotates with the orientation so
// it reads as a real ball; a specular highlight + a mint pole-dot + a mint rim (when tilted) finish it.
//
// Talks to a uniform ROTATION PORT (shared by the wheel/ball/roulette styles via rot-widget-registry):
//   { getPitch():deg, getYaw():deg, onOrient(pitch, yaw) }   (the host clamps both axes + drives the camera)
// Returns { root, sync(), dispose() }: sync() re-reads the port (external '3dRotationChange' → repaint).
// Canvas-rendered (the sphere gradient + per-frame wireframe); DPR-aware; jsdom-safe (guards 2D ctx/rAF).

const DEG = Math.PI / 180;
const ROT_PER_PX = 0.6;      // drag sensitivity (°/px) — ~spin feel
const WHEEL_STEP = 0.25;     // trackpad: ° per wheel-delta unit
const WHEEL_MAX = 6;         // …but cap one wheel event at ±6° (tames chunky mouse-notch deltas)
const KEY_STEP = 3, KEY_BIG = 15, RETURN_MS = 320;
const TAP_SLOP = 6, DBLTAP_MS = 320;
const reduceMotion = () => { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_e) { return false; } };

/** a live pointer-drag: start screen pos (x,y) + the pitch/yaw at grab (p,yw), plus tap/touch flags */
interface DragState { x: number, y: number, p: number, yw: number, moved: boolean, touch: boolean }
export function makeJogBall(
  port: { getPitch: () => number, getYaw: () => number, onOrient: (pitch: number, yaw: number) => void },
  opts?: { size?: number, label?: string, min?: number, max?: number }
): { root: HTMLElement, sync: () => void, dispose: () => void } {
  const o = opts || {};
  const SIZE = o.size || 96;
  const VMIN = Number.isFinite(o.min) ? o.min : -88, VMAX = Number.isFinite(o.max) ? o.max : 88;   // pitch (dominant axis) backs the slider value
  const root = document.createElement('div');
  root.className = 'chart-3d-ball';
  const canvas = document.createElement('canvas');
  canvas.className = 'chart-3d-ball-canvas';
  canvas.setAttribute('role', 'slider');
  canvas.setAttribute('aria-roledescription', 'boule de rotation à deux axes');   // not a 1-axis slider: AT reads "inclinaison X°, pivot Y°" via aria-valuetext
  canvas.setAttribute('tabindex', '0');
  canvas.setAttribute('aria-valuemin', String(VMIN));   // role=slider needs a backing numeric value (pitch); valuetext adds the 2-axis prose
  canvas.setAttribute('aria-valuemax', String(VMAX));
  canvas.setAttribute('aria-label', o.label || 'Rotation 3D — boule : glisser pour incliner et pivoter (2 axes)');
  root.appendChild(canvas);
  const readout = document.createElement('div');
  readout.className = 'chart-3d-ball-readout';
  readout.setAttribute('aria-hidden', 'true');
  root.appendChild(readout);

  const ctx = (() => { try { return canvas.getContext('2d'); } catch (_e) { return null; } })();
  const dpr = () => (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  let lastDpr = 0;
  function size() {
    const d = dpr();
    if (d === lastDpr) return;            // only rebuild the backing store on a REAL DPR change (cheap from sync())
    lastDpr = d;
    canvas.width = SIZE * d; canvas.height = SIZE * d;
    canvas.style.width = SIZE + 'px'; canvas.style.height = SIZE + 'px';
    if (ctx) { ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.scale(d, d); }
  }
  size();

  // theme mint: getComputedStyle is EMPTY on a detached root (construction runs before append), so resolve it
  // LAZILY on the first paint after attach — cached once resolved so paint() stays allocation-light. The
  // fallback matches the canonical palette (--mint-rgb), so the very first frame is already on-theme.
  function cssVar(name: string): string { try { return getComputedStyle(root).getPropertyValue(name).trim(); } catch (_e) { return ''; } }
  let mintRgb = '34, 211, 163', mintOk = false;
  function resolveMint() { if (mintOk) return; const v = cssVar('--mint-rgb'); if (v) { mintRgb = v; mintOk = true; } }

  const R = SIZE / 2 - 4, CX = SIZE / 2, CY = SIZE / 2;
  // rotate a unit point by yaw (around vertical) then pitch (around horizontal), matching the camera's R.
  /** @param p  unit point [x,y,z] @param pitch  radians @param yaw  radians @returns the rotated [x,y,z] */
  function rot(p: number[], pitch: number, yaw: number): number[] {
    const cyw = Math.cos(yaw), syw = Math.sin(yaw);
    const x = p[0] * cyw + p[2] * syw, y = p[1], z = -p[0] * syw + p[2] * cyw;
    const cp = Math.cos(pitch), sp = Math.sin(pitch);
    return [x, y * cp - z * sp, y * sp + z * cp];
  }
  /**
   * @param getP  parametric unit-sphere point for t∈[a,b]
   * @param n  segment count @param a @param b  param range
   * @param pitch  radians @param yaw  radians @param mint  draw in the mint accent
   */
  function polyline(getP: (t: number) => number[], n: number, a: number, b: number, pitch: number, yaw: number, mint: boolean) {
    if (!ctx) return;
    let prev: { sx: number, sy: number, f: boolean, z: number } | null = null;
    for (let i = 0; i <= n; i++) {
      const t = a + (b - a) * i / n, P = rot(getP(t), pitch, yaw);
      const sx = CX + R * P[0], sy = CY - R * P[1], front = P[2] >= -0.02;
      if (prev && front && prev.f) {
        const op = Math.max(0, Math.min(1, ((P[2] + prev.z) / 2 + 0.15)));
        ctx.beginPath(); ctx.moveTo(prev.sx, prev.sy); ctx.lineTo(sx, sy);
        ctx.strokeStyle = mint ? 'rgba(' + mintRgb + ',' + (0.3 + 0.6 * op).toFixed(2) + ')' : 'rgba(220,228,240,' + (0.05 + 0.32 * op).toFixed(2) + ')';
        ctx.lineWidth = mint ? 1.5 : 1; ctx.stroke();
      }
      prev = { sx, sy, f: front, z: P[2] };
    }
  }
  function paint() {
    const pitch = port.getPitch() * DEG, yaw = port.getYaw() * DEG;
    const active = Math.abs(port.getPitch()) + Math.abs(port.getYaw()) >= 1;
    root.classList.toggle('chart-3d-ball--on', active);
    readout.textContent = Math.round(port.getPitch()) + '° · ' + Math.round(port.getYaw()) + '°';
    canvas.setAttribute('aria-valuenow', String(Math.round(port.getPitch())));   // the slider's backing value = pitch (dominant axis)
    canvas.setAttribute('aria-valuetext', 'inclinaison ' + Math.round(port.getPitch()) + '°, pivot ' + Math.round(port.getYaw()) + '°');
    if (!ctx) return;
    resolveMint();
    ctx.clearRect(0, 0, SIZE, SIZE);
    // soft cast shadow
    ctx.save(); ctx.beginPath(); ctx.ellipse(CX, CY + R + 3, R * 0.7, R * 0.16, 0, 0, 7); ctx.fillStyle = 'rgba(0,0,0,0.32)'; ctx.fill(); ctx.restore();
    // metal sphere body (lit upper-left)
    const g = ctx.createRadialGradient(CX - R * 0.36, CY - R * 0.42, R * 0.05, CX, CY, R * 1.08);
    g.addColorStop(0, '#414b5e'); g.addColorStop(0.45, '#1b212c'); g.addColorStop(1, '#080b11');
    ctx.beginPath(); ctx.arc(CX, CY, R, 0, 7); ctx.fillStyle = g; ctx.fill();
    // wireframe globe (clipped to the sphere)
    ctx.save(); ctx.beginPath(); ctx.arc(CX, CY, R, 0, 7); ctx.clip();
    for (let lat = -60; lat <= 60; lat += 30) { const L = lat * DEG; polyline((lon: number) => { const cl = Math.cos(L); return [cl * Math.sin(lon), Math.sin(L), cl * Math.cos(lon)]; }, 80, 0, 2 * Math.PI, pitch, yaw, lat === 0); }
    for (let lon = 0; lon < 180; lon += 30) { const Lo = lon * DEG; polyline((la: number) => { const cl = Math.cos(la); return [cl * Math.sin(Lo), Math.sin(la), cl * Math.cos(Lo)]; }, 60, -Math.PI / 2, Math.PI / 2, pitch, yaw, lon === 0); }
    ctx.restore();
    // specular highlight
    const s = ctx.createRadialGradient(CX - R * 0.4, CY - R * 0.46, 0, CX - R * 0.4, CY - R * 0.46, R * 0.6);
    s.addColorStop(0, 'rgba(255,255,255,0.42)'); s.addColorStop(0.5, 'rgba(255,255,255,0.07)'); s.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.beginPath(); ctx.arc(CX, CY, R, 0, 7); ctx.fillStyle = s; ctx.fill();
    // north-pole orientation marker
    const np = rot([0, 1, 0], pitch, yaw);
    if (np[2] >= -0.05) { ctx.beginPath(); ctx.arc(CX + R * np[0], CY - R * np[1], 3.2, 0, 7); ctx.fillStyle = 'rgb(' + mintRgb + ')'; ctx.fill(); ctx.strokeStyle = 'rgba(255,255,255,0.5)'; ctx.lineWidth = 1; ctx.stroke(); }
    // rim (mint when tilted)
    ctx.beginPath(); ctx.arc(CX, CY, R, 0, 7); ctx.lineWidth = 1.5; ctx.strokeStyle = active ? 'rgba(' + mintRgb + ',0.5)' : 'rgba(255,255,255,0.12)'; ctx.stroke();
  }

  // ── eased return to flat (double-click / double-tap) ──
  let anim = 0;
  function cancelAnim() { if (anim && typeof window !== 'undefined' && window.cancelAnimationFrame) window.cancelAnimationFrame(anim); anim = 0; }
  function animateToFlat() {
    cancelAnim();
    const raf = (typeof window !== 'undefined') && window.requestAnimationFrame;
    if (typeof raf !== 'function' || reduceMotion()) { port.onOrient(0, 0); paint(); return; }   // no rAF (jsdom) OR reduced-motion → jump to flat
    const p0 = port.getPitch(), y0 = port.getYaw(); let t0 = 0;
    const ease = (t: number) => 1 - Math.pow(1 - t, 3);
    /** @param ts  rAF timestamp (ms) */
    const tick = (ts: number) => { if (!t0) t0 = ts; const k = Math.min(1, (ts - t0) / RETURN_MS), e = ease(k); port.onOrient(p0 * (1 - e), y0 * (1 - e)); paint(); anim = k < 1 ? raf(tick) : 0; };
    anim = raf(tick);
  }

  // ── drag = 2-axis spin (dy → pitch, dx → yaw) ──
  let drag = (null as DragState | null), lastTapAt = -1e9;
  const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : 0);
  function onDown(e: PointerEvent) {
    if (e.button != null && e.button !== 0) return;
    cancelAnim();
    drag = { x: e.clientX, y: e.clientY, p: port.getPitch(), yw: port.getYaw(), moved: false, touch: e.pointerType === 'touch' };
    canvas.setPointerCapture && e.pointerId != null && canvas.setPointerCapture(e.pointerId);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    e.preventDefault();
  }
  function onMove(e: PointerEvent) {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) > TAP_SLOP || Math.abs(dy) > TAP_SLOP) drag.moved = true;
    // drag UP (dy<0) → +pitch (reveal tops); drag RIGHT → +yaw — both axes in ONE host pass
    port.onOrient(drag.p - dy * ROT_PER_PX, drag.yw + dx * ROT_PER_PX);
    paint();
  }
  /** @param e  absent when called directly from dispose() */
  function onUp(e?: PointerEvent) {
    if (drag && drag.touch && !drag.moved && (!e || e.type === 'pointerup')) {   // robust touch double-tap → flat
      const t = nowMs();
      if (t - lastTapAt < DBLTAP_MS) { lastTapAt = -1e9; animateToFlat(); } else lastTapAt = t;
    }
    drag = null;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  }
  // wheel/trackpad: proportional but CLAMPED per event, so a trackpad two-finger swipe is smooth while a
  // chunky mouse-notch (deltaY ≈ ±100) can't fling 25° in one tick.
  /** @param d  raw wheel delta */
  const wstep = (d: number): number => Math.max(-WHEEL_MAX, Math.min(WHEEL_MAX, d * WHEEL_STEP));
  const onWheel = (e: WheelEvent) => { e.preventDefault(); cancelAnim(); port.onOrient(port.getPitch() - wstep(e.deltaY), port.getYaw() + wstep(e.deltaX)); paint(); };
  const onDbl = (e: MouseEvent) => { e.preventDefault(); animateToFlat(); };
  const onKey = (e: KeyboardEvent) => {
    let dp = 0, dy = 0;
    if (e.key === 'ArrowUp') dp = e.shiftKey ? KEY_BIG : KEY_STEP;
    else if (e.key === 'ArrowDown') dp = -(e.shiftKey ? KEY_BIG : KEY_STEP);
    else if (e.key === 'ArrowRight') dy = e.shiftKey ? KEY_BIG : KEY_STEP;
    else if (e.key === 'ArrowLeft') dy = -(e.shiftKey ? KEY_BIG : KEY_STEP);
    else if (e.key === 'Home') { e.preventDefault(); cancelAnim(); animateToFlat(); return; }
    else return;
    e.preventDefault(); cancelAnim();
    port.onOrient(port.getPitch() + dp, port.getYaw() + dy);
    paint();
  };
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('dblclick', onDbl);
  canvas.addEventListener('keydown', onKey);

  paint();
  // one repaint on the next frame — by then controls-3d has appended the root, so getComputedStyle resolves
  // the live --mint-rgb (a no-op when the fallback already matched; cheap, fires once).
  if (typeof window !== 'undefined' && window.requestAnimationFrame) window.requestAnimationFrame(() => { try { paint(); } catch (_e) {} });
  return {
    root,
    sync() { size(); paint(); },          // external orientation change ('3dRotationChange') or DPR/resize
    dispose() {
      cancelAnim(); onUp();
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDbl);
      canvas.removeEventListener('keydown', onKey);
      root.remove();
    },
  };
}
