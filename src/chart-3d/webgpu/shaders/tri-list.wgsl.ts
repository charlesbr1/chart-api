// src/chart-3d/webgpu/shaders/tri-list.wgsl.ts — the flat TRIANGLE-LIST kernel (S5 honest
// rename; né « overlay LINE » dans overlay-shaders.js — the name outlived every line-shaped
// producer: W3-3 routed the VP lines to dashLevels and consumers feed CPU-tessellated
// triangle SOUPS). Takes EXPLICIT world positions (CSS-px space, the candle frame) and
// projects them with the SAME camera matrix; world-z scales by depthFactor so soups collapse
// to the flat price plane at β=0 (z=0 geometry unaffected). PREMULTIPLIED output. LIVE
// consumers: the treemap leaf fills, the intro line-fold reveal, AND the Ichimoku cloud
// footprint (the footprint pipeline reuses this module with a different depthCompare).
//
// Uniform block: mat4 matrix; vec4 params=(depthFactor, foldZDirect, gradTop, gradBase); vec4 color (STRAIGHT rgba).
//
// AREA-FILL VERTICAL GRADIENT (P5.2): params.z/w carry the fill's value-space Y extent [gradBase, gradTop]. When
// they differ (drawAreaFill sets them; every other line draw leaves them 0), the fragment fades the STRAIGHT alpha
// from full at the peak (gradTop) to 0 at the baseline (gradBase) — the mini-HTF's objectBoundingBox area gradient,
// reproduced on the GPU. gradTop==gradBase (the default) ⇒ the branch is inert ⇒ strokes / band edges / VP ref
// lines / footprint are byte-identical to before (the unused v_y varying does not affect their output).

export const TRI_LIST_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  params : vec4<f32>,        // x=depthFactor, y=foldZDirect (intro line fold flag; 0 in mode3d), z=gradTop, w=gradBase
  color : vec4<f32>,         // straight rgba
  vp : vec4<f32>,            // per-pane VIEWPORT affine: x=sxX, y=txX, z=syY, w=tyY. Maps the vertex's DATA-space (x,y)
                             // → pixels (sxX·x+txX, syY·y+tyY). IDENTITY (1,0,1,0) for the pixel-space producers
                             // (flat polygons authored in px) ⇒ 1·a+0 = a, byte-identical. z (depth) is NOT mapped.
};
@group(0) @binding(0) var<uniform> u : U;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) v_y : f32,    // the vertex's in-plane value-space Y (a_world.y) — the area-fill gradient reads it
};

@vertex
fn vs(@location(0) a_world : vec3<f32>) -> VSOut {
  // mode3d overlays author z=0 (flat) → z·depthFactor leaves them flat at β=0. The intro page/accordion line fold
  // bakes the hinge DEPTH into a_world.z (matching the candle/box fold's UNSCALED z) and sets foldZDirect>0.5 → use z
  // as-is so the lines fold in lockstep with the candles (not damped by depthFactor). mode3d: foldZDirect=0 → unchanged.
  // VIEWPORT: map the in-plane (x,y) DATA-space coords → pixels (identity vp ⇒ unchanged); depth z stays in px.
  let wx = u.vp.x * a_world.x + u.vp.y;
  let wy = u.vp.z * a_world.y + u.vp.w;
  let zMul = select(u.params.x, 1.0, u.params.y > 0.5);
  let w = vec3<f32>(wx, wy, a_world.z * zMul);
  var o : VSOut;
  o.pos = u.matrix * vec4<f32>(w, 1.0);
  o.v_y = a_world.y;         // the affine vp is monotonic → the value-space fade ratio is display-orientation-correct
  return o;
}

@fragment
fn fs(@location(0) v_y : f32) -> @location(0) vec4<f32> {
  var a = u.color.a;
  let gTop = u.params.z;
  let gBase = u.params.w;
  if (gTop != gBase) {       // area-fill gradient active (default 0==0 ⇒ inert: strokes / band edges / VP lines unchanged)
    let t = clamp((v_y - gBase) / (gTop - gBase), 0.0, 1.0);   // 1 at the peak (gTop) → 0 at the baseline (gBase)
    a = a * t;
  }
  return vec4<f32>(u.color.rgb * a, a);   // premultiplied
}
`;
