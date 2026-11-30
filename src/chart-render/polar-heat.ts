// src/chart-render/polar-heat.ts — D14 (§6.9): the POLAR HEATMAP pure core. An r×θ intensity
// grid rendered as ONE bbox quad whose FRAGMENT inverts px → (r, θ) → cell (polar-heat.wgsl —
// O(disc pixels), cell count irrelevant; the exact P5 heat discipline in polar coordinates).
// This module is the CPU side: grid validation (family LOUD contract), the fragment's NEAREST
// cell inverse (the hit path + the shader mirror the oracle test drives), the finite domain
// scan, and the ring-buffer column remap shared with D16 streaming.
//
// GRID CONVENTION: W sectors × H rings, row-major Float32Array(W·H) — texture x = sector
// column, y = ring row (the P5 lattice layout VERBATIM: ensureLattice uploads it unchanged).
// Sector k spans angles [startDeg + k·sweep/W, startDeg + (k+1)·sweep/W) — the SIGN of the
// sweep orders the sectors (the gauge's startDeg/endDeg semantic; |sweep| clamps to 360 at
// the door). Ring j spans radii [rIn + j·(rOut−rIn)/H, …) — LINEAR in r (the data-parity
// reading; an equal-AREA √ mapping would lie about cell extents — documented, not offered).
// Full circle ⟺ |sweep| = 360: sector W−1 and sector 0 are angular NEIGHBOURS (the shader
// wraps its bilinear taps there; a partial sweep clamps and feathers its two angular edges).
//
// ANGLES are the family convention (degrees from +x, positive toward noon; a screen point at
// angle a lies along (cos a, −sin a) — y grows DOWN). The inverse here uses the ONE sanctioned
// display-grade atan2 (the sunburst ring-inverse precedent): the polar grid hit IS an (r, θ)
// inverse by nature, and the tooltip voice is display-grade by contract.
//
// STREAMING (D16): `headCol` is the ring-buffer remap — logical column l reads physical
// column (l + headCol) % W. 0 = the static grid (byte-identical path). polarCellAt returns
// LOGICAL cells; physicalCol() is the one shared remap (CPU mirror of the WGSL fetch).
//
// Tier T0 (chart-render): pure, no DOM, no Date/random. Node-tested in polar-heat.test.mjs.

const RAD = Math.PI / 180;
const TAU = Math.PI * 2;

export interface PolarGrid {
  /** Row-major W·H intensities (texture layout). NaN = a missing cell (a HOLE, never 0). */
  readonly values: Float32Array;
  /** Sectors (angular columns). */
  readonly W: number;
  /** Rings (radial rows). */
  readonly H: number;
}

export interface PolarGeom {
  readonly cx: number;
  readonly cy: number;
  /** Inner radius px (0 = a full disc). */
  readonly rIn: number;
  readonly rOut: number;
  /** Family-convention degrees; sweep = endDeg − startDeg, |sweep| ≤ 360 (door-clamped). */
  readonly startDeg: number;
  readonly endDeg: number;
}

export type PolarGridErrorCode = 'bad-dims' | 'length-mismatch' | 'all-missing';
export interface PolarGridError { readonly code: PolarGridErrorCode; readonly message: string }

/** Family LOUD validation: integer dims ≥ 1, values.length === W·H. An all-NaN grid is the
 *  DEFINED degenerate 'all-missing' (the container renders the empty state + an honest
 *  mirror; per-cell NaN is a hole, not an error). */
export function validatePolarGrid(values: ArrayLike<number>, W: number, H: number): PolarGridError[] {
  const errors: PolarGridError[] = [];
  if (!Number.isInteger(W) || !Number.isInteger(H) || W < 1 || H < 1) {
    errors.push({ code: 'bad-dims', message: `polar-heat: W/H must be integers ≥ 1 (got ${W}×${H})` });
    return errors;
  }
  if (values.length !== W * H) {
    errors.push({ code: 'length-mismatch', message: `polar-heat: values.length ${values.length} ≠ W·H ${W * H}` });
    return errors;
  }
  let usable = 0;
  for (let i = 0; i < values.length; i++) if (Number.isFinite(values[i])) { usable = 1; break; }
  if (!usable) errors.push({ code: 'all-missing', message: 'polar-heat: every cell is missing (NaN) — the defined empty grid' });
  return errors;
}

