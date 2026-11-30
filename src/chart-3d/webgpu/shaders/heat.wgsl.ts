// src/chart-3d/webgpu/shaders/heat.wgsl.ts — P5 (DESIGN-chart-types §1/§6.6): the texture+LUT
// grid. ONE data-space quad (no vertex buffer — corners from vertex_index, the fx idiom)
// spanning the whole lattice; the FRAGMENT resolves its cell — O(screen pixels), cell count
// irrelevant — loads the intensity from an UNFILTERABLE r32float texture (textureLoad; manual
// bilinear when smoothing is on — deterministic, no float-filtering feature needed), maps it
// through the normalization domain, and samples the colormap LUT (rgba8unorm, filtering
// sampler — banding-free ramps). A NaN load = a MISSING cell → transparent (§9.3's explicit
// styling; the discard keeps the canvas/backdrop visible).
//
// Y is VALUE space (the engine's pack space): under a log axis the uniform PRICE levels are
// non-uniform in value space, so the fragment inverts the seam (price = exp(value)) before the
// row map — grid.w carries the mode flag. The quad projects through the SAME matrix + per-pane
// viewport affine as every series (pan/zoom = a uniform change; tilt just works).
//
// Uniform block (160 B):
//   matrix mat4 · vp vec4 (sxX,txX,syY,tyY) · quad vec4 (x0,y0,x1,y1 — PACK space)
//   grid vec4 (W, H, colOff = packOrigin+0.5, mode 0=linear 1=log)
//   lvl  vec4 (yLoPrice, invPitch, vOrigin, smooth 0|1)
//   dom  vec4 (lo, hi, alpha, lutN)
//   strm vec4 (headCol — the D16 ring-buffer remap: logical column l fetches physical
//   (l + head) % W as one conditional subtract; 0 = the static byte-path. _, _, _)

export const HEAT_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  vp : vec4<f32>,
  quad : vec4<f32>,
  grid : vec4<f32>,
  lvl : vec4<f32>,
  dom : vec4<f32>,
  strm : vec4<f32>,
};
@group(0) @binding(0) var<uniform> u : U;
@group(0) @binding(1) var heatTex : texture_2d<f32>;
@group(0) @binding(2) var lutTex : texture_2d<f32>;
@group(0) @binding(3) var lutSamp : sampler;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) dpos : vec2<f32>,       // pack-space position (the cell solve runs here)
};

@vertex
fn vs(@builtin(vertex_index) vi : u32) -> VSOut {
  // two triangles over the quad: (0,0)(1,0)(0,1) + (0,1)(1,0)(1,1) in quad UV
  var corner = vec2<f32>(0.0, 0.0);
  switch vi {
    case 0u: { corner = vec2<f32>(0.0, 0.0); }
    case 1u: { corner = vec2<f32>(1.0, 0.0); }
    case 2u: { corner = vec2<f32>(0.0, 1.0); }
    case 3u: { corner = vec2<f32>(0.0, 1.0); }
    case 4u: { corner = vec2<f32>(1.0, 0.0); }
    default: { corner = vec2<f32>(1.0, 1.0); }
  }
  let dx = mix(u.quad.x, u.quad.z, corner.x);
  let dy = mix(u.quad.y, u.quad.w, corner.y);
  let px = u.vp.x * dx + u.vp.y;
  let py = u.vp.z * dy + u.vp.w;
  var out : VSOut;
  out.pos = u.matrix * vec4<f32>(px, py, 0.0, 1.0);
  out.dpos = vec2<f32>(dx, dy);
  return out;
}

fn cellValue(col : i32, row : i32) -> f32 {
  let W = i32(u.grid.x);
  let H = i32(u.grid.y);
  var c = clamp(col, 0, W - 1);
  let r = clamp(row, 0, H - 1);
  // D16 ring remap AFTER the logical clamp (so edge behaviour stays LOGICAL — the seam
  // neighbours are temporally discontinuous and must never blend across the head)
  c = c + i32(u.strm.x);
  if (c >= W) { c = c - W; }
  return textureLoad(heatTex, vec2<i32>(c, r), 0).x;
}

