// src/chart-3d/webgpu/shaders/tunnel.wgsl.ts — a full-screen procedural TUNNEL (the GPU port of the wormhole CPU per-pixel
// raymarch). A full-screen quad (generated from the vertex index, NO vertex buffer); the fragment computes polar
// coordinates from a (wobbling) centre and renders a rushing tunnel — concentric glowing RINGS (depth v = K/r + scroll,
// the perspective that packs rings toward the vanishing point) + faint radial SPOKES (angular u = θ/2π + spin) over a
// blue depth gradient, with a bright rim of light pouring out of the wormhole MOUTH, a corner VIGNETTE, and an expanding
// central HOLE that reveals the chart (transparent inside holeR). PREMULTIPLIED, drawn FIRST (behind the candles),
// depthCompare 'always' + no depth write — like the backdrop primitive, but procedural + animated. OPT-IN (the driver
// only calls drawTunnel for the wormhole reveal); the candle pass is untouched → mode3d never sees it. The global fade
// (params w) → 0 + the hole growing past the screen → byte-clean handoff at t=1.

export const TUNNEL_WGSL = /* wgsl */ `
struct U {
  p0 : vec4<f32>,   // x=centreX (uv 0..1), y=centreY, z=aspect (cw/ch), w=fade (global alpha → 0 at the handoff)
  p1 : vec4<f32>,   // x=spin (angular offset), y=scroll (depth offset), z=K (perspective const), w=spiral (angular↔depth coupling)
  p2 : vec4<f32>,   // x=holeR (uv radius of the central reveal hole), y=vignette (0..1), z=brightness, w=_
};
@group(0) @binding(0) var<uniform> u : U;

struct VOut { @builtin(position) pos : vec4<f32>, @location(0) uv : vec2<f32> };

@vertex
fn vs(@builtin(vertex_index) vi : u32) -> VOut {
  var P = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0),  vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0));
  let xy = P[vi];
  var o : VOut;
  o.pos = vec4<f32>(xy, 0.0, 1.0);
  o.uv = vec2<f32>((xy.x + 1.0) * 0.5, (1.0 - xy.y) * 0.5);   // 0..1, y DOWN (screen space, matches the chart)
  return o;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  // aspect-correct offset from the (wobbling) tunnel centre → polar (r, θ)
  let d = vec2<f32>((in.uv.x - u.p0.x) * u.p0.z, in.uv.y - u.p0.y);
  let r = length(d);
  let holeR = u.p2.x;
  if (r <= holeR) { return vec4<f32>(0.0, 0.0, 0.0, 0.0); }     // the expanding reveal hole → transparent → the chart shows
  let ang = atan2(d.y, d.x) * 0.15915494 + 0.5;                // θ/2π + 0.5 → 0..1
  let uu = ang + u.p1.x;                                        // angular + spin
  let vv = u.p1.z / max(r, 0.02) + u.p1.y + ang * u.p1.w;       // depth: K/r (perspective) + scroll + spiral
  // bright concentric rings rushing outward (the tunnel walls — the depth cue), rolled off near the very centre where
  // K/r packs them sub-pixel (an alias/moiré dot at the vanishing point, visible before the hole opens) → fade for r<0.12.
  let ring = pow(abs(fract(vv) - 0.5) * 2.0, 3.5) * smoothstep(0.04, 0.12, r);
  let spoke = pow(abs(fract(uu * 12.0) - 0.5) * 2.0, 18.0);    // faint radial spokes
  let depth = clamp((r - holeR) * 3.0, 0.0, 1.0);              // 0 at the hole edge (deep/far) → 1 outward (near)
  let base = mix(vec3<f32>(0.02, 0.02, 0.08), vec3<f32>(0.10, 0.16, 0.42), depth);
  let glow = vec3<f32>(0.45, 0.65, 1.0) * ring * 1.35 + vec3<f32>(0.30, 0.50, 1.0) * spoke * 0.45;
  var col = base + glow * (0.35 + 0.65 * depth);
  col = col + vec3<f32>(0.50, 0.70, 1.0) * smoothstep(holeR + 0.16, holeR, r) * 0.5;   // the bright mouth-rim, light pouring out of the hole
  let vig = 1.0 - u.p2.y * smoothstep(0.35, 1.0, r);           // darken the corners
  col = col * vig * u.p2.z;
  let a = u.p0.w;                                              // global fade (→ 0 → byte-clean handoff)
  return vec4<f32>(col * a, a);                               // PREMULTIPLIED
}
`;
