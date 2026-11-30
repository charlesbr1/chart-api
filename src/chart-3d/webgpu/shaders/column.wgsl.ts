// src/chart-3d/webgpu/shaders/column.wgsl.ts — the P2 COLUMN / BOX program (the canonical GPU rect-to-baseline / box
// primitive; DESIGN-display.md §5). A static 30-vertex template (COLUMN_CORNERS: a FRONT cap + 4 depth walls, the
// BACK z=0 face omitted) is EXPANDED per instance from (xCenter, yA, yB) + the per-draw uniforms halfW/depth/colour.
//
// THE FLAT-β=0 RECIPE (the whole reason this exists — reference_headless_webgpu_flat_slab): built on the CANDLE
// front-face construction — a full-XY quad drawn `cull:'none'` — which is the ONLY rect proven to rasterize FLAT at
// β=0 (headed AND headless). The binbox does NOT (its cull:'front' + per-vertex z-collapse kills the flattened cap),
// which is why the histogram/ribbon shipped as line-expand SLABS. At β=0 depthFactor=0 ⇒ every z=0 ⇒ the 4 walls
// collapse to zero area ⇒ ONLY the front cap rasterizes = single coverage (translucent-correct, no depth buffer).
// At β>0 the cap lifts to z=depth·depthFactor and the walls extrude down to the plane = a real 3D column (the native
// P2 extrusion that replaces the S6 slab-`ds` approximation). The per-pane VIEWPORT affine maps the DATA-space
// centre/values → px BEFORE projection; identity (1,0,1,0) = the legacy pixel producers. PREMULTIPLIED.
//
// Uniform block: mat4 matrix; vec4 p0=(depthFactor, depth [world px], halfW [world px], aaEnable); vec4 color(rgb);
//   vec4 a=(capAlpha front, wallAlpha walls, _, _); vec4 vp=(sxX,txX,syY,tyY).
// Static vertex (loc 0): (sx∈{0,1}, sy∈{0,1}, sz∈{0,1}, faceFlag∈{0 cap,1 wall}). Instance (loc 1): xCenter, yA, yB.

import { SHADOW_SHEAR_X, SHADOW_SHEAR_Y } from '../../overlay-geometry.ts';

export const COLUMN_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x=depthFactor, y=depth (world px), z=halfW (world px), w=aaEnable
  color : vec4<f32>,         // straight rgb
  a : vec4<f32>,             // x=capAlpha (front cap), y=wallAlpha (depth walls)
  vp : vec4<f32>,            // viewport affine (sxX,txX,syY,tyY) → DATA centre/values to px; identity = pixel producers
};
@group(0) @binding(0) var<uniform> u : U;

// RELIEF (§8 pipeline-overridable): 1u = the β>0 extrude (columnExtrude); 0u = the β=0 FLAT cap (column). The wall
// z is ·depthFactor (0 at flat), so gating it behind RELIEF lets naga/Tint DCE the extrude ALU for the flat pipeline.
// It co-varies with the cull axis (flat=cull:none=relief:0, extrude=cull:back=relief:1); pipelines.ts sets it per
// variant. Byte-identical: RELIEF=0 is only ever bound where wz would be 0 anyway (df=0, or depth=0). Default 1u.
override RELIEF : u32 = 1u;

// SHADOW (A2a-2 §2.5, VERTEX-only like RELIEF): 1u = the planar-shadow re-draw — the world position shears
// onto the price plane along the fixed light (max(z,0): behind-plane geometry is light-occluded). The FS is
// UNCHANGED: drawColumnShadow pushes colour (0,0,0), capAlpha = wallAlpha = SHADOW_ALPHA·df and aaEnable 0,
// so the output is premultiplied black. 0u (the default) folds the guard to 'if false' (naga-fold-counted).
override SHADOW : u32 = 0u;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) @interpolate(flat) face : f32,
  @location(1) sidePx : f32,   // GATE 1: the signed world/screen-px offset from the column CENTRE (±halfWrast at the edges) → the analytic L/R-edge AA distance
};

