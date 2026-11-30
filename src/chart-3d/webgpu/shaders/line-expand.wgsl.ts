// src/chart-3d/webgpu/shaders/line-expand.wgsl.ts — the GPU-EXPANDED on-chart LINE/SLAB program. A polyline is drawn
// as INSTANCED segments: each instance is one (p0,p1,ds0,ds1) pair; a static 18-vertex template expands it into the
// LINE CAP (the thin opaque border at z=ds·slabDepth·depthFactor) + TWO translucent DEPTH WALLS down to the plane
// (z=0). The cap width is a SCREEN-perpendicular FIXED px (offset in clip space · clip.w → constant on-screen size at
// any zoom/tilt) — the zoom-invariant successor to slabRibbon's pack-time baked perpendicular. So the line stays a
// crisp 1px at any zoom (data-space endpoints + a uniform vp) instead of re-packing, AND it no longer foreshortens
// to sub-pixel when tilted edge-on. The per-pane VIEWPORT affine maps the DATA-space endpoints → px BEFORE the
// expansion; identity (1,0,1,0) = the legacy pixel producers. At β=0 (depthFactor 0) the walls collapse (z=0) and
// the cap, expanded with the screen-px perpendicular, is pixel-identical to the 2D line (the camera is the identity
// world-px→screen-px there). PREMULTIPLIED.
//
// Uniform block: mat4 matrix; vec4 p0=(depthFactor, slabDepth, halfW, _); vec4 p1=(2/cw, 2/ch, dprScale, _);
//   vec4 color(rgb); vec4 a=(lineAlpha cap, depthAlpha wall, aaEnable, _); vec4 vp=(sxX,txX,syY,tyY).
//   dprScale = device px per CSS px — drives the B5 remedies on the AA path: the WIDTH-CLAMP floor
//   (halfWgeom ≥ 0.5 device px, coverage × trueW/clampedW so ink stays ∝ width — sub-px strokes stop
//   dashing out) and the 1-DEVICE-px coverage ramp (the CSS-px ramp read ~dpr× blurrier than SVG at
//   DPR≥2). 0/absent (a stale producer) falls back to dpr 1 = the exact pre-B5 behaviour.
// Static vertex (loc 0): (along∈{0,1}, side∈{−1,+1}, zFrac∈{0,1}, faceFlag∈{0 cap,1 wall}).
// Instance (loc 1 = p0.xy,p1.xy ; loc 2 = ds0,ds1).
//
// TWO modules from ONE template (item C — the dashed arc-length draw-on):
//   • LINE_EXPAND_WGSL     = buildLineExpandWgsl(false) — the base module, BYTE-IDENTICAL to the pre-item-C
//     literal (the SHA-256 pin in line-expand-wgsl.test.mjs guards it; the 47 oracle goldens prove the pixels).
//   • LINE_EXPAND_ARC_WGSL = buildLineExpandWgsl(true) — the ARC module: + instance loc 3 (the pen-order arc
//     prefix sums, per-axis decomposed: cumX0,cumY0,cumX1,cumY1), + a linearly-interpolated arcPx varying
//     (|vp.sx|·cumX + |vp.sy|·cumY — world px, exact for axis-aligned polylines like Kagi/levels), + uniform
//     vec4 d = (mode bits: 1 reveal | 2 dash, revealArcPx, dashPeriodPx, dashDuty). The fragment feathers the
//     pen front (reveal) and the analytic centred-mod dash edges over an fwidth-normalized ~1-screen-px ramp —
//     resolution-independent, tilts INSIDE the 3D relief (an SVG-chrome dash stays flat). d.x = 0 ⇒ inert.
export function buildLineExpandWgsl(arc: boolean): string {
  return /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x=depthFactor, y=slabDepth, z=halfW (CSS px)
  p1 : vec4<f32>,            // xy = pxScale (2/cw, 2/ch)
  color : vec4<f32>,         // straight rgb
  a : vec4<f32>,             // x=lineAlpha (cap, opaque), y=depthAlpha (walls, translucent)
  vp : vec4<f32>,            // viewport affine (sxX,txX,syY,tyY) → DATA endpoints to px; identity = pixel producers
${arc ? `  d : vec4<f32>,             // ITEM C: x=mode bits (1 reveal | 2 dash; 0 inert), y=revealArcPx, z=dashPeriodPx, w=dashDuty
` : ''}};
@group(0) @binding(0) var<uniform> u : U;

