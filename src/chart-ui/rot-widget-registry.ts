// src/chart-ui/rot-widget-registry.ts — the 3D-ROTATION control STYLE registry (the 3 styles + the makeRotWidget
// factory), mirroring tf-widget-registry.js. A `rotate-3d` toolbar item's `options.style` IS this choice —
// edited by the ToolbarEditor + persisted in the chart layout — so the same control can be placed on the chart
// edge OR on the toolbar, in whichever style the user picks:
//   • wheel    — the original VERTICAL thumb-wheel (1 axis: tilt / pitch)
//   • ball     — a TRACKBALL (2 axes: tilt + spin / pitch + yaw)
//   • roulette — a HORIZONTAL thumb-wheel (1 axis: spin / yaw)
//
// Every style is adapted to ONE uniform shape — { root, sync(), dispose() } — driven by a uniform ROTATION
// PORT: { getPitch():deg, getYaw():deg, onOrient(pitch, yaw) }. The host (controls-3d.js) implements the port
// (clamp + activation state machine + camera) and calls widget.sync() on external '3dRotationChange'.

import { makeJogWheel } from './jog-wheel.ts';
import { makeJogBall } from './jog-ball.ts';
import { makeJogRoulette } from './jog-roulette.ts';

/**
 * The uniform ROTATION PORT every control style drives. getPitch/getYaw read the live orientation in degrees;
 * onOrient pushes a new (pitch, yaw) target through the host (controls-3d.js), which clamps both axes, runs the
 * activation state machine, and moves the camera.
 */
type RotPort = { getPitch: () => number, getYaw: () => number, onOrient: (pitch: number, yaw: number) => void };
/**
 * The uniform shape every mounted rotation widget exposes, so the same control fits the chart edge OR the
 * toolbar: `root` to mount, `sync()` to re-read the port + repaint (external '3dRotationChange'), `dispose()`
 * to tear down listeners + remove the root.
 */
type RotWidget = { root: HTMLElement, sync: () => void, dispose: () => void };
/**
 * Per-mount options forwarded to the chosen style's factory: `label` (accessible name / tooltip) and `size`
 * (pixel size — the ball only; compact on the toolbar).
 */
type RotWidgetOpts = { label?: string, size?: number };
/**
 * A style → widget factory: adapts one jog widget to the uniform port + uniform widget shape.
 */
type RotWidgetFactory = (port: RotPort, opts: RotWidgetOpts) => RotWidget;

export const PITCH_MIN = -88, PITCH_MAX = 88;   // tilt range — MUST equal camera.BETA_MAX_DEG (88, near edge-on)
export const YAW_MIN = -88, YAW_MAX = 88;        // spin range — MUST equal camera.YAW_MAX_DEG (88)
export const ON_DEG = 4, OFF_DEG = 2;            // 2D→3D once magnitude ≥ON; 3D→2D (snap flat) once ≤OFF (anti-flicker)
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * The shared 3D-rotation activation state machine, as a uniform PORT every control style drives. Under the drop-SVG
 * flip WebGPU is DEFAULT-ACTIVE (the chart renders WebGPU even flat), so this machine only TILTS into relief and SNAPS
 * flat at the detent — it STAYS WebGPU at β→0 (no drop to 2D; the depthFactor ramp makes flat WebGPU pixel-identical to
 * the 2D candles). The legacy tilt-to-activate at ±ON survives ONLY for a host that mounts the control WITHOUT
 * a deferred GPU display (none today). Centralised here so the chart-edge mount (controls-3d.js) and the toolbar `rotate-3d` item
 * share ONE machine. Returns the port + the bare onOrient (the canvas drag-to-tilt in controls-3d calls onOrient directly).
 * @param api  ChartApi (get3DMode/set3DMode/get3DRotation/set3DRotation/get3DYaw/set3DYaw)
 * @param opts  onActivateFail fires ONCE if 3D can't engage SYNCHRONOUSLY on the legacy tilt-to-activate path (no WebGPU API).
 */
