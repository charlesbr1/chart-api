// src/chart-ui/jog-roulette.ts — a HORIZONTAL thumb-wheel for the 3D YAW (spin around the vertical): the jog-wheel
// turned on its side — a vertical cylinder seen from the front that you ROLL left/right. Its grooved surface
// scrolls horizontally with the yaw so it reads as a real wheel turning. Same metal/mint language as the
// jog-wheel (neutral metal, overhead specular, every-3rd-groove mint accent, mint centre index, faint mint
// border). At 0° the chart is flat / un-spun; rolling right → +yaw.
//
// The surface: grooves sit at screen-x = cx + R·sin(θ−φ) where φ = yaw·GAIN, so they BUNCH toward the left/
// right edges and SPREAD in the centre (true cylinder perspective) and flow as the yaw changes; each groove's
// opacity ∝ cos(θ−φ) so it fades as it rolls over an edge.
//
// Talks to the uniform ROTATION PORT { getPitch, getYaw, onOrient(pitch, yaw) }: it drives YAW only, passing
// the pitch through unchanged. Input: horizontal DRAG (right → +yaw), wheel (±2°), keyboard (Arrow ±1°,
// Shift+Arrow ±5°, Home → 0°), DOUBLE-CLICK/double-tap → eased return to 0°. Returns { root, sync, dispose }:
// sync() re-reads the port (external '3dRotationChange' → repaint). jsdom-constructable (rAF-guarded).

const SVGNS = 'http://www.w3.org/2000/svg';
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const reduceMotion = () => { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_e) { return false; } };
const el = (tag: string, attrs: Record<string, string | number>): SVGElement => { const n = document.createElementNS(SVGNS, tag); for (const k in attrs) n.setAttribute(k, (attrs[k] as string)); return n; };

const W = 146, H = 28, CX = W / 2, CY = H / 2, R = W / 2, RY = 8;   // narrow rounded-rect + cylinder radius (px) — wheel turned 90°
const ROT_PER_PX = 0.5;        // horizontal-drag sensitivity (°/px)
const ROLL_GAIN = 1.4;         // yaw→surface-roll
const RIDGE_STEP = 9;          // one fine groove every 9° of surface
const N_RIDGES = 56;
const RETURN_MS = 300;
const DEG = Math.PI / 180;
const isMajor = (i: number): boolean => ((i - N_RIDGES / 2) % 3 === 0);

