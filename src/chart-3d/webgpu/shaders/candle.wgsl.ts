// src/chart-3d/webgpu/shaders/candle.wgsl.ts — WGSL port of the candle box+wick program (was shaders.js GLSL).
// The vertex stage EXPANDS the static unit geometry (box-geometry selectors) into each candle's prism
// from the per-instance attributes, applies the ONE camera matrix (single perspective divide via pos.w),
// and computes flat per-face shading (hue from the up/down bit, lightness from faceId + the tilt). The
// fragment stage emits the interpolated colour, PREMULTIPLIED (rgb·a, a) — opaque (a=1) on the main draw,
// <1 on the fading reflow-surplus pass. Byte-for-byte the same math as the GLSL original (design parity).
//
// Uniform block (one UniformArena slot): mat4 matrix; vec4 upColor(rgb); vec4 downColor(rgb);
//   vec4 params = (sinBeta, depthFactor, alpha, emissive). depthFactor is the β-ramp (0 at flat → z collapses to
//   0 → pixel-identical to 2D). alpha MUST be set per draw (1 opaque; <1 fading) — no GLSL-style default.
//   vec4 fold = (hingeX, pleatW, enable, _) drives the intro page/accordion BOOK-FOLD (per-element 3D hinge);
//   enable = 0 in the 3D mode AND a_fold = 0 at t=1 → the rotation is a no-op → mode3d stays byte-identical.
//   vec4 plasma = (amount, hueStep, phase, _) drives the intro plasma per-candle RAINBOW hue; amount = 0 in the 3D
//   mode AND every other style → the hue rotate is GATED off (never runs) → mode3d stays byte-identical.

import { SHADOW_SHEAR_X, SHADOW_SHEAR_Y } from '../../overlay-geometry.ts';

