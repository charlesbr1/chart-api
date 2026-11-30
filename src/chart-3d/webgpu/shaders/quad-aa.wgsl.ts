// src/chart-3d/webgpu/shaders/quad-aa.wgsl.ts — the §6.4 ANALYTIC-EDGE QUAD kernel (the
// AA-QUAD lot): one instanced convex quad = 12 floats [x0,y0 x1,y1 x2,y2 x3,y3 rgba], corners
// in order around the quad, EITHER winding (the VS computes the shoelace sign once, flat).
// CONVEX contract: a concave/self-intersecting (bowtie) input draws the convex half-plane
// intersection SILENTLY (min of 4 signed edges) — GIGO; every producer emits convex quads.
// The tri.wgsl F-c2 recipe with two quad-specific changes:
//   · the FS evaluates the 4 EDGE FUNCTIONS per fragment from FLAT corners — interpolated
//     distances are only linear over a triangle; across a quad's diagonal they kink, so the
//     per-fragment evaluation is the exact form (4 cross products — trivial);
//   · the AA is UNCONDITIONAL (no aaEnable gate): every radial surface is flat msaa:1 once
//     the MSAA mitigation dies (this kernel's whole point) — there is no msaa:4 consumer.
// VS: 6 verts/instance (tris 0-1-2 / 0-2-3), each corner MITERED outward so every edge gains
// 0.5 DEVICE px of feather room (clamped miter — a sliver cannot explode); the padded CSS-px
// position rides a linear varying, the TRUE corners ride flat. FS: min signed edge distance
// (inside-positive via the shoelace sign) → coverage = clamp(d·dpr + 0.5, 0, 1) — the B5
// 1-device-px ramp at the true silhouette (d = 0 ⇒ 0.5) — in PREMULTIPLIED alpha.
// Uniform block (20 floats): mat4 matrix · params(alpha, dprScale, 0, 0).

export const QUAD_AA_WGSL = /* wgsl */ `
struct U {
  m : mat4x4<f32>,
  params : vec4<f32>,          // x = draw alpha, y = dprScale (device px per CSS px)
};
@group(0) @binding(0) var<uniform> u : U;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) @interpolate(flat) c01 : vec4<f32>,
  @location(1) @interpolate(flat) c23 : vec4<f32>,
  @location(2) @interpolate(flat) rgba : vec4<f32>,
  @location(3) @interpolate(flat) sgn : f32,
  @location(4) px : vec2<f32>, // the padded CSS-px position (linear — the fragment's true px)
};

fn onorm(e : vec2<f32>, sgn : f32) -> vec2<f32> {
  let L = length(e);
  return select(vec2<f32>(0.0, 0.0), sgn * vec2<f32>(e.y, -e.x) / L, L > 1e-6);
}

@vertex
fn vs(@builtin(vertex_index) vi : u32,
      @location(0) c01 : vec4<f32>,
      @location(1) c23 : vec4<f32>,
      @location(2) rgba : vec4<f32>) -> VSOut {
  var c = array<vec2<f32>, 4>(c01.xy, c01.zw, c23.xy, c23.zw);
  // shoelace ×2 — the sign normalizes edge orientation for EITHER winding
  var area2 = 0.0;
  for (var i = 0u; i < 4u; i = i + 1u) {
    let a = c[i];
    let b = c[(i + 1u) % 4u];
    area2 = area2 + (a.x * b.y - b.x * a.y);
  }
  let sgn = select(-1.0, 1.0, area2 >= 0.0);
  const IDX = array<u32, 6>(0u, 1u, 2u, 0u, 2u, 3u);
  let k = IDX[vi];
  let p = c[k];
  // outward MITER: the two adjacent edges' outward normals (sign-normalized), summed and
  // scaled so every EDGE moves out 0.5 device px; the miter length clamps (¼ dot floor) so
  // a needle corner cannot shoot the pad to infinity — a sliver stays a sliver.
  let prev = c[(k + 3u) % 4u];
  let next = c[(k + 1u) % 4u];
  let eIn = p - prev;
  let eOut = next - p;
  // OUTWARD normals: rotate each edge −90° and orient by the shoelace sign (hand-derived on
  // (0,0)(10,0)(10,10)(0,10): area2=+200, edge0 normal (0,−1) = outward ✓ — holds for BOTH
  // windings since a flip negates area2 AND the rotation together). ZERO-SAFE (p1 HIGH): a
  // coincident-corner edge (the DEFAULT pyramid's apex hwTop=0 ⇒ c0==c1) fed raw normalize()
  // → NaN clip → BOTH triangles discarded → the whole apex slice vanished (the old
  // trapezoidTris path kept its valid triangle — a regression). A degenerate edge zeroes its
  // normal (the FS's max(length,1e-6) guard, mirrored); the tip then pads along the two REAL
  // edges and rasterizes with correct AA.
  let nIn = onorm(eIn, sgn);
  let nOut = onorm(eOut, sgn);
  let mSum = nIn + nOut;
  let mLen2 = max(dot(mSum, mSum), 1e-12);
  let miter = mSum * inverseSqrt(mLen2);
  let clearance = 0.5 / max(u.params.y, 1e-3);             // 0.5 DEVICE px in CSS px
  let scale = clearance / max(dot(miter, nIn), 0.25);      // edge clearance → miter length (¼-dot floor: interior angles < ~29° under-pad — the outside feather half clips at needle tips; no producer emits them, «a sliver stays a sliver»)
  let padded = p + miter * scale;
  var out : VSOut;
  out.pos = u.m * vec4<f32>(padded, 0.0, 1.0);
  out.c01 = c01;
  out.c23 = c23;
  out.rgba = rgba;
  out.sgn = sgn;
  out.px = padded;
  return out;
}

fn edgeD(a : vec2<f32>, b : vec2<f32>, p : vec2<f32>) -> f32 {
  let e = b - a;
  return (e.x * (p.y - a.y) - e.y * (p.x - a.x)) / max(length(e), 1e-6);
}

@fragment
fn fs(v : VSOut) -> @location(0) vec4<f32> {
  let c0 = v.c01.xy;
  let c1 = v.c01.zw;
  let c2 = v.c23.xy;
  let c3 = v.c23.zw;
  // sign EACH distance BEFORE the min: with sgn=−1 (CW input) min(raw)·sgn would pick the
  // FARTHEST edge (min of negatives) and read cov≈1 everywhere — the hard-step bug the
  // staircase probe caught headed. min of the sign-corrected distances = the nearest edge.
  let s = v.sgn;
  let d = min(min(edgeD(c0, c1, v.px) * s, edgeD(c1, c2, v.px) * s),
              min(edgeD(c2, c3, v.px) * s, edgeD(c3, c0, v.px) * s));
  let cov = clamp(d * u.params.y + 0.5, 0.0, 1.0);         // the B5 ramp: d=0 (the true edge) ⇒ 0.5
  let a = v.rgba.a * u.params.x * cov;
  return vec4<f32>(v.rgba.rgb * a, a);                     // premultiplied
}
`;
