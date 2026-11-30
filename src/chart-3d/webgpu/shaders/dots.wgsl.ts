// src/chart-3d/webgpu/shaders/dots.wgsl.ts — WGSL port of the camera-facing DOTS billboard program (SAR markers).
// Projects the dot CENTRE (z=0, so the depth test still occludes it behind nearer candles) then offsets the
// unit-quad corner in CLIP space by corner·radiusPx·pxScale·clip.w. Multiplying by clip.w CANCELS the
// perspective divide for the offset → fixed on-screen size (radiusPx CSS px) at any depth/tilt. z is NOT
// scaled by depthFactor — a billboard never collapses in z; at β=0 the centre is at z=0 → pixel-identical to
// the old flat dot. PREMULTIPLIED output (colour BY CLASS, like the 2D markers).
//
// Uniform block: mat4 matrix; vec4 params=(pxScaleX, pxScaleY, radiusPx, _); vec4 color.

export const DOTS_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  params : vec4<f32>,        // xy=pxScale (2/cw,2/ch), z=radiusPx
  color : vec4<f32>,
  vp : vec4<f32>,            // per-pane VIEWPORT affine (sxX,txX,syY,tyY) → maps the dot CENTRE DATA-space → pixels.
                             // IDENTITY (1,0,1,0) ⇒ centre unchanged (byte-identical); the ±radius corner offset
                             // stays a fixed CLIP-space px size (applied AFTER, below) regardless of vp.
};
@group(0) @binding(0) var<uniform> u : U;

@vertex
fn vs(@location(0) a_center : vec2<f32>, @location(1) a_corner : vec2<f32>) -> @builtin(position) vec4<f32> {
  let cx = u.vp.x * a_center.x + u.vp.y;
  let cy = u.vp.z * a_center.y + u.vp.w;
  var clip = u.matrix * vec4<f32>(cx, cy, 0.0, 1.0);
  let off = a_corner * u.params.z * u.params.xy * clip.w;   // ·clip.w cancels the perspective divide → fixed px size
  clip.x = clip.x + off.x;
  clip.y = clip.y + off.y;
  return clip;
}

@fragment
fn fs() -> @location(0) vec4<f32> {
  return vec4<f32>(u.color.rgb * u.color.a, u.color.a);   // premultiplied
}
`;

// DOTS-SIZED (DP-5 bubble) — the per-vertex-radius twin of DOTS_WGSL above. Identical projection
// and premultiplied output; the ONLY delta is the radius source: @location(2) a_radius (CSS px,
// baked per point by the bubble descriptor's area-true sqrt scale) replaces the uniform params.z.
// A separate const on purpose (a structural vertex-layout variant forks the module — the
// line-expand pair precedent); the shipped DOTS_WGSL stays byte-identical.
export const DOTS_SIZED_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  params : vec4<f32>,        // xy=pxScale (2/cw,2/ch); z unused (radius is per-vertex)
  color : vec4<f32>,
  vp : vec4<f32>,            // per-pane VIEWPORT affine (sxX,txX,syY,tyY) — centre only, like DOTS
};
@group(0) @binding(0) var<uniform> u : U;

@vertex
fn vs(@location(0) a_center : vec2<f32>, @location(1) a_corner : vec2<f32>, @location(2) a_radius : f32) -> @builtin(position) vec4<f32> {
  let cx = u.vp.x * a_center.x + u.vp.y;
  let cy = u.vp.z * a_center.y + u.vp.w;
  var clip = u.matrix * vec4<f32>(cx, cy, 0.0, 1.0);
  let off = a_corner * a_radius * u.params.xy * clip.w;   // ·clip.w cancels the perspective divide → fixed px size
  clip.x = clip.x + off.x;
  clip.y = clip.y + off.y;
  return clip;
}

@fragment
fn fs() -> @location(0) vec4<f32> {
  return vec4<f32>(u.color.rgb * u.color.a, u.color.a);   // premultiplied
}
`;
