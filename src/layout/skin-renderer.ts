// src/layout/skin-renderer.ts — the CPU half of the liquid skin (P-LM palier 3 GPU flank · L1
// · T1; spec §5.1/§5.2/§6 + SKIN-LAB-REPORT freeze). The WGSL half is
// src/chart-3d/webgpu/shaders/skin.wgsl.ts (T2 — this file NEVER imports it, tier law; the
// packers here and the structs there are pinned to each other by a field-order node test +
// the headed parity battery).
//
// What lives here (all pure, DOM-free — the worker-chain rule from the L2 rider):
//  · ringRestNormals — outward normals of the rest contour, soft-body parametrization EXACTLY
//    (s = 0 at the top-edge start, clockwise, uniform arc length, same radius clamp).
//  · packRingDeltas — the §5.2 CPU packing: δ[i] = (p[i] − rest[i])·n̂[i] (normal displacement,
//    css px) and κ[i] = the normal LAPLACIAN OF THE DEVIATION per arc unit (0 at rest — the
//    specular lights deformation only, coherent with soft-body's rest-relative tension).
//  · shadowParams — the §6 law: offset/σ grow with the lift height z (pure, themable).
//  · planFrame — CompFrame (plain wire data, css px) → CompPlan (device-px Float32Array
//    payloads + an ordered draw list). ALL css→device conversion happens HERE, once. The plan
//    is what the worker compositor executes verbatim (L3) — ordering policy lives here where
//    it is node-testable, not in the GPU executor.
//
// Plan ordering contract (§5.6/§12): panes are painted in ARRAY ORDER (back-to-front — the
// client sorts by z before posting); each pane emits [skin|glass2b] then [boxes]; each merge
// SHELL is emitted right after the LATER of its two panes (the union rim must cover both
// bodies but never a pane stacked above); merged panes draw with rimOff (the shell owns their
// rim — double-drawn rims would double-brighten, §22 premultiply discipline). The ring lookup
// (Catmull-Rom default / linear governed fallback) is GLOBAL per frame — a §16.1 governor
// rung, never a per-pane choice.
//
// Boxes skip rules (§5.4 "not-ready is NORMAL" + the legibility doctrine): a pane whose
// texture is not in the station draws without boxes (the live DOM covers it main-side); a
// pane whose CURRENT device dims differ from the capture's (resized since capture) also
// draws without boxes — stretched glyphs are never shown, the 30 Hz recapture heals within
// a frame or two.

import type { MeasuredBox } from './capture-geometry.ts';
import { cornerArcIndices } from './soft-body.ts';

// ── Wire types (the CompFrame the client posts — plain data, css px) ─────────────────────────

export const RING_N = 32;

export interface CompRect { readonly x: number; readonly y: number; readonly w: number; readonly h: number }

/** Straight-alpha RGBA, 0..1. */
export type Rgba = readonly [number, number, number, number];

export interface CompPaneColors {
  readonly rim?: Rgba;
  readonly mat?: Rgba;
  readonly matLine?: Rgba;
}

export interface CompPane {
  readonly paneId: string;
  /** Rest rect, css px (the soft-body rest — the SDF base box). */
  readonly rect: CompRect;
  /** Corner radius, css px (clamped to min(w,h)/2 like soft-body). */
  readonly radius: number;
  /** FULL rim band width, css px. */
  readonly band: number;
  /** Interleaved (δ, κ) — packRingDeltas output, 2·RING_N floats, css px. */
  readonly ring: Float32Array;
  /** 'band' = live DOM below (rim + glow only) · 'filled' = captured/preview (material+boxes). */
  readonly mode: 'band' | 'filled';
  /** Station texId of the capture — the source of the §5.2 rigid content boxes. 'filled' panes
   *  only (a band pane's live DOM is visible below: replaying its glyphs would double-paint).
   *  NOT a 2b source: grade-2b samples the compositor's blurred below-accumulation, never this. */
  readonly tex?: number;
  /** SNAPPED integer DEVICE-px translations (2 per box, clampBoxTranslationsPairwise output). */
  readonly boxDeltas?: Float32Array;
  /** Lift height 0..1 → §6 shadow (0/absent = no shadow, shader early-out). */
  readonly shadowZ?: number;
  /** Global premultiplied multiplier on EACH of the pane's draws (skin/glass2b AND its boxes —
   *  1 ALU in-shader; a merge SHELL blends its two panes' values by the smin weight, like
   *  every other per-pane look channel). PER-DRAW, not per-group: where boxes stack over the
   *  material, the over-composite of two half-faded layers reads slightly denser than an
   *  isolated group fade would — the standard cheap fade (a true group fade needs an offscreen
   *  pass, which the 1-ALU design deliberately rejects; the l1 opacity probe pins the exact
   *  composition law). 1/absent = opaque; planFrame validates [0, 1]; EXACTLY 0 skips the
   *  pane's draws outright (a premultiplied zero is an exact no-op under over — rasterizing a
   *  full-viewport sheet for it would be pure waste). The P4 tab depth-swap gel rides it (the
   *  outgoing sheet fades over the live incoming DOM). */
  readonly opacity?: number;
  /** Uniform MOTION-ONLY scale of the captured content about the pane origin, (0, 1]. The
   *  §12 depth-swap gel rides it: the sheet's rect shrinks while its capture (taken at the
   *  full cell size) draws scaled to match — the boxes' existing sampling-scale lane does the
   *  work (scalePad.x = e.scale / contentScale), zero new GPU code. The H3 dims gate compares
   *  the capture against rect / contentScale, so a matching capture is never skipped; the H3
   *  never-stretch rule stays intact for steady state (this is the documented « nearest
   *  resample, motion-only » carve-out — 1/absent = the byte-exact rigid path). */
  readonly contentScale?: number;
  /** grade-2b — WHAT the glass frosts (frame-graph splice at L3; absent = grade-1 skin):
   *  'below' = the compositor's own below-accumulation (the shipped acc → snap path);
   *  'chart' = the LIVE CHART through the §5.3 redirect (chartBackdrop() → snap — same-device
   *  texture bind, the Kawase chain and the glass draw identical). A 'chart' pane whose chart
   *  is not redirected (or not ready) falls back to the 'below' source (§5.4 not-ready is
   *  NORMAL). The governor's rung-1 mask strips this field at frame-build (maskGrade2b). */
  readonly backdrop?: 'below' | 'chart';
  /** Lensing strength, css px of max refraction offset (default 10). */
  readonly lens?: number;
  readonly colors?: CompPaneColors;
}

export interface CompMerge {
  /** Pane INDICES into CompFrame.panes. */
  readonly a: number;
  readonly b: number;
  /** smin radius, css px (k ≈ 16-24 per §12; animable for the dock splash). */
  readonly k: number;
}

export interface CompFrame {
  readonly cw: number;            // canvas css px
  readonly ch: number;
  readonly dpr: number;
  /** Ring lookup — GLOBAL per frame (§16.1 governor rung). */
  readonly lookup: 'catmull' | 'linear';
  readonly panes: readonly CompPane[];
  readonly merges: readonly CompMerge[];
}

// ── Plan types (device px — what the worker executor consumes) ────────────────────────────────

export type DrawCmd =
  | { readonly kind: 'skin'; readonly pane: number }
  | { readonly kind: 'glass2b'; readonly pane: number }
  | { readonly kind: 'boxes'; readonly boxes: number }     // index into CompPlan.boxes
  | { readonly kind: 'shell'; readonly shell: number };

export interface PlanBoxes {
  readonly pane: number;
  readonly texId: number;
  readonly instF32: Float32Array<ArrayBuffer>;             // BOX_F32 per box (ArrayBuffer-backed — GPU writeBuffer contract)
  readonly count: number;
}

