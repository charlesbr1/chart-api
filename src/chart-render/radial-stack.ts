// src/chart-render/radial-stack.ts — the D9 funnel/pyramid TRAPEZOID STACK (DESIGN-chart-
// types-general §6.4). One pure kernel, three ENCODINGS (the dossier's real content — an
// honesty decision, not math):
//
//   'width'  (default — the honest industry default ≈ apichart's own dropped VariableWidth):
//            equal slice heights, half-width ∝ value (widest visible slice spans the
//            container width). Rectangle steps (hwTop === hwBot): ONE width per slice encodes
//            its value unambiguously — and with equal heights the AREAS are value-true too.
//            apex/neckWidthFrac are no-ops here (there is no decorative container taper to
//            orient — documented).
//   'height' (apichart-compat; the taper is DECORATIVE and the lie factor is the dossier's
//            recorded weakness): slice heights ∝ value via PREFIX VALUE RATIOS; widths sample
//            a fixed linear container profile running from the full width at the wide end to
//            w·neckWidthFrac at the apex end.
//   'area'   (area-true): the same fixed linear-width profile, slice boundaries solved so
//            each trapezoid's AREA ∝ its value — a closed-form quadratic root per boundary,
//            O(N), written in the cancellation-free citardauq form t = 2C/(b + sqrt(b² + 4aC))
//            (exact as the profile degenerates to a rectangle; sqrt IS correctly rounded, and
//            squares are b*b — no pow, per §4).
//
// SHARED DISCIPLINE (the family box): boundaries are cumulative prefix ratios in a COMPRESSED
// (gapless) coordinate t ∈ [0, H′], H′ = h − (n−1)·gap — gaps are allocated FROM the
// container, never carved out of the slices (apichart's recorded bias). The last boundary
// lands by ASSIGNMENT (t = H′, and the final yBot = y + h exactly): closure by construction.
// Widths are sampled at the shared boundary t (one fl expression), so the silhouette is
// C0-continuous across gaps: hwBot of k === hwTop of k+1 BIT-equal ('height'/'area').
// Stage order is DATA (a funnel is ordinal — no sorting here, unlike the angular partition).
//
// FLOOR: minHeightPx is floor-then-renormalize (D6 discipline) — floored slices pin at the
// floor, the rest renormalize ('height': over their VALUES — unfloored slices stay
// value-proportional, the stated guarantee; 'area': unfloored solved heights squeeze by a
// common factor and widths re-sample, forfeiting area-trueness while the floor is active —
// the floor is a legibility escape hatch, documented + pinned by test, not a measurement).
// v = 0 is EXCLUDED, not floored (v=0 ≠ v=ε): zero-value rows simply do not appear in the
// output (their index is absent). An unsatisfiable floor (n·minH > H′) is an ERROR.
//
// ERRORS (the family value contract): negative/NaN = row-sampled validation errors; a clean
// all-zero/empty input = 'zero-total'; a degenerate container (w ≤ 0, h ≤ 0, or gaps eating
// H′ to ≤ 0) = 'degenerate-rect' — a DEFINED failure the renderer maps to the empty state
// (never apichart's stale-geometry skip); H′ < n·minH = 'unsatisfiable-floor'. Config
// invalidity (non-finite rect/gap/neck/minH, neck outside [0,1], negative gap/minH) THROWS.
//
// Tier T0 (chart-render): pure, no DOM, no Date/random. Node-tested in radial-stack.test.mjs.

/** Diagnostic row-sample cap — mirrors table.ts's constraint-violation sampling. */
const ROW_SAMPLE_CAP = 8;

export interface StackRect { readonly x: number; readonly y: number; readonly w: number; readonly h: number; }
export type StackEncoding = 'width' | 'height' | 'area';

export interface StackOpts {
  /** Default 'width' — the honest default. */
  readonly encoding?: StackEncoding;
  /** Gap between slices, allocated FROM the container (H′ = h − (n−1)·gap). Default 0. */
  readonly gapPx?: number;
  /** Where the NARROW end of the container profile sits ('height'/'area' encodings):
   *  'down' (default) = funnel (wide top, narrow bottom); 'up' = pyramid. No-op for 'width'. */
  readonly apex?: 'up' | 'down';
  /** Narrow-end width as a fraction of w, in [0, 1]. Default 0 (taper to a point). 1 = no
   *  taper (rectangle strip). No-op for 'width'. */
  readonly neckWidthFrac?: number;
  /** Legibility floor on slice heights: floor-then-renormalize; v=0 EXCLUDED, not floored. */
  readonly minHeightPx?: number;
}

export interface StackSlice {
  /** Input row index (v=0 rows are excluded — absent, never floored). */
  readonly index: number;
  readonly yTop: number;
  readonly yBot: number;
  /** Half-widths at the top/bottom edges (the instanced two-width quad's per-instance data;
   *  cx = rect.x + rect.w/2 — the stack is symmetric). */
  readonly hwTop: number;
  readonly hwBot: number;
}

