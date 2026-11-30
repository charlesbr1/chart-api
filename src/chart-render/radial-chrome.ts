// src/chart-render/radial-chrome.ts — the pure geometry the GAUGE / BULLET / FUNNEL
// containers need between the layout cores (radial-gauge.ts / radial-stack.ts) and the GPU
// streams + SVG chrome (DESIGN-chart-types-general §6.4/§6.5):
//
//   wedgeInstance     — P8 arc-SDF WEDGE instances (the drawWedges 16-float stream): ONE
//                       instance for ANY sweep. ≤180° = direct sdPie (exact for half-sweeps
//                       ≤ 90°); >180° = ANGULAR-COMPLEMENT mode (the instance carries the
//                       ≤90° half-sweep of the COMPLEMENTARY sector, cos hs negated as the
//                       mode flag; the shader renders max(dRing, −dAng)). The former equal-
//                       split-at->180° composited its two AA feathers src-over along the
//                       shared radius → α = 0.75, a 25% background hairline through every
//                       exploded majority slice (F1); one instance has no seam BY
//                       CONSTRUCTION. Full ring = pure-annulus sentinel (sin hs = 0). TIGHT
//                       bbox (arc endpoints + in-sweep axis crossings, radius chosen per
//                       sign — the full-annulus bbox is the recorded anti-pattern).
//   gaugeNeedleWedge  — the §6.5 hub-pointer needle as ONE thin wedge (~2.5° sweep,
//                       rIn≈0.12r → 0.88r) at the value angle; a non-finite angle (the
//                       valueToAngle min===max poison) yields NO instance, never a parked one.
//   (trapezoidTris died with the §6.4 AA-QUAD lot — stages/rects are quadAA instances now;
//                       stream); pointInTrapezoid — the D9 CPU hit test (§6.4: never GPU
//                       picking); trapezoidCentroid — the TRUE centroid (apichart's edge
//                       midpoint is the recorded weakness) for inside labels.
//   quadrantAnchor    — the DESIGN-axes §13 horizontal quadrant-anchored label policy:
//                       angle → {textAnchor, unit outward direction, baseline shift}.
//   ellipsizeToWidth  — deterministic label fit by advance estimate (injected em advance —
//                       no canvas measurement on a pure tier).
//   radarWebScale     — the D13 spider ring ladder (§6.8 ring-semantics decision, SHARED-scale
//                       form): nice-step levels over [0, rim], rim = smallest step multiple
//                       covering the data max (family 0.1% slack).
//   pieRadiusBudget / pieLabelLayout — the D8 pie/donut SIDE-LABEL core (§6.3): radius
//                       budgeted from measured label widths (apichart's coupling +
//                       hide-all-below-min-radius), per-hemisphere Y-sorted GREEDY
//                       STACK-SHIFT rows + 3-point elbow leaders + strict-< suppression.
//   placeLeaderColumn / funnelLabelPlan — the §3.4 funnel/pyramid SIDE-CONNECTOR labels:
//                       inside-first admission (a label shows WHOLE inside or demotes to a
//                       right side column), a discrete-monotone column-reservation fixpoint
//                       (≤ n+1 passes), and the leader-column mechanics (stack-shift +
//                       reverse relax + 2-OPT UNCROSS) FACTORED OUT of pieLabelLayout —
//                       one implementation, two admission policies.
//
// ANGLE CONVENTION: the radial-gauge.ts family convention — degrees from +x, positive toward
// 12 o'clock on screen (90° = noon); a screen point at angle a lies along (cos a, −sin a)
// (screen y grows DOWN). All outputs are SCREEN px.
//
// DETERMINISM (§4): no atan2 / no Math.pow anywhere (squares are x*x). cos/sin appear only in
// display-anchored geometry (bbox corners, bisector vectors, label directions) — the same
// stance as fitGauge; nothing here is value-authoritative (hits use pointInTrapezoid's
// lerp/compare math and the containers' cross-product walks).
//
// Tier T0 (chart-render): pure, no DOM, no Date/random. Node-tested in radial-chrome.test.mjs.

import { niceTickStep } from './price-scale.ts';
import { stack, type StackOpts, type StackRect, type StackSlice } from './radial-stack.ts';

const RAD = Math.PI / 180;

/** The drawWedges instance shape (mirrors WEDGE_INST_FLOATS in pipeline-descriptors.ts — the
 *  T2 constant is not importable from T0; the layout is pinned by the WGSL + both tests):
 *  bbox(x0,y0,x1,y1) · center(cx,cy) · radii(rIn,rOut) · bisector(bx,by) · (cos hs, sin hs) · rgba.
 *  The (cos hs, sin hs) pair also carries the shader's mode flags: cos hs < 0 = complement
 *  mode (>180° sweep; |cos| is the complement's half-sweep cosine), sin hs = 0 = full ring.
 *  Both flag domains are unreachable by the normal mode (hs ∈ (0°, 90°] keeps cos ≥ +6e-17
 *  and sin > 0 strictly, f32 included), so the flags cost no extra float. */
export const WEDGE_FLOATS = 16;

/** Tight-bbox safety margin: the shader's 0.5-px AA feather + 1 px slack. */
const BBOX_MARGIN_PX = 1.5;

export type Rgba = readonly [number, number, number, number];

/** True iff `deg` lies on the DIRECT sweep from a0 toward a1 (either direction), the fitGauge
 *  in-sweep rule: wrapped offset along the sweep direction ≤ |sweep|. */
function inSweep(deg: number, a0: number, a1: number): boolean {
  const sweep = a1 >= a0 ? a1 - a0 : a0 - a1;
  const s = a1 >= a0 ? 1 : -1;
  let d = ((deg - a0) * s) % 360;
  if (d < 0) d += 360;
  return d <= sweep;
}

/** TIGHT center-relative screen bbox of the sector a0→a1 (any |sweep| ≤ 360°, either
 *  direction): per axis, the extreme of cos/sin over the sweep is an endpoint or an in-sweep
 *  axis crossing (EXACT ±1), and the radius that realizes it follows the extreme's sign (a
 *  sector entirely in the negative half-plane reaches its MAX x at rIn, not rOut). */
