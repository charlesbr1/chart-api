// src/chart-3d/webgpu/shaders/skin.wgsl.ts — the liquid-skin WGSL family (P-LM palier 3 GPU
// flank · L1; spec §5.2/§5.6/§6/§12 + SKIN-LAB-REPORT freeze). Validated by the Tint gate
// (check:wgsl — every *_WGSL export). The T1 CPU half (packers, plan) is
// src/layout/skin-renderer.ts; the layouts here and the packers there are PINNED to each other
// (field-order + walk round-trip node tests, plus the headed battery).
//
// Frozen verdicts realized (never re-litigate):
//  · H1 — field = base round-box SDF + 1D perimeter displacement ring (capsule-smin is DEAD).
//    Ring lookup: Catmull-Rom 4-tap DEFAULT (absolute clean), linear 2-tap = the governed
//    fallback. SMOOTH_LOOKUP=1 (smoothstep) DOES NOT EXIST — measured ×3-deviation trap.
//  · H2 — every rim carries the AA floor `max(fwidth(d), 1)` (meniscus birth is a degenerate
//    saddle where fwidth collapses — the floor is inert on normal edges, mandatory here).
//  · H3 — captured content = rigid integer-textureLoad blits at CPU-precomputed origins
//    (SKIN_BOXES_WGSL ≈ the sealed lab BOX_BLIT); the material under them lenses freely.
//  · §6 — the shadow is IN-DRAW: a 2nd field evaluation at (p − offset) through
//    `alpha = Φ(−d/σ)` (normal CDF of the signed distance ≈ gaussian-blurred coverage — the
//    Wallace/Figma erf recipe generalized so the shadow FOLLOWS the soft-body deformation;
//    zero blur passes, zero extra textures). Uniform-coherent early-out when a pane casts none.
//
// The SOTA pass (post-review) pinned four laws this file now enforces structurally:
//  · ONE FIELD EVAL PER FRAGMENT: the entry fragment evaluates `paneField` + the analytic
//    gradient once and threads both through (the shadow's 2nd eval is the only intentional one).
//  · ONE RIM LAW (`shadeRim`): the per-pane skin and the merge SHELL shade through the SAME
//    function. They must — when two panes merge, `rimOff` moves rim ownership from the panes
//    to the shell; two different laws would POP the bottom edge at that flip.
//  · PREMULTIPLIED, ALWAYS: every layer emits rgb ≤ a. The rim's curvature glint desaturates
//    toward the LIGHT's white (a specular takes the light's colour, not the surface's) instead
//    of over-brightening + per-channel clamping — which rotated #22d3a3 toward cyan AND emitted
//    rgb > a (uncontrolled additive glow over the DOM).
//  · dpr-INVARIANT LOOK: everything reaching the shaders is device px, so any *literal* length
//    in here would silently rescale with dpr. The one such literal (the graticule period) is
//    now a CPU-corrected uniform (`frame.invGrid`).
//
// Composition contract (one fragment, premultiplied over-chain — §22 "chaîne premultiply sans
// double-assombrissement"): shadow (bottom) → material (filled: ∇d-lensed procedural glass;
// band: a rim-coloured bloom bleeding inward, the live DOM showing through) → rim (AA-floored,
// top-lit, κ-glinted; suppressed by flags.rimOff on merged panes — the SHELL draws the union
// rim instead).
//
// Shared-fragment discipline: perimeterParam/sdRoundBox/ringDelta/shadeRim exist ONCE below and
// are template-spliced into every module — the lab's "VERBATIM copy, KEEP IN SYNC" trap is dead
// by construction. Blend states (wired at L3): skin/shell/boxes = premultiplied over
// (src=one, dst=one-minus-src-alpha); kawase/blit = replace. All targets single-sample, no
// depth (§5.2 surface contract).

// ── storage layouts (pinned against skin-renderer.ts PANE_F32/SHELL_F32/BOX_F32) ─────────────

const STRUCT_FRAME = /* wgsl */ `
struct FrameU {
  canvas:  vec2f,    // device px
  invGrid: f32,      // 1 / (graticule period in DEVICE px) — CPU-corrected for dpr so the
                     // material keeps ONE css-px period on every display
  _pad:    f32,
};
`;