export type StackErrorCode = 'negative-value' | 'nan-value' | 'zero-total' | 'degenerate-rect' | 'unsatisfiable-floor';
export interface StackError { readonly code: StackErrorCode; readonly rows: readonly number[]; readonly message: string; }
export type StackResult =
  | { readonly ok: true; readonly slices: readonly StackSlice[] }
  | { readonly ok: false; readonly errors: readonly StackError[] };

export function stack(values: ArrayLike<number>, rect: StackRect, opts: StackOpts = {}): StackResult {
  const encoding = opts.encoding ?? 'width';
  const gap = opts.gapPx ?? 0;
  const apex = opts.apex ?? 'down';
  const neck = opts.neckWidthFrac ?? 0;
  const minH = opts.minHeightPx ?? 0;
  if (!Number.isFinite(rect.x) || !Number.isFinite(rect.y) || !Number.isFinite(rect.w) || !Number.isFinite(rect.h)) {
    throw new Error(`stack: rect must be finite (got x=${rect.x} y=${rect.y} w=${rect.w} h=${rect.h})`);
  }
  if (!(gap >= 0) || !Number.isFinite(gap)) throw new Error(`stack: gapPx must be a finite number ≥ 0 (got ${gap})`);
  if (!(neck >= 0 && neck <= 1)) throw new Error(`stack: neckWidthFrac must be in [0, 1] (got ${neck})`);
  if (!(minH >= 0) || !Number.isFinite(minH)) throw new Error(`stack: minHeightPx must be a finite number ≥ 0 (got ${minH})`);

  // ── row validation (family value contract) + visible set (v=0 EXCLUDED, not floored) ─────
  const nIn = values.length;
  const negRows: number[] = []; let negCount = 0;
  const nanRows: number[] = []; let nanCount = 0;
  const vis: number[] = [];
  let total = 0;
  for (let i = 0; i < nIn; i++) {
    const v = values[i];
    if (v < 0) { negCount++; if (negRows.length < ROW_SAMPLE_CAP) negRows.push(i); }
    else if (v !== v || v === Infinity) { nanCount++; if (nanRows.length < ROW_SAMPLE_CAP) nanRows.push(i); }
    else if (v > 0) { vis.push(i); total += v; }
    // v === 0 → excluded: absent from the output, never floored (v=0 ≠ v=ε).
  }
  const errors: StackError[] = [];
  if (negCount) errors.push({ code: 'negative-value', rows: negRows, message: rowMsg('negative', negCount, negRows) });
  if (nanCount) errors.push({ code: 'nan-value', rows: nanRows, message: rowMsg('non-finite', nanCount, nanRows) });
  if (errors.length) return { ok: false, errors };
  if (!Number.isFinite(total)) {
    return fail('nan-value', 'stack: the value sum overflows to Infinity — values are individually finite but not jointly usable');
  }
  const n = vis.length;
  if (n === 0 || !(total > 0)) {
    return fail('zero-total', 'stack: no positive values (all-zero or empty input) — the caller renders the defined empty state');
  }
  const H = rect.h - (n - 1) * gap;   // H′: the gapless strip height — gaps allocated FROM the container
  if (!(rect.w > 0) || !(rect.h > 0) || !(H > 0)) {
    return fail('degenerate-rect', `stack: degenerate container (w=${rect.w} h=${rect.h} H′=${H}) — a defined failure, never stale geometry`);
  }
  if (minH > 0 && n * minH > H) {
    return fail('unsatisfiable-floor', `stack: minHeightPx unsatisfiable — n·minH = ${n * minH} exceeds H′ = ${H}`);
  }

  // ── the fixed linear container profile ('height'/'area'; sampled at compressed t) ────────
  // half-width(t) = (w/2)·(f0 + (f1−f0)·(t/H′)); apex 'down': f0=1 → f1=neck; 'up': mirrored.
  const w = rect.w;
  const f0 = apex === 'up' ? neck : 1;
  const f1 = apex === 'up' ? 1 : neck;
  const hwAt = (t: number): number => (w / 2) * (f0 + (f1 - f0) * (t / H));

  // ── boundaries in compressed t-space: prefix ratios; the LAST boundary by ASSIGNMENT ─────
  const bounds = new Float64Array(n + 1);
  bounds[0] = 0;
  if (encoding === 'width') {
    for (let k = 1; k < n; k++) bounds[k] = (k / n) * H;
  } else if (encoding === 'height') {
    let prefix = 0;
    for (let k = 1; k < n; k++) { prefix += values[vis[k - 1]]; bounds[k] = (prefix / total) * H; }
  } else {
    // 'area': cumArea(t) = w·(f0·t + q·t²), q = (f1−f0)/(2H′) → a·t² + b·t = C per boundary.
    const a = w * ((f1 - f0) / (2 * H));
    const b = w * f0;
    const A = w * H * ((f0 + f1) / 2);   // total strip area
    let prefix = 0;
    for (let k = 1; k < n; k++) {
      prefix += values[vis[k - 1]];
      const C = (prefix / total) * A;
      // citardauq root — stable as a → 0 (rectangle strip → C/b), exact at the apex
      // (discriminant collapses to (w·neck)², so the full-area boundary lands at H′). The
      // max(0,·) is the F2 guard: with a < 0 (any 'down' taper) and prefix/total ROUNDING to 1
      // (a trailing stage orders of magnitude below total), b² + 4aC lands an fp-hair below
      // its mathematical (w·neck)² ≥ 0 floor — at neck 0 that hair is NEGATIVE and sqrt minted
      // NaN into the slice geometry. Clamped, the boundary lands exactly on the limit value
      // 2C/b (= H′ at C = A), which IS the correct root.
      bounds[k] = C <= 0 ? 0 : (2 * C) / (b + Math.sqrt(Math.max(0, b * b + 4 * a * C)));
    }
  }
  bounds[n] = H;

  // ── minHeightPx: floor-then-renormalize (waterfall; unfloored stay proportional) ─────────
  if (minH > 0) {
    const h0 = new Float64Array(n);           // pre-floor heights (the renormalization weights)
    for (let k = 0; k < n; k++) h0[k] = bounds[k + 1] - bounds[k];
    const h = Float64Array.from(h0);
    const pinned = new Array<boolean>(n).fill(false);
    for (;;) {
      let changed = false;
      for (let k = 0; k < n; k++) if (!pinned[k] && h[k] < minH) { pinned[k] = true; changed = true; }
      if (!changed) break;
      let pinnedTotal = 0, freeWeight = 0;
      for (let k = 0; k < n; k++) {
        if (pinned[k]) pinnedTotal += minH;
        // weights: 'height' renormalizes on VALUES (unfloored slices stay value-proportional —
        // the stated guarantee); 'width' is all-equal (all-or-nothing, caught by the
        // unsatisfiable gate); 'area' squeezes its SOLVED heights (area-trueness forfeited
        // while the floor is active — documented).
        else freeWeight += encoding === 'height' ? values[vis[k]] : h0[k];
      }
      const freeH = H - pinnedTotal;          // ≥ 0: the unsatisfiable gate ran above
      for (let k = 0; k < n; k++) {
        if (pinned[k]) h[k] = minH;
        else h[k] = freeWeight > 0 ? ((encoding === 'height' ? values[vis[k]] : h0[k]) / freeWeight) * freeH : 0;
      }
    }
    let anyPinned = false;
    for (let k = 0; k < n; k++) if (pinned[k]) { anyPinned = true; break; }
    if (anyPinned) {                          // re-accumulate boundaries; closure re-assigned
      let t = 0;
      for (let k = 1; k < n; k++) { t += h[k - 1]; bounds[k] = t; }
      bounds[n] = H;
    }
  }

  // ── emit: map compressed t → y (gap re-injection); final yBot ASSIGNED at y + h ──────────
  let vMax = 0;                               // 'width' normalization: widest visible slice spans w
  if (encoding === 'width') for (let k = 0; k < n; k++) { const v = values[vis[k]]; if (v > vMax) vMax = v; }
  const slices: StackSlice[] = new Array(n);
  for (let k = 0; k < n; k++) {
    const off = rect.y + k * gap;
    const yTop = off + bounds[k];
    const yBot = k === n - 1 ? rect.y + rect.h : off + bounds[k + 1];
    let hwTop: number, hwBot: number;
    if (encoding === 'width') {
      hwTop = hwBot = (w / 2) * (values[vis[k]] / vMax);   // rectangle step: ONE width encodes v
    } else {
      hwTop = hwAt(bounds[k]);                // shared boundary t ⇒ C0 silhouette (bit-equal
      hwBot = hwAt(bounds[k + 1]);            // with the neighbor's sample of the same t)
    }
    slices[k] = { index: vis[k], yTop, yBot, hwTop, hwBot };
  }
  return { ok: true, slices };
}

function fail(code: StackErrorCode, message: string): StackResult {
  return { ok: false, errors: [{ code, rows: [], message }] };
}
function rowMsg(kind: string, count: number, rows: readonly number[]): string {
  const more = count > rows.length ? ', …' : '';
  return `stack: ${count} ${kind} value${count > 1 ? 's' : ''} at row${count > 1 ? 's' : ''} ${rows.join(', ')}${more} — the partition family pins this as a validation error (never a silent abs)`;
}
