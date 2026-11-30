// src/chart-3d/webgpu/shaders/surface.wgsl.ts — P9 (DESIGN-chart-types §6.7): the 3D surface
// mesh. An INDEXED SHARED-VERTEX grid (1 vertex per lattice node, 6 indices per cell — the
// renderer owns the index buffer; ~4-6× fewer VS invocations than apichart's per-cell corner
// template) displaced by the SAME r32float height texture the heatmap uploads (one texture,
// two views of one lattice). NO normal storage anywhere: normals derive IN THE VERTEX SHADER
// from 4 height taps (central differences + cross product) — zero pass, zero texture, and
// autoscale/zSpan-coherent BY CONSTRUCTION (any cached world-space normal is stale the moment
// the Y scale moves — the dossier's core improvement over the reference's POINTS-RTT pass).
//
// Shading: wrap-Lambert, LUMINANCE-ONLY modulation of the colormap LUT — specular stays OFF
// (a highlight corrupts the encoding; §9.3's honest "real lighting"). NaN cells: the vertex
// snaps to z=0 and flags the fragment via the dedicated POSITIVE `hole` varying — the vertex
// writes 0/1 and the fragment discards at > 0.001, so ANY triangle touching a NaN corner holes
// whole (never an interpolated lie; pass-10 doc fix — the header claimed a "w<0 sentinel" that
// never existed). Positions ride the SAME matrix + per-pane affine.
//
// Row placement under LOG (review F4): the quad's y extents are the LOG-transformed first/last
// row values, but log is not linear — a LINEAR lerp between them puts every interior row on the
// chord, while heat's fragment inverts exactly (price = exp(value)); the β→0 degrade flip would
// snap rows and heatLevelAt tooltips would disagree. The UNIFORM-LEVELS contract (table-series:
// level r = lvl0 + r·pitch in PRICE space) lets the VS compute each row's TRUE value instead:
// mode=log ⇒ y = log(lvl0 + r·pitch) − vOrigin (display-side log in WGSL is allowed — det-math
// is CPU-authoritative-only); mode=linear keeps the original mix (byte-identical). CPU mirror:
// surfaceRowValue in chart-render/heatmap-representation.ts (the dot3dZ mirror discipline).
//
// Uniform block (176 B = mat4 + 7×vec4):
//   matrix mat4 · vp vec4 · quad vec4 (x0,y0,x1,y1 pack-space plane extents)
//   grid vec4 (W, H, mode 0=linear 1=log, zSpanPx) · lvl vec4 (lvl0Price, pitchPrice, vOrigin, depthFactor)
//   dom vec4 (lo, hi, alpha, lutN) · light vec4 (lx, ly, lz, wrap)
//   strm vec4 (headCol — the D16 ring remap, one conditional subtract after the LOGICAL
//   clamp: seam normals stay CLAMPED to the logical edge, never wrapped across the head)
//   (vertices ARE lattice nodes — no per-fragment row solve; the level map here drives the LOG row placement only)

export const SURFACE_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  vp : vec4<f32>,
  quad : vec4<f32>,
  grid : vec4<f32>,
  lvl : vec4<f32>,
  dom : vec4<f32>,
  light : vec4<f32>,
  strm : vec4<f32>,
};
@group(0) @binding(0) var<uniform> u : U;
@group(0) @binding(1) var heightTex : texture_2d<f32>;
@group(0) @binding(2) var lutTex : texture_2d<f32>;
@group(0) @binding(3) var lutSamp : sampler;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) t : f32,          // normalized height (the LUT coordinate)
  @location(1) lum : f32,        // wrap-Lambert luminance
  @location(2) hole : f32,       // vertex writes 0/1; fs discards at > 0.001 (any NaN corner)
};

