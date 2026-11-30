// src/chart-3d/webgpu/shaders/box.wgsl.ts — the P2 BOX program (the ARBITRARY-RECT sibling of column.wgsl; DESIGN-display §5).
// The SAME 30-vertex COLUMN_CORNERS template (FRONT cap + 4 depth walls, BACK z=0 face omitted) is EXPANDED per instance
// from (x0, x1, yT, yB, z) — an arbitrary rect + a PER-INSTANCE depth (∝ a VP bin's volume). Where column.wgsl takes a
// symmetric xCenter±halfW (per-DRAW) + a per-DRAW depth uniform, the box takes a per-instance x-RANGE + a per-instance z.
//
// THE FLAT-β=0 RECIPE (reference_headless_webgpu_flat_slab): the candle front-face construction — a full-XY quad drawn
// `cull:'none'` — the ONLY rect proven to rasterize FLAT at β=0 (headed AND headless), UNLIKE the binbox this replaces
// (whose cull:'front' + z-collapse killed the flattened cap). At β=0 depthFactor=0 ⇒ wz=0 ⇒ the 4 walls collapse to zero
// area ⇒ ONLY the front cap rasterizes = single coverage. At β>0 the cap lifts to z·depthFactor and the walls extrude to
// the plane = a real 3D box; `boxExtrude` (cull:'back'+cw) keeps single coverage of the convex box (no translucent over-
// blend). The per-instance z is the native P2 extrude that replaces the binbox's per-VERTEX baked z.
//
// Uniform block: mat4 matrix; vec4 p0=(depthFactor, _, _, aaEnable); vec4 color(rgb); vec4 a=(capAlpha, wallAlpha, _, _);
//   vec4 vp=(sxX,txX,syY,tyY) → DATA x0/x1/yT/yB to px (identity (1,0,1,0) = the pixel producers, e.g. the VPVR's baked px).
// Static vertex (loc 0): (sx∈{0,1}, sy∈{0,1}, sz∈{0,1}, faceFlag∈{0 cap,1 wall}). Instance (loc 1): x0,x1,yT,yB. (loc 2): z.

export const BOX_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x=depthFactor, w=aaEnable (y,z unused — no per-DRAW depth/halfW; both are per-instance)
  color : vec4<f32>,        // straight rgb
  a : vec4<f32>,            // x=capAlpha (front cap), y=wallAlpha (depth walls)
  vp : vec4<f32>,           // viewport affine (sxX,txX,syY,tyY) → DATA rect to px; identity = pixel producers
};
@group(0) @binding(0) var<uniform> u : U;

// RELIEF (§8 pipeline-overridable): 1u = the β>0 extrude (boxExtrude); 0u = the β=0 FLAT cap (box). The wall z is
// ·depthFactor (0 at flat), so gating it behind RELIEF lets naga/Tint DCE the extrude ALU for the flat pipeline. It
// co-varies with the cull axis (flat=cull:none=relief:0, extrude=cull:back=relief:1); pipelines.ts sets it per variant.
// Byte-identical: RELIEF=0 is only ever bound at df=0 where wz would be 0 anyway. Default 1u ⇒ the current shader.
override RELIEF : u32 = 1u;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) @interpolate(flat) face : f32,
  @location(1) sidePx : f32,                     // GATE 1: signed world/screen-px offset from the box x-CENTRE (±halfWbox at the edges)
  @location(2) @interpolate(flat) halfWbox : f32,   // the box's PER-INSTANCE geometric half-width (px) — the AA reference (not a uniform, so it's a flat varying)
};

@vertex
fn vs(
  @location(0) a_corner : vec4<f32>,   // sx{0,1}, sy{0,1}, sz{0,1}, faceFlag{0 cap,1 wall}
  @location(1) a_box : vec4<f32>,      // x0, x1, yT, yB (DATA space, mapped by vp)
  @location(2) a_z : f32,              // per-instance depth (∝ volume; DATA/world px)
) -> VOut {
  let df = u.p0.x;
  let sx = a_corner.x; let sy = a_corner.y; let sz = a_corner.z;
  // DATA -> px via the per-pane/overlay viewport (sxX*v+txX for x, syY*v+tyY for y). Identity (1,0,1,0) is byte-exact for
  // the pixel-space producers (the VPVR's screen-anchored bins). x AND y are both range-mapped, then canonicalised.
  let x0 = u.vp.x * a_box.x + u.vp.y;
  let x1 = u.vp.x * a_box.y + u.vp.y;
  let yA = u.vp.z * a_box.z + u.vp.w;
  let yB = u.vp.z * a_box.w + u.vp.w;
  // CANONICAL winding on BOTH axes — build the box from (xLeft,yTop) to (xRight,yBot) regardless of the input order, so
  // the box.wgsl geometry is ORDER-FREE: a VPVR bar is LEFT- or RIGHT-anchored (x0 vs x1 either order) and the pane vp can
  // invert y. Without min/max, boxExtrude's cull:'back' would cull the cap for the flipped order (the M0 winding lesson).
  let xLeft = min(x0, x1); let xRight = max(x0, x1);
  let yTop = min(yA, yB); let yBot = max(yA, yB);
  let xCentre = (xLeft + xRight) * 0.5;
  let halfWbox = (xRight - xLeft) * 0.5;
  // GATE 1 — analytic L/R-edge AA (mirrors column.wgsl / the slab cap): WIDEN the rasterised box by AA_PAD px each side
  // when aaEnable so the fragment feathers coverage over that pad. OFF (abutting VPVR bins / dense boxes): NO widen ->
  // byte-identical hard edge (the vertical seams between price levels must stay hard).
  let aaEnable = u.p0.w > 0.5;
  let side = sx * 2.0 - 1.0;                                     // -1 (left) .. +1 (right)
  let sidePx = side * (halfWbox + select(0.0, 0.5, aaEnable));   // AA_PAD = 0.5 px each side when AA on; 0 off
  let wx = xCentre + sidePx;
  let wy = mix(yTop, yBot, sy);                                  // sy=0 -> yTop, sy=1 -> yBot (canonical, order-free)
  var wz = 0.0;
  if (RELIEF != 0u) { wz = sz * a_z * df; }                      // z=0 (plane)..a_z*df (cap); RELIEF=0 (flat) => DCE'd; beta=0 (df=0) => 0
  var out : VOut;
  out.pos = u.matrix * vec4<f32>(wx, wy, wz, 1.0);
  out.face = a_corner.w;
  out.sidePx = sidePx;
  out.halfWbox = halfWbox;
  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  var alpha = select(u.a.y, u.a.x, in.face < 0.5);   // cap (face<0.5) -> capAlpha, else wallAlpha (depth walls)
  // GATE 1 — analytic L/R-edge AA on the CAP only (the translucent walls keep their hard edge): coverage = the fraction
  // of this pixel inside the geometric box. dist = halfWbox - |sidePx| (px from the geom edge; >=0 inside, <0 in the AA
  // pad); clamp(dist+0.5,0,1) is the standard 1px ramp. At beta=0 world-px = screen-px so this feather is exact.
  if (in.face < 0.5 && u.p0.w > 0.5) {
    let dist = in.halfWbox - abs(in.sidePx);
    alpha = alpha * clamp(dist + 0.5, 0.0, 1.0);
  }
  return vec4<f32>(u.color.rgb * alpha, alpha);       // premultiplied
}
`;
