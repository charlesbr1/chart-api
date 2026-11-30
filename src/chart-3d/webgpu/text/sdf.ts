// src/chart-3d/webgpu/text/sdf.ts — exact euclidean distance transform for the glyph
// atlas (TEXT-UNIFY S-A). PROMOTED VERBATIM from src/flux/display/scene-geom.ts (a tier
// move — the ONE SDF bake now lives at the engine tier; flux re-exports it, one source).
//
// edt8 — exact euclidean distance transform (Felzenszwalb & Huttenlocher, 1D parabolas
// × 2 passes, O(n)): the SDF glyph-atlas bake. The host rasterizes the glyph (browser
// OffscreenCanvas at 2× the target size), edt8 converts the ANTIALIASED coverage into a
// signed 8-bit distance field (0.5 = the contour); the text/sceneTex kernels render it
// by smoothstep — crisp at any zoom/DPR in the ~0.25-4× range, the reference technique
// (Valve 2007) at the cost of a bitmap atlas.
//
// Pure CPU, zero dependencies — node-testable.

const INF = 1e20;

/** in-place 1D transform (f = squared distances) — O(n). */
function edt1d(f: Float64Array, d: Float64Array, v: Int32Array, z: Float64Array, n: number): void {
  let k = 0;
  v[0] = 0;
  z[0] = -INF;
  z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const dq = q - v[k];
    d[q] = dq * dq + f[v[k]];
  }
}

/** 8-bit SDF of an alpha coverage (0..255, w×h): 128 = the contour (alpha 0.5), `range`
 * px of ramp on each side (default 8 — the 2× bake targets ~4 effective px). Returns an
 * R8 buffer ready for the atlas (255 = deep INSIDE, 0 = far outside). EXACT euclidean
 * distance (2 1D passes per axis, inside AND outside — never an approximate chamfer:
 * glyph corners stay sharp). */
export function edt8(alpha: Uint8Array | Uint8ClampedArray, w: number, h: number, range = 8): Uint8Array<ArrayBuffer> {
  const n = w * h;
  const outside = new Float64Array(n);
  const inside = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    // FRACTIONAL seeds (the tiny-sdf refinement): an antialiased EDGE pixel
    // (0 < α < 1) seeds the distance ±(0.5−α) px squared — the contour lands at
    // SUB-PIXEL precision (the host bake's Canvas2D coverage is antialiased: without
    // this the contour would quantize to the half-texel and zooming would facet);
    // hard pixels (α ∈ {0, 1}) keep the exact binary 0/INF semantics.
    const a = alpha[i] / 255;
    if (a >= 1) { outside[i] = 0; inside[i] = INF; }
    else if (a <= 0) { outside[i] = INF; inside[i] = 0; }
    else {
      const o = Math.max(0, 0.5 - a);
      const q = Math.max(0, a - 0.5);
      outside[i] = o * o;
      inside[i] = q * q;
    }
  }
  const size = Math.max(w, h);
  const f = new Float64Array(size);
  const d = new Float64Array(size);
  const v = new Int32Array(size);
  const z = new Float64Array(size + 1);
  for (const g of [outside, inside]) {
    for (let x = 0; x < w; x++) { // columns
      for (let y = 0; y < h; y++) f[y] = g[y * w + x];
      edt1d(f, d, v, z, h);
      for (let y = 0; y < h; y++) g[y * w + x] = d[y];
    }
    for (let y = 0; y < h; y++) { // rows
      for (let x = 0; x < w; x++) f[x] = g[y * w + x];
      edt1d(f, d, v, z, w);
      for (let x = 0; x < w; x++) g[y * w + x] = d[x];
    }
  }
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    // SIGNED distance in px (>0 = inside) → [0,255], 128 at the contour
    const sd = Math.sqrt(inside[i]) - Math.sqrt(outside[i]);
    const t = 128 + (sd * 128) / range;
    out[i] = t < 0 ? 0 : t > 255 ? 255 : Math.round(t);
  }
  return out;
}
