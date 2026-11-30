// src/chart-3d/camera.ts — the 3D camera for the WebGPU candle mode. Builds ONE 4×4 matrix
// M = O · P · R · T(−cx,−cy) (docs/DESIGN-3d-webgl-mode.md Appendix A) that maps a world point
// in CSS-pixel space (the SAME space the 2D chart uses: x=xOf(bar), y=priceToY(price), z=depth)
// to clip space, with the perspective divide done EXACTLY ONCE via the homogeneous w (on the GPU
// through gl_Position.w; on the CPU here for label placement). Pure + node-tested (camera.test.mjs).
//
// Rotation is rotateX about the horizontal line through the viewport centre (axis parallel to the
// time axis): X is invariant, so horizontal pan/zoom keep mapping to time. β>0 reveals candle TOP
// caps, β<0 the BOTTOM caps (SVG +y-down; see mat4.rotationXSigned).

import * as mat4 from './mat4.ts';

export const BETA_MAX_DEG = 88;        // near edge-on: the matrix stays stable here (w≈0.80 at the price extreme,
                                       // |zR|≈(ch/2)·sin88°≈0.5·ch ≪ zLim=1.5·cw) — only EXACTLY 90° degenerates
                                       // (the plane collapses to a line). Date-label crowding is handled by the 3D
                                       // time axis (time-axis-3d.js de-overlaps on the projected x), so 88° stays legible.
const DEG = Math.PI / 180;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

/** Clamp a tilt in DEGREES to the usable range. */
export function clampBetaDeg(deg: number) {
  return clamp(Number.isFinite(deg) ? deg : 0, -BETA_MAX_DEG, BETA_MAX_DEG);
}

// the 2nd axis (yaw): spin around the vertical. The x-extremes stay well inside the ±zLim depth envelope
// across the whole range — at 88° max |zR| ≈ (cw/2)·sin88° ≈ 0.50·cw ≪ zLim=1.5·cw, and w = 1−zR/d ≈ 0.80
// (no near-plane crossing). The receding edge looms/recedes hard near the limit, but the 3D time axis
// (time-axis-3d.js) de-overlaps the dates on the projected x, so the wide axis stays readable to 88°.
export const YAW_MAX_DEG = 88;
/** Clamp a yaw in DEGREES to the usable range (omitted/non-finite → 0). */
export function clampYawDeg(deg: number | undefined) {
  return clamp(deg !== undefined && Number.isFinite(deg) ? deg : 0, -YAW_MAX_DEG, YAW_MAX_DEG);
}

// d = cw·FOCAL_K keeps the field of view CONSTANT across screen sizes: FOV = 2·atan(cw/2d) =
// 2·atan(1/(2·FOCAL_K)). At K=2.5 that is 2·atan(1/5) ≈ 22.6° — the gentle design-target tilt,
// matching the spin3d intro's restrained perspective and easing naturally out of the flat 2D view.
// (Step-1 refinement of design H2: the reviewed `clamp(cw·2.5, 1200, 3200)` would have BROKEN this
// proportion — a hard clamp makes FOV swing 14°→64° at the cw extremes, the opposite of the intent.
// Constant FOV via pure proportionality is the correct, screen-size-independent behaviour.)
export const FOCAL_K = 2.5;

/**
 * Focal length in pixels, proportional to canvas width (constant FOV). Non-positive/non-finite cw
 * (pre-layout) falls back to an 800px default so the matrix never divides by zero.
 * @param {number} cw  canvas CSS width @returns {number}
 */
export function focalFor(cw: number) {
  const w = Number.isFinite(cw) && cw > 0 ? cw : 800;
  return w * FOCAL_K;
}

/** The 3D camera for one frame — ONE 4×4 matrix M = O·P·R·T plus its CPU-side projection + the scalars overlays need. */
export interface Camera {
  /** the column-major 4×4 M (length 16) — GPU-ready: written straight into a WGSL mat4x4<f32> uniform via
   *  queue.writeBuffer (column-major, no transpose). Clip-z is WebGPU [0,1]. */
  matrix(): number[];
  /** focal length in pixels */
  d: number;
  /** depth near/far half-extent (the |zR| clamp = 0.6·d) */
  zLim: number;
  sinBeta: number;
  cosBeta: number;
  cosYaw: number;
  /** pivot x (plot centre, px) */
  cx: number;
  /** pivot y (plot centre, px) — the rotation axis height */
  cy: number;
  /** canvas CSS width (px) — the px→clip scale source (= 2/cw, the O matrix diagonal) for billboards */
  cw: number;
  /** canvas CSS height (px) */
  ch: number;
  /** world (pixel-space) → NDC {x,y,z} (after the w-divide), the homogeneous {w}, and the screen CSS-pixel
   *  position {px,py} for CPU label placement. */
  project(x: number, y: number, z: number): { x: number; y: number; z: number; w: number; px: number; py: number };
}

