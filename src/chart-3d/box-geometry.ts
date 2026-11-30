// src/chart-3d/box-geometry.ts — the STATIC unit geometry every candle instance expands (one mesh,
// uploaded once; the per-candle box comes from instance attributes in the vertex shader). PURE data
// + node-tested. No GL here (renderer.js uploads these arrays).
//
// A candle = a rectangular prism (6 faces) + a thin wick quad. We DISABLE back-face culling
// (design B1: both the top AND bottom cap must be drawable depending on β; the opaque depth buffer
// resolves occlusion), so winding is irrelevant — each face is just two triangles over its quad.
//
// A vertex does NOT carry a position; it carries SELECTORS the shader turns into a world point from
// the instance attrs:
//   a_sel = (sx, sy, sz) ∈ {0,1}³ → x = mix(L,R,sx), y = mix(yTop,yBot,sy), z = mix(zBack,zFront,sz)
//   a_faceId → the per-face lightness + (sides) the front→back shade gradient
//   a_part   → 0 = body, 1 = wick (the shader overrides y to [yHigh,yLow], z to the mid-plane,
//              x to the thin wick width), 2 = TICK (DP-3 candle-node: the OHLC-bar open/close ticks
//              + the hi-low close mark — a thin HORIZONTAL quad the shader places from the instance's
//              open/close level, DEGENERATE for the candle/hollow styles → 0 fragments, byte-identical)
// 9 quads (6 body faces + 1 wick + 2 ticks) × 4 verts = 36 verts; × 6 indices = 54 indices. The 2 tick
// quads are DP-3 additions: the candle FLAT draw never selects them (WICK+FRONT only) and the candle
// RELIEF draw runs them at style 0 (candle) where the shader collapses them to a point → byte-identical.

export const FACE_FRONT = 0;
export const FACE_BACK = 1;
export const FACE_TOP = 2;
export const FACE_BOTTOM = 3;
export const FACE_LEFT = 4;
export const FACE_RIGHT = 5;
export const FACE_WICK = 6;
export const FACE_OTICK = 7;   // DP-3: OHLC-bar OPEN tick (left)
export const FACE_CTICK = 8;   // DP-3: OHLC-bar CLOSE tick (right) / hi-low close mark (centred)

export const PART_BODY = 0;
export const PART_WICK = 1;
export const PART_TICK = 2;   // DP-3: a thin HORIZONTAL bar tick (open/close level), placed by the shader per style

// Each quad: its faceId, part, and the 4 corner selectors (sx,sy,sz) walked around the quad.
// (z selector for the wick is unused — the shader fixes the wick at the mid-plane.)
const QUADS = [
  // body faces
  { face: FACE_FRONT, part: PART_BODY, corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] }, // sz=1
  { face: FACE_BACK, part: PART_BODY, corners: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]] }, // sz=0
  { face: FACE_TOP, part: PART_BODY, corners: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]] }, // sy=0 (top = smaller y)
  { face: FACE_BOTTOM, part: PART_BODY, corners: [[0, 1, 0], [1, 1, 0], [1, 1, 1], [0, 1, 1]] }, // sy=1
  { face: FACE_LEFT, part: PART_BODY, corners: [[0, 0, 0], [0, 1, 0], [0, 1, 1], [0, 0, 1]] }, // sx=0
  { face: FACE_RIGHT, part: PART_BODY, corners: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]] }, // sx=1
  // wick quad (sx selects thin width, sy selects yHigh→yLow; sz unused)
  { face: FACE_WICK, part: PART_WICK, corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
  // DP-3 tick quads (sx selects the horizontal tick extent, sy selects the thin thickness; sz unused).
  { face: FACE_OTICK, part: PART_TICK, corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
  { face: FACE_CTICK, part: PART_TICK, corners: [[0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]] },
];

export const VERT_COUNT = QUADS.length * 4;   // 36
export const INDEX_COUNT = QUADS.length * 6;  // 54
export const QUAD_INDICES = 6;                // indices per quad (two triangles)
// Index OFFSETS (in index elements, ×2 for the Uint16 byte offset) of the body FRONT face + the WICK quad —
// the renderer's translucent surplus pass (drawFading) draws ONLY these two for SINGLE-coverage blending (a
// flat body rect + wick, the 2D exit/enter twin). Derived from the QUADS order so a reorder can't desync them.
export const FRONT_INDEX_OFFSET = QUADS.findIndex((q) => q.face === FACE_FRONT) * QUAD_INDICES;  // 0
export const WICK_INDEX_OFFSET = QUADS.findIndex((q) => q.face === FACE_WICK) * QUAD_INDICES;    // 36
// DP-3 candle-node tick offsets — the OHLC-bar/hi-low FLAT draw selects these (the candle flat draw never does).
export const OTICK_INDEX_OFFSET = QUADS.findIndex((q) => q.face === FACE_OTICK) * QUAD_INDICES;  // 42
export const CTICK_INDEX_OFFSET = QUADS.findIndex((q) => q.face === FACE_CTICK) * QUAD_INDICES;  // 48

/**
 * Build the static unit geometry as flat typed arrays for upload.
 *   sel: 3 floats/vert (sx,sy,sz); faceId: 1/vert; part: 1/vert; index: 6/quad (two triangles).
 */
export function buildBoxGeometry(): {
  sel: Float32Array<ArrayBuffer>; faceId: Float32Array<ArrayBuffer>; part: Float32Array<ArrayBuffer>;
  index: Uint16Array<ArrayBuffer>; vertCount: number; indexCount: number;
} {
  const sel = new Float32Array(VERT_COUNT * 3);
  const faceId = new Float32Array(VERT_COUNT);
  const part = new Float32Array(VERT_COUNT);
  const index = new Uint16Array(INDEX_COUNT);
  let v = 0, i = 0;
  for (const q of QUADS) {
    const base = v;
    for (const c of q.corners) {
      sel[v * 3] = c[0]; sel[v * 3 + 1] = c[1]; sel[v * 3 + 2] = c[2];
      faceId[v] = q.face;
      part[v] = q.part;
      v++;
    }
    // two triangles over the quad (winding irrelevant — culling is off): (0,1,2) + (0,2,3)
    index[i++] = base; index[i++] = base + 1; index[i++] = base + 2;
    index[i++] = base; index[i++] = base + 2; index[i++] = base + 3;
  }
  return { sel, faceId, part, index, vertCount: VERT_COUNT, indexCount: INDEX_COUNT };
}