const STRUCT_PANE = /* wgsl */ `
struct PaneGeom {
  center:   vec2f,   // pane centre, device px
  halfSize: vec2f,   // pane half-size, device px
  radius:   f32,     // rest corner radius, device px
  band:     f32,     // FULL rim band width, device px
  perim:    f32,     // rest perimeter, device px
  ringBase: f32,     // first vec2 index of this pane's ring in \`rings\`
  flags:    vec4f,   // x: mode (0 band / 1 filled) · y: rimOff · z: lens strength px · w: quad margin px
  shadow:   vec4f,   // x,y: offset px · z: sigma px · w: alpha (0 = no shadow, early-out)
  rimColor: vec4f,   // straight alpha
  matColor: vec4f,
  matLine:  vec4f,
  // The perimeter walk's per-pane constants, PRECOMPUTED CPU-side. They used to be re-derived
  // per fragment (≈10 ALU, ×2 on the shadowed path) from storage loads no compiler can fold.
  // Packing them also gives the walk ONE source of truth (TS), pinned to the sealed soft-body
  // parametrization by a round-trip oracle test.
  walkA:    vec4f,   // ih.x, ih.y (= halfSize − radius), offR, offSE
  walkB:    vec4f,   // offB, offSW, offL, offNW
  maxDelta: f32,     // the ring's displacement BOUND in device px (CR-inflated, +1 px chord
                     // sagitta when a corner is 2D-flagged): |d − d0| ≤ this. It turns the rest
                     // field d0 into a CONSERVATIVE oracle for what a fragment can possibly
                     // paint — the early-outs below ride it.
  cornerMask: f32,   // CORNER-2D (design D1/R5): 4 × 6-bit quantized corner contributions in the
                     // walk's clockwise arc order (NE + SE·64 + SW·4096 + NW·262144 — 24 bits,
                     // exact in f32). Lane 0 ⇔ that corner keeps the pure 1D field; > 0 ⇔ the
                     // fragment blends toward the exact polyline field by lane/63.
  cornerMargin: f32, // R8: how far PAST the wedge boundary the exact path reaches (device px) —
                     // the rim visibility bound (band/2 + maxDelta), CPU-clamped to the window's
                     // tail coverage. 0 when unflagged. The arc↔edge joint at field regimes
                     // lands in the edge band, on the 1D interior-Voronoï jump: wedge-only
                     // missed it (probe-measured).
  foldPack: f32,     // FOLD-FIELD (D2): count·64 + lane, 0 dormant (float 39; \`neck\` stays at byte 160)
  neck:     vec4f,   // (x0,y0,x1,y1) device px: the ONLY region where a merge changes this pane's
                     // rim. The pane suppresses its rim INSIDE it and the SHELL draws exactly it —
                     // an exact partition (proof in skin-renderer's neckRect). Empty (x1 ≤ x0) when
                     // the pane is not merged. It is also the shell's QUAD: bounding the merge to
                     // its own neighbourhood, instead of the two panes' union box, is what keeps
                     // §16's « fusion ≤ 0.05 ms » line — the union quad rasterized ~6× more.
  extra:    vec4f,   // x: opacity — a GLOBAL premultiplied multiplier on the pane's whole
                     // fragment output (planFrame-validated [0,1]; ×1 is an IEEE identity so an
                     // opaque pane is byte-unchanged). The P4 tab depth-swap gel rides it; the
                     // SHELL blends its two panes' values by the smin weight like every other
                     // look channel. yzw: reserved for the palier-5 spatial knobs — ONE layout
                     // bump (44 → 48), later paliers never re-bump the stride.
};

const RING_N: u32 = 32u;   // pinned against skin-renderer.ts RING_N by a node test
const CORNER_SAMPLES: u32 = 56u;   // densified positions per corner window (pinned like RING_N):
// FOLD-FIELD (DESIGN-fold-field.md): the whole-contour closed polyline budget (D3) and the
// per-pane ringPos stride (D4 — 4 corner windows THEN the fold window, both pinned to the
// CPU constants by the field-order node test).
const FOLD_SAMPLES_MAX: u32 = 224u;
const PANE_RING_VEC2: u32 = 4u * CORNER_SAMPLES + FOLD_SAMPLES_MAX;
                                   // 20 per straight tail + 16 across the arc (seal passes 5-7 —
                                   // tail chords must ride the whole in-scope δ regime and the
                                   // arc chords the largest in-scope r_eff: sagitta grows with
                                   // δ on the tails and with radius+δ on the arc)
`;

const STRUCT_SHELL = /* wgsl */ `
struct Shell {
  a: f32,            // pane index
  b: f32,            // pane index
  k: f32,            // smin radius, device px
  _pad: f32,
};
`;

const STRUCT_BOX = /* wgsl */ `
struct BoxInst {
  dstOrigin: vec2f,  // device px, CPU-precomputed (pane origin + box rect + SNAPPED delta)
  size:      vec2f,  // device px
  srcOrigin: vec2f,  // texels in the capture texture (rectDev·scale)
  scalePad:  vec2f,  // x = capture scale (§16 long-side cap; 1 ⇒ byte-exact H3 blit, <1 ⇒ nearest
                     // upscale, motion-only) · y = the pane's opacity (boxes fade WITH their pane;
                     // the boxes pass has no PaneGeom binding, so the value rides the instance)
};
`;

const GROUP0 = /* wgsl */ `
@group(0) @binding(0) var<uniform> frame: FrameU;
@group(0) @binding(1) var<storage, read> panes: array<PaneGeom>;
@group(0) @binding(2) var<storage, read> rings: array<vec2f>;   // interleaved (δ, κ), device px
// CORNER-2D densified windows: 4 corners × CORNER_SAMPLES deformed device-px positions per pane
// (window base, in vec2 units: pane · 4·CORNER_SAMPLES + corner · CORNER_SAMPLES). Only read
// where the pane's cornerMask lane is > 0 — unflagged windows are zero-filled by planFrame.
@group(0) @binding(3) var<storage, read> ringPos: array<vec2f>;
`;

// ── the look (ONE place; the palette itself rides the per-pane colours) ───────────────────────

const LOOK = /* wgsl */ `
const RIM_AMBIENT:    f32 = 0.72;   // rim brightness where the surface faces AWAY from the light
const RIM_GLINT:      f32 = 0.55;   // how far a curvature glint desaturates toward the light's white
const KAPPA_LO:       f32 = 0.02;   // deformation curvature (per arc unit) where the glint starts…
const KAPPA_HI:       f32 = 0.15;   // …and where it saturates
const BAND_GLOW:      f32 = 0.08;   // band mode: peak alpha of the rim-coloured inner bloom
const BAND_GLOW_SPAN: f32 = 2.0;    // …fading inward over band × this
const LENS_SPAN:      f32 = 2.5;    // filled mode: the ∇d refraction window, in band widths
const GRID_LINE_LO:   f32 = 0.02;   // graticule line half-width, in grid periods…
const GRID_LINE_HI:   f32 = 0.06;   // …AA'd to here
`;

// ── shared field math (ONE definition, spliced everywhere) ────────────────────────────────────

