// src/chart-3d/webgpu/shaders/panequad.wgsl.ts — P5 SPATIAL: a pane lifted into the chart
// scene as a textured quad (DESIGN-p5-spatial §3.3; mother spec §7/§7.1 « le joyau »).
//
// ONE module, BOTH pipeline families (flat msaa:1/no-depth via the flat1x-derived twin;
// relief msaa:4 + depth 'less'/no-write — occlusion per pixel against the candles' written
// depth). group(0) = the standard shared dynamic uniform; group(1) = texture + sampler (the
// uniformTex layout — the sceneTex per-texture bind-group cache is REUSED, zero new layout).
//
// Anchor paths (mode bit0):
//  · VIEWPORT (0) — DIRECT clip emission from the camera scalars (§7.1 ~10 flops):
//    w = 1 − zR/d · clip.xy = (ndcAnchor ± corner·ndcHalf)·w · clip.z = 0.5(m·zR+n) + 0.5w
//    with m = −1/zLim, n = zLim/d. Pixel stationarity and fixed size are EXACT BY
//    CONSTRUCTION (no matrix round-trip — the §22 billboard-stability row).
//  · CHART (1) — the anchor is WORLD px (the producer mapped bar/price through the frame's
//    viewport affine CPU-side; depth = WORLD z): billboard (bit1) projects the anchor
//    through M (the candles' exact path — parallax correct) then expands ±half in screen
//    space at the anchor's own w; in-plane (bit1=0) sends the 4 corners through M — the
//    quad orbits/tilts with the scene.
// Content (mode bit2): textured (capture, PREMULTIPLIED bytes — the station recipe) with
// `textureSampleBias` clamped ≤ +1.0 IN THE SHADER (a wrong CPU value can never blur text —
// doctrine), or flat accent (the LOD point rung — no sampling).
// Mask: rounded-rect SDF on the LOCAL quad (fwidth coverage AA — the flat-family
// discipline); frost rim = accent-tinted band inside the edge (§5.5 frame look). Content
// UVs are NEVER displaced (glyph rigidity: the quad is rigid). Output premultiplied ×
// opacity (per-quad: far attenuation × lift anim; 1 = IEEE identity).

export const PANEQUAD_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  cam : vec4<f32>,             // x = cw, y = ch, z = d (focal), w = zLim
};
@group(0) @binding(0) var<uniform> u : U;
@group(1) @binding(0) var tex : texture_2d<f32>;
@group(1) @binding(1) var smp : sampler;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
  @location(1) local : vec2<f32>,                       // LOCAL quad px (mask space)
  @location(2) @interpolate(flat) halfPx : vec2<f32>,
  @location(3) @interpolate(flat) knobs : vec4<f32>,    // x = radiusPx, y = bandPx, z = mipBias, w = opacity
  @location(4) @interpolate(flat) accent : vec4<f32>,   // straight rgba
  @location(5) @interpolate(flat) mode : f32,
};