export const CANDLE_WGSL = /* wgsl */ `
struct Cam {
  matrix : mat4x4<f32>,
  upColor : vec4<f32>,
  downColor : vec4<f32>,
  params : vec4<f32>,        // x=sinBeta, y=depthFactor, z=alpha, w=emissive (intro-reveal ignite glow; 0 in 3D mode)
  fold : vec4<f32>,          // x=hingeX, y=pleatW (0=single page hinge, >0=accordion pleat width), z=enable (0 in 3D mode → no-op), w=_
  plasma : vec4<f32>,        // x=amount (0 ⇒ no-op, mode3d byte-identical), y=hueStep (rad per candle index), z=phase (rad), w=_
  vp : vec4<f32>,            // the per-pane VIEWPORT affine: x=sxX, y=txX, z=syY, w=tyY. Maps this instance's DATA-space
                             // centre/values → pixels (sxX·x+txX, syY·v+tyY). IDENTITY (1,0,1,0) for the pixel-space
                             // producers (intro reveal / asset-switch morph / pre-data-space mode3d) ⇒ 1·a+0 = a, byte-identical.
  width : vec4<f32>,         // x=bodyFrac, y=widthMode (0 ⇒ a_halfW is the px half-width, used DIRECT — byte-identical; 1 ⇒
                             // a_halfW is the bar SPAN, the body width is recomputed from sxX: max(1,min(span·sxX·bodyFrac, span·sxX))·0.5
                             // → zoom-X invariant, no re-pack; max/min (NOT clamp) so the 1px floor wins at sub-pixel — see the vs note).
                             // widthMode 0 by default (pixel producers + pre-shader-width packs).
                             // z=STYLE (DP-3 candle-node draw): 0 candle (default → byte-identical) · 1 hollow (up-body
                             // stroke-only) · 2 ohlc-bar (spine + open/close ticks, no body) · 3 hi-low (spine + close mark).
                             // The tick quads (part 2) collapse to a point at styles 0/1 (0 fragments); the body collapses at 2/3.
  morph : vec4<f32>,         // DP-3 T2.4 silhouetteMorph: x=styleFrom, y=styleTo, z=blend∈[0,1], w=_. z=0 (default) ⇒ NO
                             // morph → the single-style path runs → byte-identical (same gate discipline as plasma/fold).
                             // z>0 ⇒ the vertex world = mix(partWorld(x), partWorld(y), z) and the hollow engagement
                             // lerps fromHollow→toHollow — the box+wick+2-tick geometry is ALL present, so the blend only
                             // picks WHICH silhouette each vertex takes (candle↔ohlc↔hollow↔hi-low, same instance pack).
};
@group(0) @binding(0) var<uniform> u : Cam;

// RELIEF (§8 pipeline-overridable): 1u = the β>0 RELIEF prism (full z-extrude); 0u = the β=0 FLAT pipeline. The PRISM
// z terms (front/back caps, wick lift) are each ·depthFactor (= 0 at flat), so gating them behind RELIEF lets naga/
// Tint DEAD-CODE-ELIMINATE the prism z ALU for the flat pipeline. The intro book-FOLD's z (world.z += dx·sinθ, below)
// is SEPARATE + un-gated (it runs at BOTH variants), so byte-identity to the current df=0 path does NOT rest on
// world.z being literally 0 — it rests on RELIEF=0 reproducing the df=0 z EXACTLY (0·x = 0; the fold add + the
// matrix-z sum wash any ∓0), which the flat oracle goldens confirm. pipelines.ts sets it per variant; the renderer
// selects candle/candleFlat (candleFading/candleFadingFlat) by depthFactor. Default 1u ⇒ the current shader.
override RELIEF : u32 = 1u;

// SHADOW (A2a-2 §2.5, pipeline-overridable, VERTEX-only like RELIEF): 1u = the planar-shadow re-draw — the
// world position SHEARS onto the price plane along the FIXED light (max(world.z, 0): a behind-plane caster
// under NORM_SIGNED is light-occluded by the plane and collapses to its own base, which its opaque pixels
// cover), and the colour is killed to premultiplied BLACK — the FS's alpha then carries u.params.z =
// SHADOW_ALPHA·depthFactor with emissive 0 (both pushed by drawCandleShadow). 0u (the default — every
// non-shadow pipeline passes no SHADOW constant) folds both guards to 'if false' (naga-fold-counted), so
// the existing candle output is bit-untouched.
override SHADOW : u32 = 0u;

// luma-preserving HUE ROTATION (the CSS/SVG feColorMatrix hue-rotate matrix). a=0 ⇒ EXACT identity (the coeffs sum to
// 1 / 0 per row), but the caller still GATES on u.plasma.x>0 so mode3d (amount 0) never even runs this → byte-identical.
fn hueRotate(col : vec3<f32>, a : f32) -> vec3<f32> {
  let c = cos(a); let s = sin(a);
  let r = col.x; let g = col.y; let b = col.z;
  return vec3<f32>(
    (0.213 + c * 0.787 - s * 0.213) * r + (0.715 - c * 0.715 - s * 0.715) * g + (0.072 - c * 0.072 + s * 0.928) * b,
    (0.213 - c * 0.213 + s * 0.143) * r + (0.715 + c * 0.285 + s * 0.140) * g + (0.072 - c * 0.072 - s * 0.283) * b,
    (0.213 - c * 0.213 - s * 0.787) * r + (0.715 - c * 0.715 + s * 0.715) * g + (0.072 + c * 0.928 + s * 0.072) * b
  );
}

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) color : vec3<f32>,
  // DP-3 hollow: the front-face UV (0..1 across the body) + a FLAT per-instance hollow gate
  // (doHollow, bodyPxW, bodyPxH). doHollow = 0 for EVERY non-hollow style ⇒ the fs discard never runs ⇒
  // candle/ohlc-bar/hi-low fragment output byte-identical (only the hollow up-body ever discards interior px).
  @location(1) uv : vec2<f32>,
  @location(2) @interpolate(flat) hollow : vec3<f32>,
};

// DP-3 T2.4 silhouetteMorph — the per-vertex world for ONE candle-node style, factored out of the vs body/wick/tick
// arms so a morph can lerp the FROM-style and TO-style silhouettes: world = mix(partWorld(from), partWorld(to), blend).
// It MUST stay bit-for-bit in sync with the inline arms below (which the single-style, blend=0 path still runs for
// byte-identity). RELIEF (the module override) gates the prism z EXACTLY as the inline arms do (DCE'd flat).
fn partWorld(style : f32, a_part : f32, a_faceId : f32, sx : f32, sy : f32, sz : f32,
             xc : f32, halfW : f32, yT : f32, yB : f32, yClose : f32, yOpen : f32, yH : f32, yL : f32,
             df : f32, zFront : f32, thickness : f32) -> vec3<f32> {
  var world : vec3<f32>;
  if (a_part > 1.5) {
    // TICK (part 2) — degenerate point at styles 0/1, a real open/close mark at 2/3 (mirrors the inline tick arm).
    let tickH = 0.6;
    let isCtick = a_faceId > 7.5;
    world = vec3<f32>(xc, select(yOpen, yClose, isCtick), 0.0);
    if (style > 1.5) {
      if (isCtick) {
        let cl = select(xc, xc - halfW, style > 2.5);
        world.x = mix(cl, xc + halfW, sx);
        world.y = mix(yClose - tickH, yClose + tickH, sy);
      } else if (style < 2.5) {
        world.x = mix(xc - halfW, xc, sx);
        world.y = mix(yOpen - tickH, yOpen + tickH, sy);
      }
    }
  } else if (a_part > 0.5) {
    // WICK (part 1) — STYLE-INDEPENDENT (the spine): partWorld(from) ≡ partWorld(to) ⇒ the mix is a no-op ⇒ the spine never moves during a morph.
    let wickHalf = max(0.6, halfW * 0.12);
    world.x = mix(xc - wickHalf, xc + wickHalf, sx);
    world.y = mix(yH, yL, sy);
    world.z = 0.0;
    if (RELIEF != 0u) { world.z = (zFront - thickness * 0.5) * df; }
  } else {
    // BODY (part 0, all 6 faces) — full box at styles 0/1, collapsed to the close point at 2/3 (mirrors the inline body arm).
    world.x = mix(xc - halfW, xc + halfW, sx);
    var yBb = yB;
    if (yB - yT < 1.0) { yBb = yT + 1.0; }
    world.y = mix(yT, yBb, sy);
    world.z = 0.0;
    if (RELIEF != 0u) {
      let zBack = (zFront - thickness) * df;
      let zFrontZ = zFront * df;
      world.z = mix(zBack, zFrontZ, sz);
    }
    if (style > 1.5) { world = vec3<f32>(xc, yClose, 0.0); }
  }
  return world;
}

@vertex
fn vs(
  @location(0) a_sel : vec3<f32>,        // (sx,sy,sz) ∈ {0,1}³ unit corner selector
  @location(1) a_faceId : f32,           // 0 front,1 back,2 top,3 bottom,4 left,5 right,6 wick
  @location(2) a_part : f32,             // 0 body, 1 wick
  @location(3) a_xCenter : f32,
  @location(4) a_halfW : f32,
  @location(5) a_yTop : f32,
  @location(6) a_yBot : f32,
  @location(7) a_yHigh : f32,
  @location(8) a_yLow : f32,
  @location(9) a_zFront : f32,
  @location(10) a_thickness : f32,
  @location(11) a_direction : f32,       // 0 down, 1 up
  @location(12) a_fold : f32,            // intro page/accordion 3D hinge angle (radians); 0 = flat (no-op). reveal-instances writes it (page/accordion, via p.fold); every other pack path leaves it 0.
  @location(13) a_barColor : u32,        // flux color-bars per-bar override, u32 0xRRGGBBAA. 0 (na) means NO override -> up/down colour -> mode3d BYTE-IDENTICAL (the pack leaves it 0 unless a barcolor column is present).
  @builtin(instance_index) iidx : u32,   // the candle index (one instance per candle) → the plasma per-candle hue gradient
) -> VOut {
  let sx = a_sel.x; let sy = a_sel.y; let sz = a_sel.z;
  let df = u.params.y;
  // VIEWPORT: map this instance's DATA-space centre + the 4 values → pixels (sxX·x+txX, syY·v+tyY). Identity vp
  // (1,0,1,0) ⇒ xc = a_xCenter etc. (1·a+0, byte-exact) so the pixel-space producers (intro reveal / asset-switch
  // morph / pre-data-space mode3d) are untouched; the data-space mode3d pack supplies the real per-pane affine.
  let xc = u.vp.x * a_xCenter + u.vp.y;
  let yT = u.vp.z * a_yTop  + u.vp.w;
  let yB = u.vp.z * a_yBot  + u.vp.w;
  let yH = u.vp.z * a_yHigh + u.vp.w;
  let yL = u.vp.z * a_yLow  + u.vp.w;
  // BODY HALF-WIDTH. widthMode 0 ⇒ a_halfW is the pre-clamped px half-width (used direct — byte-identical for the pixel
  // producers + the pre-shader-width packs). widthMode 1 ⇒ a_halfW is the bar SPAN; recompute the px body width from
  // sxX (= u.vp.x, the px/bar): span·sxX·bodyFrac floored to a 1px-min body, /2 — the SAME bake packInstances/packBuckets
  // do, now in-shader so a zoom-X (sxX change) needs no re-pack. (The depth min-floor stays baked; it's z, not width.)
  // NB: written max(1, min(v, fullW)) NOT clamp(v, 1, fullW): when fullW < 1px (deep dezoom — a partial LOD edge bucket
  // or an extreme strided column) the bounds invert, and WGSL clamp = min(max(v,1),fullW) returns fullW (a SUB-pixel body),
  // whereas the CPU clamp (+ viewportBake + the 2D path) return the 1.0 FLOOR. max/min reproduces that floor-wins result.
  let fullW = a_halfW * u.vp.x;   // the column's full px span (bar span × sxX)
  let halfW = select(a_halfW, max(1.0, min(fullW * u.width.x, fullW)) * 0.5, u.width.y > 0.5);
  // DP-3 candle-node STYLE (u.width.z): 0 candle · 1 hollow · 2 ohlc-bar · 3 hi-low. up/down recover open &
  // close from the body span (yT = yOf(max(o,c)), yB = yOf(min(o,c))): up ⇒ close = top, open = bot; down swaps.
  let style = u.width.z;
  let up = a_direction > 0.5;
  let yClose = select(yB, yT, up);
  let yOpen  = select(yT, yB, up);
  let bodyH = max(1.0, yB - yT);   // GATE-2-floored body height (px) — the hollow border test reads it
  var world : vec3<f32>;
  // DP-3 T2.4 silhouetteMorph: a live blend (u.morph.z>0) ⇒ a per-vertex lerp between the FROM- and TO-style
  // silhouettes (partWorld, above); the default blend 0 falls through to the UNTOUCHED single-style arms below
  // ⇒ byte-identical (the same gate discipline as u.plasma / u.fold / a_barColor). The wick (part 1) is
  // style-independent so its mix is a no-op — only the body (collapse) and ticks (bud) actually move.
  if (u.morph.z > 0.0) {
    world = mix(partWorld(u.morph.x, a_part, a_faceId, sx, sy, sz, xc, halfW, yT, yB, yClose, yOpen, yH, yL, df, a_zFront, a_thickness),
                partWorld(u.morph.y, a_part, a_faceId, sx, sy, sz, xc, halfW, yT, yB, yClose, yOpen, yH, yL, df, a_zFront, a_thickness),
                u.morph.z);
  } else if (a_part > 1.5) {
    // TICK (part 2) — a thin HORIZONTAL mark placed from the open/close level. DEGENERATE (all verts → one point
    // ⇒ 0 fragments) at styles 0/1 (candle/hollow) AND for hi-low's absent open tick, so those stay byte-identical.
    let tickH = 0.6;                       // half-thickness (px) → ~1.2px mark, the wick's min-visible idiom
    let isCtick = a_faceId > 7.5;          // 8 = close tick (right / hi-low centred) · 7 = open tick (left)
    world = vec3<f32>(xc, select(yOpen, yClose, isCtick), 0.0);   // default: a degenerate point
    if (style > 1.5) {                     // ohlc-bar (2) or hi-low (3)
      if (isCtick) {
        // close tick: ohlc-bar → right half [xc, xc+halfW]; hi-low → centred [xc−halfW, xc+halfW]
        let cl = select(xc, xc - halfW, style > 2.5);
        world.x = mix(cl, xc + halfW, sx);
        world.y = mix(yClose - tickH, yClose + tickH, sy);
      } else if (style < 2.5) {            // open tick: ohlc-bar ONLY (hi-low has none → stays degenerate)
        world.x = mix(xc - halfW, xc, sx);
        world.y = mix(yOpen - tickH, yOpen + tickH, sy);
      }
    }
  } else if (a_part > 0.5) {
    // wick: thin centred quad spanning high→low; 0.6 CSS-px minimum-visible-wick clamp (consistent across DPR).
    // STYLE-INDEPENDENT: the ohlc-bar / hi-low SPINE is exactly this wick — unchanged for every style (byte-identical).
    let wickHalf = max(0.6, halfW * 0.12);
    world.x = mix(xc - wickHalf, xc + wickHalf, sx);
    world.y = mix(yH, yL, sy);
    world.z = 0.0;
    if (RELIEF != 0u) { world.z = (a_zFront - a_thickness * 0.5) * df; }   // wick lift (β>0); DCE'd flat, = 0 at df=0
  } else {
    world.x = mix(xc - halfW, xc + halfW, sx);
    // GATE 2 — the doji / min-body-HEIGHT floor (mirrors the body-WIDTH floor above): a 4-price doji (o=h=l=c) or a
    // sub-pixel body has yT≈yB → a ZERO-height body = invisible once WebGPU is the flat default. Floor it to a 1px
    // hairline, TOP-ANCHORED exactly like the 2D (chart-render: bot' = top + max(1, bot−top)): keep yT, push yB to
    // yT+1. A normal body (yB−yT ≥ 1px; yT<yB by construction — max(o,c) maps above min(o,c)) is UNTOUCHED (no recompute
    // → β=0 byte-identical: yBb holds yB's exact f32 ⇒ mix(yT,yBb,sy) ≡ the prior mix(yT,yB,sy)).
    var yBb = yB;
    if (yB - yT < 1.0) { yBb = yT + 1.0; }
    world.y = mix(yT, yBb, sy);
    // z-extrude gated on RELIEF (§8) — DIRECTLY on world.z (a literal 0 at flat, no residual mix), consistent with the
    // wick above + column/box/line-expand: the flat pipeline (RELIEF=0) DCEs the whole prism z arm; RELIEF=1 = current z.
    world.z = 0.0;
    if (RELIEF != 0u) {
      let zBack = (a_zFront - a_thickness) * df;   // back cap z (scoped to the relief arm)
      let zFront = a_zFront * df;                  // front cap z
      world.z = mix(zBack, zFront, sz);
    }
    // DP-3: ohlc-bar (2) + hi-low (3) have NO body — collapse it to a degenerate point (0 fragments). Styles 0/1
    // (candle/hollow) skip this ⇒ the body above is byte-identical. (hi-low's close mark IS the close tick above.)
    if (style > 1.5) { world = vec3<f32>(xc, yClose, 0.0); }
  }
  // intro page/accordion 3D BOOK-FOLD: rotate this element RIGIDLY about a vertical hinge line (the world-Y axis at
  // hingeX), gated by u.fold.z. OFF in mode3d (z=0) AND at the t=1 handoff (a_fold→0 → cos 1 / sin 0 → identity,
  // byte-exact). Page = ONE hinge at u.fold.x (the chart's left pad). Accordion (pleatW>0) = a per-pleat hinge keyed
  // to the candle CENTRE (xc, the mapped pixel centre; NOT the per-vertex world.x → every face/wick of a candle shares one hinge, so
  // a candle straddling a seam folds as one rigid piece instead of tearing).
  if (u.fold.z > 0.5 && a_fold != 0.0) {
    var hingeX = u.fold.x;
    if (u.fold.y > 0.5) { hingeX = u.fold.x + floor((xc - u.fold.x) / u.fold.y) * u.fold.y; }
    let dx = world.x - hingeX;
    let ca = cos(a_fold); let sa = sin(a_fold);
    world.x = hingeX + dx * ca;
    world.z = world.z + dx * sa;
  }
  // A2a-2 planar shadow (§2.1): the LAST world edit before the matrix — flatten onto the plane along the
  // fixed light. max(world.z, 0.0) is LOAD-BEARING (world.z is SIGNED under NORM_SIGNED — see the override).
  if (SHADOW != 0u) { world = vec3<f32>(world.xy + max(world.z, 0.0) * vec2<f32>(${SHADOW_SHEAR_X}, ${SHADOW_SHEAR_Y}), 0.0); }
  var out : VOut;
  out.pos = u.matrix * vec4<f32>(world, 1.0);

  let baseHue = select(u.downColor.xyz, u.upColor.xyz, a_direction > 0.5);
  // flux color-bars per-bar override — unpack the u32 0xRRGGBBAA (unpack4x8unorm is little-endian, so c = (A,B,G,R)/255,
  // giving RGB = c.wzy and alpha = c.x). alpha > 0 uses the custom colour for the WHOLE candle (body + wick; the face-
  // shading lf below still multiplies it, matching the SVG which recolours body+wick). a_barColor is 0 on every non-barcolor
  // pack, so this select is a no-op and mode3d stays BYTE-IDENTICAL (same gating discipline as u.plasma / a_fold).
  let c4 = unpack4x8unorm(a_barColor);
  let hue = select(baseHue, c4.wzy, c4.x > 0.0);
  let sinB = u.params.x;
  var lf : f32;
  // FACE-SHADING (§8 / F-c2 §3.3, RELIEF-gated): at RELIEF=0 the flat draw emits ONLY the FRONT (faceId 0, a_part 0)
  // and the WICK (faceId 6, a_part 1) — the front-only draw drops the back/side/top/bottom — so the ladder collapses to
  // front 1.0 / wick 0.92 (PIXEL-IDENTICAL for those two faces) and naga/Tint DCE the sinB caps + the side gradient.
  // RELIEF=1 keeps the full prism ladder (byte-identical relief).
  if (RELIEF == 0u) {
    lf = select(1.0, 0.92, a_part > 0.5);                             // flat: front 1.0 · wick 0.92 (the only faces drawn)
  } else {
    if (a_faceId < 0.5)      { lf = 1.0; }                            // front
    else if (a_faceId < 1.5) { lf = 0.62; }                          // back
    else if (a_faceId < 2.5) { lf = 1.0 + 0.22 * max(0.0,  sinB); }  // top cap catches light tilting up
    else if (a_faceId < 3.5) { lf = 1.0 - 0.22 * max(0.0, -sinB); }  // bottom cap in shadow
    else if (a_faceId < 5.5) { lf = 0.86 - 0.22 * (1.0 - sz); }      // sides: front→back depth gradient
    else                     { lf = 0.92; }                          // wick (slightly dimmed)
  }
  out.color = clamp(hue * lf, vec3<f32>(0.0), vec3<f32>(1.0));
  // intro plasma: a per-candle RAINBOW hue (instance_index → a left-to-right gradient + a flowing phase) that DRAINS
  // to 0 (the real up/down colour) by t=1. GATED by u.plasma.x (the fade amount) > 0 → OFF in mode3d + every other
  // style (amount 0) → the rotate never runs → byte-identical; amount→0 at the handoff → byte-exact final colour.
  if (u.plasma.x > 0.0) {
    let ang = (f32(iidx) * u.plasma.y + u.plasma.z) * u.plasma.x;
    out.color = clamp(hueRotate(out.color, ang), vec3<f32>(0.0), vec3<f32>(1.0));
  }
  // A2a-2 planar shadow (§2.5): the FINAL colour write — premultiplied black rides the unchanged FS as
  // vec4(0·a, a) with a = u.params.z (SHADOW_ALPHA·df) and emissive 0. Correctness rests on this overwrite
  // (+ the zero emissive), not on DCE.
  if (SHADOW != 0u) { out.color = vec3<f32>(0.0); }
  // DP-3 hollow ENGAGEMENT (he ∈ [0,1]) — 0 filled · 1 stroke-only. SPATIALLY still only the UP body's FRONT
  // face (candle/ohlc-bar/hi-low ⇒ he 0 ⇒ the fs discard never runs ⇒ byte-identical). Static = the binary
  // style==hollow gate (select ⇒ exactly 0.0/1.0, byte-identical to the old isHollowUpFront); a morph TOUCHING
  // hollow LERPS fromHollow→toHollow so the fs opens/closes the interior smoothly (T2.4).
  let spatialGate = up && (a_part < 0.5) && (a_faceId < 0.5);
  var he : f32;
  if (u.morph.z > 0.0) {
    let fromH = select(0.0, 1.0, (u.morph.x > 0.5) && (u.morph.x < 1.5));
    let toH   = select(0.0, 1.0, (u.morph.y > 0.5) && (u.morph.y < 1.5));
    he = mix(fromH, toH, u.morph.z);
  } else {
    he = select(0.0, 1.0, (style > 0.5) && (style < 1.5));
  }
  he = select(0.0, he, spatialGate);
  out.uv = vec2<f32>(sx, sy);
  out.hollow = vec3<f32>(he, halfW * 2.0, bodyH);
  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  // DP-3 hollow: an UP hollow body paints only its ~1.2px border — discard the interior so the wick + background
  // show through (in.hollow.x = 0 for every non-hollow draw ⇒ this is never taken ⇒ byte-identical elsewhere).
  if (in.hollow.x > 0.0) {
    // border thickness B: at he=1 EXACTLY 1.2px (static hollow — select pins it, since mix(a,b,1.0) is not bit-exact
    // ⇒ byte-identical golden). Mid-morph B eases from bClosed = min(W,H)/2 — the threshold where the interior JUST
    // seals (the discard window from B to dim-B is empty at B >= dim/2 ⇒ FILLED, a candle) — down to 1.2 as he→1, so the
    // hole opens from the centre PROGRESSIVELY from he=0 (max(·,1.2) keeps a sub-2.4px body monotone, never backwards).
    let bClosed = max(min(in.hollow.y, in.hollow.z) * 0.5, 1.2);
    let B = select(mix(bClosed, 1.2, in.hollow.x), 1.2, in.hollow.x >= 1.0);
    let px = in.uv.x * in.hollow.y;      // px across the body width
    let py = in.uv.y * in.hollow.z;      // px down the body height
    if (px > B && px < in.hollow.y - B && py > B && py < in.hollow.z - B) { discard; }
  }
  let a = u.params.z;                    // alpha (1 opaque main draw; <1 fading surplus)
  let e = clamp(u.params.w, 0.0, 1.0);   // intro-reveal IGNITE glow (params.w = 0 in the 3D mode → no-op)
  // hot, luminous flash IN THE CANDLE'S OWN HUE (shark-glow feel) + a faint warm lift — decays to the flat colour.
  let c = clamp(in.color * (1.0 + e * 0.9) + e * vec3<f32>(0.16, 0.11, 0.04), vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(c * a, a);            // PREMULTIPLIED
}
`;