const SD_ROUND_BOX = /* wgsl */ `
fn sdRoundBox(q: vec2f, b: vec2f, r: f32) -> f32 {
  let d = abs(q) - b + vec2f(r);
  return length(max(d, vec2f(0.0))) + min(max(d.x, d.y), 0.0) - r;
}

// Analytic OUTWARD unit gradient of the round-box SDF (the ring term is dropped — a first-order
// approximation used for LOOK only: lensing direction and lighting, never geometry).
fn sdRoundBoxGrad(q: vec2f, b: vec2f, r: f32) -> vec2f {
  let d = abs(q) - b + vec2f(r);
  let m = max(d, vec2f(0.0));
  if (d.x > 0.0 || d.y > 0.0) {
    let s = select(vec2f(-1.0), vec2f(1.0), q >= vec2f(0.0));   // sign() would return 0 on the axes
    return normalize(m) * s;
  }
  if (d.x > d.y) { return vec2f(select(-1.0, 1.0, q.x >= 0.0), 0.0); }
  return vec2f(0.0, select(-1.0, 1.0, q.y >= 0.0));
}

// Top-lit key: 1 where the outward normal faces the light (up), 0.5 on the sides, 0 at the
// bottom — the SAME light the §6 drop shadow declares (it falls downward). A degenerate normal
// (the merge saddle, where the merged field's gradient vanishes) reads neutral 0.5 instead of
// exploding: |n.y| ≤ |n|, so the ratio stays in [−1, 1] for every n.
fn lambertOf(n: vec2f) -> f32 {
  return 0.5 - 0.5 * (n.y / max(length(n), 1e-3));
}

// ANALYTIC anti-aliasing width, in px — what fwidth(d) measures for a unit-gradient SDF
// (|∂d/∂x| + |∂d/∂y|, i.e. the L1 norm of ∇d), floored at 1 px. Two reasons it replaces the
// derivative builtin outright:
//   · H2's mandatory AA floor becomes STRUCTURAL. At the meniscus saddle the merged field's
//     gradient genuinely vanishes and fwidth collapsed to ~0 — the floor was a clamp on a
//     pathology. Here the same input yields exactly 1.0, by construction.
//   · Derivative builtins may only be called under UNIFORM control flow. Without them, a
//     fragment may return early — which is what lets the band-mode interior and the shell's
//     off-rim bulk (the overwhelming majority of both quads) cost ~15 ALU instead of ~110.
fn aaWidth(n: vec2f) -> f32 {
  return max(abs(n.x) + abs(n.y), 1.0);
}

// Is p inside the (possibly empty) rect r = (x0, y0, x1, y1)? An empty rect never contains
// anything, so an unmerged pane always owns its rim.
fn inRect(p: vec2f, r: vec4f) -> bool {
  return p.x >= r.x && p.x <= r.z && p.y >= r.y && p.y <= r.w;
}
`;

// The lab-sealed perimeter parametrization (Voronoi regions of the round-box; matches
// soft-body.ts perimeterPoint EXACTLY: s = 0 at the top-edge start (x + r, y), CLOCKWISE in
// screen coords). Corner selection tests the SIGNS OF q — the reviewed degenerate-geometry fix
// for panes ≤ 2·radius, which the §10.1 gutter-starved solver legitimately emits. The walk's
// cumulative offsets arrive PRECOMPUTED in walkA/walkB (see PaneGeom).
const PERIMETER_PARAM = /* wgsl */ `
const PI: f32 = 3.14159265358979;
const HALF_PI: f32 = 1.5707963267948966;

fn perimeterParam(p: vec2f, g: PaneGeom) -> f32 {
  let q = p - g.center;
  let ih = g.walkA.xy;                 // halfSize − radius
  let offNE = 2.0 * ih.x;              // = the top edge's arc length
  let offR  = g.walkA.z;
  let offSE = g.walkA.w;
  let offB  = g.walkB.x;
  let offSW = g.walkB.y;
  let offL  = g.walkB.z;
  let offNW = g.walkB.w;

  let inX = abs(q.x) <= ih.x;
  let inY = abs(q.y) <= ih.y;

  if (inX && inY) {
    let dR = g.halfSize.x - q.x;
    let dL = g.halfSize.x + q.x;
    let dT = g.halfSize.y + q.y;
    let dB = g.halfSize.y - q.y;
    let m = min(min(dR, dL), min(dT, dB));
    if (m == dT) { return q.x + ih.x; }
    if (m == dR) { return offR + (q.y + ih.y); }
    if (m == dB) { return offB + (ih.x - q.x); }
    return offL + (ih.y - q.y);
  }
  if (inX) {
    if (q.y < 0.0) { return q.x + ih.x; }
    return offB + (ih.x - q.x);
  }
  if (inY) {
    if (q.x > 0.0) { return offR + (q.y + ih.y); }
    return offL + (ih.y - q.y);
  }
  let k = vec2f(clamp(q.x, -ih.x, ih.x), clamp(q.y, -ih.y, ih.y));
  let v = q - k;
  let t = atan2(v.y, v.x);
  if (q.x > 0.0 && q.y < 0.0) { return offNE + clamp(t + HALF_PI, 0.0, HALF_PI) * g.radius; }
  if (q.x > 0.0 && q.y > 0.0) { return offSE + clamp(t, 0.0, HALF_PI) * g.radius; }
  if (q.x < 0.0 && q.y > 0.0) { return offSW + clamp(t - HALF_PI, 0.0, HALF_PI) * g.radius; }
  return offNW + clamp(t + PI, 0.0, HALF_PI) * g.radius;
}
`;