export interface CompPlan {
  readonly canvasDev: { readonly w: number; readonly h: number };
  readonly lookup: 'catmull' | 'linear';
  /** FrameU.invGrid = 1 / (GRID_CSS_PX · dpr): the graticule's period in DEVICE px, inverted
   *  CPU-side. Shader lengths are all device px, so a literal period would silently halve the
   *  material's cell size at dpr 2 — the look must not depend on the display. */
  readonly invGrid: number;
  readonly panesF32: Float32Array<ArrayBuffer>;            // PANE_F32 per pane
  readonly ringsF32: Float32Array<ArrayBuffer>;            // 2·RING_N per pane (δ device px, κ verbatim)
  /** Densified deformed-contour positions (device px), PANE_RING_F32 per pane: the 4 CORNER-2D
   *  windows (4 × CORNER_SAMPLES — the polyline each flagged corner's exact field measures
   *  against) then the FOLD polyline (FOLD_SAMPLES_MAX points, the whole closed contour, D4).
   *  Zero for unflagged windows: the shader only reads a window whose cornerMask lane (or
   *  foldPack) is > 0. */
  readonly ringPosF32: Float32Array<ArrayBuffer>;
  readonly shellsF32: Float32Array<ArrayBuffer>;           // SHELL_F32 per merge
  readonly boxes: readonly PlanBoxes[];
  readonly draws: readonly DrawCmd[];
  /** Diagnostics: panes whose boxes were skipped (no texture / dims drift). */
  readonly boxesSkipped: readonly string[];
}

/** What planFrame needs to know about a capture — the station entry's geometry subset. */
export interface PlanTexEntry {
  readonly texW: number;
  readonly texH: number;
  readonly scale: number;
  readonly wDev: number;
  readonly hDev: number;
  readonly boxes: readonly MeasuredBox[];
}

// ── Packed layouts (PINNED against skin.wgsl.ts structs — field-order node test) ──────────────

export const PANE_F32 = 48;   // 48 floats: maxDelta 36, cornerMask 37, cornerMargin 38, foldPack 39, neck vec4 at 40, extra vec4 at 44 (x = opacity, yzw reserved palier 5)
export const SHELL_F32 = 4;
export const BOX_F32 = 8;
/** f32 offsets inside one PaneGeom block (must mirror the WGSL struct ORDER). */
export const PANE_OFF = Object.freeze({
  center: 0, halfSize: 2, radius: 4, band: 5, perim: 6, ringBase: 7,
  flags: 8, shadow: 12, rimColor: 16, matColor: 20, matLine: 24,
  walkA: 28, walkB: 32, maxDelta: 36, cornerMask: 37, cornerMargin: 38, foldPack: 39, neck: 40, extra: 44,
});

/** The graticule's period in CSS px — multiplied by dpr at plan time so the material's cell
 *  size is the SAME on every display (see CompPlan.invGrid). */
export const GRID_CSS_PX = 40;

const AA_MARGIN_PX = 2;

/**
 * THE NECK RECT — the ONLY region where merging two panes changes either pane's rim.
 *
 * Derivation (this is what makes the partition exact, not a heuristic). Take a point p the
 * merge affects. Two cases, and both put p within R of BOTH rest contours:
 *  · p is on the merged rim AND the smin actually blends there (|dA − dB| < k). Then
 *    min(dA,dB) is within k/4 of the merged d, so |min| ≤ band/2 + aa + k/4; with |dA − dB| < k
 *    that bounds BOTH |dA| and |dB| by band/2 + aa + 1.25k.
 *  · both panes' own rims light at p (|dA| ≤ band/2 ∧ |dB| ≤ band/2) — the only way a merge
 *    could double-paint. Same bound, strictly weaker.
 * A deformed contour sits within maxDelta of its REST contour, so
 *    R_X = band/2 + AA + 1.25·k + maxDelta_X   (band = the WIDER of the two — the shell rims at it)
 * and the affected set ⊆ (contourA ⊕ R_A) ∩ (contourB ⊕ R_B) ⊆ bbox(rectA ⊕ R_A) ∩ bbox(rectB ⊕ R_B).
 *
 * Consequences, both load-bearing:
 *  · panes keep their rims outside this rect (no shell overdraw of two full pane rings), and
 *  · the shell's QUAD is this rect — the union box rasterizes ~6× more fragments for nothing,
 *    which is the whole of §16's « fusion smin ≤ 0.05 ms » line.
 * An EMPTY rect (x1 ≤ x0) means the panes are too far apart to interact — the merge is inert,
 * exactly as the geometry says.
 */
export function neckRect(
  aDev: CompRect, maxDeltaA: number,
  bDev: CompRect, maxDeltaB: number,
  bandDev: number, kDev: number,
): { x0: number; y0: number; x1: number; y1: number } {
  const base = bandDev / 2 + AA_MARGIN_PX + 1.25 * kDev;
  const ra = base + maxDeltaA;
  const rb = base + maxDeltaB;
  const x0 = Math.max(aDev.x - ra, bDev.x - rb);
  const y0 = Math.max(aDev.y - ra, bDev.y - rb);
  const x1 = Math.min(aDev.x + aDev.w + ra, bDev.x + bDev.w + rb);
  const y1 = Math.min(aDev.y + aDev.h + ra, bDev.y + bDev.h + rb);
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : { x0: 0, y0: 0, x1: 0, y1: 0 };
}

/** Catmull-Rom is an INTERPOLANT, not a bound: it overshoots its samples by up to this factor
 *  (sup over f of Σ|w_i(f)| = 1.25, attained at f = 0.5 on the ±1 alternating pattern). The
 *  quad margin must carry it, else a strongly-deformed rim clips against its own quad. The
 *  linear fallback is a convex combination ⇒ factor 1. */
export const CR_OVERSHOOT = 1.25;

export const DEFAULT_SKIN_COLORS: { readonly rim: Rgba; readonly mat: Rgba; readonly matLine: Rgba } = Object.freeze({
  rim: [0.133, 0.827, 0.639, 0.9] as Rgba,      // #22d3a3 (site green)
  mat: [0.10, 0.13, 0.17, 0.85] as Rgba,        // lab glass base
  matLine: [0.05, 0.09, 0.08, 1] as Rgba,
});
export const DEFAULT_LENS_PX = 10;

// ── Rest normals (soft-body parametrization: s=0 top-edge start, clockwise) ───────────────────

const clampRadius = (w: number, h: number, r: number): number => Math.max(0, Math.min(r, w / 2, h / 2));

/** Rounded-rect perimeter under the SAME radius clamp as the rest samplers — the ONE formula
 *  packRingDeltas' ds derives from (the L4 conductor passes it; a diverging local copy would
 *  skew κ silently). */
export function ringPerimeter(rect: CompRect, cornerRadius: number): number {
  const r = clampRadius(rect.w, rect.h, cornerRadius);
  return 2 * (rect.w - 2 * r) + 2 * (rect.h - 2 * r) + 2 * Math.PI * r;
}

/** Outward unit normals at the N uniform-arc-length rest samples of the rounded rect —
 *  soft-body's ring order EXACTLY (top edge → NE arc → right → SE → bottom → SW → left → NW). */
export function ringRestNormals(rect: CompRect, cornerRadius: number, n: number, outX: Float64Array, outY: Float64Array): void {
  const r = clampRadius(rect.w, rect.h, cornerRadius);
  const edgeW = rect.w - 2 * r;
  const edgeH = rect.h - 2 * r;
  const arc = (Math.PI / 2) * r;
  const perimeter = 2 * edgeW + 2 * edgeH + 2 * Math.PI * r;
  for (let i = 0; i < n; i++) {
    let d = (perimeter * i) / n;
    if (d < edgeW) { outX[i] = 0; outY[i] = -1; continue; }
    d -= edgeW;
    if (d < arc) { const a = r > 0 ? d / r : 0; outX[i] = Math.sin(a); outY[i] = -Math.cos(a); continue; }   // NE
    d -= arc;
    if (d < edgeH) { outX[i] = 1; outY[i] = 0; continue; }
    d -= edgeH;
    if (d < arc) { const a = r > 0 ? d / r : 0; outX[i] = Math.cos(a); outY[i] = Math.sin(a); continue; }    // SE
    d -= arc;
    if (d < edgeW) { outX[i] = 0; outY[i] = 1; continue; }
    d -= edgeW;
    if (d < arc) { const a = r > 0 ? d / r : 0; outX[i] = -Math.sin(a); outY[i] = Math.cos(a); continue; }   // SW
    d -= arc;
    if (d < edgeH) { outX[i] = -1; outY[i] = 0; continue; }
    d -= edgeH;
    { const a = r > 0 ? Math.min(d, arc) / r : 0; outX[i] = -Math.cos(a); outY[i] = -Math.sin(a); }          // NW
  }
}

