// src/chart-3d/webgpu/shaders/particle.wgsl.ts — additive billboard particles for the intro FX (glow halo / fire /
// sparks / embers / fireworks). Same camera-facing recipe as dots.wgsl: project the particle CENTRE (z=0, so it
// tilts + settles WITH the camera and lands pixel-aligned at β=0), then offset the unit-quad corner in CLIP
// space by corner·sizePx·pxScale·clip.w (·clip.w cancels the perspective divide → fixed on-screen px size). The
// fragment is a soft radial falloff × per-particle colour × per-particle alpha × a global intensity, emitted
// PREMULTIPLIED — drawn through the ADDITIVE pipeline (src=ONE, dst=ONE) so overlapping particles accumulate
// light (the glow look) and show over BOTH the candles and the transparent areas (the page composites the
// premultiplied canvas). z is NOT scaled by depthFactor — a billboard never collapses in z.
//
// Uniform block: mat4 matrix; vec4 params = (pxScaleX=2/cw, pxScaleY=2/ch, globalAlpha, _).
// Instance (per particle, 7 f32): center.xy, sizePx, colour.rgb, alpha.

export const PARTICLE_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  params : vec4<f32>,        // xy = pxScale (2/cw, 2/ch), z = globalAlpha
};
@group(0) @binding(0) var<uniform> u : U;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,       // the unit-quad corner (-1..1) → radial coordinate
  @location(1) color : vec3<f32>,
  @location(2) alpha : f32,
};

@vertex
fn vs(
  @location(0) a_corner : vec2<f32>,   // static unit-quad corner in [-1,1]
  @location(1) a_center : vec2<f32>,   // per-instance world centre (CSS-pixel space)
  @location(2) a_size : f32,           // per-instance radius (CSS px)
  @location(3) a_color : vec3<f32>,
  @location(4) a_alpha : f32,
) -> VOut {
  var clip = u.matrix * vec4<f32>(a_center.x, a_center.y, 0.0, 1.0);
  let off = a_corner * a_size * u.params.xy * clip.w;   // ·clip.w cancels the perspective divide → fixed px size
  clip.x = clip.x + off.x;
  clip.y = clip.y + off.y;
  var out : VOut;
  out.pos = clip;
  out.uv = a_corner;
  out.color = a_color;
  out.alpha = a_alpha;
  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let d = length(in.uv);                          // 0 centre → 1 at the inscribed-circle edge → √2 at corners
  let fall = clamp(1.0 - d, 0.0, 1.0);
  let a = fall * fall * in.alpha * u.params.z;     // soft quadratic radial falloff × particle α × global intensity
  return vec4<f32>(in.color * a, a);               // PREMULTIPLIED (additive pipeline accumulates this)
}
`;