// Ring lookup over the interleaved (δ, κ) storage. SMOOTH_LOOKUP: 2 = Catmull-Rom 4-tap
// (DEFAULT — H1 absolute clean, O(Δ⁴)) · 0 = linear 2-tap (the governed fallback, H1
// sub-perceptual). 1 (smoothstep) is DELIBERATELY ABSENT: measured ×3 geometric deviation
// (H1 — a trap, not a mitigation). The pipeline builder only ever instantiates {0, 2}.
// NOTE (CPU contract): CR is an INTERPOLANT, not a bound — it overshoots the samples by up to
// ×1.25 (sup over f of Σ|w_i(f)|, at f = 0.5). The quad margin carries that factor, else a
// strongly-deformed rim clips against its own quad (skin-renderer CR_OVERSHOOT).
const RING_DELTA = /* wgsl */ `
override SMOOTH_LOOKUP: u32 = 2u;

fn ringDelta(s: f32, ringBase: u32, perim: f32, ringN: u32) -> vec2f {
  let tN = fract(s / perim) * f32(ringN);
  let i1 = min(u32(floor(tN)), ringN - 1u);
  let i2 = (i1 + 1u) % ringN;
  let f = tN - f32(i1);
  if (SMOOTH_LOOKUP == 2u) {
    let i0 = (i1 + ringN - 1u) % ringN;
    let i3 = (i2 + 1u) % ringN;
    let p0 = rings[ringBase + i0];
    let p1 = rings[ringBase + i1];
    let p2 = rings[ringBase + i2];
    let p3 = rings[ringBase + i3];
    let f2 = f * f;
    let f3 = f2 * f;
    return 0.5 * (2.0 * p1 + (p2 - p0) * f
      + (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * f2
      + (3.0 * (p1 - p2) + p3 - p0) * f3);
  }
  return mix(rings[ringBase + i1], rings[ringBase + i2], f);
}

// ── CORNER-2D (design D2/D3/R1/R4/R5) — the adaptive exact field in flagged corner sectors ──
// The 1D field above stops being a distance when |δ| nears the corner radius (the iso-line
// tears at the drag's antipodal corner). Where planFrame flagged a corner, the fragment
// measures TRUE distance to the corner's densified deformed polyline (CPU-derived, same
// governed interpolant — no method seam) and blends it in over the wedge boundary.
const SEAM_BLEND_PX: f32 = 6.0;   // D3 belt — must stay < SPAN·(perim/RING_N), pinned by node test

// Signed distance + outward gradient to corner window \`wBase\` (vec2 units into ringPos).
// Distance: min over the window's CORNER_SAMPLES − 1 segments. Sign: ray-crossing PARITY over the window closed
// virtually through the pane centre — the standard polygon rule, tie-free by construction
// (the centre segments contribute parity ONLY, never distance: they are not contour).
fn cornerExact(p: vec2f, g: PaneGeom, wBase: u32) -> vec3f {
  var bestD2 = 1e30;
  var bestPt = vec2f(0.0);
  var par = false;
  for (var j = 0u; j < CORNER_SAMPLES - 1u; j++) {
    let a = ringPos[wBase + j];
    let b = ringPos[wBase + j + 1u];
    let e = b - a;
    let t = clamp(dot(p - a, e) / max(dot(e, e), 1e-9), 0.0, 1.0);
    let c = a + t * e;
    let d2 = dot(p - c, p - c);
    if (d2 < bestD2) { bestD2 = d2; bestPt = c; }
    if ((a.y > p.y) != (b.y > p.y)) {
      if (p.x < a.x + (p.y - a.y) / (b.y - a.y) * (b.x - a.x)) { par = !par; }
    }
  }
  let ctr = g.center;
  let v0 = ringPos[wBase];
  let vN = ringPos[wBase + CORNER_SAMPLES - 1u];
  if ((ctr.y > p.y) != (v0.y > p.y)) {
    if (p.x < ctr.x + (p.y - ctr.y) / (v0.y - ctr.y) * (v0.x - ctr.x)) { par = !par; }
  }
  if ((vN.y > p.y) != (ctr.y > p.y)) {
    if (p.x < vN.x + (p.y - vN.y) / (ctr.y - vN.y) * (ctr.x - vN.x)) { par = !par; }
  }
  let dist = sqrt(bestD2);
  let sgn = select(1.0, -1.0, par);                    // odd crossings ⇔ inside ⇔ negative
  // outward unit gradient in BOTH regimes: inside, p−bestPt points inward and sgn flips it
  let grad = (p - bestPt) * (sgn / max(dist, 1e-4));
  return vec3f(dist * sgn, grad);
}

// ── FOLD-FIELD (DESIGN-fold-field.md D5) — the whole-contour exact field in the fold regime ──
// Signed distance + outward gradient to the pane's CLOSED fold polyline (count points at the
// pane's fold window). Distance: min over count segments (j → (j+1) mod count — the loop IS
// closed, no virtual-centre closure). Sign: NON-ZERO WINDING (±1 per crossing by segment
// orientation), NOT parity — a folded contour self-intersects and even-odd would HOLE the
// overlap; non-zero keeps the folded material solid (« le rendu suit le pli »).
fn foldExact(p: vec2f, g: PaneGeom, count: u32) -> vec3f {
  let base = (u32(g.ringBase) / RING_N) * PANE_RING_VEC2 + 4u * CORNER_SAMPLES;
  var bestD2 = 1e30;
  var bestPt = vec2f(0.0);
  var wind = 0i;
  for (var j = 0u; j < count; j++) {
    let a = ringPos[base + j];
    let b = ringPos[base + select(j + 1u, 0u, j == count - 1u)];
    let e = b - a;
    let t = clamp(dot(p - a, e) / max(dot(e, e), 1e-9), 0.0, 1.0);
    let c = a + t * e;
    let d2 = dot(p - c, p - c);
    if (d2 < bestD2) { bestD2 = d2; bestPt = c; }
    if ((a.y > p.y) != (b.y > p.y)) {
      if (p.x < a.x + (p.y - a.y) / (b.y - a.y) * (b.x - a.x)) {
        wind += select(-1i, 1i, b.y > a.y);
      }
    }
  }
  let dist = sqrt(bestD2);
  let sgn = select(1.0, -1.0, wind != 0i);
  let grad = (p - bestPt) * (sgn / max(dist, 1e-4));
  return vec3f(dist * sgn, grad);
}

// Deformed field of pane \`g\` at p: (x = signed distance, y = κ(t), zw = the LOOK gradient the
// consumers feed lensing/lighting/aaWidth — R4: the exact path returns ITS gradient so corner
// AA rides the true iso-line, blended by the same seam weight as the distance).
// The \`From\` form takes the REST field the caller already has (the early-out guards compute
// it) — no fragment ever evaluates sdRoundBox twice for the same point.
fn paneFieldFrom(d0: f32, p: vec2f, g: PaneGeom) -> vec4f {
  let dk = ringDelta(perimeterParam(p, g), u32(g.ringBase), g.perim, RING_N);
  let q = p - g.center;
  var d = d0 - dk.x;
  var grad = sdRoundBoxGrad(q, g.halfSize, g.radius);
  let fp = u32(g.foldPack);
  // FOLD-FIELD routing (D6): at full lane the closed polyline SUBSUMES the corner windows —
  // skip the corner block outright; mid-ramp evaluates the full composite AND the fold and
  // mixes (transient double cost on ONE pane — the ramp is a few frames wide by construction).
  let foldFull = (fp & 63u) == 63u;
  let mask = u32(g.cornerMask);
  if (mask != 0u && !foldFull) {
    // corner wedge coordinate = the SAME |q| − ih classification perimeterParam runs (zero new
    // cost). R8: the exact path applies over wedge > −cornerMargin — the rim's visibility
    // neighbourhood around the corner, not the bare wedge: at field regimes the arc↔edge joint
    // (and the 1D param's interior-Voronoï jump beside it) lands INSIDE the edge band.
    let m = abs(q) - g.walkA.xy;
    let wedge = min(m.x, m.y);
    if (wedge > -g.cornerMargin) {
      // TOTAL quadrant classification (seal pass-1 HIGH): the strict-sign form defaulted the
      // centre axes (q.x==0 or q.y==0, reachable at half-integer centres) to NW — a fragment
      // on the east rim's midline then read the OPPOSITE corner's window (+156 px field error,
      // a 1-px rim hole). Two closed half-plane tests map every point to an ADJACENT corner —
      // LOAD-BEARING, not redundant (pass-9): the CPU clamp is ≤ max(ihX, ihY) (pass-3 v3) and
      // the domain DELIBERATELY crosses the short axis into the adjacent quadrant (lane
      // pairing, pass-4) — e.g. 240×61 r22 δ=25 → margin 40.25 vs min(ih) 8.5. Removing this
      // classification re-opens the pass-1 hole on every short-pane crossing.
      let east = q.x > 0.0;
      let south = q.y > 0.0;
      var c = select(select(3u, 0u, east), select(2u, 1u, east), south);   // NE0 SE1 SW2 NW3
      let lane = (mask >> (6u * c)) & 63u;
      if (lane != 0u) {
        // window base in vec2 units: ringBase/RING_N panes in, 4 windows of CORNER_SAMPLES each
        let wBase = (u32(g.ringBase) / RING_N) * PANE_RING_VEC2 + c * CORNER_SAMPLES;
        let ex = cornerExact(p, g, wBase);
        // D3 seam belt (planar — at the extended boundary the side region is first-order exact
        // and the window's tails cover it, so both fields ~coincide) × the R5 contribution ramp
        // (CPU-quantized, lane/63) — the flip is continuous end to end. κ stays the 1D lookup
        // (D2: visual-only, no tearing — and it is already paid).
        let w = clamp((wedge + g.cornerMargin) / SEAM_BLEND_PX, 0.0, 1.0) * (f32(lane) / 63.0);
        d = mix(d, ex.x, w);
        grad = mix(grad, ex.yz, w);                    // both ~unit; aaWidth floors the mix
      }
    }
  }
  if (fp != 0u) {
    let ex = foldExact(p, g, fp >> 6u);
    let wf = f32(fp & 63u) / 63.0;
    d = mix(d, ex.x, wf);
    grad = mix(grad, ex.yz, wf);                       // both ~unit; aaWidth floors the mix
  }
  return vec4f(d, dk.y, grad);
}

fn paneField(p: vec2f, g: PaneGeom) -> vec4f {
  return paneFieldFrom(sdRoundBox(p - g.center, g.halfSize, g.radius), p, g);
}
`;