/** Pack the §5.2 ring: out[2i] = δ[i] = (p−rest)·n̂ (css px) · out[2i+1] = κ[i] = the normal
 *  Laplacian of the DEVIATION per arc unit (0 at rest by construction). All arrays length n
 *  (out length 2n); ds = perimeter/n is derived from the rest geometry. */
export function packRingDeltas(
  px: Float64Array, py: Float64Array,
  restX: Float64Array, restY: Float64Array,
  nx: Float64Array, ny: Float64Array,
  perimeter: number, out: Float32Array,
): void {
  const n = px.length;
  const ds = perimeter / n;
  for (let i = 0; i < n; i++) {
    const dx = px[i] - restX[i];
    const dy = py[i] - restY[i];
    out[2 * i] = dx * nx[i] + dy * ny[i];
  }
  for (let i = 0; i < n; i++) {
    const prev = out[2 * ((i + n - 1) % n)];
    const next = out[2 * ((i + 1) % n)];
    out[2 * i + 1] = ds > 0 ? (2 * out[2 * i] - prev - next) / ds : 0;
  }
}

// ── §6 shadow law (pure; offset/σ grow with the lift height) ──────────────────────────────────

export interface ShadowParams { readonly offX: number; readonly offY: number; readonly sigma: number; readonly alpha: number }

/** The lift height below which the shadow's alpha ramps in from 0. Without it, alpha jumps
 *  0 → 0.14 the instant z leaves 0 (36 LSB — a visible pop on the first frame of a spring-lifted
 *  pane); the offset/σ steps ride UNDER this ramp and stay invisible. */
export const SHADOW_FADE_IN_Z = 0.12;

export function shadowParams(z: number): ShadowParams {
  const t = Math.max(0, Math.min(1, z));
  if (t === 0) return { offX: 0, offY: 0, sigma: 0, alpha: 0 };
  const fade = Math.min(1, t / SHADOW_FADE_IN_Z);
  return { offX: 0, offY: 2 + 6 * t, sigma: 3 + 9 * t, alpha: 0.35 * Math.min(1, 0.4 + 0.6 * t) * fade };
}

// ── CORNER-2D — adaptive exact field in corner sectors (docs/DESIGN-corner-2d-impl.md) ────────
//
// The 1D band field `sdRoundBox(p) − δ(t(p))` stops being a distance inside a corner sector once
// |δ| approaches the local curvature radius: the iso-line visibly TEARS at the drag's antipodal
// corner (measured lag ~22 px vs band 16 at radius 10 — the frozen evidence PNG). The fix is
// ADAPTIVE: planFrame walks each corner's ring window; past a δ threshold it flags the corner
// (a quantized contribution ramp — R5: continuous flip, no cross-frame state) and derives the
// corner's deformed contour as a DENSIFIED polyline through the SAME governed interpolant the
// shader lookup uses (R1: a raw 32-gon puts 0-1 vertices on a r=10 arc — measured 0.51/arc —
// and would bevel the corner it was meant to fix). The T2 shader's exact path measures
// point-to-polyline distance over that window; every other fragment keeps the ~20-ALU 1D field.
// Rest and slow drags: mask = 0 ⇒ zero added cost (a uniform-flow branch on a uniform flag).

/** Corner flag threshold, × radius: a corner whose window max|δ| exceeds it goes exact-2D.
 *  Initial 0.5 — CALIBRATED at the T3 lab tear probe to the ½-px equivalence point (a threshold
 *  AT equivalence makes the mask flip sub-pixel by construction). */
export const CORNER_2D_THRESHOLD = 0.5;
/** R5: the 2D contribution ramps 0→1 over (threshold, (1+this)·threshold) — the flip is
 *  continuous WITHOUT any cross-frame state (a Schmitt would need a carried byte). */
export const CORNER_2D_RAMP = 0.2;
/** Window tail past the arc, in ring vertices, each side (D2/D3 — the T2 seam blend must sit
 *  inside the window overlap: SEAM_BLEND_PX < SPAN·(perim/RING_N)). */
export const CORNER_2D_SPAN = 4;
/** Tail samples per side (seal passes 5-7). A real ring KINKS at its vertices (curvature
 *  ~2δ/ds²) and the R8/R12 extended domain commits at w = 1 on the tails; the closed form is
 *  sag_tail = δ·(SPAN/T)²/4 — INDEPENDENT of pane size, linear in δ. T = 20 ⇒ sag = δ/100:
 *  the GUARANTEED ≤ 2.5 px envelope is δ ≲ 140 dev px on any pane size — measured on the fullscreen-similitude judge; smaller panes hold far beyond (0.81 px at δ = 59) — (design R15). Raising
 *  T was measured and REFUSED by the GPU cost wall (clean marginal matrix: CS 48 → 56 = +11 %
 *  but 56 → 64 = +40 %, mergeCorner first over the bar); beyond the envelope the field
 *  degrades gracefully (3.2 px at δ = 237 vs 10+ for pure 1D) until the owner-decided fold
 *  follow-up (full-polyline field) takes over. */
export const CORNER_TAIL_SAMPLES = 20;
/** Arc samples (seal pass-7). Arc chord sagitta ∝ r_eff = radius + displacement and nothing
 *  caps the flaggable pane — a fullscreen 1920-class r64 chart at δ/r 3.7 measured 2.76 px
 *  with 8 arc samples (error linear in pane size; ordinary retina panes reach it too). At 16
 *  (half-angle π/60): sagitta ≈ r_eff/730 — ≤ 0.8 px at the in-scope maximum r_eff. */
export const CORNER_ARC_SAMPLES = 16;
/** Densified samples per flagged corner window (tail + arc + tail). */
export const CORNER_SAMPLES = 2 * CORNER_TAIL_SAMPLES + CORNER_ARC_SAMPLES;
/** Below this device radius a corner is NEVER flagged: a near-sharp corner maps its whole
 *  angular wedge onto ~one ring parameter, so the 1D field stays continuous there (the tear
 *  needs δ to VARY along the arc) — and the relative threshold would divide toward 0 (a NaN
 *  ramp on a calm ring, which the finiteness gate would then refuse). */
export const CORNER_2D_MIN_RADIUS_PX = 2;
/** The T2 seam-blend width, device px — the ONE value; the WGSL constant is pinned to it by a
 *  node test. Also consumed CPU-side by the cornerMargin capacity clamp below. */
export const CORNER_SEAM_BLEND_PX = 6;
/** ringPosF32 floats per pane's CORNER windows: 4 corners × CORNER_SAMPLES × (x, y). */
export const CORNER_WINDOW_F32 = 4 * CORNER_SAMPLES * 2;

// ── FOLD-FIELD (design DESIGN-fold-field.md, owner « le rendu suit le pli ») ──────────────────
// When the drag lag folds the contour past the pane's own half-extent (foldNorm =
// maxAbsDelta / min(ihX, ihY) — both already computed), the 1D field's interior-Voronoï
// branch flips at the mid-edge (~2·min(ih) px of field error, pre-existing L1, R11 scope-out).
// The fix generalises corner-2D: ONE closed adaptive polyline of the WHOLE deformed contour,
// stored BESIDE the 4 corner windows (the engagement ramp mixes composite ↔ fold, so both
// datasets must coexist), measured by the shader with min point-segment distance + NON-ZERO
// WINDING sign (a folded contour self-intersects; even-odd would hole the overlap).

/** Fold engagement ramp (D1): foldLane = round(63·clamp((foldNorm − START) / (END − START))).
 *  Stateless and continuous in the ring state (the R5/pass-4 doctrine — no temporal pop);
 *  START sits below the mid-edge jump (~1.0) so the exact field is fully in before the defect
 *  regime. A false positive (a huge δ on a large pane) costs transient perf, never quality. */
export const FOLD_RAMP_START = 0.75;
export const FOLD_RAMP_END = 0.9;
/** Fold polyline budget, POINTS (D3 v5): fixed total, placed at the uniform quantiles of the
 *  measured cumulative weight. A 320-point large-pane tier was BUILT AND RETIRED in pass 6:
 *  re-weighting the turn mass (β 64 → 96) recovered the trajectory-diverse large-minIh corner
 *  at 224 points alone (6.66 → ≤ 5 px) — the tier bought nothing measurable after it. */
