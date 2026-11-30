// src/chart-ui/jog-wheel.ts — a VERTICAL THUMB-WHEEL for the 3D tilt: a polished wheel seen FROM THE FRONT
// (a horizontal cylinder), that you ROLL up/down like a slider. Its grooved surface scrolls with the tilt
// β so it reads as a real wheel turning. A narrow rounded-rect (NOT a capsule); the metal is neutral with
// a soft specular from above; the grooves carry a discreet MINT accent (every 3rd) + a mint centre index;
// the border is a faint, mostly-transparent mint. Always on the chart's RIGHT edge; at 0° the chart is flat.
//
// The surface: grooves sit at screen-y = cy − R·sin(θ−φ) where φ = β·GAIN, so they BUNCH toward the top/
// bottom edges and SPREAD in the centre (true cylinder perspective) and flow as β changes; each groove's
// opacity ∝ cos(θ−φ) so it fades as it rolls over an edge.
//
// Input (one onChange(deg) callback): vertical DRAG (up → +β reveals tops), wheel ±2°, keyboard (Arrow ±1°,
// Shift+Arrow ±5°, Home → 0°), and DOUBLE-CLICK → smooth ease back to 0° (flat — β=0, pixel-identical to the 2D
// candles under the drop-SVG flip; the chart stays WebGPU, it does not drop to 2D). Pure widget: no ChartApi
// coupling. jsdom-constructable (rAF-guarded so the eased return falls back to a jump where rAF is absent).

const SVGNS = 'http://www.w3.org/2000/svg';
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const reduceMotion = () => { try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (_e) { return false; } };
const el = (tag: string, attrs: Record<string, string | number>): SVGElement => { const n = document.createElementNS(SVGNS, tag); for (const k in attrs) n.setAttribute(k, (attrs[k] as string)); return n; };

const W = 28, H = 146, CX = W / 2, CY = H / 2, R = H / 2, RX = 8;   // narrow rounded-rect + cylinder radius (px)
const ROT_PER_PX = 0.5;        // vertical-drag sensitivity (°/px) — ~160px of travel spans the full ±80°
const ROLL_GAIN = 1.6;         // β→surface-roll: 80° tilt ≈ 128° of cylinder rotation (a satisfying spin)
const RIDGE_STEP = 9;          // one fine groove every 9° of surface
const N_RIDGES = 56;           // pool of grooves (always covers the full 180° front face at any roll)
const RETURN_MS = 300;         // double-click eased return to 0°
const DEG = Math.PI / 180;
const isMajor = (i: number): boolean => ((i - N_RIDGES / 2) % 3 === 0);   // every 3rd groove = a mint accent