export function makeRotPort(api: any, opts?: { onActivateFail?: () => void }): { port: RotPort, onOrient: (p: number, y: number) => void } {
  const o = opts || {};
  let warned = false;
  function onOrient(pitch: number, yaw: number) {
    const p = clamp(pitch, PITCH_MIN, PITCH_MAX), y = clamp(yaw, YAW_MIN, YAW_MAX);
    const mag = Math.max(Math.abs(p), Math.abs(y));
    if (api.get3DMode()) {
      // drop-SVG flip: WebGPU renders FLAT by default → returning to the detent SNAPS flat but STAYS WebGPU (NO
      // set3DMode(false)). The depthFactor ramp collapses the relief to z=0 at β=0 = pixel-identical to the 2D candles.
      const flat = mag <= OFF_DEG;
      api.set3DRotation(flat ? 0 : p); api.set3DYaw(flat ? 0 : y);
    } else if (mag >= ON_DEG) {
      api.set3DRotation(p); api.set3DYaw(y);                  // LEGACY tilt-to-activate (a control on a gpuDisplay:'deferred' chart — none today): seed then activate AT the orientation (no ease)
      const applied = api.set3DMode(true, { animate: false });
      if (!applied) {                                        // activation rejected SYNCHRONOUSLY (no WebGPU API): UNDO the seed so every
        api.set3DRotation(0); api.set3DYaw(0);               // mounted control re-syncs back to flat (keeps get3DRotation consistent with get3DMode()===false)
        if (!warned) { warned = true; if (o.onActivateFail) o.onActivateFail(); }
      }
    } else {
      api.set3DRotation(p); api.set3DYaw(y);                  // below threshold: remember the orientation, stay flat
    }
  }
  const port = {
    getPitch: () => (api.get3DRotation ? api.get3DRotation() : 0),
    getYaw: () => (api.get3DYaw ? api.get3DYaw() : 0),
    onOrient,
  };
  return { port, onOrient };
}

const ROT_WIDGETS: Record<string, RotWidgetFactory> = {
  // the vertical thumb-wheel drives PITCH only. makeJogWheel speaks {onChange(deg), getDeg, setDeg}; wrap it
  // into the uniform port: onChange → onOrient(pitch, currentYaw); sync → setDeg(currentPitch).
  wheel(port, opts) {
    const w = makeJogWheel({
      min: PITCH_MIN, max: PITCH_MAX,
      label: opts.label || 'Inclinaison 3D — tournez pour passer en relief',
      onChange: (deg) => port.onOrient(deg, port.getYaw()),
      getDeg: () => port.getPitch(),
    });
    return { root: w.root, sync: () => w.setDeg(port.getPitch()), dispose: () => w.dispose() };
  },
  ball: (port, opts) => makeJogBall(port, { ...opts, min: PITCH_MIN, max: PITCH_MAX }),   // native 2-axis; pitch range backs the slider a11y value
  roulette: (port, opts) => makeJogRoulette(port, { min: YAW_MIN, max: YAW_MAX, label: opts.label }),
};

export const ROT_STYLES = [
  { id: 'wheel', label: 'Molette (incliner)', hint: 'Molette verticale sur le bord — tournez pour incliner le graphique (1 axe : inclinaison)' },
  { id: 'ball', label: 'Boule (2 axes)', hint: 'Trackball — glissez pour incliner ET pivoter le graphique (2 axes : inclinaison + pivot)' },
  { id: 'roulette', label: 'Roulette (pivoter)', hint: 'Roulette horizontale — roulez pour pivoter autour de la verticale (1 axe : pivot)' },
];

/**
 * Instantiate the configured rotation widget against a rotation port. Falls back to the wheel.
 * @param style  A ROT_STYLES id ('wheel' | 'ball' | 'roulette'); any unknown value falls back to the wheel.
 * @param port  The shared rotation port (typically from makeRotPort).
 * @param opts  Per-mount options (accessible label / ball size).
 */
export function makeRotWidget(style: string, port: RotPort, opts?: RotWidgetOpts): RotWidget {
  const make = ROT_WIDGETS[style] || ROT_WIDGETS.wheel;
  return make(port, opts || {});
}