export const FOLD_SAMPLES_MAX = 224;
/** Curvature weight of the v5 measure, CSS px per radian of integrated turn (seal pass-1
 *  HIGH, dpr-normalised pass-6 MED: the arc-length term is in DEVICE px, so β and the arc
 *  mass must scale by dpr or the point PLACEMENT changes with the display — measured 3.56 →
 *  7.73 dev px at dpr 2 on the same pane). W(s) integrates deformed arc length + dpr·this·
 *  turn; node/segment-grain heuristics were REFUTED by measurement. Swept {32, 48, 64, 96}. */
export const FOLD_TURN_WEIGHT_PX = 96;
/** Pre-pass sub-samples per ring segment for the v5 measured weights (256 CR evals — CPU
 *  noise next to the 224-point emission + 4×56 corner windows planFrame already pays). */
export const FOLD_PREPASS = 8;
/** Fixed sampling MASS per rest arc (v5, CSS px of measure — dpr-scaled like β, pass-6 MED):
 *  guards the CALM-arc case — a fold engaged elsewhere must still sample every corner (at
 *  lane 63 the fold field is alone). 80 css ≈ 4 points at a 20 px average step. */
export const FOLD_ARC_MASS_PX = 80;
/** Panes with min(ih) below this never fold-engage: they are all arc (near-stadium), the
 *  mid-edge branch flip has no straight run to live on, and foldNorm would blow up on a
 *  calm ring (same guard class as CORNER_2D_MIN_RADIUS_PX). */
export const FOLD_MIN_IH_PX = 2;
/** ringPosF32 floats per pane: the 4 corner windows THEN the fold polyline (D4). */
export const PANE_RING_F32 = CORNER_WINDOW_F32 + FOLD_SAMPLES_MAX * 2;

/** Mask-lane and window order — the walk's clockwise arc order, matching the shader's
 *  sign-of-q corner classification: NE=0, SE=1, SW=2, NW=3. */
const CORNERS = ['ne', 'se', 'sw', 'nw'] as const;

/** Rest position AND outward normal at arbitrary arc length s — the sealed soft-body walk
 *  (perimeterPoint's positions + ringRestNormals' normals, one pass). Local for the same reason
 *  ringRestNormals is: soft-body's samplers are index-based, the densified grid needs arbitrary
 *  s. Fidelity is covered INDIRECTLY (pass-12: restAt is module-private, no direct round-trip
 *  exists): the ground-truth judges build their fine polyline from ringRestPositions +
 *  ringRestNormals and grade the field consuming ringPosF32 (produced through restAt) to ≤ 2 px
 *  — a centre/normal error here diverges those judges. */
function restAt(rect: CompRect, r: number, s: number, out: { x: number; y: number; nx: number; ny: number }): void {
  const edgeW = rect.w - 2 * r;
  const edgeH = rect.h - 2 * r;
  const arc = (Math.PI / 2) * r;
  let d = s;
  if (d < edgeW) { out.x = rect.x + r + d; out.y = rect.y; out.nx = 0; out.ny = -1; return; }
  d -= edgeW;
  if (d < arc) {                                                                                 // NE
    const a = r > 0 ? d / r : 0;
    out.nx = Math.sin(a); out.ny = -Math.cos(a);
    out.x = rect.x + rect.w - r + out.nx * r; out.y = rect.y + r + out.ny * r;
    return;
  }
  d -= arc;
  if (d < edgeH) { out.x = rect.x + rect.w; out.y = rect.y + r + d; out.nx = 1; out.ny = 0; return; }
  d -= edgeH;
  if (d < arc) {                                                                                 // SE
    const a = r > 0 ? d / r : 0;
    out.nx = Math.cos(a); out.ny = Math.sin(a);
    out.x = rect.x + rect.w - r + out.nx * r; out.y = rect.y + rect.h - r + out.ny * r;
    return;
  }
  d -= arc;
  if (d < edgeW) { out.x = rect.x + rect.w - r - d; out.y = rect.y + rect.h; out.nx = 0; out.ny = 1; return; }
  d -= edgeW;
  if (d < arc) {                                                                                 // SW
    const a = r > 0 ? d / r : 0;
    out.nx = -Math.sin(a); out.ny = Math.cos(a);
    out.x = rect.x + r + out.nx * r; out.y = rect.y + rect.h - r + out.ny * r;
    return;
  }
  d -= arc;
  if (d < edgeH) { out.x = rect.x; out.y = rect.y + rect.h - r - d; out.nx = -1; out.ny = 0; return; }
  d -= edgeH;
  {                                                                                              // NW
    // r = 0 only reaches here fully degenerate — collapse onto the corner like soft-body does
    const a = r > 0 ? Math.min(d, arc) / r : 0;
    out.nx = -Math.cos(a); out.ny = -Math.sin(a);
    out.x = rect.x + r + out.nx * r; out.y = rect.y + r + out.ny * r;
  }
}

/** δ at arbitrary arc length s — the EXACT CPU mirror of the shader's ringDelta over the packed
 *  device-px (δ, κ) stream (same fract/floor indexing, same CR kernel), honouring the frame's
 *  governed lookup: the densified contour and the 1D field share ONE interpolant (D4/R1 — no
 *  method seam by construction, and the governor's rung-7 linear fallback composes). */
function ringDeltaAtS(rings: Float32Array, base: number, perim: number, s: number, catmull: boolean): number {
  const u = s / perim;
  const tN = (u - Math.floor(u)) * RING_N;
  const i1 = Math.min(Math.floor(tN), RING_N - 1);
  const f = tN - i1;
  const d1 = rings[base + 2 * i1];
  const d2 = rings[base + 2 * ((i1 + 1) % RING_N)];
  if (!catmull) return d1 + (d2 - d1) * f;
  const d0 = rings[base + 2 * ((i1 + RING_N - 1) % RING_N)];
  const d3 = rings[base + 2 * ((i1 + 2) % RING_N)];
  const f2 = f * f;
  const f3 = f2 * f;
  return 0.5 * (2 * d1 + (d2 - d0) * f + (2 * d0 - 5 * d1 + 4 * d2 - d3) * f2 + (3 * (d1 - d2) + d3 - d0) * f3);
}

/** Fill one corner's densified window (CORNER_SAMPLES deformed device-px positions):
 *  CORNER_TAIL_SAMPLES on each straight side + CORNER_ARC_SAMPLES across the arc, each at rest(s) + δ(s)·n̂(s).
 *  The grid is arc-weighted (R1) AND tail-dense (seal pass-5: the extended domain commits to
 *  the tails at w = 1, and a real ring kinks at its vertices along the edges — coarse tail
 *  chords cut inside the true contour); the straight tails give the T2 seam blend real
 *  overlap with the first-order-exact side region (D3). */
function densifyCorner(
  rect: CompRect, r: number, perim: number, s0: number, arcLen: number, tail: number,
  rings: Float32Array, ringBase: number, catmull: boolean,
  out: Float32Array, outBase: number, pt: { x: number; y: number; nx: number; ny: number },
): void {
  const T = CORNER_TAIL_SAMPLES;
  const A = CORNER_ARC_SAMPLES;
  for (let j = 0; j < CORNER_SAMPLES; j++) {
    let s: number;
    if (j < T) s = s0 - (tail * (T - j)) / T;
    else if (j < T + A) s = s0 + (arcLen * (j - T)) / (A - 1);
    else s = s0 + arcLen + (tail * (j - (T + A - 1))) / T;
    const sw = ((s % perim) + perim) % perim;                       // tails may wrap past s = 0
    restAt(rect, r, sw, pt);
    const dd = ringDeltaAtS(rings, ringBase, perim, sw, catmull);
    out[outBase + 2 * j] = pt.x + dd * pt.nx;
    out[outBase + 2 * j + 1] = pt.y + dd * pt.ny;
  }
}