function sectorBbox(rIn: number, rOut: number, a0: number, a1: number): { x0: number; y0: number; x1: number; y1: number } {
  const c0 = Math.cos(a0 * RAD), s0 = Math.sin(a0 * RAD);
  const c1 = Math.cos(a1 * RAD), s1 = Math.sin(a1 * RAD);
  let cMax = c0 > c1 ? c0 : c1, cMin = c0 < c1 ? c0 : c1;
  let sMax = s0 > s1 ? s0 : s1, sMin = s0 < s1 ? s0 : s1;
  if (inSweep(0, a0, a1)) cMax = 1;
  if (inSweep(180, a0, a1)) cMin = -1;
  if (inSweep(90, a0, a1)) sMax = 1;
  if (inSweep(270, a0, a1)) sMin = -1;
  // math frame (y up), then ONE flip to screen
  const xMax = cMax >= 0 ? rOut * cMax : rIn * cMax;
  const xMin = cMin <= 0 ? rOut * cMin : rIn * cMin;
  const yMax = sMax >= 0 ? rOut * sMax : rIn * sMax;
  const yMin = sMin <= 0 ? rOut * sMin : rIn * sMin;
  return { x0: xMin - BBOX_MARGIN_PX, y0: -yMax - BBOX_MARGIN_PX, x1: xMax + BBOX_MARGIN_PX, y1: -yMin + BBOX_MARGIN_PX };
}

/** One 16-float instance — the CPU side of WEDGE_WGSL's three-mode contract: the bbox covers
 *  the DRAWN sector; (cosHs, sinHs) carry the SDF params AND the mode flags (see the
 *  WEDGE_FLOATS doc: cos < 0 = complement, sin = 0 = full ring). */
function writeInstance(out: Float32Array, off: number, cx: number, cy: number, rIn: number, rOut: number, bb: { x0: number; y0: number; x1: number; y1: number }, bisDeg: number, cosHs: number, sinHs: number, rgba: Rgba): void {
  out[off] = cx + bb.x0;
  out[off + 1] = cy + bb.y0;
  out[off + 2] = cx + bb.x1;
  out[off + 3] = cy + bb.y1;
  out[off + 4] = cx; out[off + 5] = cy;
  out[off + 6] = rIn; out[off + 7] = rOut;
  out[off + 8] = Math.cos(bisDeg * RAD);                     // bisector, screen (cos, −sin)
  out[off + 9] = -Math.sin(bisDeg * RAD);
  out[off + 10] = cosHs;
  out[off + 11] = sinHs;
  out[off + 12] = rgba[0]; out[off + 13] = rgba[1]; out[off + 14] = rgba[2]; out[off + 15] = rgba[3];
}

/**
 * Arc-SDF wedge instance for the sector from a0Deg to a1Deg (family convention; either
 * direction): ONE Float32Array(16) for ANY non-zero sweep — never a split.
 *
 *   |sweep| ≤ 180°        direct sdPie (exact for half-sweeps ≤ 90°).
 *   |sweep| ∈ (180°, 360°) ANGULAR-COMPLEMENT mode: the instance carries the ≤90° half-sweep
 *                          of the COMPLEMENTARY sector (bisector = majority mid + 180°) with
 *                          a NEGATED cos hs as the mode flag; the shader renders
 *                          max(dRing, −dAng). The negation is EXACT — the two angular regions
 *                          share the same boundary segments with inside/outside swapped — so
 *                          a majority wedge is one seamless instance. (The former equal-split
 *                          composited two AA feathers src-over along the shared radius:
 *                          α = 0.5 + 0.5·(1−0.5) = 0.75, a 25% background hairline through
 *                          every exploded majority slice and every >180° gauge zone — F1.)
 *   |sweep| ≥ 360°         clamps to a full ring: pure-annulus sentinel (sin hs = 0 — a
 *                          zero-aperture complement would feather a phantom ray through the
 *                          ring along its bisector).
 *   |sweep| = 0            NO instance (a zero-span zone must not paint a hairline along its
 *                          bisector ray).
 *
 * Config invalidity (non-finite center/angles/rgba, rIn < 0, rOut < rIn) THROWS — the family
 * style.
 */
export function wedgeInstance(cx: number, cy: number, rIn: number, rOut: number, a0Deg: number, a1Deg: number, rgba: Rgba): Float32Array<ArrayBuffer> {
  if (!Number.isFinite(cx) || !Number.isFinite(cy)) throw new Error(`wedgeInstance: center must be finite (got ${cx}, ${cy})`);
  if (!(rIn >= 0) || !(rOut >= rIn) || !Number.isFinite(rOut)) throw new Error(`wedgeInstance: need 0 ≤ rIn ≤ rOut finite (got ${rIn}, ${rOut})`);
  if (!Number.isFinite(a0Deg) || !Number.isFinite(a1Deg)) throw new Error(`wedgeInstance: angles must be finite (got ${a0Deg}, ${a1Deg})`);
  if (rgba.length !== 4 || !rgba.every(Number.isFinite)) throw new Error(`wedgeInstance: rgba must be 4 finite floats (got ${String(rgba)})`);
  let sweep = a1Deg - a0Deg;
  if (sweep > 360) sweep = 360; else if (sweep < -360) sweep = -360;   // over-full clamps to one ring
  const a1 = a0Deg + sweep;
  const mag = sweep >= 0 ? sweep : -sweep;
  if (mag === 0) return new Float32Array(0);
  const out = new Float32Array(WEDGE_FLOATS);
  const bb = sectorBbox(rIn, rOut, a0Deg, a1);
  const mid = (a0Deg + a1) / 2;
  if (mag <= 180) {
    const hs = (mag / 2) * RAD;                              // ∈ (0°, 90°] → cos ≥ +6e-17, sin > 0
    writeInstance(out, 0, cx, cy, rIn, rOut, bb, mid, Math.cos(hs), Math.sin(hs), rgba);
  } else if (mag < 360) {
    const hsC = ((360 - mag) / 2) * RAD;                     // complement half-sweep ∈ (0°, 90°)
    writeInstance(out, 0, cx, cy, rIn, rOut, bb, mid + 180, -Math.cos(hsC), Math.sin(hsC), rgba);
  } else {
    writeInstance(out, 0, cx, cy, rIn, rOut, bb, 0, 1, 0, rgba);   // full ring: pure annulus
  }
  return out;
}

/**
 * The §6.5 gauge needle: ONE thin hub-pointer wedge at `angleDeg` — sweep `sweepDeg`
 * (default 2.5°), radial span [innerFrac·r, outerFrac·r] (defaults 0.12 → 0.88). The angle
 * arrives ALREADY CLAMPED to the gauge sweep (valueToAngle's contract); a non-finite angle
 * (the min===max / NaN-value poison) or r ≤ 0 returns NO instance — the needle disappears
 * rather than parking somewhere plausible (the read-out still prints the raw value).
 */