/** The finite [lo, hi] domain over the grid (NaN cells skipped). null ⟺ all-missing.
 *  lo === hi is DEFINED downstream: the shader's clamp((v−lo)/max(hi−lo, 1e-30)) reads 0. */
export function polarDomain(values: ArrayLike<number>): { lo: number; hi: number } | null {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return lo <= hi ? { lo, hi } : null;
}

/** The D16 ring-buffer remap — the ONE definition both the WGSL fetch and every CPU reader
 *  mirror: logical column l → physical (l + headCol) % W, branch-free of fmod drift (both
 *  operands < W ⇒ one conditional subtract, exact in fp and in i32 alike). */
export function physicalCol(logicalCol: number, headCol: number, W: number): number {
  const p = logicalCol + headCol;
  return p >= W ? p - W : p;
}

/**
 * The fragment's NEAREST inverse, CPU-side (the hit path + the shader mirror): px → the
 * LOGICAL {col, ring} under the point, or null outside the annulus / outside a partial
 * sweep. Pure display-grade geometry (the sanctioned atan2 — header). The GEOMETRIC bounds
 * are exact (no AA feather here: a hit is a hit, the feather is paint).
 */
export function polarCellAt(px: number, py: number, geom: PolarGeom, W: number, H: number): { col: number; ring: number } | null {
  const dx = px - geom.cx;
  const dy = py - geom.cy;
  const r2 = dx * dx + dy * dy;
  if (r2 < geom.rIn * geom.rIn || r2 > geom.rOut * geom.rOut) return null;
  const span = geom.rOut - geom.rIn;
  if (!(span > 0)) return null;
  const r = Math.sqrt(r2);
  const sweepDeg = geom.endDeg - geom.startDeg;
  if (sweepDeg === 0) return null;
  const sweep = sweepDeg * RAD;
  const theta = Math.atan2(-dy, dx);                         // family angle (y-down screen)
  // angular position along the SWEEP DIRECTION, wrapped into [0, 2π)
  let rel = sweep < 0 ? geom.startDeg * RAD - theta : theta - geom.startDeg * RAD;
  rel -= TAU * Math.floor(rel / TAU);
  const asw = Math.abs(sweep);
  // ONE full-circle predicate for door + hit + paint (slices p1 LOW: an independent RADIAN
  // epsilon here left a ~5.7e-8° band where hit and paint disagreed — unobservable at any
  // radius, but the invariant is one test, in DEGREES, everywhere)
  const full = Math.abs(Math.abs(sweepDeg) - 360) < 1e-9;
  if (!full && rel > asw) return null;                       // outside a partial sweep — a miss is a miss
  const col = Math.min(W - 1, Math.floor((rel / asw) * W));
  const ring = Math.min(H - 1, Math.floor(((r - geom.rIn) / span) * H));
  return { col, ring };
}

/** The container's disc geometry: centered, radius = the frame's half-min minus the family
 *  inset (geo()'s 12 px stance; the polish lot passes a WIDER inset when rim sector labels
 *  ride — the GAUGE_LABEL_INSET precedent) — resize-true by re-derivation, like every radial
 *  layout. NO floor (slices p2 LOW): flooring rOut at 10 made the container's `rOut > 8`
 *  empty-state guard DEAD code — a ≲48 px frame drew an oversized frame-overflowing disc
 *  instead of the defined empty state (spiderGeom, the sibling, never floored). Tiny frames
 *  yield rOut ≤ 8 and BOTH the render guard and the hit guard fire. */
export function fitPolar(wPx: number, hPx: number, startDeg: number, endDeg: number, rInFrac: number, insetPx: number = 12): PolarGeom {
  const rOut = Math.min(wPx, hPx) / 2 - insetPx;
  return { cx: wPx / 2, cy: hPx / 2, rIn: rOut * rInFrac, rOut, startDeg, endDeg };
}

