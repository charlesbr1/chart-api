// src/chart-3d/webgpu/shaders/ring.wgsl.ts — additive expanding RING / shockwave program for the intro FX (shockwave's
// single ring, ripple's concentric rings, opus/stargate halos). Each instance is one ring: a unit quad ([-1,1]²,
// reused from the particle quad) is scaled in WORLD space to the ring's outer bound around its centre, projected
// by the camera (z=0 → a flat ring in the chart plane that tilts/settles with the camera → an ellipse when tilted).
// The fragment is an annulus SDF (soft falloff a band `thick` wide around `radius`), emitted PREMULTIPLIED for the
// ADDITIVE pipeline. The expansion (radius growth + fade) is driven CPU-side by the ring-step; this just draws it.
//
// Uniform block: mat4 matrix; vec4 params = (_, _, globalAlpha, _).
// Instance (per ring, 8 f32): centre.xy, radiusPx, thickPx, colour.rgb, alpha.

export const RING_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  params : vec4<f32>,        // z = globalAlpha
};
@group(0) @binding(0) var<uniform> u : U;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) local : vec2<f32>,   // world-px offset from the ring centre (perspective-correct)
  @location(1) radius : f32,
  @location(2) thick : f32,
  @location(3) color : vec3<f32>,
  @location(4) alpha : f32,
};

@vertex
fn vs(
  @location(0) a_corner : vec2<f32>,   // static unit quad [-1,1]²
  @location(1) a_center : vec2<f32>,   // ring centre (world / CSS-pixel space)
  @location(2) a_radius : f32,         // current ring radius (px)
  @location(3) a_thick : f32,          // band half-width / feather (px)
  @location(4) a_color : vec3<f32>,
  @location(5) a_alpha : f32,
) -> VOut {
  let R = a_radius + a_thick * 1.5;                 // quad covers the band + feather
  let world = a_center + a_corner * R;
  var o : VOut;
  o.pos = u.matrix * vec4<f32>(world.x, world.y, 0.0, 1.0);
  o.local = a_corner * R;
  o.radius = a_radius; o.thick = a_thick; o.color = a_color; o.alpha = a_alpha;
  return o;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let d = length(in.local);                                       // px from centre
  let glow = 1.0 - smoothstep(0.0, max(in.thick, 0.5), abs(d - in.radius));
  let a = glow * glow * in.alpha * u.params.z;
  return vec4<f32>(in.color * a, a);                              // PREMULTIPLIED (additive pipeline)
}
`;