export function gaugeNeedleWedge(cx: number, cy: number, angleDeg: number, radiusPx: number, rgba: Rgba, o?: { sweepDeg?: number; innerFrac?: number; outerFrac?: number }): Float32Array {
  const sweep = o?.sweepDeg ?? 2.5;
  const f0 = o?.innerFrac ?? 0.12;
  const f1 = o?.outerFrac ?? 0.88;
  if (!(sweep > 0 && sweep <= 180)) throw new Error(`gaugeNeedleWedge: sweepDeg must be in (0, 180] (got ${sweep})`);
  if (!(f0 >= 0 && f1 > f0 && f1 <= 1)) throw new Error(`gaugeNeedleWedge: need 0 ≤ innerFrac < outerFrac ≤ 1 (got ${f0}, ${f1})`);
  if (!Number.isFinite(angleDeg) || !(radiusPx > 0)) return new Float32Array(0);
  return wedgeInstance(cx, cy, radiusPx * f0, radiusPx * f1, angleDeg - sweep / 2, angleDeg + sweep / 2, rgba);
}

// ── D9 trapezoids (funnel/pyramid slices + the bullet's axis-aligned rects) ────────────────

export interface TrapezoidSlice { readonly yTop: number; readonly yBot: number; readonly hwTop: number; readonly hwBot: number; }

/**
 * The D9 CPU hit test: point-in-symmetric-trapezoid via the lerped half-width (no atan2, no
 * cross products needed — symmetry reduces it to one |dx| compare). Edges are INCLUSIVE on
 * every side; at gapPx = 0 a point exactly on a shared boundary belongs to the FIRST slice
 * the container walks (first-match-wins — deterministic, documented). A zero-height slice
 * (yTop === yBot — the stack never emits one) has no interior: false.
 */
export function pointInTrapezoid(px: number, py: number, slice: TrapezoidSlice, cx: number): boolean {
  const { yTop, yBot, hwTop, hwBot } = slice;
  if (!(yBot > yTop)) return false;
  if (py < yTop || py > yBot) return false;
  const t = (py - yTop) / (yBot - yTop);
  const hw = hwTop + (hwBot - hwTop) * t;
  const dx = px >= cx ? px - cx : cx - px;
  return dx <= hw;
}

/**
 * The TRUE centroid of the symmetric trapezoid (the §6.4 label anchor — apichart's edge
 * midpoint is the recorded weakness): x = cx (symmetry), y measured from the TOP side at
 * h·(a + 2b) / (3(a + b)) with a = top width, b = bottom width (half-widths cancel).
 * A doubly-degenerate slice (both widths 0) falls back to the mid-height.
 */
export function trapezoidCentroid(slice: TrapezoidSlice, cx: number): { x: number; y: number } {
  const { yTop, yBot, hwTop, hwBot } = slice;
  const h = yBot - yTop;
  const denom = hwTop + hwBot;
  const y = denom > 0 ? yTop + (h * (hwTop + 2 * hwBot)) / (3 * denom) : yTop + h / 2;
  return { x: cx, y };
}

// ── the §13 radial WHERE label policy + the deterministic label fit ─────────────────────────

export interface QuadrantAnchor {
  readonly anchor: 'start' | 'middle' | 'end';
  /** Unit OUTWARD direction in screen px (label position = tip + pad·(ux, uy)). */
  readonly ux: number;
  readonly uy: number;
  /** Baseline shift in em: 0 above the point (top labels), ~0.35 centered (side labels),
   *  ~0.9 hanging below (bottom labels). */
  readonly dyEm: number;
}

const OCTANT = 0.3826834323650898;   // sin 22.5° — the middle band is the 45° cone about each vertical

/**
 * Horizontal, quadrant-anchored tick-label placement (DESIGN-axes §13 / §6.5): labels never
 * rotate; the anchor and baseline come from the OUTWARD direction's octant so a label always
 * grows AWAY from the arc. Right cone → 'start', left cone → 'end', top/bottom cones →
 * 'middle' with the baseline above/below. cos/sin are display-anchored (see header).
 */
export function quadrantAnchor(angleDeg: number): QuadrantAnchor {
  if (!Number.isFinite(angleDeg)) throw new Error(`quadrantAnchor: angleDeg must be finite (got ${angleDeg})`);
  const ux = Math.cos(angleDeg * RAD);
  const uy = -Math.sin(angleDeg * RAD);                      // screen y-down
  const anchor = ux > OCTANT ? 'start' : ux < -OCTANT ? 'end' : 'middle';
  const dyEm = uy > OCTANT ? 0.9 : uy < -OCTANT ? 0 : 0.35;
  return { anchor, ux, uy, dyEm };
}

/**
 * Deterministic label fit by advance estimate (width ≈ code points · fontPx · advanceEm —
 * exact for the tabular mono FONT_NUM at its ~0.6 em advance, an estimate for FONT_UI):
 * returns the text unchanged when it fits, else the longest prefix + '…' that fits, else ''
 * (a budget too small for even the ellipsis hides the label — the treemap hide-when-tiny
 * policy). Counts and slices CODE POINTS, not UTF-16 units: an astral-plane label (emoji,
 * mathematical alphanumerics) must never be cut mid-surrogate-pair, and a pair is one glyph
 * advance, not two. Pure — text measurement is injected as the advance, never read from a
 * canvas.
 */
export function ellipsizeToWidth(text: string, maxPx: number, fontPx: number, advanceEm = 0.6): string {
  if (!(fontPx > 0) || !(advanceEm > 0)) throw new Error(`ellipsizeToWidth: fontPx/advanceEm must be > 0 (got ${fontPx}, ${advanceEm})`);
  if (!(maxPx > 0)) return '';
  const adv = fontPx * advanceEm;
  const pts = Array.from(text);                              // code points (surrogate-safe)
  if (pts.length * adv <= maxPx) return text;
  const budget = Math.floor(maxPx / adv);                    // points that fit, ellipsis included
  if (budget < 1) return '';
  if (budget === 1) return '…';
  return pts.slice(0, budget - 1).join('') + '…';
}

/** FONT_UI advance estimate (em) — the NAME-text measure the funnel/pie/spider chrome shares. */
export const UI_ADVANCE_EM = 0.58;
/** FONT_NUM (JetBrains Mono) tabular advance (em) — the numeric chrome voice.
 *  S-D [TextMetric] consolidation: ONE home for the em constants — radial.ts and the
 *  engine text-metric import from here (the direction UI_ADVANCE_EM always flowed). */