// Φ(x) — the standard normal CDF via the tanh sigmoid approximation. MEASURED max |err| =
// 1.8e-4 over x ∈ [−6, 6] (≈ 0.02 LSB on an 8-bit shadow — invisible). Monotone, saturating,
// ~6 ALU.
const PHI = /* wgsl */ `
fn phi(x: f32) -> f32 {
  // The CLAMP is load-bearing, not hygiene. Φ saturates to 0/1 well before ±6 (|err| < 1e-9),
  // but the raw cubic sends tanh's exp form to Inf ⇒ Inf/Inf = NaN on real drivers. Deep inside
  // a shadowed pane the shadow term then multiplied that NaN by a zero coverage — poisoning the
  // ALPHA channel (rgb stayed finite), so the pane composited ADDITIVELY over the DOM instead of
  // opaquely. Found by the §22 premultiplied-chain probe; it had been latent in every shadowed
  // pane. Cost: 1 ALU.
  let xc = clamp(x, -6.0, 6.0);
  let t = 0.7978845608 * (xc + 0.044715 * xc * xc * xc);
  return 0.5 * (1.0 + tanh(t));
}
`;

// THE rim law — the per-pane skin AND the merge shell shade through this ONE function (a
// divergence would pop the bottom edge at the rimOff flip, when a merge moves rim ownership
// from the panes to the shell). Premultiplied by construction: `lit` ≤ 1 and the glinted rgb
// ≤ 1, so the returned rgb ≤ a — no clamp, no additive leak over the DOM.
const RIM = /* wgsl */ `
fn shadeRim(d: f32, kappa: f32, lambert: f32, band: f32, rimColor: vec4f, aaw: f32) -> vec4f {
  let lit = RIM_AMBIENT + (1.0 - RIM_AMBIENT) * lambert;
  let glint = smoothstep(KAPPA_LO, KAPPA_HI, abs(kappa));       // κ = 0 at rest ⇒ no glint at rest
  let rgb = mix(rimColor.rgb, vec3f(1.0), RIM_GLINT * glint);   // a highlight takes the LIGHT's colour
  let a = (1.0 - smoothstep(band * 0.5 - aaw, band * 0.5 + aaw, abs(d))) * rimColor.a;
  return vec4f(rgb * (lit * a), a);
}
`;