// RELIEF (§8 pipeline-overridable): 1u = the β>0 slab with lifted cap + depth walls; 0u = the β=0 FLAT line. The
// lifted z is ·depthFactor (0 at flat), so gating it behind RELIEF lets naga/Tint DCE the wall/lift ALU for the flat
// pipeline. pipelines.ts sets it per variant; the renderer selects lineExpand/lineExpandFlat by depthFactor. Byte-
// identical: at df=0 zWorld is 0 either way (the ground-projected screen-perp cap is independent of z). Default 1u.
override RELIEF : u32 = 1u;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) @interpolate(flat) face : f32,
  @location(1) perpPx : f32,   // GATE 1: the signed screen-px perpendicular offset (interpolated) → the analytic cap-edge AA distance
${arc ? `  @location(2) arcPx : f32,    // ITEM C: the pen-order arc-length (world px), interpolated along the segment
` : ''}};

@vertex
fn vs(
  @location(0) a_corner : vec4<f32>,   // along {0,1}, side {-1,+1}, zFrac {0,1}, faceFlag {0 cap,1 wall}
  @location(1) a_p01 : vec4<f32>,      // p0.xy, p1.xy (DATA space, mapped by vp)
  @location(2) a_ds : vec2<f32>,       // ds0, ds1 (per-point depth scale)
${arc ? `  @location(3) a_arc : vec4<f32>,      // ITEM C: pen-order arc prefix sums (cumX0, cumY0, cumX1, cumY1 — data-space, per-axis)
` : ''}) -> VOut {
  let df = u.p0.x; let slabDepth = u.p0.y; let halfW = u.p0.z;
  let px = u.p1.xy;                                  // pxScale (2/cw, 2/ch)
  let isP1 = a_corner.x > 0.5;
  // THIS vertex's endpoint → px via the viewport; its depth scale; the lifted z (collapses at β=0)
  let pd = select(a_p01.xy, a_p01.zw, isP1);
  let ds = select(a_ds.x, a_ds.y, isP1);
  let wx = u.vp.x * pd.x + u.vp.y;
  let wy = u.vp.z * pd.y + u.vp.w;
  var zWorld = 0.0;
  if (RELIEF != 0u) { zWorld = a_corner.z * (ds * slabDepth * df); }   // zFrac·(ds·slabDepth·df); RELIEF=0 (flat) ⇒ DCE'd; β=0 ⇒ 0
  var clip = u.matrix * vec4<f32>(wx, wy, zWorld, 1.0);
  // SCREEN-px perpendicular from BOTH endpoints' GROUND (z=0) projection (matches slabRibbon's px perp at β=0). The
  // NDC delta → px delta ÷ pxScale (= ·cw/2, ·ch/2), with the −y flip so the perpendicular sign matches the baked
  // ribbon (the cap is symmetric in side so the sign only labels which wall is which — kept exact for parity).
  let g0x = u.vp.x * a_p01.x + u.vp.y; let g0y = u.vp.z * a_p01.y + u.vp.w;
  let g1x = u.vp.x * a_p01.z + u.vp.y; let g1y = u.vp.z * a_p01.w + u.vp.w;
  let c0 = u.matrix * vec4<f32>(g0x, g0y, 0.0, 1.0);
  let c1 = u.matrix * vec4<f32>(g1x, g1y, 0.0, 1.0);
  let s0 = c0.xy / c0.w; let s1 = c1.xy / c1.w;
  let dpx = vec2<f32>((s1.x - s0.x) / px.x, -(s1.y - s0.y) / px.y);
  let L = length(dpx);
  let dir = select(vec2<f32>(1.0, 0.0), dpx / L, L > 1e-6);
  let perp = vec2<f32>(-dir.y, dir.x);               // unit screen-px perpendicular (= slabRibbon (-dy,dx)/len)
  // GATE 1 — analytic cap AA (u.a.z = aaEnable): WIDEN the cap by AA_PAD px each side (apichart's thickness+1 budget),
  // so the rasterised quad extends AA_PAD beyond the geometric edge (±halfW); the fragment feathers coverage over that
  // pad → a crisp analytic-AA edge that replaces the browser's SVG AA at the WebGPU flat default (no dFdx — perpPx is the
  // px distance). aaEnable=0 (the ribbon's FULL-SLOT abutting columns — feathering would bleed the hard seams): NO widen,
  // NO feather → byte-identical to the pre-GATE-1 cap. Strokes (EMA/band/pane line) + separated histogram bars: aaEnable=1.
  let aaEnable = u.a.z > 0.5;
  // dprScale (device px per CSS px); 0/absent → 1 (fail-safe = the exact pre-B5 CSS-px behaviour)
  let dpr = select(1.0, u.p1.z, u.p1.z > 1e-3);
  // B5 width-clamp (AA strokes only — the aa=off ribbon/abutting path is byte-identical): the
  // GEOMETRIC half-width never goes below 0.5 DEVICE px (total ≥1 device px — a thinner quad misses
  // pixel centres and the stroke dashes out); the fragment compensates alpha by trueW/clampedW so
  // total ink stays ∝ the true width. AA pad = 0.5 DEVICE px each side (the 1-device-px ramp's span).
  let halfWgeom = select(halfW, max(halfW, 0.5 / dpr), aaEnable);
  let halfWrast = halfWgeom + select(0.0, 0.5 / dpr, aaEnable);
  let perpPx = a_corner.y * halfWrast;               // signed px perpendicular (side · widened half-width)
  let ox = perp.x * perpPx;
  let oy = perp.y * perpPx;
  clip.x = clip.x + ox * px.x * clip.w;              // px → NDC (·pxScale) · clip.w (cancels the /w divide → fixed px)
  clip.y = clip.y - oy * px.y * clip.w;              // −y flip (matches the dpx flip above)
  var out : VOut;
  out.pos = clip;
  out.face = a_corner.w;
  out.perpPx = perpPx;                               // → the fragment's analytic AA (distance from the geometric cap edge)
${arc ? `  // ITEM C: this endpoint's pen-order arc, combined to WORLD px through the SAME viewport the position used —
  // exact for axis-aligned segments (Kagi verticals/connectors, levels); the attribute stays transform-stable.
  let cum = select(a_arc.xy, a_arc.zw, isP1);
  out.arcPx = abs(u.vp.x) * cum.x + abs(u.vp.z) * cum.y;
` : ''}  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  var alpha = select(u.a.y, u.a.x, in.face < 0.5);   // cap (face<0.5) → lineAlpha, else depthAlpha (wall)
  // GATE 1 — analytic cap-edge AA (CAP only; the translucent walls keep their hard edge): coverage = the fraction of
  // this pixel inside the geometric line. dist = halfW − |perpPx| (px from the geom edge: ≥0 inside, <0 in the AA pad);
  // clamp(dist + 0.5, 0, 1) is the standard 1px coverage ramp (1 at ≥0.5px inside, 0.5 at the edge, 0 at 0.5px out).
  if (in.face < 0.5 && u.a.z > 0.5) {                 // CAP + aaEnable (the ribbon's abutting columns keep their hard seam)
    let dpr = select(1.0, u.p1.z, u.p1.z > 1e-3);     // device px per CSS px (0/absent → the pre-B5 dpr-1 behaviour)
    let halfWgeom = max(u.p0.z, 0.5 / dpr);           // the CLAMPED geometric half-width (mirrors the vertex — same uniforms, cannot drift)
    let comp = u.p0.z / halfWgeom;                    // alpha compensation: total ink stays ∝ the TRUE width
    let dist = halfWgeom - abs(in.perpPx);            // CSS px from the clamped geometric edge (≥0 inside, <0 in the pad)
    alpha = alpha * clamp(dist * dpr + 0.5, 0.0, 1.0) * comp;   // the 1-DEVICE-px coverage ramp (crisp at any DPR, like the browser's SVG AA)
  }
${arc ? `  // ITEM C — the ARC-LENGTH gates (uniform branches on u.d.x; 0 ⇒ both skipped = the base path exactly).
  // fwidth(arcPx) is computed in UNIFORM control flow (top of the block) and normalizes both feathers to a
  // ~1-screen-px ramp — resolution-independent at any zoom/DPR, and correct under tilt (the varying is
  // perspective-interpolated so the dash/pen front rides the 3D relief, while fwidth re-expresses it in px).
  let dmode = u32(u.d.x + 0.5);
  let wArc = max(fwidth(in.arcPx), 1e-4);
  if ((dmode & 1u) != 0u) {   // REVEAL — the pen front: full ink where arc ≤ revealArcPx, a 1px feather past it
    alpha = alpha * clamp((u.d.y - in.arcPx) / wArc + 0.5, 0.0, 1.0);
  }
  if ((dmode & 2u) != 0u) {   // DASH — analytic centred mod: dashes centred on multiples of the period
    let period = max(u.d.z, 1e-3);
    let halfOn = 0.5 * clamp(u.d.w, 0.0, 1.0) * period;
    let m = in.arcPx - period * floor(in.arcPx / period + 0.5);   // signed distance to the nearest dash centre
    alpha = alpha * clamp((halfOn - abs(m)) / wArc + 0.5, 0.0, 1.0);
  }
` : ''}  return vec4<f32>(u.color.rgb * alpha, alpha);       // premultiplied (premult ⇒ feathering rgb·a + a together is correct)
}
`;
}

export const LINE_EXPAND_WGSL = buildLineExpandWgsl(false);
export const LINE_EXPAND_ARC_WGSL = buildLineExpandWgsl(true);