export const MONO_ADVANCE_EM = 0.6;
/** full-width advance in latin-advance units (CJK unified, kana, hangul, fullwidth forms
 *  ≈ 1 em vs the 0.58 em latin advance) — the label-thinning weight. */
export const FULLWIDTH_UNITS = 1.72;
/** advance units of a label: 1 per code point, FULLWIDTH_UNITS for full-width glyphs.
 *  Combining marks / ZWJ-sequences over-count slightly — thinning MORE is the safe
 *  direction. S-D: folded here from ordinal-axis.ts + the engine text-metric (one impl). */
export function advanceUnits(label: string): number {
  let u = 0;
  for (const ch of label) {
    const cp = ch.codePointAt(0) ?? 0;
    u += (cp >= 0x2E80 && cp <= 0x9FFF) || (cp >= 0xAC00 && cp <= 0xD7AF) || (cp >= 0xF900 && cp <= 0xFAFF) || (cp >= 0xFF00 && cp <= 0xFF60) ? FULLWIDTH_UNITS : 1;
  }
  return u;
}

// ── the D13 polygonal-web ring scale (spider/radar) ─────────────────────────────────────────

export interface RadarWebScale {
  /** The rim value (outermost ring). 0 ⟺ the degenerate scale (no levels). */
  readonly scaleMax: number;
  /** Ring values: ascending, uniformly step-spaced, last === scaleMax; 0 (the center) is
   *  never a level. */
  readonly levels: readonly number[];
}

/**
 * The spider ring ladder — §6.8's "ring semantics is a config decision, STATED" made in its
 * SHARED-SCALE form: all axes read the same [0, scaleMax], so one ring is one value on EVERY
 * axis and the web can label a single spoke honestly (per-axis independent scales are the
 * DESIGN-axes §13 axes-engine upgrade, not this core). Step comes from the 1/2/2.5/5 nice
 * ladder (niceTickStep — the same WHICH the gauge ticks ride) at `target` levels; the rim is
 * the smallest step multiple covering vMax under the family's 0.1% slack (niceTicksTarget's
 * own bound convention — a vMax an fp-hair above a multiple must not mint a spurious ring,
 * and the ≤0.1% overshoot pins to the rim through radarRadii's clamp). Levels are computed
 * as i·step (never accumulated — no drift). The count is the ladder's honest answer near the
 * target: ≤ ⌈target/0.7⌉, typically 3–6 at the default 4. vMax === 0 → no scale, no levels
 * (the radarRadii min === max degenerate; same policy as gaugeTicks' empty set). A SUBNORMAL
 * vMax (below the smallest normal double) degrades to the SINGLE-RING scale
 * {scaleMax: vMax, levels: [vMax]}: down there the nice ladder is meaningless — subnormal
 * steps lose relative precision (a "covering" rim can land UNDER vMax), and at the bottom
 * few ulps niceTickStep underflows to 0 outright, which made k = ⌈vMax/0⌉ = Infinity feed an
 * unbounded counting loop → OOM (pass-4 MED, reachable through setSpider with a
 * Number.MIN_VALUE series value). At or above MIN_NORMAL_F64, rough = vMax/target and every
 * ladder candidate stay > 0 with full relative precision — the normal path is total there.
 * Config invalidity (non-finite/negative vMax, non-integer target outside [1, 12]) THROWS —
 * the family style.
 */
const MIN_NORMAL_F64 = 2.2250738585072014e-308;
export function radarWebScale(vMax: number, target = 4): RadarWebScale {
  if (!Number.isFinite(vMax) || vMax < 0) throw new Error(`radarWebScale: vMax must be finite ≥ 0 (got ${vMax})`);
  if (!Number.isInteger(target) || target < 1 || target > 12) throw new Error(`radarWebScale: target must be an integer in [1, 12] (got ${target})`);
  if (vMax === 0) return { scaleMax: 0, levels: [] };
  if (vMax < MIN_NORMAL_F64) return { scaleMax: vMax, levels: [vMax] };   // subnormal → the single-ring degrade (header)
  const step = niceTickStep(0, vMax, target);
  const k = Math.max(1, Math.ceil(vMax / step / 1.001));
  // near-MAX (pass-7 MED, the subnormal's mirror): the covering rim k·step rounds UP to a
  // nice multiple that can overflow f64 (vMax ≳ 1.5e308 → scaleMax Infinity → NaN ring
  // geometry in the SVG and every axis marked missing). Same single-ring degrade — both
  // ends of the usable-ladder domain now close symmetrically.
  if (!Number.isFinite(k * step)) return { scaleMax: vMax, levels: [vMax] };
  const levels: number[] = [];
  for (let i = 1; i <= k; i++) levels.push(i * step);
  return { scaleMax: levels[k - 1], levels };
}

// ── the D8 pie/donut SIDE-LABEL layout + radius budget (§6.3) ───────────────────────────────
//
// The dossier's hard part, done as the design prescribes: per-hemisphere Y-SORTED GREEDY
// STACK-SHIFT columns (the ECharts labelLayout-class algorithm — force-relaxation is the
// heavier alternative, annealing overkill) + 3-point ELBOW leaders + hide-as-last-resort +
// the pie radius BUDGETED from measured label widths (apichart's coupling, kept). apichart's
// own OnSides variant greedily HIDES any label overlapping the last kept one (its recorded
// collision trap at dense tops/bottoms); ours SHIFTS first and hides only on true overflow.
// Deterministic: text metrics arrive as widths/row pitch (injected, never a canvas measure);
// cos/sin build display directions only (the module header's stance).

/** Label ring inset: the text column sits at rOut + ring (apichart's `_labelSliceOffset` 40,
 *  re-tuned for our ~400 px proof containers; the §13 exact label-margin→radius fixpoint is
 *  the recorded named upgrade — same one-pass stance as the spider's geom). */
export const PIE_LABEL_RING_PX = 34;
/** Leader launch gap off the rim (apichart `_labelConnectorGapStart` 5). */
export const PIE_LEADER_GAP_PX = 4;
/** Horizontal elbow tail before the text (apichart `_labelConnectorEndLength` 10). */
export const PIE_LEADER_TAIL_PX = 8;
/** Gap between the leader's text-side endpoint and the text anchor. */
export const PIE_LABEL_TEXT_GAP_PX = 3;
/** The hide-all fallback floor: a budgeted radius under this hides EVERY label and returns
 *  the pie to its label-free radius (apichart's own pinned `radius < 50` fallback). */