@vertex
fn vs(
  @location(0) a_corner : vec2<f32>,   // ±1 unit quad (particleQuad template)
  @location(1) i_a : vec4<f32>,        // anchor.xy (viewport: SCREEN css px · chart: WORLD css px), halfSize.xy (css px)
  @location(2) i_b : vec4<f32>,        // x = depth (viewport: zR · chart: WORLD z), y = mode bits, zw = uv0
  @location(3) i_c : vec4<f32>,        // xy = uv1, z = mipBias, w = opacity
  @location(4) i_d : vec4<f32>,        // x = radiusPx, y = bandPx, zw = restHalf (band/radius scale anchor — CONSUMED at the S4/S5 LOD rungs when half diverges from rest; S3 packs restHalf == half)
  @location(5) i_accent : vec4<f32>,   // straight rgba
  @location(6) i_res : vec4<f32>,      // reserved (0) — one stride, later riders never re-bump
) -> VOut {
  let mode = i_b.y;
  let chartAnchored = (mode % 2.0) >= 1.0;             // bit0
  let inPlane = ((mode / 2.0) % 2.0) < 1.0;            // bit1 = billboard; in-plane when unset
  let half = i_a.zw;
  var clip : vec4<f32>;
  if (!chartAnchored) {
    // §7.1 direct emission — exact stationarity, zero matrix round-trip.
    let d = u.cam.z;
    let zLim = u.cam.w;
    let w = 1.0 - i_b.x / d;
    let ndcA = vec2<f32>(2.0 * i_a.x / u.cam.x - 1.0, 1.0 - 2.0 * i_a.y / u.cam.y);
    let ndcH = vec2<f32>(2.0 * half.x / u.cam.x, 2.0 * half.y / u.cam.y);
    // screen-space expansion: +corner.x → right; +corner.y → DOWN on screen (ndc y flips)
    let xy = (ndcA + vec2<f32>(a_corner.x, -a_corner.y) * ndcH) * w;
    let m = -1.0 / zLim;
    let n = zLim / d;
    clip = vec4<f32>(xy, 0.5 * (m * i_b.x + n) + 0.5 * w, w);
  } else if (inPlane) {
    // in-plane chart quad: world corners through M (orbits/tilts with the scene)
    let wp = vec2<f32>(i_a.x + a_corner.x * half.x, i_a.y + a_corner.y * half.y);
    clip = u.matrix * vec4<f32>(wp, i_b.x, 1.0);
  } else {
    // chart-anchored billboard: project the anchor through M (parallax-exact), expand by a
    // FIXED ndc half PRE-divide — the hardware divide by w then shrinks the quad in 1/w
    // (recedes ⇒ smaller), the projectedMinorAxis model and the §8 LOD ladder's premise.
    // (S5 fix: the earlier « · c0.w » made billboards screen-FIXED, contradicting both.)
    let c0 = u.matrix * vec4<f32>(i_a.x, i_a.y, i_b.x, 1.0);
    let ndcH = vec2<f32>(2.0 * half.x / u.cam.x, 2.0 * half.y / u.cam.y);
    clip = vec4<f32>(c0.xy + vec2<f32>(a_corner.x, -a_corner.y) * ndcH, c0.z, c0.w);
  }
  var out : VOut;
  out.pos = clip;
  // uv: corner (-1,-1) = quad top-left? corners: +y DOWN on screen (both paths flip y) ⇒
  // corner.y = -1 is the TOP row ⇒ uv.y = 0 there: uv = (c.x·0.5+0.5, c.y·0.5+0.5).
  out.uv = mix(i_b.zw, i_c.xy, a_corner * 0.5 + vec2<f32>(0.5, 0.5));
  out.local = a_corner * half;
  out.halfPx = half;
  out.knobs = vec4<f32>(i_d.x, i_d.y, i_c.z, i_c.w);
  out.accent = i_accent;
  out.mode = mode + i_res.x * 0.0;                     // consume i_res (reserved rider seat)
  return out;
}

// exact rounded-box SDF (Quilez) on the local quad plane
fn sdRoundBox(p : vec2<f32>, b : vec2<f32>, r : f32) -> f32 {
  let q = abs(p) - b + vec2<f32>(r, r);
  return length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - r;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let flatColor = ((in.mode / 4.0) % 2.0) >= 1.0;      // bit2 — the LOD point rung
  let radius = in.knobs.x;
  let band = in.knobs.y;
  let opacity = in.knobs.w;
  let d = sdRoundBox(in.local, in.halfPx, radius);
  let aa = max(fwidth(d), 0.75);                       // coverage AA floor (flat-family law)
  let cov = clamp(0.5 - d / aa, 0.0, 1.0);
  // UNCONDITIONAL sample (WGSL uniformity: implicit-derivative sampling may not sit under a
  // per-fragment branch — and a branchless select is cheaper anyway; flat mode binds the 1×1
  // white fallback, so the wasted tap is a single texel). Capture bytes are PREMULTIPLIED
  // (station recipe); the bias is clamped IN THE SHADER (doctrine: CPU can never blur text).
  let sampled = textureSampleBias(tex, smp, in.uv, clamp(in.knobs.z, 0.0, 1.0));
  let solid = vec4<f32>(in.accent.rgb * in.accent.a, in.accent.a);   // premultiplied accent (the LOD point rung)
  var content = select(sampled, solid, flatColor);
  // frost rim: accent-tinted band inside the edge (d ∈ [−band, 0]) — over premult content
  if (band > 0.0) {
    let rimT = clamp((d + band) / max(band, 1e-3), 0.0, 1.0);
    let rimA = rimT * in.accent.a;
    let rim = vec4<f32>(in.accent.rgb * rimA, rimA);
    content = content * (1.0 - rimA) + rim;
  }
  return vec4<f32>(content.rgb, content.a) * (cov * opacity);
}
`;
