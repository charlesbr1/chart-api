// src/chart-3d/webgpu/shaders/tube.wgsl.ts — WGSL port of the glass TUBE program (band fill as a swept ellipse).
// A vertex carries the cross-section ring params (center, ring=cosθ/sinθ, radii=ry/rzFull); the VS builds the
// world point (z scaled by depthFactor so the tube flattens to the 2D band fill at β=0) and the EXACT ellipse
// outward normal, then passes |normal·view| after the FULL R=Rx(β)·Ry(yaw) rotation (1 = face-on, 0 = grazing
// rim). The FS is a Fresnel glass (more opaque toward the silhouette rim), premultiplied. Drawn ALWAYS two-pass
// (back then front); the FS pre-scales each pass by an EXACT per-fragment factor (covRamp 0 at flat → 1 once
// inflated) so the doubled premultiplied OVER nets EXACTLY the single-coverage 2D fill at β=0 (any α) — no pop.
//
// Uniform block: mat4 matrix; vec4 p0=(depthFactor,sinBeta,cosBeta,cosYaw); vec4 p1=(covRamp,_,_,_);
//   vec4 color (rgb + base alpha); vec4 p2=(rimAlpha,_,_,_).

export const TUBE_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x=depthFactor, y=sinBeta, z=cosBeta, w=cosYaw
  p1 : vec4<f32>,            // x=covRamp
  color : vec4<f32>,         // rgb + BASE alpha (straight)
  p2 : vec4<f32>,            // x=rimAlpha
  vp : vec4<f32>,            // per-pane VIEWPORT affine (sxX,txX,syY,tyY). Maps the ring CENTRE DATA-space → pixels;
                             // the radii are a VALUE half-height → scaled by |syY| (the value→px Y magnitude). IDENTITY
                             // (1,0,1,0) ⇒ centre unchanged AND |syY|=1 ⇒ radii unchanged (byte-identical).
};
@group(0) @binding(0) var<uniform> u : U;

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) facing : f32,
};

@vertex
fn vs(@location(0) a_center : vec2<f32>, @location(1) a_ring : vec2<f32>, @location(2) a_radii : vec2<f32>) -> VOut {
  let df = u.p0.x; let sinB = u.p0.y; let cosB = u.p0.z; let cosYaw = u.p0.w;
  // VIEWPORT: centre DATA-space → px; the radii (a VALUE half-height, ry & rzFull) → px via |syY| (the Y magnitude;
  // syY < 0 since screen-y is down, but a radius is a magnitude). Identity vp ⇒ cx=center.x, syMag=1 ⇒ radii unchanged.
  let cx = u.vp.x * a_center.x + u.vp.y;
  let cy = u.vp.z * a_center.y + u.vp.w;
  let syMag = abs(u.vp.z);
  let ry = a_radii.x * syMag;
  let rzFull = a_radii.y * syMag;
  let zf = rzFull * df;
  let world = vec3<f32>(cx, cy + ry * a_ring.x, zf * a_ring.y);
  var o : VOut;
  o.pos = u.matrix * vec4<f32>(world, 1.0);
  let n0 = vec3<f32>(0.0, zf * a_ring.x, ry * a_ring.y);   // ellipse outward normal in (y,z)
  let L = length(n0);
  let nn = n0 / max(L, 1e-4);                                     // guarded normalize (div is discarded when L tiny)
  let n = select(vec3<f32>(0.0, 0.0, 1.0), nn, L > 1e-4);        // flat (β=0) → faces the viewer
  o.facing = abs(-n.y * sinB + n.z * cosYaw * cosB);             // camera-z after Ry(yaw) then Rx(β) (nx=0)
  return o;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let rimAlpha = u.p2.x; let covRamp = u.p1.x;
  let fres = pow(1.0 - clamp(in.facing, 0.0, 1.0), 3.0);         // edge-on → 1
  let a0 = mix(u.color.a, rimAlpha, fres);                       // intended single-coverage alpha (= 2D fill at flat)
  // Two-pass premultiplied OVER nets 2·a0−a0² where the passes coincide (flat). Pre-scale each pass by
  // kFlat = (1−√(1−a0))/a0 so the doubled cover equals EXACTLY a0 at flat; ramp →1 as the tube inflates.
  let kFlat = select(0.5, (1.0 - sqrt(max(0.0, 1.0 - a0))) / max(a0, 1e-4), a0 > 1e-4);   // max() floor: live branch (a0>1e-4) is unchanged; only the select's discarded operand becomes finite (no reliance on a thrown Inf)
  let a = a0 * mix(kFlat, 1.0, covRamp);
  return vec4<f32>(u.color.rgb * a, a);                          // premultiplied
}
`;