export const PIE_MIN_LABELED_RADIUS_PX = 50;
/** Suppression threshold: slices STRICTLY under this fraction get no label (the design is
 *  silent on the number — 2% picked and documented; strict <, matching the partition's
 *  others-bucket convention). */
export const PIE_LABEL_MIN_FRAC = 0.02;
/** Explode clamp when labels are on: the offset may never push the rim launch past the
 *  elbow column (ring − gap − tail − textGap − 1 — the mined apichart clamp shape,
 *  `min(explosionOffset, sliceOffset − gapStart)` tightened by our fixed-column elbow). */
export const PIE_EXPLODE_CLAMP_PX = PIE_LABEL_RING_PX - PIE_LEADER_GAP_PX - PIE_LEADER_TAIL_PX - PIE_LABEL_TEXT_GAP_PX - 1;

export interface PieLabelSlice {
  /** Slice mid-angle, family-convention degrees ((startDeg + endDeg) / 2 of the partition). */
  readonly midDeg: number;
  /** Slice share of the whole partition in [0, 1] — the suppression gate reads it. */
  readonly frac: number;
  /** Per-slice radial launch offset (explode), px ≥ 0: the leader's rim point rides the
   *  exploded slice; column/rows stay put (labels must not jump when a slice explodes). */
  readonly explodePx?: number;
}

export interface PieLabelGeom {
  readonly cx: number;
  readonly cy: number;
  /** The (already budgeted) pie outer radius. ≤ 0 = the defined degenerate: all hidden. */
  readonly rOut: number;
  readonly wPx: number;
  readonly hPx: number;
}

export interface PieLabelOpts {
  /** Row pitch from the container's font metrics (font px + leading). */
  readonly rowHPx: number;
  readonly ringPx?: number;
  readonly gapPx?: number;
  readonly tailPx?: number;
  readonly minFrac?: number;
}

export interface PieLabelRow {
  /** Hemisphere column, by the mid-angle's horizontal sign (cos ≥ 0 → 'R'). */
  readonly side: 'L' | 'R';
  /** Text anchor point ('start' on R, 'end' on L). NaN when hidden — poisoned, never a
   *  parked plausible position (the family stance). */
  readonly textX: number;
  readonly textY: number;
  /** 3-point elbow leader: rim launch → elbow (fixed inset off the column) → text edge.
   *  null ⟺ hidden. */
  readonly leader: readonly [readonly [number, number], readonly [number, number], readonly [number, number]] | null;
  readonly hidden: boolean;
}

/**
 * The apichart radius↔labels coupling, kept (their `_drawPrimitives` budget formula to the
 * letter): rOut = max(0, (min(w − 2·maxLabelW − 2·tail, h − 2·font) − 2·ring) / 2), and
 * `labeled` = rOut ≥ minRadius (their pinned 50) — below it the CONTAINER falls back to the
 * label-free radius and hides everything (hide-all-below-min-radius, the mined keep). The
 * caller passes the max width over the labels that will actually SHOW (suppressed slices
 * must not shrink the pie — a fix over apichart, which measures all). Config invalidity
 * THROWS — the family style.
 */
export function pieRadiusBudget(maxLabelWPx: number, wPx: number, hPx: number, o?: { ringPx?: number; tailPx?: number; fontPx?: number; minRadiusPx?: number }): { rOut: number; labeled: boolean } {
  const ring = o?.ringPx ?? PIE_LABEL_RING_PX;
  const tail = o?.tailPx ?? PIE_LEADER_TAIL_PX;
  const fontPx = o?.fontPx ?? 11;
  const minR = o?.minRadiusPx ?? PIE_MIN_LABELED_RADIUS_PX;
  if (!Number.isFinite(maxLabelWPx) || maxLabelWPx < 0) throw new Error(`pieRadiusBudget: maxLabelWPx must be finite ≥ 0 (got ${maxLabelWPx})`);
  if (!Number.isFinite(wPx) || !Number.isFinite(hPx)) throw new Error(`pieRadiusBudget: wPx/hPx must be finite (got ${wPx}, ${hPx})`);
  if (!(ring >= 0) || !(tail >= 0) || !(fontPx > 0) || !(minR >= 0)) throw new Error(`pieRadiusBudget: ringPx/tailPx ≥ 0, fontPx > 0, minRadiusPx ≥ 0 (got ${ring}, ${tail}, ${fontPx}, ${minR})`);
  const rOut = Math.max(0, 0.5 * (Math.min(wPx - 2 * maxLabelWPx - 2 * tail, hPx - 2 * fontPx) - 2 * ring));
  return { rOut, labeled: rOut >= minR };
}

/**
 * The D8 side-label layout. Per slice: hemisphere by the mid-angle's horizontal sign
 * (cos ≥ 0 → right — the exact-vertical fp cosine is +tiny, so noon/six land right,
 * deterministically), desired Y = the mid-angle projected onto the label ring
 * (cy − sin·(rOut + ring), clamped into the frame). Per side: suppress fracs STRICTLY
 * under minFrac; if the survivors exceed the column's row capacity, hide the smallest
 * fracs (ties keep the earlier slice) — hide-as-last-resort, deterministic; sort the kept
 * by the LAUNCH Y (uy·(rOut + gap + explodePx) — the rim launch rides the exploded radius,
 * so raw uy misorders mixed-explode columns; ties by uy then slice position); GREEDY
 * STACK-SHIFT down (y_i = max(desired_i,
 * y_{i−1} + rowH)), then ONE reverse relax pass when the tail overflows the frame
 * (y_i = min(y_i, y_{i+1} − rowH) from the end) — capacity guarantees the pull-back never
 * underflows the top, so rows NEVER overlap and never leave the frame, by construction.
 *
 * Leaders are 3-point elbows: rim launch (at rOut + gap + explode, on the slice's own
 * mid-ray) → elbow at the column's FIXED inset x → text edge. The fixed elbow column makes
 * diagonal×horizontal crossings impossible (horizontals live right of the elbow x, diagonals
 * left of it). Diagonal×diagonal planarity: the launch-Y sort alone is planar for uniform
 * explode but NOT for mixed explode (the relax pass can pull a row above a foreign launch —
 * battery-caught), so a 2-OPT UNCROSS pass swaps ROW OWNERSHIP of any crossing pair to a
 * fixpoint: each swap strictly shrinks total leader length (triangle inequality — the
 * classic uncrossing argument), so it terminates, and a 2-opt-stable matching has no proper
 * crossing — planarity BY CONSTRUCTION, not by sort. O(n log n) + O(k²) repair on the ≤
 * capacity rows actually kept. Config
 * invalidity (non-finite geom/mid/frac, explodePx < 0, rowHPx ≤ 0, minFrac outside [0, 1))
 * THROWS; rOut ≤ 0 or a frame under one row is the defined all-hidden degenerate.
 */