/** The per-frame input to {@link makeCamera}: canvas size, stamped plot geometry, and the rotation/focal controls. */
export interface CameraConfig {
  cw: number; ch: number; padX: number; padR: number; padT: number; chartH: number;
  betaDeg: number; yawDeg?: number; focal?: number;
}

/**
 * Focal length in px for a frame — the ONE place the `d` rule lives, shared by {@link makeCamera} and
 * {@link unproject} so the forward matrix and its inverse can NEVER disagree on the perspective divide. Default =
 * focalFor(cw) (the constant-FOV mode3d camera). The intro page / accordion FOLD opts in to a SHORTER focal
 * (f.focal = the SVG's perspective(1600px)) so the flat candles' fold-swing foreshortens like the SVG; floored at
 * cw·1.2 so the deepest (≈90°) swing point stays in front of the pinhole (w = 1 − z/d > 0). Default path (no f.focal)
 * is byte-identical — focalFor(cw)=cw·2.5 > cw·1.2, so the floor never bites mode3d.
 * @param {CameraConfig} f @returns {number}
 */
export function focalDistance(f: CameraConfig): number {
  return (f.focal != null && Number.isFinite(f.focal) && f.focal > 0) ? Math.max(f.focal, f.cw * 1.2) : focalFor(f.cw);
}

// The ONE |zR| clamp ratio (Appendix A.2): zLim = 0.6·d. Shared by makeCamera and zLimOf so
// the render path and the P5 spatial pose math can never disagree on the depth envelope.
const Z_LIM_K = 0.6;

/**
 * The depth near/far half-extent for a frame config — P5 spatial: poses store zNorm ∈ [−1,1]
 * and rebuild zR = zNorm·zLimOf(f) per frame (screen-size independent, §14). Same `d` rule
 * as the camera ({@link focalDistance}), same ratio as makeCamera's internal clamp.
 * @param {CameraConfig} f @returns {number}
 */
export function zLimOf(f: CameraConfig): number {
  return Z_LIM_K * focalDistance(f);
}

/**
 * Build the camera for one frame.
 * @param {{cw:number, ch:number, padX:number, padR:number, padT:number, chartH:number, betaDeg:number, yawDeg?:number, focal?:number}} f
 *   cw/ch = canvas CSS size; padX/padR/padT/chartH = the stamped plot geometry (chartCoords);
 *   betaDeg = tilt (pitch) in degrees; yawDeg = spin around the vertical (2nd axis, default 0). Both clamped.
 *   focal = OPT-IN focal-length override in px (the intro page/accordion fold passes the SVG's perspective(1600px)
 *   so its flat-candle swing foreshortens like the .mini-htf); omitted → focalFor(cw) (mode3d unchanged).
 * @returns {Camera}
 */