// Per-pane quad VS: draw(4, 1, 0, paneIdx) — firstInstance IS the pane index (no per-draw
// uniforms, no dynamic offsets; the frame's storage buffers are written once).
const PANE_QUAD_VS = /* wgsl */ `
struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) pane: u32,
};

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) inst: u32) -> VOut {
  let g = panes[inst];
  let corner = vec2f(f32(vi & 1u), f32(vi >> 1u)) * 2.0 - vec2f(1.0);
  let px = g.center + corner * (g.halfSize + vec2f(g.flags.w));
  let ndc = px / frame.canvas * 2.0 - vec2f(1.0);
  var out: VOut;
  out.pos = vec4f(ndc.x, -ndc.y, 0.0, 1.0);
  out.pane = inst;
  return out;
}
`;

// The shared fragment body: shadow → material(matRgb from the caller) → rim, premultiplied.
// Split as a WGSL fn so SKIN (procedural material) and GLASS2B (backdrop frost) compose the
// SAME chain with a different material sample. The caller evaluates the field (fk) and the
// analytic gradient ONCE and passes both.
const COMPOSE_FS = /* wgsl */ `
fn composeSkin(p: vec2f, g: PaneGeom, fk: vec2f, grad: vec2f, matRgb: vec3f, matA0: f32) -> vec4f {
  let d = fk.x;
  let aaw = aaWidth(grad);                          // H2's AA floor, now structural (see aaWidth)
  let inside = 1.0 - smoothstep(-aaw, aaw, d);

  var rgb = vec3f(0.0);
  var a = 0.0;

  // ── shadow (bottom layer; §6 in-draw, follows the deformation via the 2nd field eval).
  //    KNOCKED OUT by the pane's own coverage — a pane occludes its own shadow (the CSS outer
  //    box-shadow rule). Load-bearing: a BAND pane's interior is the LIVE DOM showing through,
  //    so an un-knocked shadow darkened the pane's own content by up to 35% the instant it was
  //    lifted — i.e. on every drag (§5.4 makes band mode the interaction default).
  if (g.shadow.w > 0.0) {
    let dSh = paneField(p - g.shadow.xy, g).x;
    a = g.shadow.w * phi(-dSh / max(g.shadow.z, 0.5)) * (1.0 - inside);   // pure black: rgb stays 0
  }

  // ── material (over the shadow) ──
  // The premultiplied invariant (rgb ≤ a) rests on the material colour ≤ 1. It is NOT: a light
  // theme colour or a bright 2b frost (below·0.82 + tint) can exceed 1 while staying in the
  // [0,1] contract — e.g. the product gold on a backdrop pane — and would then leak additively
  // over the DOM (the very class the rim glint was reworked to avoid). Clamp it here, ONE min,
  // covering both the procedural material and the frost (both arrive as matRgb).
  let mat = min(matRgb, vec3f(1.0));
  var matA = inside * matA0;
  if (g.flags.x < 0.5) {
    // BAND mode: the live DOM is below — no material, just a soft rim-COLOURED bloom bleeding
    // inward from the contour (mat is the rim colour here). A neutral dark veil, the first
    // cut, was invisible on a dark theme; a tinted bloom reads on both and stays in-palette.
    matA = inside * (1.0 - smoothstep(0.0, g.band * BAND_GLOW_SPAN, abs(d))) * BAND_GLOW;
  }
  rgb = mat * matA + rgb * (1.0 - matA);
  a = matA + a * (1.0 - matA);

  // ── rim (top). A merged pane keeps its rim EVERYWHERE except inside its neck rect, where the
  //    SHELL draws the union rim instead (exact partition: wherever two rims could both light,
  //    the point is provably inside the neck — see skin-renderer's neckRect derivation). ──
  if (g.flags.y < 0.5 || !inRect(p, g.neck)) {
    let rim = shadeRim(d, fk.y, 0.5 - 0.5 * grad.y, g.band, g.rimColor, aaw);   // grad is unit
    rgb = rim.rgb + rgb * (1.0 - rim.a);
    a = rim.a + a * (1.0 - rim.a);
  }
  return vec4f(rgb, a);
}
`;

// ── SKIN — the per-pane draw (band + filled modes, procedural material) ───────────────────────

export const SKIN_WGSL = /* wgsl */ `
${STRUCT_FRAME}
${STRUCT_PANE}
${GROUP0}
${LOOK}
${SD_ROUND_BOX}
${PERIMETER_PARAM}
${RING_DELTA}
${PHI}
${RIM}
${PANE_QUAD_VS}
${COMPOSE_FS}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let g = panes[in.pane];
  let p = in.pos.xy;

  // ── conservative early-outs, on the REST field alone (|d − d0| ≤ g.maxDelta) ──
  // Returning a transparent premultiplied zero is an EXACT no-op under the over blend, and —
  // unlike a discard (which merely demotes to a helper invocation), it really does skip the
  // work. Legal only because the AA width is analytic (no derivative builtin downstream).
  let d0 = sdRoundBox(p - g.center, g.halfSize, g.radius);
  // (1) OUTSIDE everything the pane can paint. The quad's own margin IS that reach
  //     (band/2 + AA + shadow extent + maxDelta), so the whole test collapses to one compare.
  if (d0 > g.flags.w) { return vec4f(0.0); }
  // (2) DEEP INSIDE a band pane: rim 0, glow window 0, shadow knocked out ⇒ exactly zero.
  //     This is the bulk of a large dragged pane — the common interactive case.
  if (g.flags.x < 0.5 && d0 + g.maxDelta < -(g.band * BAND_GLOW_SPAN + 2.0)) { return vec4f(0.0); }

  // ONE field evaluation returning distance, κ AND the LOOK gradient (corner-2D aware — R4)
  let fg = paneFieldFrom(d0, p, g);
  let fk = fg.xy;
  let grad = fg.zw;

  // BAND mode carries no material — the bloom rides the rim colour (composeSkin owns its
  // window), and the ~20-ALU lensed graticule below is skipped entirely. The branch is
  // uniform per draw (flags.x is per-pane, one instance per draw) and derivative-free.
  var matRgb = g.rimColor.rgb;
  var matA0 = 0.0;
  if (g.flags.x >= 0.5) {
    // grade-1 lensing of the procedural glass interior: sample offset ∝ ∇d in the band window
    let bandWin = 1.0 - smoothstep(0.0, g.band * LENS_SPAN, abs(fk.x));
    let sample = p - grad * (bandWin * g.flags.z);
    let cell = abs(fract(sample * frame.invGrid) - vec2f(0.5));
    let line = 1.0 - smoothstep(GRID_LINE_LO, GRID_LINE_HI, min(cell.x, cell.y));
    matRgb = g.matColor.rgb + line * g.matLine.rgb * g.matLine.a;
    matA0 = g.matColor.a;
  }

  // the whole premultiplied chain rides the pane opacity — 1 ALU, identity at the default 1.0
  return composeSkin(p, g, fk, grad, matRgb, matA0) * g.extra.x;
}
`;