export function pieLabelLayout(slices: readonly PieLabelSlice[], geom: PieLabelGeom, opts: PieLabelOpts): PieLabelRow[] {
  const rowH = opts.rowHPx;
  const ring = opts.ringPx ?? PIE_LABEL_RING_PX;
  const gap = opts.gapPx ?? PIE_LEADER_GAP_PX;
  const tail = opts.tailPx ?? PIE_LEADER_TAIL_PX;
  const minFrac = opts.minFrac ?? PIE_LABEL_MIN_FRAC;
  if (!Number.isFinite(geom.cx) || !Number.isFinite(geom.cy) || !Number.isFinite(geom.rOut) || !Number.isFinite(geom.wPx) || !Number.isFinite(geom.hPx)) {
    throw new Error(`pieLabelLayout: geom must be finite (got cx=${geom.cx}, cy=${geom.cy}, rOut=${geom.rOut}, w=${geom.wPx}, h=${geom.hPx})`);
  }
  if (!(rowH > 0) || !Number.isFinite(rowH)) throw new Error(`pieLabelLayout: rowHPx must be finite > 0 (got ${rowH})`);
  if (!(ring >= 0) || !(gap >= 0) || !(tail >= 0)) throw new Error(`pieLabelLayout: ringPx/gapPx/tailPx must be ≥ 0 (got ${ring}, ${gap}, ${tail})`);
  if (!(minFrac >= 0 && minFrac < 1)) throw new Error(`pieLabelLayout: minFrac must be in [0, 1) (got ${minFrac})`);
  const n = slices.length;
  const hiddenRow = (side: 'L' | 'R'): PieLabelRow => ({ side, textX: NaN, textY: NaN, leader: null, hidden: true });
  const out: PieLabelRow[] = new Array(n);
  interface Cand { i: number; frac: number; ux: number; uy: number; d: number; sy: number; lx: number; ly: number; explodePx: number }
  const cols: [Cand[], Cand[]] = [[], []];                   // 0 = L, 1 = R
  for (let i = 0; i < n; i++) {
    const s = slices[i];
    const e = s.explodePx ?? 0;
    if (!Number.isFinite(s.midDeg) || !Number.isFinite(s.frac)) throw new Error(`pieLabelLayout: slice ${i} midDeg/frac must be finite (got ${s.midDeg}, ${s.frac})`);
    if (!(e >= 0) || !Number.isFinite(e)) throw new Error(`pieLabelLayout: slice ${i} explodePx must be finite ≥ 0 (got ${e})`);
    const ux = Math.cos(s.midDeg * RAD);
    const uy = -Math.sin(s.midDeg * RAD);                    // screen y-down
    const side: 'L' | 'R' = ux >= 0 ? 'R' : 'L';
    out[i] = hiddenRow(side);                                // suppressed / dropped / degenerate default
    if (s.frac < minFrac) continue;                          // strict < — the boundary frac still labels
    // sy = the leader's LAUNCH Y (cy-relative sort key): the rim point rides the exploded
    // radius; lx/ly (the absolute launch px) fill in once the column survives its drop.
    cols[side === 'R' ? 1 : 0].push({ i, frac: s.frac, ux, uy, d: 0, sy: uy * (geom.rOut + gap + e), lx: NaN, ly: NaN, explodePx: e });
  }
  const yMin = rowH / 2;
  const yMax = geom.hPx - rowH / 2;
  if (!(geom.rOut > 0) || yMax < yMin) return out;           // defined degenerates: all hidden
  const capacity = Math.floor((yMax - yMin) / rowH) + 1;
  const rL = geom.rOut + ring;
  for (let c = 0; c < 2; c++) {
    let col = cols[c];
    if (!col.length) continue;
    for (const cand of col) {
      const d = geom.cy + cand.uy * rL;
      cand.d = d < yMin ? yMin : d > yMax ? yMax : d;        // clamp into the frame before stacking
    }
    if (col.length > capacity) {                             // hide-as-last-resort: drop the smallest fracs (ties keep the earlier slice)
      col = [...col].sort((a, b) => (b.frac - a.frac) || (a.i - b.i)).slice(0, capacity);
    }
    // Y-sort on the LAUNCH Y (uy·(rOut + gap + explodePx)), not the clamped desired and not
    // the raw uy: the leader-planarity invariant is row order ≡ LAUNCH order, and the launch
    // rides the per-slice exploded radius — two near-vertical mids with different explodePx
    // invert launch-Y vs uy (the F3 crossings: 82 at the DEFAULT explode). At equal explode
    // this reduces to the uy order (launch radius constant > 0), which the clamped-GROUP
    // argument needs: a dense top/bottom cluster ties in d while its launches still spread
    // along the arc. Ties by uy then slice position — deterministic.
    col.sort((a, b) => (a.sy - b.sy) || (a.uy - b.uy) || (a.i - b.i));
    const sgn = c === 1 ? 1 : -1;
    const colX = geom.cx + sgn * (geom.rOut + ring);         // the side column (text anchor x)
    const p2x = colX - sgn * PIE_LABEL_TEXT_GAP_PX;
    const p1x = p2x - sgn * tail;                            // the fixed elbow inset
    for (const cand of col) {                                // launch points (ride the exploded radius)
      const launch = geom.rOut + gap + cand.explodePx;
      cand.lx = geom.cx + cand.ux * launch;
      cand.ly = geom.cy + cand.uy * launch;
    }
    const ys = placeLeaderColumn(col, p1x, yMin, yMax, rowH);
    for (let k = 0; k < col.length; k++) {
      out[col[k].i] = {
        side: c === 1 ? 'R' : 'L',
        textX: colX,
        textY: ys[k],
        leader: [[col[k].lx, col[k].ly], [p1x, ys[k]], [p2x, ys[k]]],
        hidden: false,
      };
    }
  }
  return out;
}