export function makeCamera(f: CameraConfig): Camera {
  const { cw, ch, padX, padR, padT, chartH } = f;
  const beta = clampBetaDeg(f.betaDeg) * DEG;
  const yaw = clampYawDeg(f.yawDeg) * DEG;             // 2nd axis (0 → identical to the pitch-only camera)
  const cosB = Math.cos(beta), sinB = Math.sin(beta);
  const cosY = Math.cos(yaw);   // yaw's SINE drops out of the overlay shaders + has no other consumer (Math.sin would be dead)
  // pivot = centre of the plot rectangle; the rotation axis is the horizontal line y=cy, z=0.
  const cx = (padX + (cw - padR)) / 2;
  const cy = padT + chartH / 2;
  const d = focalDistance(f);           // the focal length — the ONE shared `d` rule (see focalDistance); unproject reads the SAME d
  const zLim = Z_LIM_K * d;             // |zR| clamp / the depth near&far planes (Appendix A.2) — the ONE ratio zLimOf shares
  const m = -1 / zLim, n = zLim / d;    // depth row: Zndc(±zLim)=∓1, monotone-decreasing in zR

  const T = mat4.translation(-cx, -cy, 0);
  // R = pitch ∘ yaw (yaw applied first in world): tilt the plane AND spin it around the vertical. yaw=0
  // collapses to the original rotateX, so the pitch-only controls (jog-wheel) are byte-identical.
  const R = mat4.multiply(mat4.rotationXSigned(beta), mat4.rotationYSigned(yaw));
  // P: pinhole (camera at z=+d looking −z, image plane z=0) + monotone depth row. Acts on rotated
  // (xR,yR,zR,1); yields w = 1 − zR/d so the divide gives s = d/(d−zR). (docs Appendix A.1)
  const P = mat4.fromRowMajor([
    1, 0, -cx / d, cx,
    0, 1, -cy / d, cy,
    0, 0, m, n,
    0, 0, -1 / d, 1,
  ]);
  // O: pixel → NDC, flipping +y-down (SVG) to +y-up (clip space), AND remapping clip-z from the P stage's
  // [−1,1] to WebGPU's [0,1] clip volume (row 3 = 0,0,½,½ → z' = ½·Zclip + ½·w). x/y/w are untouched, so the
  // screen projection + the single perspective divide are byte-identical; only the depth-buffer value changes.
  // The remap is monotone, so every depthCompare tie (β=0 coplanar LESS/LEQUAL) is preserved (design §1a). Acts
  // on (Xs·w, Ys·w, Zclip, w).
  const O = mat4.fromRowMajor([
    2 / cw, 0, 0, -1,
    0, -2 / ch, 0, 1,
    0, 0, 0.5, 0.5,
    0, 0, 0, 1,
  ]);
  const M = mat4.multiply(O, mat4.multiply(P, mat4.multiply(R, T)));

  return {
    matrix: () => M,
    d, zLim, sinBeta: sinB, cosBeta: cosB, cosYaw: cosY, cx, cy, cw, ch,
    /**
     * Project a world (pixel-space) point → NDC (after the w-divide) plus the screen CSS-pixel
     * position (for the DOM axis labels). NDC z ∈ [0,1] is the WebGPU depth-buffer value.
     */
    project(x, y, z) {
      const v = mat4.transform(M, x, y, z, 1);
      const w = v[3];
      const nx = v[0] / w, ny = v[1] / w, nz = v[2] / w;
      return { x: nx, y: ny, z: nz, w, px: (nx + 1) * 0.5 * cw, py: (1 - ny) * 0.5 * ch };
    },
  };
}

/**
 * The ANALYTIC inverse of {@link Camera.project} as a PURE module function of a {@link CameraConfig}: a screen
 * CSS-px point (px,py) at a chosen depth `zR` → the world (pixel-space) {x,y} that projects there. NOT a generic
 * 4×4 inverse — it undoes the ONE perspective divide then TRANSPOSES the signed rotations, mirroring makeCamera's
 * scalars exactly (so the two can't drift; `d` comes from the shared {@link focalDistance}).
 *
 * `zR` is the depth in ROTATED / camera space — the very value that enters project's divide: project builds
 * w = 1 − zR/d and returns px = Xp/w, so the inverse is s = d/(d−zR), w = 1/s, xR = (px−cx)·w, yR = (py−cy)·w,
 * then R⁻¹ = Rᵀ (undo Rx(β) then Ry(yaw)). Recover zR from a forward sample as `d·(1 − project(x,y,z).w)`. The
 * usable envelope is |zR| ≤ zLim = 0.6·d ⇒ w ∈ [0.4,1.6], never near 0.
 *
 * EVENT-TIME ONLY — lift / drop / toggle-flip / hit-test. The per-frame render path builds the clip FORWARD from
 * the camera scalars and never inverts, so this is off every hot path. Non-finite px/py/zR → {x:NaN,y:NaN}
 * (symmetric with project's NaN-propagation; no throw). The Camera object deliberately omits yaw's sine (dead in
 * the forward shaders) — unproject recomputes every scalar from `f`, which is why it takes the config, not a Camera.
 *
 * @param {CameraConfig} f  the SAME per-frame config makeCamera consumes
 * @param {number} px  screen x (CSS px) @param {number} py  screen y (CSS px)
 * @param {number} zR  the rotated-space depth plane (camera space; the value project's w-divide used)
 * @returns {{x:number,y:number}}  world (pixel-space) point on that depth plane
 */
