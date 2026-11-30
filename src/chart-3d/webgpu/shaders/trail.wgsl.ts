// src/chart-3d/webgpu/shaders/trail.wgsl.ts — additive GLOWING POLYLINE / TRAIL program for the intro FX (vector
// outlines, constellation connectors, stargate streaks, opus beams, comet trails, the mini-HTF flame). A polyline
// is drawn as INSTANCED line SEGMENTS: each instance is one segment (p0→p1) expanded in CLIP space into a
// width-px quad (perpendicular offset · pxScale · clip.w → fixed on-screen width at any depth/tilt, the dots/
// particle recipe). The fragment is a soft cross-line falloff × a "draw-on" mask (reveal the line from its start
// up to `drawProgress`, with a soft leading edge — the stroke-dasharray reveal), emitted PREMULTIPLIED for the
// ADDITIVE pipeline. z = 0 (the flat plane), so the trail tilts + settles WITH the camera and lands pixel-aligned.
//
// Uniform block: mat4 matrix; vec4 params = (pxScaleX=2/cw, pxScaleY=2/ch, globalAlpha, drawProgress).
// Instance (per segment, 11 f32): p0.xy, p1.xy, widthPx, colour.rgb, alpha, u0, u1 (arc-length fractions 0..1).

export const TRAIL_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  params : vec4<f32>,        // xy = pxScale, z = globalAlpha, w = drawProgress (0..1)
};
@group(0) @binding(0) var<uniform> u : U;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) side : f32,        // -1..1 across the line (soft edge)
  @location(1) uarc : f32,        // arc-length fraction along the whole polyline (draw-on)
  @location(2) color : vec3<f32>,
  @location(3) alpha : f32,
};

@vertex
fn vs(
  @location(0) a_corner : vec2<f32>,   // static quad: x = along {0,1}, y = across {-1,1}
  @location(1) a_p0 : vec2<f32>,       // segment start (world / CSS-pixel space)
  @location(2) a_p1 : vec2<f32>,       // segment end
  @location(3) a_w : f32,              // width (CSS px)
  @location(4) a_color : vec3<f32>,
  @location(5) a_alpha : f32,
  @location(6) a_u : vec2<f32>,        // (u0, u1) arc fractions at p0 / p1
) -> VOut {
  let c0 = u.matrix * vec4<f32>(a_p0.x, a_p0.y, 0.0, 1.0);
  let c1 = u.matrix * vec4<f32>(a_p1.x, a_p1.y, 0.0, 1.0);
  // screen-space segment direction (guard a zero-length segment), then the perpendicular for the width offset.
  let s0 = c0.xy / c0.w; let s1 = c1.xy / c1.w;
  var dir = s1 - s0;
  let len = length(dir);
  dir = select(vec2<f32>(1.0, 0.0), dir / len, len > 1e-6);
  let perp = vec2<f32>(-dir.y, dir.x);
  let base = select(c0, c1, a_corner.x > 0.5);                       // this vertex sits at p0 or p1
  let off = perp * (a_corner.y * a_w * 0.5) * u.params.xy * base.w;  // px → NDC · clip.w → fixed on-screen width
  var clip = base;
  clip.x = clip.x + off.x;
  clip.y = clip.y + off.y;
  var o : VOut;
  o.pos = clip;
  o.side = a_corner.y;
  o.uarc = select(a_u.x, a_u.y, a_corner.x > 0.5);
  o.color = a_color;
  o.alpha = a_alpha;
  return o;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let soft = 1.0 - abs(in.side);                              // soft falloff across the line → a glowing core
  let lead = clamp((u.params.w - in.uarc) / 0.06, 0.0, 1.0);  // draw-on: revealed where uarc ≤ drawProgress, soft tip
  let a = soft * soft * in.alpha * lead * u.params.z;
  return vec4<f32>(in.color * a, a);                          // PREMULTIPLIED (additive pipeline accumulates this)
}
`;