fn heightAt(c : i32, r : i32) -> f32 {
  let W = i32(u.grid.x);
  let H = i32(u.grid.y);
  // D16 ring remap AFTER the logical clamp: the central-difference normal taps clamp at the
  // LOGICAL edges, so the temporally-discontinuous head seam never invents relief
  var cc = clamp(c, 0, W - 1) + i32(u.strm.x);
  if (cc >= W) { cc = cc - W; }
  return textureLoad(heightTex, vec2<i32>(cc, clamp(r, 0, H - 1)), 0).x;
}
fn normHeight(v : f32) -> f32 {
  return clamp((v - u.dom.x) / max(u.dom.y - u.dom.x, 1e-30), 0.0, 1.0);
}

@vertex
fn vs(@builtin(vertex_index) vid : u32) -> VSOut {
  let W = i32(u.grid.x);
  let c = i32(vid) % W;
  let r = i32(vid) / W;
  let h = heightAt(c, r);
  let isHole = h != h;
  let t = select(normHeight(h), 0.0, isHole);
  // plane position: node (c, r) → pack-space via the quad extents (columns span x0..x1, levels y0..y1)
  let fx = f32(c) / max(u.grid.x - 1.0, 1.0);
  let fy = f32(r) / max(u.grid.y - 1.0, 1.0);
  let dx = mix(u.quad.x, u.quad.z, fx);
  // the row's Y: linear = the exact quad lerp (byte-identical to pre-F4); log = the row's TRUE
  // value log(lvl0 + r·pitch) − vOrigin (the uniform-levels contract — see the header). The
  // max(1e-30) guards a non-positive row price (broken input under log) against log(≤0) = NaN.
  let rowPrice = u.lvl.x + f32(r) * u.lvl.y;
  let dyLog = log(max(rowPrice, 1e-30)) - u.lvl.z;
  let dy = select(mix(u.quad.y, u.quad.w, fy), dyLog, u.grid.z > 0.5);
  let px = u.vp.x * dx + u.vp.y;
  let py = u.vp.z * dy + u.vp.w;
  let z = t * u.grid.w * u.lvl.w;                        // normalized height × zSpanPx × depthFactor
  // central-difference normals in PX space (one-sided at edges via the clamp in heightAt);
  // NaN neighbours fall back to this node's height (a hole never bends its neighbours).
  let hs = h;
  var hl = heightAt(c - 1, r); if (hl != hl) { hl = hs; }
  var hr = heightAt(c + 1, r); if (hr != hr) { hr = hs; }
  var hd = heightAt(c, r - 1); if (hd != hd) { hd = hs; }
  var hu = heightAt(c, r + 1); if (hu != hu) { hu = hs; }
  let stepX = abs(u.vp.x) * (u.quad.z - u.quad.x) / max(u.grid.x - 1.0, 1.0);   // px per column step
  let stepY = abs(u.vp.z) * (u.quad.w - u.quad.y) / max(u.grid.y - 1.0, 1.0);   // px per level step (the AVERAGE under log — a shading approximation only, never a position)
  let dzdx = (normHeight(hr) - normHeight(hl)) * u.grid.w * u.lvl.w / max(2.0 * stepX, 1e-6);
  let dzdy = (normHeight(hu) - normHeight(hd)) * u.grid.w * u.lvl.w / max(2.0 * stepY, 1e-6);
  let n = normalize(vec3<f32>(-dzdx, -dzdy, 1.0));
  let l = normalize(u.light.xyz);
  let wrap = u.light.w;
  let lum = clamp((dot(n, l) + wrap) / (1.0 + wrap), 0.0, 1.0);
  var out : VSOut;
  out.pos = u.matrix * vec4<f32>(px, py, z, 1.0);
  out.t = t;
  out.lum = mix(0.35, 1.0, lum);                         // floor keeps valleys readable on the dark canvas
  out.hole = select(0.0, 1.0, isHole);
  return out;
}

@fragment
fn fs(in : VSOut) -> @location(0) vec4<f32> {
  if (in.hole > 0.001) { discard; }                      // any corner of a NaN cell → the whole triangle holes
  let uLut = (in.t * (u.dom.w - 1.0) + 0.5) / u.dom.w;
  let rgb = textureSampleLevel(lutTex, lutSamp, vec2<f32>(uLut, 0.5), 0.0).rgb * in.lum;
  let a = u.dom.z;
  return vec4<f32>(rgb * a, a);
}
`;
