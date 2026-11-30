// src/chart-3d/webgpu/shaders/pfglyph.wgsl.ts — the POINT & FIGURE X/O GLYPH program (DP-3 T4-P3).
// One tiny instanced SDF kernel for both marks: per instance a CELL (xCenter, yA, yB — the SAME 3-float
// columnInstance layout the P2 column kernel streams, so the pack side reuses the stride/layout verbatim),
// expanded from a static ±1 unit quad (the particleQuad template buffer); the fragment draws the mark by
// signed distance — X = the two cell diagonals, O = the inscribed ellipse ring — with a 1px analytic
// feather (no MSAA dependence). The mark kind is a PER-DRAW uniform (mode 0 = X, 1 = O): the producer
// splits columns into an X run and an O run and issues two draws, the column kernel's exact two-stream
// idiom. Per-draw glyphAlpha rides the uniform — the type-switch crossfade fades glyphs with ZERO extra
// pipeline (the drawMainFaded contract, day one).
//
// FLAT-only BY DESIGN: X/O are MARKS painted on the price plane (z = 0 under any tilt — the drawings/
// overlay-fill precedent), never extruded solids; no RELIEF override, no depth walls. Occlusion at β=0 is
// painter's order (premult, less-equal like the other flat families).
//
// Uniform block: mat4 matrix; vec4 p0=(halfW [world px], mode 0=X/1=O, strokePx 0=auto, glyphAlpha);
//   vec4 color(rgb); vec4 vp=(sxX,txX,syY,tyY) — the per-pane DATA→px affine (identity for pixel packs).
// Static vertex (loc 0): the ±1 unit-quad corner. Instance (loc 1): xCenter, yA, yB (cell edges, any order).

export const PFGLYPH_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x=halfW (world px), y=mode (0=X, 1=O), z=strokePx (0=auto), w=glyphAlpha
  color : vec4<f32>,         // straight rgb
  vp : vec4<f32>,            // viewport affine (sxX,txX,syY,tyY)
};
@group(0) @binding(0) var<uniform> u : U;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) l : vec2<f32>,                       // local cell coords, ±1 at the cell edges
  @location(1) @interpolate(flat) halfH : f32,      // the cell's half-height in px (per instance)
};

@vertex
fn vs(
  @location(0) a_corner : vec2<f32>,   // ±1 unit quad
  @location(1) a_col : vec3<f32>,      // xCenter, yA, yB (DATA space, mapped by vp)
) -> VOut {
  let halfW = u.p0.x;
  let xc = u.vp.x * a_col.x + u.vp.y;
  let yA = u.vp.z * a_col.y + u.vp.w;
  let yB = u.vp.z * a_col.z + u.vp.w;
  let yc = 0.5 * (yA + yB);
  let hh = 0.5 * abs(yB - yA);
  var out : VOut;
  out.pos = u.matrix * vec4<f32>(xc + a_corner.x * halfW, yc + a_corner.y * hh, 0.0, 1.0);
  out.l = a_corner;
  out.halfH = hh;
  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let hw = u.p0.x;
  let hh = in.halfH;
  let M = 0.78;                                      // the mark fills 78% of its cell (classic P&F margin)
  let p = vec2<f32>(in.l.x * hw, in.l.y * hh);       // px-local point in the cell
  let ex = hw * M;
  let ey = hh * M;
  // stroke HALF-width in px: explicit (u.p0.z > 0) or auto — 26% of the mark's minor half-extent,
  // clamped to [0.6, 2.4] so tiny cells stay legible and huge cells keep an elegant line.
  let t = select(clamp(min(ex, ey) * 0.26, 0.6, 2.4), u.p0.z, u.p0.z > 0.0);
  var d : f32;
  if (u.p0.y < 0.5) {
    // X — distance to the two diagonals of the ±(ex,ey) box
    let k = ey / max(ex, 1e-6);
    let inv = inverseSqrt(1.0 + k * k);
    d = min(abs(p.y - k * p.x), abs(p.y + k * p.x)) * inv;
  } else {
    // O — the inscribed ellipse ring, first-order euclidean distance (exact for circles; the standard
    // gradient normalization for ellipses — the stroke stays ~uniform at chart aspect ratios)
    let q = vec2<f32>(p.x / max(ex, 1e-6), p.y / max(ey, 1e-6));
    let f = length(q);
    let g = length(vec2<f32>(q.x / max(ex, 1e-6), q.y / max(ey, 1e-6)));
    d = abs(f - 1.0) / max(g, 1e-6);
  }
  let stroke = clamp(t - d + 0.5, 0.0, 1.0);         // 1px feather at the stroke edge
  // clip the diagonals to the mark box (the O ring is inside by construction; uniform is fine)
  let box = clamp(min(ex - abs(p.x), ey - abs(p.y)) + 0.5, 0.0, 1.0);
  let a = stroke * box * u.p0.w;
  return vec4<f32>(u.color.rgb * a, a);              // premultiplied
}
`;
