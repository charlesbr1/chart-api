// src/chart-3d/webgpu/shaders/dots3d.wgsl.ts — the RELIEF-3D round dot billboard (DP-5 P9
// leftovers: the scatter-3D series dot + the line-3D round join). The DOTS billboard projection
// with a per-vertex normalized depth: the centre rides the data-space viewport affine, its world
// z = a_t · zOffPx (zOffPx = zSpanPx · depthFactor, ONE product CPU-side — the surface's exact
// relief axis, so a dot and a surface node at equal t sit at the same height); the ±corner is a
// fixed CLIP-space px offset (·clip.w cancels the perspective divide — constant on-screen radius
// at any depth/tilt). depthFactor 0 collapses z → the β=0 flat frame draws the SAME stream at
// the flat scatter's exact positions (the degrade is positional-exact by construction).
//
// Fragment: a circular SDF over the interpolated corner-px varying — coverage feathered over ONE
// DEVICE px (the B5 ramp; params2.x = dpr, 0/absent → 1), fragments beyond the pad DISCARDED so
// the depth write only lands on circle pixels. The pipeline row is depth 'less' + WRITE: a dense
// cloud mutually occludes through the depth buffer with zero CPU sorting (the reference impl
// re-sorts points per frame — the mined trap). ACCEPTED COMPROMISE (review F10): the ≤1-device-px
// AA rim writes depth at PARTIAL alpha, so a rim pixel can occlude a neighbour dot behind it
// while inking it only partially — at most a 1-device-px halo around each front dot. MSAA does
// NOT soften this: the rim is triangle-INTERIOR coverage (the billboard quad covers the whole
// pad), so all 4 samples of a rim pixel take the SAME partial-alpha write. PREMULTIPLIED.
//
// CPU mirror: dot3dCoverage / dot3dZ in chart-render/relief3d-representations.ts — the oracle
// test drives the mirrors; tint validates this source (check:wgsl).
//
// COLOR-BY-Z (§3.4 polish): params2.y > 0.5 replaces the uniform rgb with a LUT sample at the
// dot's own normalized height t — the SAME rgba8 LUT texture family the heat/surface pair
// samples (id-keyed resident, OKLAB-built CPU-side), and the SAME center-of-texel mapping as
// surface.wgsl (uLut = (t·(N−1) + 0.5)/N, N = params2.z). Alpha stays u.color.a either way;
// the flag is PER-DRAW, so line-3D joins keep their series colour while scatter-3D dots ramp.
// The sample sits AFTER the coverage discard — textureSampleLevel needs no derivatives, so
// non-uniform control flow is legal there.
//
// Uniform block (32 floats): mat4 matrix; vec4 params=(pxScaleX, pxScaleY, radiusPx, zOffPx);
//   vec4 params2=(dprScale, colorByZ 0|1, lutN, _); vec4 color (straight rgb + alpha);
//   vec4 vp (viewport affine).

export const DOTS3D_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  params : vec4<f32>,        // xy=pxScale (2/cw, 2/ch), z=radiusPx (CSS px), w=zOffPx (zSpanPx·depthFactor)
  params2 : vec4<f32>,       // x=dprScale (device px per CSS px; 0 → 1), y=colorByZ (0|1), z=lutN
  color : vec4<f32>,         // straight rgb + alpha
  vp : vec4<f32>,            // per-pane VIEWPORT affine (sxX,txX,syY,tyY) — centre only, like DOTS
};
@group(0) @binding(0) var<uniform> u : U;
@group(0) @binding(1) var lutTex : texture_2d<f32>;
@group(0) @binding(2) var lutSamp : sampler;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) cornerPx : vec2<f32>,   // signed px offset from the dot centre (the SDF sample point)
  @location(1) t : f32,                // normalized height (the color-by-z LUT coordinate)
};

@vertex
fn vs(@location(0) a_center : vec2<f32>, @location(1) a_corner : vec2<f32>, @location(2) a_t : f32) -> VSOut {
  let cx = u.vp.x * a_center.x + u.vp.y;
  let cy = u.vp.z * a_center.y + u.vp.w;
  let z = a_t * u.params.w;                                 // mirrors dot3dZ (t · zSpanPx · df; 0 at β=0)
  var clip = u.matrix * vec4<f32>(cx, cy, z, 1.0);
  let dpr = select(1.0, u.params2.x, u.params2.x > 1e-3);
  let half = u.params.z + 0.5 / dpr;                        // rasterised radius = geometric + the AA pad (half a device px each side)
  let off = a_corner * half;
  clip.x = clip.x + off.x * u.params.x * clip.w;            // px → NDC (·pxScale) · clip.w (cancels /w → fixed px size)
  clip.y = clip.y + off.y * u.params.y * clip.w;
  var out : VSOut;
  out.pos = clip;
  out.cornerPx = off;                                       // interpolates to the fragment's px offset from centre
  out.t = clamp(a_t, 0.0, 1.0);
  return out;
}

@fragment
fn fs(in : VSOut) -> @location(0) vec4<f32> {
  let dpr = select(1.0, u.params2.x, u.params2.x > 1e-3);
  let dist = length(in.cornerPx) - u.params.z;              // signed px from the geometric edge (<0 inside)
  let cov = clamp(0.5 - dist * dpr, 0.0, 1.0);              // mirrors dot3dCoverage (the 1-DEVICE-px ramp)
  if (cov <= 0.0) { discard; }                              // outside the pad: no colour, NO DEPTH WRITE (circle-only occlusion)
  let n = max(u.params2.z, 2.0);
  let uLut = (in.t * (n - 1.0) + 0.5) / n;                  // center-of-texel (surface.wgsl's exact mapping)
  let lutRgb = textureSampleLevel(lutTex, lutSamp, vec2<f32>(uLut, 0.5), 0.0).rgb;
  let rgb = select(u.color.rgb, lutRgb, u.params2.y > 0.5); // per-draw flag: joins keep the series colour
  let a = u.color.a * cov;
  return vec4<f32>(rgb * a, a);                             // premultiplied
}
`;
