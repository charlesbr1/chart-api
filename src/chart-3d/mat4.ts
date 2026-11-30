// src/chart-3d/mat4.ts — minimal 4×4 matrix + point math for the WebGPU 3D candle mode.
// No dependency. COLUMN-MAJOR storage (a plain 16-length array), the layout a WGSL mat4x4<f32>
// uniform consumes directly (no transpose): element (row r, col c) lives at
// index c*4 + r. Authoring helpers take ROW-MAJOR input (readable, matches the matrices
// written out in docs/DESIGN-3d-webgl-mode.md Appendix A) and transpose into storage.
//
// Convention: matrices act on COLUMN vectors, clip = M · (x,y,z,w)ᵀ. Composition is the
// usual matrix product, so M = O·P·R·T applies T first, then R, P, O (multiply(O, multiply(P,
// multiply(R, T)))). Pure + node-tested (mat4.test.mjs).

/** Identity matrix (column-major). */
export function identity() {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/**
 * Build a column-major matrix from 16 ROW-MAJOR entries r[row*4+col]. Authoring convenience:
 * what you pass reads left-to-right top-to-bottom like the matrix on paper.
 * @param {number[]} r  16 numbers, row-major
 * @returns {number[]} column-major storage
 */
export function fromRowMajor(r: number[]) {
  return [
    r[0], r[4], r[8], r[12],
    r[1], r[5], r[9], r[13],
    r[2], r[6], r[10], r[14],
    r[3], r[7], r[11], r[15],
  ];
}

/**
 * Matrix product C = A · B (both column-major; result column-major). C[r][c] = Σk A[r][k]·B[k][c].
 * @param {number[]} a @param {number[]} b @returns {number[]}
 */
export function multiply(a: number[], b: number[]) {
  const c: number[] = new Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[k * 4 + row] * b[col * 4 + k];
      c[col * 4 + row] = s;
    }
  }
  return c;
}

/**
 * Apply M to a point/vector, returning the 4-vector [X,Y,Z,W] BEFORE the perspective divide
 * (the caller divides by W — the single divide the design mandates, done once on the GPU via
 * gl_Position.w and once here for CPU label projection).
 * @param {number[]} m  column-major @param {number} x @param {number} y @param {number} z
 * @param {number} [w=1] @returns {[number,number,number,number]}
 */
export function transform(m: number[], x: number, y: number, z: number, w = 1): [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w,
  ];
}

/**
 * Translation matrix (column-major).
 * @param {number} tx @param {number} ty @param {number} tz
 */
export function translation(tx: number, ty: number, tz: number) {
  return fromRowMajor([1, 0, 0, tx, 0, 1, 0, ty, 0, 0, 1, tz, 0, 0, 0, 1]);
}

/**
 * Rotation about the X axis using the DESIGN sign convention (docs Appendix A.1):
 *   yR =  y·cosβ + z·sinβ ;  zR = −y·sinβ + z·cosβ
 * In SVG's +y-DOWN frame this lifts the top half toward the camera for β>0 (reveals candle TOP
 * caps). NB: this equals the standard WebGL rotateX(−β) — documented so a refactor can't silently
 * flip the sign (design M9). β in RADIANS.
 * @param {number} beta @returns {number[]}
 */
export function rotationXSigned(beta: number) {
  const c = Math.cos(beta), s = Math.sin(beta);
  return fromRowMajor([
    1, 0, 0, 0,
    0, c, s, 0,
    0, -s, c, 0,
    0, 0, 0, 1,
  ]);
}

/**
 * rotateY (YAW) about the vertical axis — the 2nd 3D rotation axis (the trackball / horizontal roulette
 * spin the chart around the vertical, revealing candle depth from the side). Same sign convention as
 * rotationXSigned; rotates x↔z:  xR = x·cosα + z·sinα ;  zR = −x·sinα + z·cosα. yaw=0 → identity. α in RADIANS.
 * @param {number} yaw @returns {number[]}
 */
export function rotationYSigned(yaw: number) {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return fromRowMajor([
    c, 0, s, 0,
    0, 1, 0, 0,
    -s, 0, c, 0,
    0, 0, 0, 1,
  ]);
}