/** Fill the pane's FOLD window: the whole deformed contour as ONE closed polyline of exactly
 *  FOLD_SAMPLES_MAX points (D3 v5). The budget is fixed; the PLACEMENT is inverse-CDF over
 *  the measured cumulative weight (deformed arc length + β·turn + per-arc floor mass, all
 *  from the pre-pass) — the samples sit at the uniform quantiles of W(s), through the SAME
 *  governed interpolant as everything else (no method seam). The loop closes 223 → 0 in the
 *  shader — no duplicate seam vertex. Returns the point count (the foldPack contract). */
function densifyFold(
  rect: CompRect, r: number, perim: number,
  rings: Float32Array, ringBase: number, catmull: boolean, dpr: number, minIh: number,
  out: Float32Array, outBase: number, pt: { x: number; y: number; nx: number; ny: number },
): number {
  const count = FOLD_SAMPLES_MAX;
  const ds = perim / RING_N;
  // v3 (seal pass-1 HIGH, second iteration): the weights are MEASURED on the deformed curve
  // by a fine pre-pass — FOLD_PREPASS sub-samples per segment through the same governed
  // interpolant. Per segment: the true deformed ARC LENGTH (a chord under-states a serpentine
  // segment massively — measured 26 px sagitta on a wide strip where the deformed quarter-arc
  // of ONE ring segment ran ~700 px) and the INTEGRATED turn (the crease and the R13 kink).
  // The corner-arc floor stays: a rest arc with small local δ has little measured length yet
  // still needs its samples (the corner-2D R1 lesson).
  const S = FOLD_PREPASS;
  const preX = new Float64Array(RING_N * S);
  const preY = new Float64Array(RING_N * S);
  for (let j = 0; j < RING_N; j++) {
    for (let t = 0; t < S; t++) {
      const s = (j + t / S) * ds;
      restAt(rect, r, s, pt);
      const dd = ringDeltaAtS(rings, ringBase, perim, s, catmull);
      preX[j * S + t] = pt.x + dd * pt.nx;
      preY[j * S + t] = pt.y + dd * pt.ny;
    }
  }
  // v5 (seal pass-1 HIGH, final form): INVERSE-CDF sampling over the measured cumulative
  // weight. Cell-quantized allotments (v4) diluted the turn mass and starved sub-cell
  // features whatever β; the canonical form places the FOLD_SAMPLES_MAX points at the uniform quantiles
  // of W(s) = ∫ (|dP/ds| + β·turn + arc-floor mass) ds measured by the pre-pass — continuous,
  // deterministic, no cells, no remainders. The deformed arc length feeds bulges, the turn
  // mass feeds creases (β effective again — undiluted), and a fixed per-arc mass keeps CALM
  // corner arcs sampled during a fold engaged elsewhere (at lane 63 the fold is ALONE — an
  // unsampled cold arc would facet at rest radius).
  const CELLS = RING_N * S;
  const dsCell = perim / CELLS;
  const edgeW = rect.w - 2 * r;
  const edgeH = rect.h - 2 * r;
  const arcLen0 = (Math.PI / 2) * r;
  const arcStarts = [edgeW, edgeW + arcLen0 + edgeH, edgeW * 2 + arcLen0 * 2 + edgeH, edgeW * 2 + arcLen0 * 3 + edgeH * 2];
  const arcOverlap = (s0: number, s1: number): number => {
    let o = 0;
    for (const a0 of arcStarts) {
      const lo = Math.max(s0, a0), hi = Math.min(s1, a0 + arcLen0);
      if (hi > lo) o += hi - lo;
    }
    return o;
  };
  const cum = new Float64Array(CELLS + 1);
  {
    // seal pass-4 HIGH: the turn integral must be CYCLIC on a closed contour — seeding the
    // accumulator empty skipped the turn at the s=0 seam (cell 255 → cell 0), so a fold
    // crease landing exactly there was under-weighted (measured 5.26 px faceting INSIDE the
    // D9 envelope on a PORTRAIT pane grabbed at the bottom and flung upward — the wide-only
    // matrix never put the crease at s=0). Seed with the closing chord instead.
    let pax = preX[0] - preX[CELLS - 1], pay = preY[0] - preY[CELLS - 1];
    for (let c = 0; c < CELLS; c++) {
      const k1 = (c + 1) % CELLS;
      const ex = preX[k1] - preX[c], ey = preY[k1] - preY[c];
      const lb = Math.hypot(ex, ey);
      let turnC = 0;
      {
        const la = Math.hypot(pax, pay);
        if (la > 1e-9 && lb > 1e-9) turnC = Math.abs(Math.atan2(pax * ey - pay * ex, pax * ex + pay * ey));
      }
      pax = ex; pay = ey;
      const s0 = c * dsCell;
      const floorMass = arcLen0 > 1e-9 ? (FOLD_ARC_MASS_PX * dpr * arcOverlap(s0, s0 + dsCell)) / arcLen0 : 0;
      cum[c + 1] = cum[c] + lb + FOLD_TURN_WEIGHT_PX * dpr * turnC + floorMass;
    }
  }
  const total = cum[CELLS];
  let k = 0;
  let c = 0;
  for (; k < count; k++) {
    const target = ((k + 0.5) / count) * total;
    while (c < CELLS - 1 && cum[c + 1] < target) c++;
    const span = cum[c + 1] - cum[c];
    const frac = span > 1e-12 ? (target - cum[c]) / span : 0.5;
    const s = (c + frac) * dsCell;
    restAt(rect, r, s, pt);
    const dd = ringDeltaAtS(rings, ringBase, perim, s, catmull);
    out[outBase + 2 * k] = pt.x + dd * pt.nx;
    out[outBase + 2 * k + 1] = pt.y + dd * pt.ny;
  }
  return k;
}

// ── planFrame — CompFrame → CompPlan ──────────────────────────────────────────────────────────

export class CompFrameError extends Error {
  constructor(msg: string) { super(`skin-renderer: ${msg}`); this.name = 'CompFrameError'; }
}

const writeColor = (dst: Float32Array, o: number, c: readonly [number, number, number, number]): void => {
  dst[o] = c[0]; dst[o + 1] = c[1]; dst[o + 2] = c[2]; dst[o + 3] = c[3];
};

/** Colours are straight-alpha in [0,1] by contract. The material path clamps in-shader (a
 *  light theme over a bright backdrop can legitimately overflow AFTER tinting), but the RIM
 *  colour flows through shadeRim UNCLAMPED — mix(rimColor, white, ·) stays ≤ 1 ONLY for an
 *  in-range rimColor, so an out-of-range one would emit rgb > a (premultiply violation). Refuse
 *  loud here (parity with every other planFrame guard) so the rim's premultiply invariant holds
 *  for every accepted input. */
const validColor = (c: readonly [number, number, number, number] | undefined): boolean =>
  c === undefined || (c[0] >= 0 && c[0] <= 1 && c[1] >= 0 && c[1] <= 1 && c[2] >= 0 && c[2] <= 1 && c[3] >= 0 && c[3] <= 1);