/** The hover outline of LOGICAL cell (col, ring) as an SVG path — the polish lot's highlight
 *  chrome. FORWARD geometry (the exact inverse of polarCellAt's bounds: same sector/ring
 *  edges, so the outline traces precisely what the hit answered): outer arc a0→a1 at r1,
 *  radial edge, inner arc back, close. Screen y grows DOWN, so a DECREASING family angle is
 *  screen-clockwise ⇒ SVG sweep-flag 1 (and the return arc flips it). rIn = 0 degenerates the
 *  inner arc to the center point. large-arc when a PARTIAL cell spans > 180°; a full-circle
 *  single cell routes the two-half-arc ring form (coinciding endpoints drop SVG arcs). Fixed
 *  2-decimal coordinates — deterministic, golden-testable. */
export function polarCellPath(geom: PolarGeom, W: number, H: number, col: number, ring: number): string {
  const sweep = geom.endDeg - geom.startDeg;
  const a0 = (geom.startDeg + (col / W) * sweep) * RAD;
  const a1 = (geom.startDeg + ((col + 1) / W) * sweep) * RAD;
  const span = geom.rOut - geom.rIn;
  const r0 = geom.rIn + (ring / H) * span;
  const r1 = geom.rIn + ((ring + 1) / H) * span;
  const px = (r: number, a: number): string => `${(geom.cx + r * Math.cos(a)).toFixed(2)} ${(geom.cy - r * Math.sin(a)).toFixed(2)}`;
  const cw = a1 < a0 ? 1 : 0;                                // decreasing family angle = screen-clockwise
  const f = (r: number) => r.toFixed(2);
  // polish p1 MED: a single FULL-CIRCLE cell (W=1, |sweep|=360) has coinciding arc endpoints
  // — SVG drops such arcs entirely and the "outline" collapsed to a stray radial line. A full
  // ring draws each boundary as TWO half-arcs (the standard full-circle path); the annulus is
  // two concentric sub-paths, the disc (rIn 0) just the outer one.
  if (Math.abs(sweep) / W >= 360 - 1e-9) {
    const aMid = a0 + (a1 - a0) / 2;
    const circle = (r: number): string => `M ${px(r, a0)} A ${f(r)} ${f(r)} 0 0 ${cw} ${px(r, aMid)} A ${f(r)} ${f(r)} 0 0 ${cw} ${px(r, a0)} Z`;
    return r0 <= 0 ? circle(r1) : `${circle(r1)} ${circle(r0)}`;
  }
  const large = Math.abs(sweep) / W > 180 ? 1 : 0;
  const outer = `M ${px(r1, a0)} A ${f(r1)} ${f(r1)} 0 ${large} ${cw} ${px(r1, a1)}`;
  if (r0 <= 0) return `${outer} L ${f(geom.cx)} ${f(geom.cy)} Z`;
  return `${outer} L ${px(r0, a1)} A ${f(r0)} ${f(r0)} 0 ${large} ${1 - cw} ${px(r0, a0)} Z`;
}

/** The rim-label VISIBILITY policy (polar-polish p2/p3): a TRUNCATED stub of ≤2 code points
 *  ('j…') carries no signal and hides; anything that fits — or truncates to ≥3 code points
 *  ('ja…') — renders. ellipsizeToWidth returns fitting text unchanged, so ellipsis+short ⟺
 *  sub-legible truncation for every real label set. Pure, node-golden-able. */
export function polarLabelVisible(label: string): boolean {
  return label !== '' && !(label.endsWith('…') && [...label].length <= 2);
}

/** Rim-label thinning by ARC LENGTH (the gauge tick-pitch discipline): show every step-th
 *  sector label so neighbours sit ≥ minArcPx apart along the rim. Deterministic, ≥ 1. */
export function polarLabelStep(W: number, rOut: number, sweepDeg: number, minArcPx: number): number {
  const arcPx = 2 * Math.PI * rOut * (Math.min(Math.abs(sweepDeg), 360) / 360);
  return Math.max(1, Math.ceil((W * minArcPx) / Math.max(arcPx, 1)));
}