/**
 * The SHARED leader-column mechanics (pie D8 + funnel §3.4 — one implementation, two
 * admission policies): given items carrying their absolute launch point (lx, ly) and their
 * frame-clamped desired row Y (d), PRE-SORTED by launch Y with the caller's tie-breaks and
 * already capacity-dropped, place rows by GREEDY STACK-SHIFT down
 * (y_i = max(desired_i, y_{i−1} + rowH)), ONE reverse relax pass when the tail overflows the
 * frame (capacity ⇒ the pull-back never underflows the top — rows never overlap and never
 * leave the frame, by construction), then 2-OPT UNCROSS row ownership to a fixpoint: swap any
 * properly-crossing diagonal pair (launch → elbow segments). Terminates — each swap strictly
 * shrinks total leader length (a proper crossing means both diagonals of the quad beat its
 * sides; colinear touches are not "proper" and never swap) — and a 2-opt-stable matching has
 * no proper crossing left: planarity BY CONSTRUCTION, not by sort. O(n) placement + O(k²)
 * repair on the ≤ capacity rows actually kept. MUTATES `col` (ownership swaps); returns the
 * row Ys aligned to the mutated order.
 */
export function placeLeaderColumn<T extends { readonly lx: number; readonly ly: number; readonly d: number }>(col: T[], elbowX: number, yMin: number, yMax: number, rowH: number): number[] {
  const ys = new Array<number>(col.length);
  for (let k = 0; k < col.length; k++) {
    ys[k] = k === 0 ? Math.max(col[0].d, yMin) : Math.max(col[k].d, ys[k - 1] + rowH);
  }
  const last = col.length - 1;
  if (last >= 0 && ys[last] > yMax) {                        // reverse relax: pull the run back up (capacity ⇒ never past yMin)
    ys[last] = yMax;
    for (let k = last - 1; k >= 0; k--) ys[k] = Math.min(ys[k], ys[k + 1] - rowH);
  }
  let swapped = true;
  while (swapped) {
    swapped = false;
    for (let a = 0; a < col.length; a++) {
      for (let b = a + 1; b < col.length; b++) {
        if (!segmentsCross(col[a].lx, col[a].ly, elbowX, ys[a], col[b].lx, col[b].ly, elbowX, ys[b])) continue;
        const t = col[a]; col[a] = col[b]; col[b] = t;
        swapped = true;
      }
    }
  }
  return ys;
}

/** Proper segment intersection (shared endpoints / colinear touches excluded — the 2-opt
 *  uncross predicate; same orientation test as the battery's oracle). */
function segmentsCross(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
  const o = (px: number, py: number, qx: number, qy: number, rx: number, ry: number): number => {
    const v = (qx - px) * (ry - py) - (qy - py) * (rx - px);
    return v > 0 ? 1 : v < 0 ? -1 : 0;
  };
  const o1 = o(ax, ay, bx, by, cx, cy), o2 = o(ax, ay, bx, by, dx, dy);
  const o3 = o(cx, cy, dx, dy, ax, ay), o4 = o(cx, cy, dx, dy, bx, by);
  return o1 !== o2 && o3 !== o4 && o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0;
}

// ── §3.4 funnel/pyramid SIDE-CONNECTOR labels ───────────────────────────────────────────────
//
// Inside stays the primary voice (ink on the slice, zero eye travel): a stage labels inside
// iff its slice is tall enough AND its WHOLE text fits the mid-width budget — the old
// ellipsize-inside is gone (a truncated name inside reads worse than a whole name beside).
// A stage that cannot show whole demotes to ONE right-hand side column with a 3-point elbow
// leader — the pie's exact mechanics via the shared placeLeaderColumn (the crossing pathology
// exists here too: relax-displaced rows over launches whose x varies with the taper invert
// row-vs-launch order exactly like the pie's mixed explode). Hide is last-resort only: empty
// text, a side text ellipsizing to nothing against the capped column, column capacity (drop
// the SHORTEST slices — the funnel's smallest-frac analog; ties keep the earlier stage), or
// a frame under one row.
//
// The column RESERVATION is a discrete-monotone fixpoint (≤ n+1 passes, each a full stack()
// re-solve): reserving width shrinks the funnel body, which can only DEMOTE more labels
// (a narrower mid-width never fits a text that did not fit — heights never move: stack()
// boundaries live in t-space, a function of values and H′ only), so the side set and the
// reserve grow monotonically over a finite value set and the loop terminates at the first
// stable reserve. The reserve caps at FUNNEL_SIDE_MAX_FRAC·w — beyond it side texts ellipsize
// against the capped column (the spiderGeom capped-reservation stance). ONE plan = ONE
// snapshot: GPU pack, CPU hit and labels all read THIS rect/slices (the spiderGeom
// determinism discipline; the container re-derives per render AND per hit).

/** Container insets around the trapezoid stack (the former stagesGeom rect). */
export const FUNNEL_PAD_X_PX = 14;
export const FUNNEL_PAD_Y_PX = 10;
/** Inside-label admission: minimum slice height (the treemap hide-when-tiny policy — now
 *  side-when-tiny) and the horizontal padding carved off the mean slice width. */
export const FUNNEL_MIN_INSIDE_H_PX = 15;
export const FUNNEL_INSIDE_PAD_PX = 12;
/** Side-column hard cap as a fraction of the frame width: the reservation may never eat the
 *  funnel body — past the cap, side texts ellipsize against what the column has. */
export const FUNNEL_SIDE_MAX_FRAC = 0.42;
/** FONT_UI size the funnel labels render at (inside and side — one voice, two placements). */
export const FUNNEL_LABEL_FONT_PX = 12;

export interface FunnelLabelRow {
  readonly mode: 'inside' | 'side' | 'hidden';
  /** Painted text: WHOLE for inside (fit IS the admission), ellipsized against the column
   *  for side, '' hidden. */
  readonly text: string;
  /** Anchor point: inside = the TRUE centroid ('middle'); side = the column x ('start').
   *  NaN when hidden — poisoned, never a parked plausible position (the family stance). */
  readonly textX: number;
  readonly textY: number;
  /** Side rows only — launch (slice right edge + gap, at the slice's mid-Y) → elbow (fixed
   *  inset off the column) → text edge. null ⟺ not a side row. */
  readonly leader: readonly [readonly [number, number], readonly [number, number], readonly [number, number]] | null;
}

export interface FunnelLabelPlan {
  /** The stack rect AFTER the side-column reservation (the body the GPU pack fills). */
  readonly rect: StackRect;
  readonly slices: readonly StackSlice[];
  readonly cxMid: number;
  /** Aligned to `slices` (v=0 input rows are absent, per the stack contract). */
  readonly rows: readonly FunnelLabelRow[];
}

/** Whole-text inside fit: tall enough AND the untruncated text within the mean-width budget
 *  ((hwTop + hwBot) − pad — exact 2·hw(midT) by the profile's linearity). */