export function makeJogRoulette(
  port: { getPitch: () => number, getYaw: () => number, onOrient: (pitch: number, yaw: number) => void },
  opts?: { min?: number, max?: number, step?: number, bigStep?: number, label?: string },
): { root: HTMLElement, sync: () => void, dispose: () => void } {
  const o = opts || {};
  const min = (Number.isFinite(o.min) ? o.min : -88) as number, max = (Number.isFinite(o.max) ? o.max : 88) as number;   // fallback mirrors the system yaw limit (camera.YAW_MAX_DEG); the sole caller passes ±88 explicitly
  const step = o.step || 1, bigStep = o.bigStep || 5;

  const root = document.createElement('div');
  root.className = 'chart-3d-roulette';
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'chart-3d-roulette-svg' });
  svg.setAttribute('role', 'slider');
  svg.setAttribute('tabindex', '0');
  svg.setAttribute('aria-label', o.label || 'Pivot 3D — roulette : roulez pour pivoter autour de la verticale');
  svg.setAttribute('aria-orientation', 'horizontal');
  svg.setAttribute('aria-valuemin', String(min));
  svg.setAttribute('aria-valuemax', String(max));

  const uid = 'tr' + ((CX * 9301 + 49297) % 233280);   // deterministic id (Math.random unavailable in some hosts)
  const defs = el('defs', {});
  const clip = el('clipPath', { id: uid + '-clip' });
  clip.appendChild(el('rect', { x: 0.5, y: 0.5, width: W - 1, height: H - 1, rx: RY }));
  defs.appendChild(clip);
  // convex-cylinder HORIZONTAL shade: dark left/right rims curving away, a crisp specular band centre — a
  // polished-metal roll. Same stop profile as the wheel, applied along x.
  const grad = el('linearGradient', { id: uid + '-shade', x1: '0', y1: '0', x2: '1', y2: '0' });
  [['0', 0.98, 0], ['0.045', 0.5, 0], ['0.11', 0, 0.10], ['0.20', 0, 0.46], ['0.28', 0, 0.16],
   ['0.40', 0.05, 0], ['0.52', 0.22, 0], ['0.66', 0, 0.07], ['0.78', 0.16, 0], ['0.95', 0.6, 0], ['1', 0.98, 0]]
    .forEach(([off, dark, lite]) => grad.appendChild(el('stop', { offset: off, 'stop-color': lite ? 'rgb(255,255,255)' : 'rgb(0,0,0)', 'stop-opacity': String(lite || dark) })));
  defs.appendChild(grad);
  // beveled metal top/bottom edges (machined chamfer), light from above slightly stronger on the top lip.
  const edge = el('linearGradient', { id: uid + '-edge', x1: '0', y1: '0', x2: '0', y2: '1' });
  [['0', 255, 0.20], ['0.05', 255, 0], ['0.10', 0, 0.12], ['0.18', 0, 0], ['0.82', 0, 0], ['0.90', 0, 0.10], ['0.95', 255, 0], ['1', 255, 0.08]]
    .forEach(([off, c, op]) => edge.appendChild(el('stop', { offset: off, 'stop-color': c ? 'rgb(255,255,255)' : 'rgb(0,0,0)', 'stop-opacity': String(op) })));
  defs.appendChild(edge);
  svg.appendChild(defs);

  const body = el('g', { 'clip-path': `url(#${uid}-clip)` });
  body.appendChild(el('rect', { x: 0, y: 0, width: W, height: H, class: 'chart-3d-roulette-rim' }));   // base metal
  const ridges = ([] as SVGElement[]), ridgeHi = ([] as SVGElement[]);
  for (let i = 0; i < N_RIDGES; i++) {
    const major = isMajor(i);
    const ln = el('line', { x1: CX, x2: CX, y1: 4, y2: H - 4, class: 'chart-3d-roulette-tick' + (major ? ' chart-3d-roulette-tick--major' : '') });
    const hi = el('line', { x1: CX, x2: CX, y1: 4, y2: H - 4, class: 'chart-3d-roulette-ridge-hi' + (major ? ' chart-3d-roulette-ridge-hi--major' : '') });
    body.appendChild(ln); body.appendChild(hi); ridges.push(ln); ridgeHi.push(hi);   // groove core, then its lit left edge
  }
  body.appendChild(el('rect', { x: 0, y: 0, width: W, height: H, fill: `url(#${uid}-shade)` }));
  body.appendChild(el('rect', { x: 0, y: 0, width: W, height: H, fill: `url(#${uid}-edge)` }));
  body.appendChild(el('line', { x1: 1.3, x2: 1.3, y1: 1, y2: H - 1, class: 'chart-3d-roulette-gloss' }));            // left glass edge
  body.appendChild(el('line', { x1: W - 1.4, x2: W - 1.4, y1: 2, y2: H - 2, class: 'chart-3d-roulette-gloss chart-3d-roulette-gloss--far' }));   // faint right edge
  body.appendChild(el('line', { x1: CX, x2: CX, y1: 2, y2: H - 2, class: 'chart-3d-roulette-index-glow' }));         // soft mint glow behind index
  body.appendChild(el('line', { x1: CX, x2: CX, y1: 3, y2: H - 3, class: 'chart-3d-roulette-index' }));              // crisp mint centre index
  svg.appendChild(body);
  svg.appendChild(el('rect', { x: 1.5, y: 1.5, width: W - 3, height: H - 3, rx: RY - 1, class: 'chart-3d-roulette-frame-inner' }));   // inset bezel shadow
  svg.appendChild(el('rect', { x: 0.5, y: 0.5, width: W - 1, height: H - 1, rx: RY, class: 'chart-3d-roulette-frame' }));             // faint border
  root.appendChild(svg);
  const readout = document.createElement('div');
  readout.className = 'chart-3d-roulette-readout';
  readout.setAttribute('aria-hidden', 'true');
  root.appendChild(readout);

  let shown = clamp(port.getYaw() || 0, min, max);
  function paint(deg: number) {
    shown = clamp(deg, min, max);
    const phi = shown * ROLL_GAIN * DEG;
    for (let i = 0; i < N_RIDGES; i++) {
      const a = (i - N_RIDGES / 2) * RIDGE_STEP * DEG - phi;   // this groove's angle relative to the viewer
      const c = Math.cos(a);
      const ln = ridges[i], hi = ridgeHi[i];
      if (c <= 0.05) { ln.style.opacity = '0'; hi.style.opacity = '0'; continue; }   // rolled past an edge → hidden
      const x = CX + R * Math.sin(a);
      ln.setAttribute('x1', x.toFixed(1)); ln.setAttribute('x2', x.toFixed(1));
      const major = isMajor(i);
      ln.style.opacity = String((major ? 0.95 : 0.55) * Math.pow(c, 0.7));   // colour/width from CSS
      const hx = (x - clamp(1.15 * c, 0.35, 1.15)).toFixed(1);   // lit edge sits just left of the core (light from upper-left)
      hi.setAttribute('x1', hx); hi.setAttribute('x2', hx);
      hi.style.opacity = String((major ? 0.8 : 0.5) * Math.pow(c, 0.95));
    }
    readout.textContent = Math.round(shown) + '°';
    svg.setAttribute('aria-valuenow', String(Math.round(shown)));
    svg.setAttribute('aria-valuetext', 'pivot ' + Math.round(shown) + ' degrés');
    root.classList.toggle('chart-3d-roulette--on', Math.abs(shown) >= 1);
  }
  paint(shown);
  const emit = (deg: number): void => { const d = clamp(deg, min, max); paint(d); port.onOrient(port.getPitch(), d); };

  // ── eased return to 0° (double-click) — rAF-guarded ──
  let animTo = 0;
  function cancelAnimTo() { if (animTo && typeof window !== 'undefined' && window.cancelAnimationFrame) window.cancelAnimationFrame(animTo); animTo = 0; }
  function animateTo(target: number) {
    cancelAnimTo();
    const raf = (typeof window !== 'undefined') && window.requestAnimationFrame;
    if (typeof raf !== 'function' || reduceMotion()) { emit(target); return; }   // no rAF (jsdom) OR reduced-motion → jump
    const from = shown; let t0 = 0;
    const ease = (t: number): number => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const tick = (ts: number): void => { if (!t0) t0 = ts; const p = Math.min(1, (ts - t0) / RETURN_MS); emit(from + (target - from) * ease(p)); animTo = p < 1 ? raf(tick) : 0; };
    animTo = raf(tick);
  }

  // ── horizontal drag = roll (drag RIGHT → +yaw) ──
  const TAP_SLOP_PX = 6, DBLTAP_MS = 320;
  const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : 0);
  const haptic = (ms: number): void => { try { if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(ms); } catch (_e) { /* unsupported */ } };
  interface DragState { x: number, deg: number, moved: boolean, touch: boolean }
  let drag = (null as DragState | null), lastTapAt = -1e9;
  function onDown(e: PointerEvent) {
    if (e.button != null && e.button !== 0) return;
    cancelAnimTo();
    drag = { x: e.clientX, deg: shown, moved: false, touch: e.pointerType === 'touch' };
    svg.setPointerCapture && e.pointerId != null && svg.setPointerCapture(e.pointerId);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    e.preventDefault();
  }
  function onMove(e: PointerEvent) { if (drag) { if (Math.abs(e.clientX - drag.x) > TAP_SLOP_PX) drag.moved = true; emit(drag.deg + (e.clientX - drag.x) * ROT_PER_PX); } }   // dx>0 (right) → +yaw
  function onUp(e?: PointerEvent) {
    if (drag && drag.touch && !drag.moved && (!e || e.type === 'pointerup')) {   // robust touch double-tap → flat
      const t = nowMs();
      if (t - lastTapAt < DBLTAP_MS) { lastTapAt = -1e9; haptic(12); animateTo(0); } else lastTapAt = t;
    }
    drag = null;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  }
  const onWheel = (e: WheelEvent): void => { e.preventDefault(); cancelAnimTo(); const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY; emit(shown + (d < 0 ? -2 : 2)); };
  const onDbl = (e: MouseEvent): void => { e.preventDefault(); animateTo(0); };
  const onKey = (e: KeyboardEvent): void => {
    let d: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') d = shown + (e.shiftKey ? bigStep : step);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') d = shown - (e.shiftKey ? bigStep : step);
    else if (e.key === 'Home') d = 0;
    if (d == null) return;
    e.preventDefault(); cancelAnimTo(); emit(d);
  };
  svg.addEventListener('pointerdown', onDown);
  svg.addEventListener('wheel', onWheel, { passive: false });
  svg.addEventListener('dblclick', onDbl);
  svg.addEventListener('keydown', onKey);

  return {
    root,
    sync() { paint(port.getYaw()); },     // external orientation change ('3dRotationChange') → reflect the yaw
    dispose() {
      cancelAnimTo(); onUp();
      svg.removeEventListener('pointerdown', onDown);
      svg.removeEventListener('wheel', onWheel);
      svg.removeEventListener('dblclick', onDbl);
      svg.removeEventListener('keydown', onKey);
      root.remove();
    },
  };
}
