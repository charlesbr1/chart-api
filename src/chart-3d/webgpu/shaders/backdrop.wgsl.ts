// src/chart-3d/webgpu/shaders/backdrop.wgsl.ts — a full-screen GRADIENT/TINT backdrop. A full-screen quad (generated from
// the vertex index, NO vertex buffer) outputs a VERTICAL gradient between two RGBA colours × a global alpha,
// PREMULTIPLIED. Drawn FIRST in the frame (the background the candles rise through), depthCompare 'always', no depth
// write. The reusable full-screen-tint primitive for the intro reveals that need a sky/dim (constellation night, radar
// dim, …) WITHOUT touching the candle pass. The global alpha fades to 0 before the t=1 handoff → byte-clean final frame.

export const BACKDROP_WGSL = /* wgsl */ `
struct U {
  top : vec4<f32>,      // top-edge colour RGBA (a = alpha at the top)
  bot : vec4<f32>,      // bottom-edge colour RGBA (a = alpha at the bottom)
  params : vec4<f32>,   // x = global alpha (reveal fade → 0 at the handoff); y,z,w reserved
};
@group(0) @binding(0) var<uniform> u : U;

struct VOut { @builtin(position) pos : vec4<f32>, @location(0) t : f32 };

@vertex
fn vs(@builtin(vertex_index) vi : u32) -> VOut {
  var P = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0),  vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0));
  let xy = P[vi];
  var o : VOut;
  o.pos = vec4<f32>(xy, 0.0, 1.0);
  o.t = (1.0 - xy.y) * 0.5;   // 0 at the screen TOP (NDC y +1) → 1 at the bottom
  return o;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let col = mix(u.top.xyz, u.bot.xyz, in.t);
  let a = mix(u.top.w, u.bot.w, in.t) * u.params.x;
  return vec4<f32>(col * a, a);   // PREMULTIPLIED
}
`;