// ── GLASS2B — the backdrop-sampling variant (grade-2b: frost of the blurred below) ────────────

export const SKIN_GLASS2B_WGSL = /* wgsl */ `
${STRUCT_FRAME}
${STRUCT_PANE}
${GROUP0}
@group(1) @binding(0) var blurTex: texture_2d<f32>;
@group(1) @binding(1) var blurSamp: sampler;
${LOOK}
${SD_ROUND_BOX}
${PERIMETER_PARAM}
${RING_DELTA}
${PHI}
${RIM}
${PANE_QUAD_VS}
${COMPOSE_FS}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let g = panes[in.pane];
  let p = in.pos.xy;

  let d0 = sdRoundBox(p - g.center, g.halfSize, g.radius);
  if (d0 > g.flags.w) { return vec4f(0.0); }        // outside everything this pane can paint

  // ONE field evaluation returning distance, κ AND the LOOK gradient (corner-2D aware — R4)
  let fg = paneFieldFrom(d0, p, g);
  let fk = fg.xy;
  let grad = fg.zw;

  // true refraction: sample the blurred accumulation offset by ∇d in the band window (§5.3 2b).
  // The sampler is linear + clamp-to-edge, so a refraction that pushes the uv off-canvas reads
  // the border texel instead of wrapping.
  let bandWin = 1.0 - smoothstep(0.0, g.band * LENS_SPAN, abs(fk.x));
  let uv = (p - grad * (bandWin * g.flags.z)) / frame.canvas;
  let below = textureSampleLevel(blurTex, blurSamp, uv, 0.0);   // explicit LOD: derivative-free (the blur chain has one level)
  let frost = below.rgb * 0.82 + g.matColor.rgb * g.matColor.a;   // §5.5 frost recipe over the blur

  // same opacity rider as SKIN — a fading 2b pane dims frost, rim and shadow together
  return composeSkin(p, g, fk, grad, frost, 1.0) * g.extra.x;
}
`;

// ── SHELL — the smin merge of two DEFORMED fields (§12 meniscus; rim-only union draw) ─────────

export const SKIN_SHELL_WGSL = /* wgsl */ `
${STRUCT_FRAME}
${STRUCT_PANE}
${STRUCT_SHELL}
${GROUP0}
@group(1) @binding(0) var<storage, read> shells: array<Shell>;
${LOOK}
${SD_ROUND_BOX}
${PERIMETER_PARAM}
${RING_DELTA}
${RIM}

fn sminP(a: f32, b: f32, k: f32) -> f32 {
  if (k <= 0.0) { return min(a, b); }
  let h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}

// The EXACT smin blend weight w = ∂d/∂u with u = dA − dB (derived from the polynomial smin,
// continuous, = 0.5 on the neck's midline). It blends the two panes' analytic gradients and
// curvatures into the merged field's — so a merged pair lights EXACTLY like a solo pane
// (§12 « fusion animée sobre »: the rimOff flip must not pop the bottom edge). The interior
// branch is written 0.5 − u/(2k) — CONTINUOUS at u = 0. A sign(u)-based form returns 0 there
// (WGSL sign(0) = 0), tearing the blend to gradB on the pixel-exact symmetric median column
// where dA == dB and lighting the meniscus with an ~18 percent seam.
fn sminWeight(u: f32, k: f32) -> f32 {
  if (k <= 0.0 || abs(u) >= k) { return select(0.0, 1.0, u < 0.0); }
  return 0.5 - u / (2.0 * k);
}

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) shell: u32,
};

// The shell's quad IS the neck rect (both panes carry the same one — CPU-computed): the merge
// cannot change the rim anywhere else, so rasterizing the panes' union box would burn ~6× the
// fragments to emit nothing.
@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) inst: u32) -> VOut {
  let s = shells[inst];
  let neck = panes[u32(s.a)].neck;
  let corner = vec2f(f32(vi & 1u), f32(vi >> 1u));
  let px = mix(neck.xy, neck.zw, corner);
  let ndc = px / frame.canvas * 2.0 - vec2f(1.0);
  var out: VOut;
  out.pos = vec4f(ndc.x, -ndc.y, 0.0, 1.0);
  out.shell = inst;
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let s = shells[in.shell];
  let ga = panes[u32(s.a)];
  let gb = panes[u32(s.b)];
  let p = in.pos.xy;

  // ── conservative early-out, ~8 ALU: min(dA,dB) − k/4 ≤ smin ≤ min(dA,dB) and |dX − d0X| ≤
  //    maxDeltaX, so the two REST fields bracket the merged one without evaluating either ring.
  //    Off the rim band (the neck rect still holds pane interiors and open gap) → paint nothing.
  let d0a = sdRoundBox(p - ga.center, ga.halfSize, ga.radius);
  let d0b = sdRoundBox(p - gb.center, gb.halfSize, gb.radius);
  let band = max(ga.band, gb.band);
  let reach = band * 0.5 + 2.0;
  let dLo = min(d0a - ga.maxDelta, d0b - gb.maxDelta) - s.k * 0.25;
  let dHi = min(d0a + ga.maxDelta, d0b + gb.maxDelta);
  if (dLo > reach || dHi < -reach) { return vec4f(0.0); }

  let fa = paneFieldFrom(d0a, p, ga);
  let fb = paneFieldFrom(d0b, p, gb);
  let d = sminP(fa.x, fb.x, s.k);

  // the merged field's shading normal / curvature / colour, blended by the exact smin weight
  // (each pane's gradient arrives from ITS field — corner-2D composes with the merge, D5)
  let w = sminWeight(fa.x - fb.x, s.k);
  let gradA = fa.zw;
  let gradB = fb.zw;
  let nrm = mix(gradB, gradA, w);             // vanishes at the neck saddle — the AA width floors at 1 there
  let aaw = aaWidth(nrm);                     // H2's no-pop fix, now structural (fwidth COLLAPSED here)
  let kappa = mix(fb.y, fa.y, w);
  let rimColor = mix(gb.rimColor, ga.rimColor, w);
  // the rim's THICKNESS blends by w too (like its colour) — else a merge of unequal bands steps
  // the rim width at the neck boundary (near pane A, w→1, this → ga.band, matching A's own rim
  // just outside the neck). Always ≤ max(band), so it still fits the neck the reach was sized for.
  let rimBand = mix(gb.band, ga.band, w);

  // Rim-only by design: the merged NECK is covered because the polynomial smin sags at most
  // k/4 below min(dA, dB), and planFrame refuses k > 2·max(band) — so every neck point lies
  // within band/2 of the merged contour and the rim paints it.
  // The opacity rider blends by w like every other look channel: near pane A (w→1) the shell
  // matches A's own faded rim just outside the neck — the rimOff flip still cannot pop.
  return shadeRim(d, kappa, lambertOf(nrm), rimBand, rimColor, aaw) * mix(gb.extra.x, ga.extra.x, w);
}
`;