@fragment
fn fs(in : VSOut) -> @location(0) vec4<f32> {
  // column from pack-space x; row from the PRICE (invert the value seam under log)
  let colF = in.dpos.x + u.grid.z;                          // absolute bar + 0.5 → [0, W)
  let vAbs = in.dpos.y + u.lvl.z;                           // value space, absolute
  let price = select(vAbs, exp(vAbs), u.grid.w > 0.5);
  let rowF = (price - u.lvl.x) * u.lvl.y;                   // EDGE-based level space: row r owns [r, r+1)
  var v : f32;
  if (u.lvl.w > 0.5) {
    // manual bilinear on CELL CENTERS (centers sit at +0.5 in edge space); any NaN tap falls
    // back to the nearest cell (a missing cell must not smear a fake gradient into neighbours)
    let fx = colF - 0.5;
    let fy = rowF - 0.5;
    let c0 = i32(floor(fx));
    let r0 = i32(floor(fy));
    let tx = fract(fx);
    let ty = fract(fy);
    let v00 = cellValue(c0, r0);
    let v10 = cellValue(c0 + 1, r0);
    let v01 = cellValue(c0, r0 + 1);
    let v11 = cellValue(c0 + 1, r0 + 1);
    if (v00 != v00 || v10 != v10 || v01 != v01 || v11 != v11) {
      v = cellValue(i32(floor(colF)), i32(floor(rowF)));
    } else {
      v = mix(mix(v00, v10, tx), mix(v01, v11, tx), ty);
    }
  } else {
    v = cellValue(i32(floor(colF)), i32(floor(rowF)));
  }
  if (v != v) { discard; }                                  // NaN = missing cell → transparent
  let t = clamp((v - u.dom.x) / max(u.dom.y - u.dom.x, 1e-30), 0.0, 1.0);
  let uLut = (t * (u.dom.w - 1.0) + 0.5) / u.dom.w;         // texel-center correct
  let rgb = textureSampleLevel(lutTex, lutSamp, vec2<f32>(uLut, 0.5), 0.0).rgb;
  let a = u.dom.z;
  return vec4<f32>(rgb * a, a);                             // premultiplied
}
`;

// IMAGE (P5's textured-quad sibling — "pictures"): one data-space quad sampling an RGBA
// texture (logo/screenshot marks anchored in (time × price)). Same projection head as HEAT;
// the fragment is a plain filtered sample × opacity, premultiplied.
export const IMAGE_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  vp : vec4<f32>,
  quad : vec4<f32>,
  dom : vec4<f32>,             // x = opacity
};
@group(0) @binding(0) var<uniform> u : U;
@group(0) @binding(1) var imgTex : texture_2d<f32>;
@group(0) @binding(2) var imgSamp : sampler;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
};

@vertex
fn vs(@builtin(vertex_index) vi : u32) -> VSOut {
  var corner = vec2<f32>(0.0, 0.0);
  switch vi {
    case 0u: { corner = vec2<f32>(0.0, 0.0); }
    case 1u: { corner = vec2<f32>(1.0, 0.0); }
    case 2u: { corner = vec2<f32>(0.0, 1.0); }
    case 3u: { corner = vec2<f32>(0.0, 1.0); }
    case 4u: { corner = vec2<f32>(1.0, 0.0); }
    default: { corner = vec2<f32>(1.0, 1.0); }
  }
  let dx = mix(u.quad.x, u.quad.z, corner.x);
  let dy = mix(u.quad.y, u.quad.w, corner.y);
  let px = u.vp.x * dx + u.vp.y;
  let py = u.vp.z * dy + u.vp.w;
  var out : VSOut;
  out.pos = u.matrix * vec4<f32>(px, py, 0.0, 1.0);
  out.uv = vec2<f32>(corner.x, 1.0 - corner.y);             // image y-down over the quad's y-up
  return out;
}

@fragment
fn fs(in : VSOut) -> @location(0) vec4<f32> {
  let c = textureSampleLevel(imgTex, imgSamp, in.uv, 0.0);
  let a = c.a * u.dom.x;
  return vec4<f32>(c.rgb * u.dom.x * c.a, a);               // premultiplied (straight-alpha source)
}
`;
