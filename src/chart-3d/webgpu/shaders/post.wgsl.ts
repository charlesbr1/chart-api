// src/chart-3d/webgpu/shaders/post.wgsl.ts — the screen-space POST pass. A full-screen quad (from the vertex index, NO
// vertex buffer) samples the already-rendered scene (resolved to an offscreen texture) and applies, in one pass:
// RGB CHROMA-SPLIT (glitch), horizontal JITTER (glitch), SCANLINES (hologram), a colour TINT (hologram), and a VIGNETTE.
// Each effect is gated by its own param × a global AMOUNT (params.w) → AMOUNT 0 = pixel-identical pass-through, so the
// reveal can fade the post out before the t=1 handoff (byte-clean). The scene is PREMULTIPLIED (transparent where empty
// → the page/SVG shows through); the post preserves that (output premult, alpha = max of the chroma samples).

export const POST_WGSL = /* wgsl */ `
struct U {
  params  : vec4<f32>,   // x=chromaPx, y=scanIntensity(0..1), z=vignette(0..1), w=AMOUNT (global fade; 0 = identity)
  params2 : vec4<f32>,   // x=texelW (1/widthPx), y=jitterPx, z=scanFreq (rows scale), w=_
  tint    : vec4<f32>,   // rgb = tint colour (multiplied), w = tint amount (0 = none)
};
@group(0) @binding(0) var<uniform> u : U;
@group(0) @binding(1) var srcTex : texture_2d<f32>;
@group(0) @binding(2) var srcSamp : sampler;

struct VOut { @builtin(position) pos : vec4<f32>, @location(0) uv : vec2<f32> };

@vertex
fn vs(@builtin(vertex_index) vi : u32) -> VOut {
  var P = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0),  vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0));
  let xy = P[vi];
  var o : VOut;
  o.pos = vec4<f32>(xy, 0.0, 1.0);
  o.uv = vec2<f32>((xy.x + 1.0) * 0.5, (1.0 - xy.y) * 0.5);
  return o;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let amt = u.params.w;
  let cx = u.params.x * u.params2.x * amt;       // chroma split in UV (px × texelW)
  let jx = u.params2.y * u.params2.x * amt;       // horizontal jitter in UV
  let base = in.uv + vec2<f32>(jx, 0.0);
  let r = textureSample(srcTex, srcSamp, base + vec2<f32>(cx, 0.0));
  let g = textureSample(srcTex, srcSamp, base);
  let b = textureSample(srcTex, srcSamp, base - vec2<f32>(cx, 0.0));
  var col = vec3<f32>(r.r, g.g, b.b);
  let a = max(r.a, max(g.a, b.a));
  // scanlines: darken alternating pixel rows (in.pos.y = framebuffer pixel row — @builtin(position) is the
  // fragment's device coord in the fragment stage), gated by scanIntensity × amt
  let scan = 1.0 - u.params.y * amt * (0.5 - 0.5 * cos(in.pos.y * u.params2.z));
  col = col * scan;
  // colour tint (hologram) — multiply toward the tint hue
  col = mix(col, col * u.tint.xyz, u.tint.w * amt);
  // vignette — darken the corners
  let d = distance(in.uv, vec2<f32>(0.5, 0.5));
  let vig = 1.0 - u.params.z * amt * smoothstep(0.4, 0.88, d);
  col = col * vig;
  return vec4<f32>(col, a);   // PREMULTIPLIED (alpha preserved → empty stays transparent → the page shows through)
}
`;