// ── BOXES — H3 rigid content blits (integer textureLoad; origins CPU-precomputed) ─────────────

export const SKIN_BOXES_WGSL = /* wgsl */ `
${STRUCT_FRAME}
${STRUCT_BOX}
@group(0) @binding(0) var<uniform> frame: FrameU;
@group(1) @binding(0) var<storage, read> boxes: array<BoxInst>;
@group(1) @binding(1) var contentTex: texture_2d<f32>;

struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) inst: u32,
};

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) inst: u32) -> VOut {
  let b = boxes[inst];
  let corner = vec2f(f32(vi & 1u), f32(vi >> 1u));
  let px = b.dstOrigin + corner * b.size;
  let ndc = px / frame.canvas * 2.0 - vec2f(1.0);
  var out: VOut;
  out.pos = vec4f(ndc.x, -ndc.y, 0.0, 1.0);
  out.inst = inst;
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  let b = boxes[in.inst];
  let texel = vec2i(floor((in.pos.xy - b.dstOrigin) * b.scalePad.x + b.srcOrigin));
  // capture texels are premultiplied (station contract) — the pane-opacity multiply keeps the
  // rgb ≤ a invariant and fades the glyphs together with their pane's material
  return textureLoad(contentTex, texel, 0) * b.scalePad.y;
}
`;

// ── KAWASE — the H4-sealed dual-Kawase blur (Bjørge/ARM 2015), down + up entry points ─────────

export const SKIN_KAWASE_WGSL = /* wgsl */ `
struct KU { halfpixel: vec2f, _pad: vec2f };
@group(0) @binding(0) var<uniform> ku: KU;
@group(0) @binding(1) var src: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;

struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  let xy = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  var out: VOut;
  out.pos = vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(xy.x, 1.0 - xy.y);
  return out;
}

@fragment
fn fsDown(in: VOut) -> @location(0) vec4f {
  let uv = in.uv;
  let h = ku.halfpixel;
  var sum = textureSampleLevel(src, samp, uv, 0.0) * 4.0;
  sum += textureSampleLevel(src, samp, uv - h, 0.0);
  sum += textureSampleLevel(src, samp, uv + h, 0.0);
  sum += textureSampleLevel(src, samp, uv + vec2f(h.x, -h.y), 0.0);
  sum += textureSampleLevel(src, samp, uv - vec2f(h.x, -h.y), 0.0);
  return sum / 8.0;
}

@fragment
fn fsUp(in: VOut) -> @location(0) vec4f {
  let uv = in.uv;
  let h = ku.halfpixel;
  var sum = textureSampleLevel(src, samp, uv + vec2f(-h.x * 2.0, 0.0), 0.0);
  sum += textureSampleLevel(src, samp, uv + vec2f(-h.x, h.y), 0.0) * 2.0;
  sum += textureSampleLevel(src, samp, uv + vec2f(0.0, h.y * 2.0), 0.0);
  sum += textureSampleLevel(src, samp, uv + vec2f(h.x, h.y), 0.0) * 2.0;
  sum += textureSampleLevel(src, samp, uv + vec2f(h.x * 2.0, 0.0), 0.0);
  sum += textureSampleLevel(src, samp, uv + vec2f(h.x, -h.y), 0.0) * 2.0;
  sum += textureSampleLevel(src, samp, uv + vec2f(0.0, -h.y * 2.0), 0.0);
  sum += textureSampleLevel(src, samp, uv + vec2f(-h.x, -h.y), 0.0) * 2.0;
  return sum / 12.0;
}
`;

// ── BLIT — accumulation → swapchain composite (2b frame graph; replace blend, no depth) ───────

export const SKIN_BLIT_WGSL = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;

struct VOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };

@vertex
fn vs(@builtin(vertex_index) vi: u32) -> VOut {
  let xy = vec2f(f32((vi << 1u) & 2u), f32(vi & 2u));
  var out: VOut;
  out.pos = vec4f(xy * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(xy.x, 1.0 - xy.y);
  return out;
}

@fragment
fn fs(in: VOut) -> @location(0) vec4f {
  return textureSampleLevel(src, samp, in.uv, 0.0);   // premultiplied passthrough (explicit LOD)
}
`;

/** The struct blocks alone — exported so the skin-renderer node test pins the CPU packer's
 *  field order + RING_N against the ONE WGSL source (headed parity is the byte proof; this is
 *  the fast-feedback lock). */
export const SKIN_STRUCTS_SRC = STRUCT_FRAME + STRUCT_PANE + STRUCT_SHELL + STRUCT_BOX;
