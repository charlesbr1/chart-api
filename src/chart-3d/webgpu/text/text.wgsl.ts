// src/chart-3d/webgpu/text/text.wgsl.ts — the engine TEXT kernel (TEXT-UNIFY S-A).
//
// ONE kernel, TWO fragment modes selected by uniform flag (u.p0.y — the sceneTex
// uniform-branch idiom, taxonomy 3-tiers):
//   0 = RUN — raw-alpha atlas sample × color. The bitmap was rasterized by the NATIVE
//       OS rasterizer at exact size×dpr and the emitter snaps quad origins to device
//       px, so sampling is 1:1 texel-on-pixel — the fragment just modulates. This is
//       the small-label crispness strata (9-11px chrome).
//   1 = SDF — smoothstep with a SCREEN-PX ramp driven by u.p0.z (sdfRamp), NOT fwidth:
//       the ramp is uniform-per-draw (screen-fixed labels share one exact ramp; the
//       derivative trick is unnecessary and non-deterministic across GPUs). Coverage
//       ramps over exactly one device px when sdfRamp = SDF_RANGE · dpr · renderScale
//       (derivation: edt8 stores sd = 0.5 + px_bake/(2·SDF_RANGE); the 2× bake means
//       1 device px = 2/(dpr·renderScale) bake px ⇒ Δsd per device px =
//       1/(SDF_RANGE·dpr·renderScale)).
//
// Instance layout = sceneTexInst VERBATIM (10 floats: pos, half, rot, uv0, uv1, tint
// unorm8x4) — one vertex-layout, one stream shape across every textured quad kernel.
// Uniform struct = the sceneTex 40-float block VERBATIM with the anim slots DECLARED
// and INERT (the sceneTexExt parity precedent: same arena push size, same BGL
// 'uniformTex', zero new layouts). p0 = {alphaMul, mode, sdfRamp, 0}.
//
// Blend premult, depth-test less-equal, no depth write, cull none, flat1x (msaa:1) —
// text needs no MSAA: RUN is pre-antialiased by the OS, SDF carries its own analytic
// edge. The z-order win over SVG chrome: text draws INSIDE the pass, after or before
// any GPU layer the painter order chooses.

export const TEXT_WGSL = /* wgsl */ `struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x = alphaMul, y = mode (0 = RUN raw-alpha, 1 = SDF), z = sdfRamp (SDF screen-px ramp), w = 0
  vp : vec4<f32>,            // data→px affine (identity for screen-fixed chrome)
  anim : array<vec4<f32>, 3>, // DECLARED INERT — 40-float parity with the sceneTex block (one arena discipline)
  animMeta : vec4<f32>,
};
@group(0) @binding(0) var<uniform> u : U;
@group(1) @binding(0) var tex : texture_2d<f32>;
@group(1) @binding(1) var smp : sampler;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
  @location(1) @interpolate(flat) tint : vec4<f32>,   // straight rgba
};

@vertex
fn vs(
  @location(0) a_corner : vec2<f32>,   // ±1 unit quad
  @location(1) i_pos : vec2<f32>,      // center — data space (vp) or px (identity vp)
  @location(2) i_half : vec2<f32>,     // half extents px
  @location(3) i_rot : f32,            // SDF strata only (RUN packs 0 — router law)
  @location(4) i_uv0 : vec2<f32>,      // atlas rect min (normalized)
  @location(5) i_uv1 : vec2<f32>,      // atlas rect max
  @location(6) i_tint : vec4<f32>,     // unorm8x4
) -> VOut {
  let cx = u.vp.x * i_pos.x + u.vp.y;
  let cy = u.vp.z * i_pos.y + u.vp.w;
  let l = a_corner * i_half;
  let cr = cos(i_rot);
  let sr = sin(i_rot);
  let w = vec2<f32>(cr * l.x - sr * l.y, sr * l.x + cr * l.y);
  var out : VOut;
  out.pos = u.matrix * vec4<f32>(cx + w.x, cy + w.y, 0.0, 1.0);
  out.uv = mix(i_uv0, i_uv1, a_corner * 0.5 + vec2<f32>(0.5, 0.5));
  out.tint = i_tint;
  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let s = textureSample(tex, smp, in.uv).r;
  var cov : f32;
  if (u.p0.y < 0.5) {
    cov = s;                                                   // RUN — the OS rasterizer's own AA, 1:1 texels
  } else {
    cov = clamp((s - 0.5) * u.p0.z + 0.5, 0.0, 1.0);           // SDF — exact screen-px ramp (see header)
  }
  let a = in.tint.a * cov;
  return vec4<f32>(in.tint.rgb * a, a) * u.p0.x;
}
`;