export function unproject(f: CameraConfig, px: number, py: number, zR: number): { x: number; y: number } {
  if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(zR)) return { x: NaN, y: NaN };
  const beta = clampBetaDeg(f.betaDeg) * DEG;
  const yaw = clampYawDeg(f.yawDeg) * DEG;
  const cosB = Math.cos(beta), sinB = Math.sin(beta);
  const cosY = Math.cos(yaw), sinY = Math.sin(yaw);   // yaw's SINE, recomputed here (the Camera object omits it — dead in the fwd shaders)
  const cx = (f.padX + (f.cw - f.padR)) / 2;          // pivot = the plot-rect centre (mirrors makeCamera)
  const cy = f.padT + f.chartH / 2;
  const d = focalDistance(f);
  // 1) undo the single perspective divide. project collapses P·O + the px conversion to px = Xp/w with
  //    Xp = xR + cx·w (and Yp = yR + cy·w), where w = 1 − zR/d = 1/s ⇒ xR = (px−cx)·w, yR = (py−cy)·w.
  const w = 1 - zR / d;
  const xR = (px - cx) * w;
  const yR = (py - cy) * w;
  // 2) transpose the signed rotations R = Rx(β)·Ry(yaw): undo Rx first (β→−β), then Ry (yaw→−yaw). A rotation's
  //    inverse is its transpose, so this is exact (no 4×4 inverse). Rx leaves x, Ry leaves y.
  const y1 = yR * cosB - zR * sinB;                   // Rxᵀ on (yR,zR) → (y1,z1); yT = y1
  const z1 = yR * sinB + zR * cosB;
  const xT = xR * cosY - z1 * sinY;                   // Ryᵀ on (xR,z1) → xT
  // 3) undo the pivot translation T(−cx,−cy).
  return { x: xT + cx, y: y1 + cy };
}

/**
 * Ray-pick the WORLD PLANE z=0 (the chart plane the candles extrude from): the screen CSS-px point
 * (px,py) → the world {x,y} where its view ray crosses zW=0, plus the rotated-space depth `zR` of that
 * crossing. This is the crosshair's 3D pick — {@link unproject} alone can't do it because the world
 * plane z=0 is NOT a constant-zR plane once yaw rotates it (zR of a plane point depends on x AND y).
 *
 * Derivation (mirrors unproject's scalars exactly): a screen ray at depth zR has xR=(px−cx)·w,
 * yR=(py−cy)·w with w = 1−zR/d; undoing R = Rx(β)·Ry(yaw) gives the world depth
 * zW(zR) = xR·sinY + (yR·sinB + zR·cosB)·cosY = A·w + zR·B, with A = (px−cx)·sinY + (py−cy)·sinB·cosY
 * and B = cosB·cosY. Solving zW=0 ⇒ zR* = −A·d / (B·d − A), then delegate to unproject(f,px,py,zR*).
 * (Node-tested as a project∘pick round-trip over the full β/yaw sweep — worst error ~1e-10 px.)
 *
 * EVENT-TIME ONLY (pointer-move / tap picks), like unproject. Returns {x:NaN,y:NaN,zR:NaN} when the
 * inputs are non-finite, the ray runs ~parallel to the plane (|B·d − A| ≤ 1e-9·d — a near-edge-on
 * orientation where the plane degenerates to a line), or the crossing lies outside the usable depth
 * envelope |zR| ≤ zLim = 0.6·d (beyond the near/far clamp the scene itself draws in — treat as a miss).
 *
 * @param {CameraConfig} f  the SAME per-frame config makeCamera consumes
 * @param {number} px  screen x (CSS px) @param {number} py  screen y (CSS px)
 * @returns {{x:number,y:number,zR:number}}  world point on the z=0 plane + its rotated depth
 */
export function unprojectPlaneZ0(f: CameraConfig, px: number, py: number): { x: number; y: number; zR: number } {
  if (!Number.isFinite(px) || !Number.isFinite(py)) return { x: NaN, y: NaN, zR: NaN };
  const beta = clampBetaDeg(f.betaDeg) * DEG;
  const yaw = clampYawDeg(f.yawDeg) * DEG;
  const sinB = Math.sin(beta), cosB = Math.cos(beta);
  const sinY = Math.sin(yaw), cosY = Math.cos(yaw);
  const cx = (f.padX + (f.cw - f.padR)) / 2;          // pivot = the plot-rect centre (mirrors makeCamera/unproject)
  const cy = f.padT + f.chartH / 2;
  const d = focalDistance(f);
  const A = (px - cx) * sinY + (py - cy) * sinB * cosY;
  const B = cosB * cosY;
  const den = B * d - A;
  if (!(Math.abs(den) > 1e-9 * d)) return { x: NaN, y: NaN, zR: NaN };   // ray ~parallel to the plane
  const zR = -A * d / den;
  const zLim = Z_LIM_K * d;                            // the scene depth half-extent (the ONE ratio)
  if (!(zR >= -zLim && zR <= zLim)) return { x: NaN, y: NaN, zR: NaN };  // crossing outside the drawn envelope
  const w = unproject(f, px, py, zR);
  return { x: w.x, y: w.y, zR };
}