@vertex
fn vs(
  @location(0) a_corner : vec4<f32>,   // sx{0,1}, sy{0,1}, sz{0,1}, faceFlag{0 cap,1 wall}
  @location(1) a_col : vec3<f32>,      // xCenter, yA, yB (DATA space, mapped by vp)
) -> VOut {
  let df = u.p0.x; let depth = u.p0.y; let halfW = u.p0.z;
  let sx = a_corner.x; let sy = a_corner.y; let sz = a_corner.z;
  // DATA → px via the per-pane viewport (sxX·x+txX, syY·v+tyY). Identity (1,0,1,0) ⇒ 1·a+0 = a, byte-exact for the
  // pixel-space producers (the ribbon's pixel-baked X, the legacy paths); the data-space pack supplies the real affine.
  let xc = u.vp.x * a_col.x + u.vp.y;
  let yA = u.vp.z * a_col.y + u.vp.w;
  let yB = u.vp.z * a_col.z + u.vp.w;
  // CANONICAL winding — always build the box from yTop (smaller px-y) to yBot: at β>0 the box face winding must NOT flip
  // with the input order, else columnExtrude's cull:'back' culls the CAP. The pane vp INVERTS y (higher value -> smaller
  // px-y), so a histogram's (yA=baseline, yB=value) gives yA_px vs yB_px per sign — an UPWARD bar has yA_px>yB_px, which
  // without this min/max would render inside-out / cap-culled when tilted. min/max makes the extrude ORDER-FREE (the flat
  // beta=0 cap is order-free anyway under cull:'none'). The span is symmetric so no geometry is lost.
  let yTop = min(yA, yB);
  let yBot = max(yA, yB);
  // GATE 1 — analytic L/R-edge AA (mirrors the slab cap): WIDEN the rasterised column by AA_PAD px each side when
  // aaEnable, so the fragment can feather coverage over that pad → a crisp analytic edge replacing the browser's SVG
  // AA. OFF (abutting ribbon / dense-LOD bars): NO widen → byte-identical hard edge (the seams must stay hard).
  let aaEnable = u.p0.w > 0.5;
  let halfWrast = halfW + select(0.0, 0.5, aaEnable);   // AA_PAD = 0.5 px each side (thickness+1 = +1px total) when AA on; 0 off
  let side = sx * 2.0 - 1.0;                             // −1 (left) .. +1 (right)
  // WORLD-px column: the half-width is a WORLD offset (foreshortens naturally at β>0, = screen px at β=0 where the
  // camera is the identity world-px→screen-px), so no clip.w screen-perp trick is needed (unlike the 1px line slab).
  let wx = xc + side * halfWrast;
  let wy = mix(yTop, yBot, sy);                          // sy=0 → yTop (smaller px-y), sy=1 → yBot — canonical, order-free
  var wz = 0.0;
  if (RELIEF != 0u) { wz = sz * depth * df; }           // z=0 (plane)..depth·df (cap); RELIEF=0 (flat) ⇒ DCE'd; β=0 (df=0) ⇒ 0 anyway
  var out : VOut;
  // A2a-2 planar shadow (§2.1/§2.5): flatten onto the plane along the fixed light (wx/wy are immutable
  // lets — the shear lands in the final position vector). max(wz, 0.0) is LOAD-BEARING (behind-plane
  // geometry is light-occluded by the plane and casts nothing).
  var wpos = vec4<f32>(wx, wy, wz, 1.0);
  if (SHADOW != 0u) { wpos = vec4<f32>(wpos.xy + max(wpos.z, 0.0) * vec2<f32>(${SHADOW_SHEAR_X}, ${SHADOW_SHEAR_Y}), 0.0, 1.0); }
  out.pos = u.matrix * wpos;
  out.face = a_corner.w;
  out.sidePx = side * halfWrast;
  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  var alpha = select(u.a.y, u.a.x, in.face < 0.5);   // cap (face<0.5) → capAlpha, else wallAlpha (depth walls)
  // GATE 1 — analytic L/R-edge AA on the CAP only (the translucent walls keep their hard edge): coverage = the
  // fraction of this pixel inside the geometric column. dist = halfW − |sidePx| (px from the geom edge: ≥0 inside, <0
  // in the AA pad); clamp(dist+0.5,0,1) is the standard 1px ramp (1 at ≥0.5px inside, 0.5 at the edge, 0 at 0.5px out).
  // u.p0.z = the GEOMETRIC halfW (not the widened halfWrast). At β=0 world-px = screen-px so this feather is exact
  // (byte-matching the slab cap AA); OFF (aaEnable=0) so the abutting ribbon/dense-LOD columns keep their hard seam.
  if (in.face < 0.5 && u.p0.w > 0.5) {
    let dist = u.p0.z - abs(in.sidePx);
    alpha = alpha * clamp(dist + 0.5, 0.0, 1.0);
  }
  return vec4<f32>(u.color.rgb * alpha, alpha);       // premultiplied
}
`;