function fitsInside(text: string, s: StackSlice, fontPx: number, adv: number): boolean {
  if (s.yBot - s.yTop < FUNNEL_MIN_INSIDE_H_PX) return false;
  return ellipsizeToWidth(text, (s.hwTop + s.hwBot) - FUNNEL_INSIDE_PAD_PX, fontPx, adv) === text;
}

/**
 * The ONE funnel/pyramid label+geometry plan (header block above): reservation fixpoint →
 * final stack → per-stage admission (inside whole / side leader / hidden) → shared
 * placeLeaderColumn on the side set. Returns null on a stack() failure at THIS size (value
 * errors were the door's job; geometry failures are the renderer's defined empty state).
 * Config invalidity (non-finite frame, fontPx/rowHPx/advanceEm ≤ 0) THROWS — family style.
 */
export function funnelLabelPlan(
  values: ArrayLike<number>,
  labels: readonly string[],
  stackOpts: StackOpts,
  wPx: number,
  hPx: number,
  o?: { readonly fontPx?: number; readonly rowHPx?: number; readonly advanceEm?: number },
): FunnelLabelPlan | null {
  const fontPx = o?.fontPx ?? FUNNEL_LABEL_FONT_PX;
  const adv = o?.advanceEm ?? UI_ADVANCE_EM;
  const rowH = o?.rowHPx ?? fontPx + 4;                      // font + leading (the PIE_ROW_H_PX shape)
  if (!Number.isFinite(wPx) || !Number.isFinite(hPx)) throw new Error(`funnelLabelPlan: frame must be finite (got ${wPx}×${hPx})`);
  if (!(fontPx > 0) || !(rowH > 0) || !(adv > 0)) throw new Error(`funnelLabelPlan: fontPx/rowHPx/advanceEm must be > 0 (got ${fontPx}, ${rowH}, ${adv})`);
  // connector run: launch gap + elbow tail + text gap + a 2 px margin that keeps the elbow
  // column STRICTLY right of every launch (p1x − lxMax ≥ 2 by construction — see the tests)
  const conn = PIE_LEADER_GAP_PX + PIE_LEADER_TAIL_PX + PIE_LABEL_TEXT_GAP_PX + 2;
  const capW = FUNNEL_SIDE_MAX_FRAC * wPx;
  const textOf = (s: StackSlice): string => labels[s.index] ?? '';
  let sideW = 0;
  let rect: StackRect = { x: FUNNEL_PAD_X_PX, y: FUNNEL_PAD_Y_PX, w: wPx - 2 * FUNNEL_PAD_X_PX, h: hPx - 2 * FUNNEL_PAD_Y_PX };
  let slices: readonly StackSlice[] = [];
  for (let pass = 0; ; pass++) {
    rect = { x: FUNNEL_PAD_X_PX, y: FUNNEL_PAD_Y_PX, w: wPx - 2 * FUNNEL_PAD_X_PX - sideW, h: hPx - 2 * FUNNEL_PAD_Y_PX };
    const res = stack(values, rect, stackOpts);
    if (!res.ok) return null;                                // geometry failure at THIS size = the defined empty state
    slices = res.slices;
    let need = 0;
    for (const s of slices) {
      const text = textOf(s);
      if (!text || fitsInside(text, s, fontPx, adv)) continue;
      need = Math.max(need, Array.from(text).length * fontPx * adv + conn);   // code points — the ellipsize measure
    }
    need = Math.min(need, capW);
    // fixpoint: the reserve never shrinks (discrete-monotone — see the header block); the
    // hard guard is unreachable by the monotonicity argument, kept as a loop-safety belt.
    if (need <= sideW || pass > values.length) break;
    sideW = need;
  }
  const cxMid = rect.x + rect.w / 2;
  const rows: FunnelLabelRow[] = slices.map((): FunnelLabelRow => ({ mode: 'hidden', text: '', textX: NaN, textY: NaN, leader: null }));
  const sideTextW = Math.max(0, sideW - conn);
  const colX = wPx - FUNNEL_PAD_X_PX - sideTextW;            // text anchor ('start'), text ends at the frame inset
  const p2x = colX - PIE_LABEL_TEXT_GAP_PX;
  const p1x = p2x - PIE_LEADER_TAIL_PX;                      // the fixed elbow inset
  const yMin = rowH / 2;
  const yMax = hPx - rowH / 2;
  interface SCand { lx: number; ly: number; d: number; k: number; hK: number; text: string }
  let cands: SCand[] = [];
  for (let k = 0; k < slices.length; k++) {
    const s = slices[k];
    const text = textOf(s);
    if (!text) continue;                                     // unlabeled stage: hidden (empty voice)
    if (fitsInside(text, s, fontPx, adv)) {
      const ctr = trapezoidCentroid(s, cxMid);
      rows[k] = { mode: 'inside', text, textX: ctr.x, textY: ctr.y, leader: null };
      continue;
    }
    const fitted = ellipsizeToWidth(text, sideTextW, fontPx, adv);
    if (!fitted) continue;                                   // a leader pointing at nothing is noise → hidden
    const midY = (s.yTop + s.yBot) / 2;
    cands.push({
      lx: cxMid + (s.hwTop + s.hwBot) / 2 + PIE_LEADER_GAP_PX,   // slice right edge at mid-Y (+ launch gap)
      ly: midY,
      d: midY < yMin ? yMin : midY > yMax ? yMax : midY,
      k, hK: s.yBot - s.yTop, text: fitted,
    });
  }
  if (cands.length && yMax >= yMin) {                        // frame under one row: all side stay hidden (defined degenerate)
    const capacity = Math.floor((yMax - yMin) / rowH) + 1;
    if (cands.length > capacity) {                           // hide-as-last-resort: drop the SHORTEST slices (ties keep the earlier stage)
      cands = [...cands].sort((a, b) => (b.hK - a.hK) || (a.k - b.k)).slice(0, capacity);
    }
    cands.sort((a, b) => (a.ly - b.ly) || (a.k - b.k));      // launch-Y order (stages are ordinal; ties only at zero-height degenerates)
    const ys = placeLeaderColumn(cands, p1x, yMin, yMax, rowH);
    for (let j = 0; j < cands.length; j++) {
      const c = cands[j];
      rows[c.k] = { mode: 'side', text: c.text, textX: colX, textY: ys[j], leader: [[c.lx, c.ly], [p1x, ys[j]], [p2x, ys[j]]] };
    }
  }
  return { rect, slices, cxMid, rows };
}
