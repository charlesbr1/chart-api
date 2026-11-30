// src/chart-3d/webgpu/shaders/tri.wgsl.ts — flat TRIANGLE-marker program (Williams-Fractal up/down triangles), split
// from the shared LINE program so its CENTRE can live in DATA space while its ±gap/width/height stays a FIXED on-
// plane PIXEL offset (a marker keeps its shape at any zoom). The VS maps the centre data→px via the per-pane
// viewport affine, then ADDS the px offset; z=0 so the triangle lies FLAT on the price plane (tilts WITH it, β=0
// pixel-identical to the 2D markersPath). Identity vp (1,0,1,0) ⇒ centre+offset reproduces the old baked vertex
// (1·c+0+off) byte-for-byte. PREMULTIPLIED (colour BY CLASS, like the 2D markers).
//
// F-c2 ANALYTIC EDGE AA (msaa:1 flat frames — DESIGN-b2-fc §3.4): the slanted sides are the flat default's tri AA
// risk (3 hard verts + a flat fragment staircase at msaa:1 → < SVG). Uniform-gated like the B5 slab GATE-1
// (params.x = aaEnable, driven by the renderer's flatMode — NOT β, §1): the VS EXPANDS the marker about its INCENTER
// so every edge moves out by a 0.5-DEVICE-px pad, and carries the three per-edge CSS-px distances (linear fields ⇒
// exact under interpolation); the FS feathers coverage over min(d)·dpr with the B5 1-DEVICE-px ramp, in premultiplied
// alpha. aa=0 (msaa:4 relief/tilt + the morph) selects the RAW offset and never reads d → bit-identical to the
// pre-F-c2 shader (the pinned overlays-tilt golden). The marker SHAPE is a product constant — the derived incenter/
// inradius/height literals below are computed from overlay-geometry's TRI_W/TRI_H/TRI_GAP at module build (single
// source; shaders.test.mjs re-derives and pins them, so a dims change cannot drift the AA geometry).
//
// Uniform block: mat4 matrix; vec4 color (straight rgba); vec4 vp (sxX,txX,syY,tyY); vec4 params (aaEnable, dprScale).
import { TRI_W, TRI_H, TRI_GAP } from '../../overlay-geometry.ts';

const HW = TRI_W / 2;
const SLANT = Math.hypot(HW, TRI_H);                                       // slant-side length (apex → base corner)
const PERIM = TRI_W + 2 * SLANT;
const R_IN = (TRI_W * TRI_H) / PERIM;                                      // inradius (2·area/perimeter; area = W·H/2)
const H_SLANT = (TRI_W * TRI_H) / SLANT;                                   // base-vertex height (to the opposite slant edge)
const INC_Y = (TRI_W * TRI_GAP + 2 * SLANT * (TRI_GAP + TRI_H)) / PERIM;   // |incenter y| in offset space (side-length weighted)
const F = (x: number): string => x.toPrecision(10);                        // f32-exact literal (10 sig digits > f32's ~7)

export const TRI_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  color : vec4<f32>,         // straight rgba
  vp : vec4<f32>,            // per-pane VIEWPORT affine: maps the marker CENTRE data->px (sxX·c+tx, syY·c+ty); the
                             // ±gap/width/height OFFSET is added AFTER (a fixed on-plane px shape). identity ⇒ byte-identical.
  params : vec4<f32>,        // x = aaEnable (1 on FLAT msaa:1 frames — analytic edge AA; 0 = the exact legacy path),
                             // y = dprScale (device px per CSS px; 0/absent → 1, the B5 fail-safe)
};
@group(0) @binding(0) var<uniform> u : U;

// Marker-shape constants (derived from overlay-geometry TRI_W/TRI_H/TRI_GAP at module build — see the header):
const TRI_INC_Y : f32 = ${F(INC_Y)};    // |incenter y| in offset space (on the marker's symmetry axis)
const TRI_R_IN : f32 = ${F(R_IN)};      // inradius
const TRI_H_BASE : f32 = ${F(TRI_H)};   // apex height (to the base edge)
const TRI_H_SLANT : f32 = ${F(H_SLANT)};// base-vertex height (to the opposite slant edge)

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) d : vec3<f32>,   // CSS-px distances to the 3 edges (x = base L–R, y = right slant A–R, z = left slant
                                // A–L) at the EXPANDED position — linear fields ⇒ interpolation is exact. Read iff aa.
};

@vertex
fn vs(@location(0) a_center : vec2<f32>, @location(1) a_offset : vec2<f32>) -> VOut {
  // F-c2 analytic edge AA (flat msaa:1 only): scale the offset about the INCENTER by s = 1 + pad/r — scaling about
  // the incenter moves EVERY edge outward by exactly pad (the rasterised footprint gains the feather zone). aa=0:
  // 'off' IS a_offset (a select of the raw attribute) → the position math below is bit-identical to pre-F-c2.
  let aa = u.params.x > 0.5;
  let dpr = select(1.0, u.params.y, u.params.y > 1e-3);   // dprScale fail-safe (0/absent → 1), the B5 form
  let pad = 0.5 / dpr;                                    // the AA pad: 0.5 DEVICE px in CSS px (= the ramp half-span)
  let s = 1.0 + pad / TRI_R_IN;
  let sigma = select(-1.0, 1.0, a_offset.y > 0.0);        // orientation: 'triangle-up' offsets are +GAP/+(GAP+H), 'down' negative — never 0
  let inc = vec2<f32>(0.0, sigma * TRI_INC_Y);
  let off = select(a_offset, inc + (a_offset - inc) * s, aa);
  let wx = u.vp.x * a_center.x + u.vp.y + off.x;          // vp·centre + fixed px offset (gap/width/height)
  let wy = u.vp.z * a_center.y + u.vp.w + off.y;
  var out : VOut;
  out.pos = u.matrix * vec4<f32>(wx, wy, 0.0, 1.0);       // z=0 → flat on the price plane (tilts with the plane)
  // Per-edge distance attributes AT the expanded position: a vertex sits ON its two ADJACENT edges (0 → −pad once
  // expanded); its OPPOSITE-edge distance (the height h) scales about the inradius: r + s·(h − r). Vertex identity
  // from the baked offset (triVertices): x≈0 ⇒ apex; x<0 ⇒ base-left; x>0 ⇒ base-right.
  let isApex = abs(a_offset.x) < 0.25;
  let hOpp = select(TRI_H_SLANT, TRI_H_BASE, isApex);
  let dOpp = TRI_R_IN + s * (hOpp - TRI_R_IN);
  var d = vec3<f32>(-pad);
  if (isApex) { d.x = dOpp; }                             // apex: opposite = the base (L–R)
  else if (a_offset.x < 0.0) { d.y = dOpp; }              // base-left: opposite = the right slant (A–R)
  else { d.z = dOpp; }                                    // base-right: opposite = the left slant (A–L)
  out.d = d;
  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  var a = u.color.a;
  if (u.params.x > 0.5) {                                 // FLAT-frame analytic edge AA (uniform-gated — see vs)
    let dpr = select(1.0, u.params.y, u.params.y > 1e-3);
    let minD = min(in.d.x, min(in.d.y, in.d.z));          // CSS px inside the GEOMETRIC triangle (<0 in the pad)
    a = a * clamp(minD * dpr + 0.5, 0.0, 1.0);            // the 1-DEVICE-px coverage ramp (the B5 slab form)
  }
  return vec4<f32>(u.color.rgb * a, a);                   // premultiplied
}
`;