export function makeJogWheel(opts: { min: number, max: number, step?: number, bigStep?: number, label?: string,
           onChange: (deg: number) => void, getDeg: () => number }): { root: HTMLElement, setDeg: (deg: number) => void, dispose: () => void } {
  const { min, max, onChange, getDeg } = opts;
  const step = opts.step || 1, bigStep = opts.bigStep || 5;

  const root = document.createElement('div');
  root.className = 'chart-3d-wheel';
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, class: 'chart-3d-wheel-svg' });
  svg.setAttribute('role', 'slider');
  svg.setAttribute('tabindex', '0');
  svg.setAttribute('aria-label', opts.label || 'Inclinaison 3D');
  svg.setAttribute('aria-orientation', 'vertical');
  svg.setAttribute('aria-valuemin', String(min));
  svg.setAttribute('aria-valuemax', String(max));

  // a rounded-rect clip (the surface scrolls inside it) + the cylindrical shading gradient (dark rims
  // curving away → a crisp specular band biased UPPER-centre, light from above → a soft lower sheen).
  // Unique ids per instance avoid collisions if two charts mount a wheel.
  const uid = 'tw' + ((CY * 9301 + 49297) % 233280);   // deterministic (Math.random is unavailable in some hosts)
  const defs = el('defs', {});
  const clip = el('clipPath', { id: uid + '-clip' });
  clip.appendChild(el('rect', { x: 0.5, y: 0.5, width: W - 1, height: H - 1, rx: RX }));
  defs.appendChild(clip);
  // convex-cylinder vertical shade: dark rims curving away (top + bottom AO), a crisp upper-biased
  // specular band, a soft lower bounce-sheen — a polished-metal roll, not a flat slab.
  const grad = el('linearGradient', { id: uid + '-shade', x1: '0', y1: '0', x2: '0', y2: '1' });
  [['0', 0.98, 0], ['0.045', 0.5, 0], ['0.11', 0, 0.10], ['0.20', 0, 0.46], ['0.28', 0, 0.16],
   ['0.40', 0.05, 0], ['0.52', 0.22, 0], ['0.66', 0, 0.07], ['0.78', 0.16, 0], ['0.95', 0.6, 0], ['1', 0.98, 0]]
    .forEach(([o, dark, lite]) => grad.appendChild(el('stop', { offset: o, 'stop-color': lite ? 'rgb(255,255,255)' : 'rgb(0,0,0)', 'stop-opacity': String(lite || dark) })));
  defs.appendChild(grad);
  // beveled metal side edges: a bright rim → a thin inner shadow → flat (a machined chamfer on each side).
  const edge = el('linearGradient', { id: uid + '-edge', x1: '0', y1: '0', x2: '1', y2: '0' });
  [['0', 255, 0.16], ['0.04', 255, 0], ['0.085', 0, 0.12], ['0.16', 0, 0], ['0.84', 0, 0], ['0.915', 0, 0.10], ['0.96', 255, 0], ['1', 255, 0.11]]
    .forEach(([o, c, op]) => edge.appendChild(el('stop', { offset: o, 'stop-color': c ? 'rgb(255,255,255)' : 'rgb(0,0,0)', 'stop-opacity': String(op) })));
  defs.appendChild(edge);
  svg.appendChild(defs);

  const body = el('g', { 'clip-path': `url(#${uid}-clip)` });
  body.appendChild(el('rect', { x: 0, y: 0, width: W, height: H, class: 'chart-3d-wheel-rim' }));   // base metal fill
  // each groove is an EMBOSSED ridge: a coloured core line + a lit top edge (highlight) just above it,
  // so it reads as carved metal catching the overhead light (not a flat coloured stripe).
  const ridges = ([] as SVGElement[]), ridgeHi = ([] as SVGElement[]);
  for (let i = 0; i < N_RIDGES; i++) {
    const major = isMajor(i);
    const ln = el('line', { x1: 4, x2: W - 4, y1: CY, y2: CY, class: 'chart-3d-wheel-tick' + (major ? ' chart-3d-wheel-tick--major' : '') });
    const hi = el('line', { x1: 4, x2: W - 4, y1: CY, y2: CY, class: 'chart-3d-wheel-ridge-hi' + (major ? ' chart-3d-wheel-ridge-hi--major' : '') });
    body.appendChild(ln); body.appendChild(hi); ridges.push(ln); ridgeHi.push(hi);   // core, then its lit top edge
  }
  body.appendChild(el('rect', { x: 0, y: 0, width: W, height: H, fill: `url(#${uid}-shade)` }));   // cylinder shading OVER the grooves
  body.appendChild(el('rect', { x: 0, y: 0, width: W, height: H, fill: `url(#${uid}-edge)` }));     // beveled side edges OVER the shade
  body.appendChild(el('line', { x1: 1, x2: W - 1, y1: 1.3, y2: 1.3, class: 'chart-3d-wheel-gloss' }));   // top glass edge
  body.appendChild(el('line', { x1: 2, x2: W - 2, y1: H - 1.4, y2: H - 1.4, class: 'chart-3d-wheel-gloss chart-3d-wheel-gloss--bottom' }));   // faint bottom edge (less light)
  // the centre index (the current-tilt reference): a soft mint glow + a crisp mint line
  body.appendChild(el('line', { x1: 2, x2: W - 2, y1: CY, y2: CY, class: 'chart-3d-wheel-index-glow' }));
  body.appendChild(el('line', { x1: 3, x2: W - 3, y1: CY, y2: CY, class: 'chart-3d-wheel-index' }));
  svg.appendChild(body);
  svg.appendChild(el('rect', { x: 1.5, y: 1.5, width: W - 3, height: H - 3, rx: RX - 1, class: 'chart-3d-wheel-frame-inner' }));   // inset bezel shadow (machined depth)
  svg.appendChild(el('rect', { x: 0.5, y: 0.5, width: W - 1, height: H - 1, rx: RX, class: 'chart-3d-wheel-frame' }));   // faint border on top
  root.appendChild(svg);
  const readout = document.createElement('div');
  readout.className = 'chart-3d-wheel-readout';
  readout.setAttribute('aria-hidden', 'true');
  root.appendChild(readout);

  let shown = clamp(getDeg() || 0, min, max);
  function paint(deg: number) {
    shown = clamp(deg, min, max);
    const phi = shown * ROLL_GAIN * DEG;
    for (let i = 0; i < N_RIDGES; i++) {
      const a = (i - N_RIDGES / 2) * RIDGE_STEP * DEG - phi;   // this groove's angle relative to the viewer
      const c = Math.cos(a);
      const ln = ridges[i], hi = ridgeHi[i];
      if (c <= 0.05) { ln.style.opacity = '0'; hi.style.opacity = '0'; continue; }   // rolled past an edge → hidden
      const y = CY - R * Math.sin(a);
      ln.setAttribute('y1', y.toFixed(1)); ln.setAttribute('y2', y.toFixed(1));
      const major = isMajor(i);
      ln.style.opacity = String((major ? 0.95 : 0.55) * Math.pow(c, 0.7));   // colour/width come from CSS
      const hy = (y - clamp(1.15 * c, 0.35, 1.15)).toFixed(1);   // the lit edge sits just above the core; offset foreshortens near the rims
      hi.setAttribute('y1', hy); hi.setAttribute('y2', hy);
      hi.style.opacity = String((major ? 0.8 : 0.5) * Math.pow(c, 0.95));
    }
    readout.textContent = Math.round(shown) + '°';
    svg.setAttribute('aria-valuenow', String(Math.round(shown)));
    svg.setAttribute('aria-valuetext', Math.round(shown) + ' degrés');
    root.classList.toggle('chart-3d-wheel--on', Math.abs(shown) >= 1);
  }
  paint(shown);
  const emit = (deg: number): void => { const d = clamp(deg, min, max); paint(d); onChange(d); };

  // ── eased return to 0° (double-click) — rAF-guarded ──
  let animTo = 0;
  function cancelAnimTo() { if (animTo && typeof window !== 'undefined' && window.cancelAnimationFrame) window.cancelAnimationFrame(animTo); animTo = 0; }
  function animateTo(target: number) {
    cancelAnimTo();
    const raf = (typeof window !== 'undefined') && window.requestAnimationFrame;
    if (typeof raf !== 'function' || reduceMotion()) { emit(target); return; }   // no rAF (jsdom) OR reduced-motion → jump straight to target
    const from = shown; let t0 = 0;
    const ease = (t: number): number => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
    const tick = (ts: number): void => {
      if (!t0) t0 = ts;
      const p = Math.min(1, (ts - t0) / RETURN_MS);
      emit(from + (target - from) * ease(p));
      animTo = p < 1 ? raf(tick) : 0;
    };
    animTo = raf(tick);
  }

  // ── vertical drag = roll (drag UP → +β reveals tops) ──
  const TAP_SLOP_PX = 6, DBLTAP_MS = 320;   // a still touch < SLOP that repeats within DBLTAP = a double-tap
  const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : 0);
  const haptic = (ms: number): void => { try { if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(ms); } catch (_e) { /* unsupported / blocked */ } };
  /** start screen-y + the tilt at grab, plus tap/touch flags */
  interface DragState { y: number, deg: number, moved: boolean, touch: boolean }
  let drag = (null as DragState | null), lastTapAt = -1e9;
  function onDown(e: PointerEvent) {
    if (e.button != null && e.button !== 0) return;
    cancelAnimTo();
    drag = { y: e.clientY, deg: shown, moved: false, touch: e.pointerType === 'touch' };
    svg.setPointerCapture && e.pointerId != null && svg.setPointerCapture(e.pointerId);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    e.preventDefault();
  }
  function onMove(e: PointerEvent) { if (drag) { if (Math.abs(e.clientY - drag.y) > TAP_SLOP_PX) drag.moved = true; emit(drag.deg - (e.clientY - drag.y) * ROT_PER_PX); } }   // dy<0 (up) → +β
  function onUp(e?: PointerEvent) {
    // robust double-TAP → ease back to flat. On touch the synthesized `dblclick` is unreliable
    // (esp. iOS Safari with touch-action:none), so detect two still taps in code; mouse uses onDbl.
    if (drag && drag.touch && !drag.moved && (!e || e.type === 'pointerup')) {
      const t = nowMs();
      if (t - lastTapAt < DBLTAP_MS) { lastTapAt = -1e9; haptic(12); animateTo(0); } else lastTapAt = t;
    }
    drag = null;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  }
  const onWheel = (e: WheelEvent): void => { e.preventDefault(); cancelAnimTo(); emit(shown + (e.deltaY < 0 ? 2 : -2)); };
  const onDbl = (e: MouseEvent): void => { e.preventDefault(); animateTo(0); };   // double-click → smooth return to flat (mouse)
  const onKey = (e: KeyboardEvent): void => {
    let d: number | null = null;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') d = shown + (e.shiftKey ? bigStep : step);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') d = shown - (e.shiftKey ? bigStep : step);
    else if (e.key === 'Home') d = 0;
    if (d == null) return;
    e.preventDefault();
    cancelAnimTo();
    emit(d);
  };
  svg.addEventListener('pointerdown', onDown);
  svg.addEventListener('wheel', onWheel, { passive: false });
  svg.addEventListener('dblclick', onDbl);
  svg.addEventListener('keydown', onKey);

  return {
    root,
    /** Reflect an externally-driven angle (canvas drag, programmatic) without re-emitting. */
    setDeg(deg: number) { paint(deg); },
    dispose() {
      cancelAnimTo();
      onUp();
      svg.removeEventListener('pointerdown', onDown);
      svg.removeEventListener('wheel', onWheel);
      svg.removeEventListener('dblclick', onDbl);
      svg.removeEventListener('keydown', onKey);
      root.remove();
    },
  };
}