export function planFrame(
  frame: CompFrame,
  resolveTex: (texId: number) => PlanTexEntry | null,
): CompPlan {
  const { dpr, panes, merges } = frame;
  const nP = panes.length;
  if (!(dpr > 0) || !Number.isFinite(dpr)) throw new CompFrameError(`dpr ${dpr}`);
  // cw/ch feed canvasDev through Math.max(1, round(·)), which lets NaN THROUGH (max(1,NaN)=NaN)
  // and turns Inf into an Inf viewport — same non-finite class as the per-pane gate below.
  if (!Number.isFinite(frame.cw + frame.ch)) throw new CompFrameError(`frame canvas ${frame.cw}×${frame.ch} non-finite`);

  // ── validation (throws are PRODUCER bugs — the L4 client builds frames from sealed parts) ──
  const merged = new Set<number>();
  for (const m of merges) {
    if (!Number.isInteger(m.a) || !Number.isInteger(m.b) || m.a < 0 || m.b < 0 || m.a >= nP || m.b >= nP || m.a === m.b) {
      throw new CompFrameError(`merge indices (${m.a}, ${m.b}) out of range`);
    }
    // pairwise-DISJOINT merges only (review L1-P1): a pane in two shells would get its rim
    // painted twice on the non-gap edges (premultiplied over ×2 = the §22 double-brightening).
    // §12 resolves merges by one-shot proximity argmin — chains are a producer bug, refuse loud.
    if (merged.has(m.a) || merged.has(m.b)) {
      throw new CompFrameError(`pane ${merged.has(m.a) ? m.a : m.b} appears in two merges — merges must be pairwise-disjoint (§12 argmin)`);
    }
    // The shell is RIM-ONLY: the merged neck is painted because the polynomial smin sags at
    // most k/4 below min(dA, dB), so every neck point lies within band/2 of the merged contour
    // iff k ≤ 2·max(band). Beyond that the neck's interior would be an unpainted hole — refuse
    // loud rather than ship a silent visual break (§12's k ≈ 16-24 with band 16 holds easily).
    const kMax = 2 * Math.max(panes[m.a].band, panes[m.b].band);
    if (!(m.k >= 0) || m.k > kMax) {
      throw new CompFrameError(`merge k ${m.k} outside [0, 2·max(band) = ${kMax}] — the rim-only shell cannot fill a deeper neck`);
    }
    merged.add(m.a); merged.add(m.b);
  }
  for (const i of merged) {
    if (panes[i].backdrop) throw new CompFrameError(`pane ${panes[i].paneId} is merged AND backdrop (2b) — product cap: mutually exclusive`);
  }
  for (const p of panes) {
    if (p.ring.length !== 2 * RING_N) throw new CompFrameError(`pane ${p.paneId} ring length ${p.ring.length} ≠ ${2 * RING_N}`);
    // A BAND pane's live DOM is visible below the skin — replaying its captured glyphs on top
    // would double-paint them (and they would shear away from the DOM under deformation).
    // Captured content belongs to 'filled' panes only (§5.2/§5.4).
    if (p.mode !== 'filled' && p.tex !== undefined) {
      throw new CompFrameError(`pane ${p.paneId} is band-mode with a capture (tex ${p.tex}) — captured boxes are 'filled'-only`);
    }
    // A 0-area pane has perimeter 0 → the shader's fract(s/perim) is NaN → NaN field → undefined
    // fragments (the premultiply-violation class the S1 lock guards). The soft-body walk handles
    // 0×0 explicitly, so it is not impossible upstream — refuse it here for parity.
    if (!(p.rect.w > 0) || !(p.rect.h > 0)) {
      throw new CompFrameError(`pane ${p.paneId} has a non-positive rect (${p.rect.w}×${p.rect.h})`);
    }
    // band ≤ 0 breaks the same way: the shader's glow/lens/refraction windows are
    // smoothstep(0, band·k, ·) → 0/0 NaN at the contour, and a negative margin shrinks the quad
    // inside its own rim. Same degenerate class as a 0-area rect — refuse for parity.
    if (!(p.band > 0)) {
      throw new CompFrameError(`pane ${p.paneId} has a non-positive band (${p.band})`);
    }
    // colours must be in [0,1] — the rim premultiply invariant depends on it (see validColor).
    if (p.colors && (!validColor(p.colors.rim) || !validColor(p.colors.mat) || !validColor(p.colors.matLine))) {
      throw new CompFrameError(`pane ${p.paneId} has an out-of-[0,1] colour component`);
    }
    // opacity is a premultiplied multiplier: > 1 re-brightens past the source (rgb > a on the
    // way out — the additive-leak class), < 0 negates. Same [0,1] contract as every colour
    // channel; NaN fails both comparisons and refuses here rather than at the finiteness gate.
    if (p.opacity !== undefined && !(p.opacity >= 0 && p.opacity <= 1)) {
      throw new CompFrameError(`pane ${p.paneId} opacity ${p.opacity} outside [0, 1]`);
    }
    // contentScale ≤ 0 degenerates the sampling scale (e.scale / 0 = Inf texel steps); > 1
    // upscales past the capture (pixelation the H3 rule exists to forbid). Motion shrink only.
    if (p.contentScale !== undefined && !(p.contentScale > 0 && p.contentScale <= 1)) {
      throw new CompFrameError(`pane ${p.paneId} contentScale ${p.contentScale} outside (0, 1]`);
    }
  }

  const canvasDev = { w: Math.max(1, Math.round(frame.cw * dpr)), h: Math.max(1, Math.round(frame.ch * dpr)) };
  const catmull = frame.lookup === 'catmull';
  const crOver = catmull ? CR_OVERSHOOT : 1;
  /** Per-pane device geometry the neck rects need (filled in the pack loop below). `maxDeltaCR`
   *  is the WORST-CASE ring overshoot (CR always): the neck must contain the SHELL's rim, whose
   *  overshoot follows the SHELL's lookup — sizing for the max decouples the neck from the frame
   *  lookup, so a shell drawn under a different lookup than the panes can never truncate it. */
  const dev: { rect: CompRect; maxDelta: number; maxDeltaCR: number; band: number }[] = [];
  const panesF32 = new Float32Array(nP * PANE_F32);
  const ringsF32 = new Float32Array(nP * 2 * RING_N);
  const ringPosF32 = new Float32Array(nP * PANE_RING_F32);        // zero = unflagged windows
  const shellsF32 = new Float32Array(merges.length * SHELL_F32);
  const pt = { x: 0, y: 0, nx: 0, ny: 0 };                        // densify scratch (zero-alloc loop)
  const boxes: PlanBoxes[] = [];
  const boxesSkipped: string[] = [];
  const draws: DrawCmd[] = [];
  const shellsAfterPane: number[][] = Array.from({ length: nP }, () => []);
  merges.forEach((m, si) => { shellsAfterPane[Math.max(m.a, m.b)].push(si); });

  for (let i = 0; i < nP; i++) {
    const p = panes[i];
    const o = i * PANE_F32;
    const w = p.rect.w * dpr;
    const h = p.rect.h * dpr;
    const radius = clampRadius(w, h, p.radius * dpr);
    const band = p.band * dpr;
    const edgeW = w - 2 * radius;
    const edgeH = h - 2 * radius;
    const perim = 2 * edgeW + 2 * edgeH + 2 * Math.PI * radius;

    // ring: δ ×dpr (device), κ verbatim (scale-invariant ratio); track maxδ for the margin
    let maxAbsDelta = 0;
    const rb = i * 2 * RING_N;
    for (let j = 0; j < RING_N; j++) {
      const dDev = p.ring[2 * j] * dpr;
      ringsF32[rb + 2 * j] = dDev;
      ringsF32[rb + 2 * j + 1] = p.ring[2 * j + 1];
      const ad = Math.abs(dDev);
      if (ad > maxAbsDelta) maxAbsDelta = ad;
    }

    // the perimeter walk's cumulative offsets — ONE derivation (here), consumed verbatim by the
    // fragment (it re-derived them ~10 ALU per field eval, ×2 on the shadowed path)
    const ihX = w / 2 - radius;
    const ihY = h / 2 - radius;
    const arc = (Math.PI / 2) * radius;
    const offR = edgeW + arc;
    const offSE = offR + edgeH;
    const offB = offSE + arc;
    const offSW = offB + edgeW;
    const offL = offSW + arc;
    const offNW = offL + edgeH;

    // ── CORNER-2D: flag the corners whose window |δ| tears the 1D field; densify their contours ──
    let cornerPacked = 0;
    let cornerMargin = 0;
    if (radius >= CORNER_2D_MIN_RADIUS_PX) {
      const devRect = { x: p.rect.x * dpr, y: p.rect.y * dpr, w, h };
      const thr = CORNER_2D_THRESHOLD * radius;
      const tail = CORNER_2D_SPAN * (perim / RING_N);
      const arcStart = [edgeW, offSE, offSW, offNW];                // the walk's 4 arc starts (s units)
      const lanes = [0, 0, 0, 0];
      for (let c = 0; c < 4; c++) {
        const idx = cornerArcIndices(devRect, radius, RING_N, CORNERS[c]);
        let mx = 0;
        for (let j = idx[0] - 1; j <= idx[idx.length - 1] + 1; j++) {   // arc ± one vertex (D1)
          const ad = Math.abs(ringsF32[rb + 2 * ((j + RING_N) % RING_N)]);
          if (ad > mx) mx = ad;
        }
        // R5: the 2D contribution RAMPS over (thr, (1+RAMP)·thr), quantized to 6 bits per corner
        // (4 × 6 = 24 bits — exact in one f32). q = 0 ⇔ that corner keeps the pure 1D field, and
        // the shader decodes the SAME lanes, so CPU flagging and GPU branching cannot disagree.
        lanes[c] = Math.round(Math.min(1, Math.max(0, (mx - thr) / (CORNER_2D_RAMP * thr))) * 63);
      }
      if (lanes[0] + lanes[1] + lanes[2] + lanes[3] > 0) {
        // R8 (probe-measured): the exact path must reach PAST the wedge — at the field regime
        // (δ/r 2.2, opposite-sign edge lags) the arc↔edge JOINT lands inside the edge band,
        // right on the 1D param's interior Voronoï jump, and a wedge-only kernel misses it.
        // Extend by the rim's visibility bound (band/2 + the displacement bound: beyond it no
        // rim pixel can paint), CLAMPED by (a) the window capacity SPAN·ds − SEAM (the
        // nearest-segment of an extended point must stay strictly inside the densified window)
        // and (b) max(ihX, ihY): the domain must NEVER hold the pane-centre neighbourhood
        // (seal pass-1 HIGH: at the centre every window is far and the through-centre parity
        // closure degenerates — measured 119 px R2 breach on a circle). Clamping to min(ih)
        // instead choked the blend on BOTH axes of short panes and re-tore the corner (seal
        // pass-2 MED). When the margin does cross the short axis, the coverage guard keeps the
        // crossing fragment within the adjacent tail's reach (minIh + margin ≤ SPAN·ds); the
        // guard's max(minIh, ·) can technically re-inflate past that invariant on tiny panes,
        // which is SAFE: at margin = minIh the blend weight vanishes exactly at the crossing
        // midline (seal pass-3 verified, worst step ≤ 2 px there).
        const minIh = Math.min(ihX, ihY);
        cornerMargin = Math.max(0, Math.min(
          band / 2 + crOver * maxAbsDelta + 1,
          tail - CORNER_SEAM_BLEND_PX,
          Math.max(ihX, ihY),
        ));
        if (cornerMargin > minIh) cornerMargin = Math.max(minIh, Math.min(cornerMargin, tail - minIh));
        // LANE PAIRING across crossed midlines (seal pass-3 MED, DEPTH-RAMPED by pass 4): when
        // the margin reaches past a half-extent, the exact domain spans the midline — but the
        // blend weight ramps on the WEDGE coordinate, not on that midline, so a lane flip
        // there (one corner hot, its across-midline neighbour cold) dropped the exact
        // contribution in ONE fragment step (3.56 px rim-straddling, real soft-body drag).
        // Pair the lanes of the corners that meet across each crossed midline: both sides
        // take the exact path and their windows OVERLAP on the shared edge, so the fields
        // agree there. The paired-in lane RAMPS with the crossing depth (seal pass-4 MED: a
        // hard max() snapped 0→63 the frame the margin crossed — a measured 6 px TEMPORAL rim
        // pop, because the paired tail is densified along the shared edge and carries the hot
        // neighbour's deformation, NOT the rest contour). t is continuous in the ring state
        // (margin is), so both the spatial seam and the frame-to-frame step are bounded by
        // the same ramp — stateless, R5-style.
        const pairAcross = (a: number, b: number, ih: number): void => {
          const t = Math.min(1, (cornerMargin - ih) / CORNER_SEAM_BLEND_PX);
          const m = Math.round(Math.max(lanes[a], lanes[b]) * t);
          if (m > lanes[a]) lanes[a] = m;
          if (m > lanes[b]) lanes[b] = m;
        };
        if (cornerMargin > ihY) {                                   // horizontal midline crossed
          pairAcross(0, 1, ihY);                                    // NE ↔ SE
          pairAcross(3, 2, ihY);                                    // NW ↔ SW
        }
        if (cornerMargin > ihX) {                                   // vertical midline crossed
          pairAcross(0, 3, ihX);                                    // NE ↔ NW
          pairAcross(1, 2, ihX);                                    // SE ↔ SW
        }
        for (let c = 0; c < 4; c++) {
          if (lanes[c] > 0) {
            cornerPacked += lanes[c] * 64 ** c;
            densifyCorner(devRect, radius, perim, arcStart[c], arc, tail,
              ringsF32, rb, catmull, ringPosF32, i * PANE_RING_F32 + c * CORNER_SAMPLES * 2, pt);
          }
        }
      }
    }
    // ── FOLD-FIELD (DESIGN-fold-field.md D1): the whole-contour closed polyline when the lag
    // folds past the half-extent. Signal = maxAbsDelta / min(ih) — both already computed; the
    // ramp is stateless and continuous in the ring state (no temporal pop). Near-stadium panes
    // (min(ih) < FOLD_MIN_IH_PX) never engage: no straight run for the mid-edge flip to live on.
    let foldPacked = 0;
    {
      const minIhF = Math.min(ihX, ihY);
      if (minIhF >= FOLD_MIN_IH_PX) {
        const foldNorm = maxAbsDelta / minIhF;
        const lane = Math.round(Math.min(1, Math.max(0, (foldNorm - FOLD_RAMP_START) / (FOLD_RAMP_END - FOLD_RAMP_START))) * 63);
        if (lane > 0) {
          const devRectF = { x: p.rect.x * dpr, y: p.rect.y * dpr, w, h };
          const count = densifyFold(devRectF, radius, perim, ringsF32, rb, catmull, dpr, minIhF,
            ringPosF32, i * PANE_RING_F32 + CORNER_WINDOW_F32, pt);
          foldPacked = count * 64 + lane;
        }
      }
    }
    // R2: the exact field measures to densified CHORDS — |d − d0| can exceed the ring bound by
    // the chord sagitta (< 0.3 px by the grid, carried as a full 1 px). Every consumer of the
    // bound (fragment early-outs, quad margin, neck sizing) inflates TOGETHER or the oracle lies.
    const cornerBump = (cornerPacked !== 0 || foldPacked !== 0) ? 1 : 0;

    const sh = shadowParams(p.shadowZ ?? 0);
    // |offset| (hypot — a max() would under-reach a diagonal light) + 3σ: past that,
    // Φ(−3) · alpha < 1/2000 ⇒ sub-LSB on an 8-bit shadow.
    const shadowExtent = sh.alpha > 0 ? Math.hypot(sh.offX, sh.offY) * dpr + 3 * sh.sigma * dpr : 0;
    const margin = band / 2 + crOver * maxAbsDelta + AA_MARGIN_PX + shadowExtent + cornerBump;

    panesF32[o + PANE_OFF.center] = (p.rect.x + p.rect.w / 2) * dpr;
    panesF32[o + PANE_OFF.center + 1] = (p.rect.y + p.rect.h / 2) * dpr;
    panesF32[o + PANE_OFF.halfSize] = w / 2;
    panesF32[o + PANE_OFF.halfSize + 1] = h / 2;
    panesF32[o + PANE_OFF.radius] = radius;
    panesF32[o + PANE_OFF.band] = band;
    panesF32[o + PANE_OFF.perim] = perim;
    panesF32[o + PANE_OFF.ringBase] = rb / 2;                       // vec2 index
    panesF32[o + PANE_OFF.walkA] = ihX;
    panesF32[o + PANE_OFF.walkA + 1] = ihY;
    panesF32[o + PANE_OFF.walkA + 2] = offR;
    panesF32[o + PANE_OFF.walkA + 3] = offSE;
    panesF32[o + PANE_OFF.walkB] = offB;
    panesF32[o + PANE_OFF.walkB + 1] = offSW;
    panesF32[o + PANE_OFF.walkB + 2] = offL;
    panesF32[o + PANE_OFF.walkB + 3] = offNW;
    // the ring's displacement BOUND (CR-inflated, +1 px sagitta when corner-2D flagged — R2):
    // |d − d0| ≤ this. The fragment turns the cheap REST field into a conservative oracle with it
    // and returns transparent black without ever walking the ring — the band interior and the
    // shell's off-rim bulk cost ~15 ALU instead of ~110.
    panesF32[o + PANE_OFF.maxDelta] = crOver * maxAbsDelta + cornerBump;
    panesF32[o + PANE_OFF.cornerMask] = cornerPacked;
    panesF32[o + PANE_OFF.cornerMargin] = cornerMargin;
    panesF32[o + PANE_OFF.foldPack] = foldPacked;
    dev.push({ rect: { x: p.rect.x * dpr, y: p.rect.y * dpr, w, h }, maxDelta: crOver * maxAbsDelta + cornerBump, maxDeltaCR: CR_OVERSHOOT * maxAbsDelta + cornerBump, band });
    panesF32[o + PANE_OFF.flags] = p.mode === 'filled' ? 1 : 0;
    panesF32[o + PANE_OFF.flags + 1] = merged.has(i) ? 1 : 0;       // rimOff — the shell owns the rim
    panesF32[o + PANE_OFF.flags + 2] = (p.lens ?? DEFAULT_LENS_PX) * dpr;
    panesF32[o + PANE_OFF.flags + 3] = margin;
    panesF32[o + PANE_OFF.shadow] = sh.offX * dpr;
    panesF32[o + PANE_OFF.shadow + 1] = sh.offY * dpr;
    panesF32[o + PANE_OFF.shadow + 2] = sh.sigma * dpr;
    panesF32[o + PANE_OFF.shadow + 3] = sh.alpha;
    writeColor(panesF32, o + PANE_OFF.rimColor, p.colors?.rim ?? DEFAULT_SKIN_COLORS.rim);
    writeColor(panesF32, o + PANE_OFF.matColor, p.colors?.mat ?? DEFAULT_SKIN_COLORS.mat);
    writeColor(panesF32, o + PANE_OFF.matLine, p.colors?.matLine ?? DEFAULT_SKIN_COLORS.matLine);
    const opacity = p.opacity ?? 1;
    panesF32[o + PANE_OFF.extra] = opacity;                         // extra.yzw stay 0 — reserved palier 5

    // FINITENESS GATE (review L1-F1): every other silent-corruption class refuses loud above,
    // but non-finites sailed through — a NaN δ zeroes maxAbsDelta (finite margin → the quad
    // draws → NaN field → premultiplied NaN composited over the live DOM, the S1 phi() class);
    // an Inf δ sends the vertex NDC corners to ±∞. ONE summed check per pane over EVERY packed
    // lane (addition propagates NaN/Inf) costs ~110 adds and covers future fields by construction.
    let fin = 0;
    for (let k = o; k < o + PANE_F32; k++) fin += panesF32[k];
    for (let k = rb; k < rb + 2 * RING_N; k++) fin += ringsF32[k];
    for (let k = i * PANE_RING_F32; k < (i + 1) * PANE_RING_F32; k++) fin += ringPosF32[k];
    if (!Number.isFinite(fin)) {
      throw new CompFrameError(`pane ${p.paneId} carries a non-finite value (ring δ/κ, rect, radius, shadow or lens)`);
    }

    // opacity EXACTLY 0 ⇒ every fragment is a premultiplied zero (an exact no-op under over):
    // skip the pane's draws outright instead of rasterizing a full quad for nothing. The pane
    // STAYS in the arrays (merge indices, shell placement and the shell's own blended-opacity
    // rim are untouched — the shell fades continuously toward the invisible partner).
    const skipDraws = opacity === 0;
    if (!skipDraws) draws.push({ kind: p.backdrop ? 'glass2b' : 'skin', pane: i });

    // ── boxes (H3 rigid blits; 'filled' panes only — validated above) ──
    if (p.tex !== undefined && !skipDraws) {
      const cs = p.contentScale ?? 1;
      const e = resolveTex(p.tex);
      if (!e) {
        boxesSkipped.push(p.paneId);                                // not ready — NORMAL (§5.4)
      } else if (e.wDev !== Math.round(w / cs) || e.hDev !== Math.round(h / cs)) {
        // resized since capture — never stretch glyphs. Under a contentScale the capture must
        // match the UNSCALED pane (the gel: rect = cell·s, capture = the full cell).
        boxesSkipped.push(p.paneId);
      } else if (e.boxes.length > 0) {
        const deltas = p.boxDeltas ?? null;
        if (deltas && deltas.length !== 2 * e.boxes.length) {
          throw new CompFrameError(`pane ${p.paneId} boxDeltas ${deltas.length} ≠ 2·${e.boxes.length}`);
        }
        const inst = new Float32Array(e.boxes.length * BOX_F32);
        const originX = Math.round(p.rect.x * dpr);
        const originY = Math.round(p.rect.y * dpr);
        for (let b = 0; b < e.boxes.length; b++) {
          const mb = e.boxes[b];
          const io = b * BOX_F32;
          // dst rides the contentScale about the pane origin (cs = 1 ⇒ byte-identical rigid
          // path: ·1 is an IEEE identity and dstOrigin stays integer-snapped); src sampling
          // compensates with scale / cs, so the box reads its EXACT texel window either way.
          inst[io] = originX + mb.rectDev.x * cs + (deltas ? deltas[2 * b] : 0);
          inst[io + 1] = originY + mb.rectDev.y * cs + (deltas ? deltas[2 * b + 1] : 0);
          inst[io + 2] = mb.rectDev.w * cs;
          inst[io + 3] = mb.rectDev.h * cs;
          inst[io + 4] = mb.rectDev.x * e.scale;
          inst[io + 5] = mb.rectDev.y * e.scale;
          inst[io + 6] = e.scale / cs;
          inst[io + 7] = opacity;                   // scalePad.y — the boxes fade WITH their pane
        }
        let bfin = 0;
        for (let k = 0; k < inst.length; k++) bfin += inst[k];    // same gate: NaN boxDeltas / capture rects
        if (!Number.isFinite(bfin)) {
          throw new CompFrameError(`pane ${p.paneId} carries a non-finite box instance (boxDeltas or capture rects)`);
        }
        draws.push({ kind: 'boxes', boxes: boxes.length });
        boxes.push({ pane: i, texId: p.tex, instF32: inst, count: e.boxes.length });
      }
    }

    for (const si of shellsAfterPane[i]) draws.push({ kind: 'shell', shell: si });
  }

  merges.forEach((m, si) => {
    const so = si * SHELL_F32;
    shellsF32[so] = m.a;
    shellsF32[so + 1] = m.b;
    shellsF32[so + 2] = m.k * dpr;
    shellsF32[so + 3] = 0;
    // the neck rect (the shell's quad AND both panes' rim-suppression region — one rect, one truth)
    const A = dev[m.a];
    const B = dev[m.b];
    const nk = neckRect(A.rect, A.maxDeltaCR, B.rect, B.maxDeltaCR, Math.max(A.band, B.band), m.k * dpr);
    for (const i of [m.a, m.b]) {
      const o = i * PANE_F32 + PANE_OFF.neck;
      panesF32[o] = nk.x0; panesF32[o + 1] = nk.y0; panesF32[o + 2] = nk.x1; panesF32[o + 3] = nk.y1;
    }
  });

  return {
    canvasDev, lookup: frame.lookup,
    invGrid: 1 / (GRID_CSS_PX * dpr),
    panesF32, ringsF32, ringPosF32, shellsF32, boxes, draws, boxesSkipped,
  };
}

// ── §16.1 rung-1 mask — grade-2b is the FIRST effect the governor cuts ────────────────────────

/** Strip every pane's `backdrop` when the governor forbids grade-2b (rung ≥ 1): the pane draws
 *  as its grade-1 skin instead — same geometry, no splice, no blur chain (the whole §16 cost of
 *  2b short-circuits). TOTAL at frame-build by construction: the conductor sweeps the finished
 *  pane array through this right before posting, so ANY future producer of 2b panes is governed
 *  without knowing it. `allow = true` returns the SAME array reference (zero alloc on the
 *  locked full-liquid path); so does a frame with nothing to strip. */
export function maskGrade2b(panes: readonly CompPane[], allow: boolean): readonly CompPane[] {
  if (allow || !panes.some((p) => p.backdrop !== undefined)) return panes;
  return panes.map((p) => {
    if (p.backdrop === undefined) return p;
    const { backdrop: _stripped, ...rest } = p;
    return rest;
  });
}
