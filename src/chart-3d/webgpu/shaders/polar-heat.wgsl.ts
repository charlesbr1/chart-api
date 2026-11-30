// src/chart-3d/webgpu/shaders/polar-heat.wgsl.ts — D14 (§6.9): the POLAR HEATMAP kernel. ONE
// screen-px bbox quad over the disc (6 verts from vertex_index — the fx idiom); the FRAGMENT
// inverts px → (r, θ) → cell and loads the SAME P5 lattice residents (unfilterable r32float
// values via textureLoad + the rgba8 LUT via a filtering sampler). O(disc pixels): cell count
// is irrelevant, there is NO per-cell geometry (the naive W×H annular-quad tessellation is
// the rejected shape — 360×64 would mint 46k triangles for zero visual gain).
//
// QUALITY (the §9.2/§2b bar):
//   · Analytic AA on ALL edges — a 1-DEVICE-px symmetric feather (the P8 recipe) on the outer
//     rim, the inner rim, and BOTH angular edges of a partial sweep (edge distance = Δθ·r px).
//     A full circle has NO angular edges: the feather is disabled there (a fake seam at the
//     wrap would be a lie) and the bilinear taps WRAP instead — sector W−1 blends into sector
//     0 with zero seam, the polar twin of the F7 partition wrap feather.
//   · Manual bilinear on CELL CENTERS when smooth=1 (r32float is unfilterable — deterministic
//     4-tap mix, the P5 heat discipline verbatim); any NaN tap falls back to the nearest cell
//     so a hole never smears a fake gradient. NaN nearest cell → discard (a hole, honestly).
//   · LUT sampling is texel-center exact ((t·(N−1)+0.5)/N — the surface/dots3d parity) over
//     an OKLAB-built ramp: banding-free by construction.
//
// PERF: early r² annulus reject BEFORE any sqrt/atan2 (the bbox corners beyond the pad never
// touch trig or textures); one atan2 + one sqrt per surviving fragment (~15 ALU — dwarfed by
// the texture fetch); 1 tap nearest / 4 taps smooth. The quad pads the bbox by ONE css px for
// the feather.
//
// STREAMING (D16): u.opts.w = headCol, the ring-buffer remap — logical column l fetches
// physical (l + head) % W as ONE conditional subtract (never fmod: both operands < W). CPU
// mirror: physicalCol() in chart-render/polar-heat.ts. head 0 = the static byte-path.
//
// Uniform block (128 B = mat4 + 4×vec4):
//   matrix mat4 · geo vec4 (cx, cy, rIn, rOut — screen px)
//   ang vec4 (startRad, sweepRad SIGNED, W, H) · dom vec4 (lo, hi, alpha, lutN)
//   opts vec4 (dprScale, smooth 0|1, fullCircle 0|1, headCol)

export const POLAR_HEAT_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  geo : vec4<f32>,
  ang : vec4<f32>,
  dom : vec4<f32>,
  opts : vec4<f32>,
};
@group(0) @binding(0) var<uniform> u : U;
@group(0) @binding(1) var heatTex : texture_2d<f32>;
@group(0) @binding(2) var lutTex : texture_2d<f32>;
@group(0) @binding(3) var lutSamp : sampler;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) px : vec2<f32>,         // screen-px position (the polar inverse runs here)
};

@vertex
fn vs(@builtin(vertex_index) vi : u32) -> VSOut {
  var corner = vec2<f32>(-1.0, -1.0);
  switch vi {
    case 0u: { corner = vec2<f32>(-1.0, -1.0); }
    case 1u: { corner = vec2<f32>(1.0, -1.0); }
    case 2u: { corner = vec2<f32>(-1.0, 1.0); }
    case 3u: { corner = vec2<f32>(-1.0, 1.0); }
    case 4u: { corner = vec2<f32>(1.0, -1.0); }
    default: { corner = vec2<f32>(1.0, 1.0); }
  }
  let p = u.geo.xy + corner * (u.geo.w + 1.0);              // bbox + the 1-px feather pad
  var out : VSOut;
  out.pos = u.matrix * vec4<f32>(p, 0.0, 1.0);
  out.px = p;
  return out;
}

// logical→physical column: the D16 ring remap (one conditional subtract — never fmod), then
// the texture fetch. c is ALREADY wrapped/clamped into [0, W) by the caller.
fn cellAt(c : i32, ring : i32) -> f32 {
  let W = i32(u.ang.z);
  var p = c + i32(u.opts.w);
  if (p >= W) { p = p - W; }
  return textureLoad(heatTex, vec2<i32>(p, clamp(ring, 0, i32(u.ang.w) - 1)), 0).x;
}

