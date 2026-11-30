// src/chart-3d/webgpu/shaders/doomfire.wgsl.ts — the PHOENIX doom-fire background. A full-screen quad (generated from
// the vertex index, NO vertex buffer) samples the low-res fire grid (R8Unorm heat, written each frame by the CPU
// doom-fire automaton, doom-fire.js) with a NEAREST sampler → chunky OLD-SCHOOL PIXELS, maps heat → the classic
// doom palette (black → maroon → red → orange → yellow → white-hot), and outputs PREMULTIPLIED with a heat-driven
// alpha (cold = transparent → the page shows through; hot = opaque fire) × a global reveal-fade (u.params.x).
// Drawn FIRST in the frame (the background the candles rise through), depthCompare 'always', no depth write.

export const DOOMFIRE_WGSL = /* wgsl */ `
struct U { params : vec4<f32> };   // x = global alpha (reveal bloom/fade); y,z,w reserved
@group(0) @binding(0) var<uniform> u : U;
@group(0) @binding(1) var fireTex : texture_2d<f32>;
@group(0) @binding(2) var fireSamp : sampler;

struct VOut { @builtin(position) pos : vec4<f32>, @location(0) uv : vec2<f32> };

@vertex
fn vs(@builtin(vertex_index) vi : u32) -> VOut {
  var P = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0),  vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0));
  let xy = P[vi];
  var o : VOut;
  o.pos = vec4<f32>(xy, 0.0, 1.0);
  // uv.y maps the SCREEN bottom (NDC y −1) → texture row H−1 (the fire source); top → row 0.
  o.uv = vec2<f32>((xy.x + 1.0) * 0.5, (1.0 - xy.y) * 0.5);
  return o;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let heat = textureSample(fireTex, fireSamp, in.uv).r;   // 0..1, NEAREST → pixelated
  // classic doom ramp (stacked smoothsteps): black → maroon → red → orange → yellow → white-hot
  var col = mix(vec3<f32>(0.0, 0.0, 0.0), vec3<f32>(0.5, 0.0, 0.0), smoothstep(0.0, 0.18, heat));
  col = mix(col, vec3<f32>(0.9, 0.12, 0.0), smoothstep(0.18, 0.4, heat));
  col = mix(col, vec3<f32>(1.0, 0.5, 0.0), smoothstep(0.4, 0.6, heat));
  col = mix(col, vec3<f32>(1.0, 0.85, 0.25), smoothstep(0.6, 0.82, heat));
  col = mix(col, vec3<f32>(1.0, 1.0, 0.9), smoothstep(0.82, 1.0, heat));
  let a = smoothstep(0.04, 0.2, heat) * u.params.x;       // cold → transparent; × the reveal fade
  return vec4<f32>(col * a, a);                           // PREMULTIPLIED
}
`;