// wrap (full circle) or clamp (partial sweep) a possibly-out-of-range LOGICAL column
fn boundCol(c : i32) -> i32 {
  let W = i32(u.ang.z);
  if (u.opts.z > 0.5) {
    var m = c % W;
    if (m < 0) { m = m + W; }
    return m;
  }
  return clamp(c, 0, W - 1);
}

@fragment
fn fs(in : VSOut) -> @location(0) vec4<f32> {
  let d = in.px - u.geo.xy;
  let r2 = dot(d, d);
  let pad = 1.0;
  let rOutPad = u.geo.w + pad;
  if (r2 > rOutPad * rOutPad) { discard; }                  // beyond the pad: no sqrt, no atan2, no fetch
  let r = sqrt(r2);
  let dpr = select(1.0, u.opts.x, u.opts.x > 1e-3);
  // radial coverage: a symmetric 1-DEVICE-px feather on both rims (rIn 0 ⇒ the inner term
  // saturates at 1 — a full disc has no inner edge)
  var cov = clamp((u.geo.w - r) * dpr + 0.5, 0.0, 1.0);
  if (u.geo.z > 0.0) { cov = cov * clamp((r - u.geo.z) * dpr + 0.5, 0.0, 1.0); }
  if (cov <= 0.0) { discard; }
  // family angle (degrees-from-+x convention in radians; screen y is DOWN ⇒ −d.y), then the
  // position along the SWEEP DIRECTION wrapped into [0, 2π)
  let tau = 6.28318530717958647;
  let theta = atan2(-d.y, d.x);
  var rel = select(theta - u.ang.x, u.ang.x - theta, u.ang.y < 0.0);
  rel = rel - tau * floor(rel / tau);
  let asw = abs(u.ang.y);
  let full = u.opts.z > 0.5;
  if (!full) {
    // signed angular-edge distance in px (Δθ·r): positive inside the sweep, negative outside
    // — ONE symmetric feather centred on each edge (no half-step at the boundary)
    let inside = rel <= asw;
    let dAng = select(-min(rel - asw, tau - rel), min(rel, asw - rel), inside) * r;
    cov = cov * clamp(dAng * dpr + 0.5, 0.0, 1.0);
    if (cov <= 0.0) { discard; }
    if (!inside) {                                          // feather fragments sample their NEAREST edge cell
      rel = select(0.0, asw, (rel - asw) < (tau - rel));    // closer to the END edge ⇒ asw, else the START edge
    }
  }
  let W = u.ang.z;
  let H = u.ang.w;
  let fc = clamp(rel / asw, 0.0, 1.0) * W;                  // fractional sector ∈ [0, W]
  let fr = clamp((r - u.geo.z) / max(u.geo.w - u.geo.z, 1e-6), 0.0, 1.0) * H;
  var v : f32;
  if (u.opts.y > 0.5) {
    // manual bilinear on CELL CENTERS; columns WRAP on a full circle (the zero-seam blend),
    // clamp on a partial sweep; rings always clamp. NaN taps fall back to nearest.
    let fx = fc - 0.5;
    let fy = fr - 0.5;
    let c0 = i32(floor(fx));
    let r0 = i32(floor(fy));
    let tx = fract(fx);
    let ty = fract(fy);
    let v00 = cellAt(boundCol(c0), r0);
    let v10 = cellAt(boundCol(c0 + 1), r0);
    let v01 = cellAt(boundCol(c0), r0 + 1);
    let v11 = cellAt(boundCol(c0 + 1), r0 + 1);
    if (v00 != v00 || v10 != v10 || v01 != v01 || v11 != v11) {
      v = cellAt(boundCol(i32(floor(fc))), i32(floor(fr)));
    } else {
      v = mix(mix(v00, v10, tx), mix(v01, v11, tx), ty);
    }
  } else {
    v = cellAt(boundCol(i32(floor(fc))), i32(floor(fr)));
  }
  if (v != v) { discard; }                                  // NaN = a missing cell → a hole, honestly
  let t = clamp((v - u.dom.x) / max(u.dom.y - u.dom.x, 1e-30), 0.0, 1.0);
  let uLut = (t * (u.dom.w - 1.0) + 0.5) / u.dom.w;         // texel-center exact (surface parity)
  let rgb = textureSampleLevel(lutTex, lutSamp, vec2<f32>(uLut, 0.5), 0.0).rgb;
  let a = u.dom.z * cov;
  return vec4<f32>(rgb * a, a);                             // premultiplied
}
`;
