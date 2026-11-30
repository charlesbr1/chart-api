// src/chart-render/radial-partition.ts — the proportional-partition family's SHARED angular
// partition core (DESIGN-chart-types-general §6.2 sunburst · §6.3 pie/donut · the family box
// between them). Pie, donut and each sunburst ring lower onto this ONE pure discipline:
// proportional sweeps · an "others" bucket (nothing vanishes) · prefix-sum CUMULATIVE
// boundaries with the last boundary landed by ASSIGNMENT (closure exact by construction, and
// adjacent slices SHARE the same boundary double — endDeg of k === startDeg of k+1 bit-equal,
// the no-seam/no-gap property the GPU lowering must inherit) · one pinned value contract
// (negative/NaN = row-sampled validation errors, never apichart's silent abs-fold; zero-total
// = a defined error the caller renders as the documented empty state).
//
// ANGLE CONVENTION (pinned once for the whole radial family):
//   degrees from the +x axis, positive toward 12 o'clock ON SCREEN — the math convention with
//   the screen y-flip absorbed: 0° = 3 o'clock, 90° = noon (the default start), −90° = 6
//   o'clock. A screen point (dx, dy) (y grows DOWN) at angle a lies along (cos a, −sin a).
//   clockwise=true (default) sweeps 90° → 0° → −90° → …: boundary angles DECREASE along the
//   partition; counterclockwise increases. Slices are half-open [startDeg, endDeg) along the
//   sweep; the FINAL slice is closed. Hit-test queries wrap (any real angle / any point
//   normalizes into the partition's range).
//
// DETERMINISM (§4): sorts are numeric + locale-free, on TARGET values, stable with
// first-occurrence ties. Boundaries use one fixed +,·,/ order (bit-identical cross-machine).
// The authoritative point hit-test uses cross-product half-plane SIGN tests exclusively —
// products/subtractions are correctly-rounded IEEE ops; the arc-tangent family is NOT
// correctly rounded in ECMA and is banned from this module (the campaign grep gate; the test
// file's naive oracle is the only place it may appear). Math.cos/Math.sin appear ONLY to
// build boundary/offset DIRECTION vectors — display-anchored constants whose consumer is an
// exact cross-product sign or a pixel offset, never a stored authoritative number. Squares
// are written w*w (no pow).
//
// Tier T0 (chart-render): pure, framework-free, no DOM, no Date/random. Node-tested in
// radial-partition.test.mjs (boundary goldens, closure, hit-test battery vs a naive
// arc-tangent oracle — the oracle lives in the test file, never here).

const RAD = Math.PI / 180;
/** Diagnostic row-sample cap — mirrors table.ts's constraint-violation sampling. */
const ROW_SAMPLE_CAP = 8;

export interface PartitionOpts {
  /** First boundary angle in degrees. Default 90 (noon). */
  readonly startDeg?: number;
  /** Sweep direction. Default true (clockwise on screen — boundary angles decrease). */
  readonly clockwise?: boolean;
  /** Total sweep in degrees, in (0, 360]. Default 360 (full pie). */
  readonly totalDeg?: number;
  /** Others-bucket threshold: a slice whose sweep is STRICTLY under this aggregates into one
   *  trailing bucket (index −1). 0 / omitted = no bucketing (v=0 slices stay, zero-width). */
  readonly minSweepDeg?: number;
  /** Default true: order slices by TARGET value descending, stable first-occurrence ties
   *  (never animated values — no mid-tween swaps). false = input order. */
  readonly sortByValue?: boolean;
}

export interface PartitionSlice {
  /** Input row index; −1 = the aggregated others bucket. */
  readonly index: number;
  readonly value: number;
  /** Sweep-start boundary (inclusive). */
  readonly startDeg: number;
  /** Sweep-end boundary (exclusive; the FINAL slice is closed). */
  readonly endDeg: number;
}

export type PartitionErrorCode = 'negative-value' | 'nan-value' | 'zero-total';
export interface PartitionError {
  readonly code: PartitionErrorCode;
  /** Offending row indices, sampled (capped at 8); [] for whole-input conditions (zero-total,
   *  sum overflow). */
  readonly rows: readonly number[];
  readonly message: string;
}

export type PartitionResult =
  | { readonly ok: true; readonly slices: readonly PartitionSlice[]; readonly othersValue: number }
  | { readonly ok: false; readonly errors: readonly PartitionError[] };

/**
 * The family partition: values → angular slices.
 *
 * Boundaries are CUMULATIVE: boundary k = startDeg + dir·((P_k / total)·totalDeg) with P_k the
 * prefix sum of the (ordered) values — one fixed-order accumulate/divide/multiply per boundary.
 * The LAST boundary is landed by ASSIGNMENT at startDeg + dir·totalDeg, never by accumulation:
 * closure is exact by construction. `total` is summed in INPUT order (validation pass); prefix
 * sums run in the FINAL (display) order — both orders fixed, so the output is bit-identical
 * cross-machine.
 *
 * Others bucket: slices whose sweep is strictly under minSweepDeg aggregate into ONE trailing
 * bucket slice (index −1, value = their exact sum, summed in final-order sequence). Kept
 * slices keep their EXACT proportional sweep — nothing is renormalized (the bucket occupies
 * precisely the aggregated share). A single sub-threshold slice still becomes the bucket; if
 * every slice is sub-threshold the bucket IS the whole partition.
 *
 * v = 0 rows are EXCLUDED from the output entirely (the radial-stack family rule: absent,
 * never a phantom; v=0 ≠ v=ε) — F6: a zero row must not mint a zero-width slice (whose color
 * joins the wrap-seam blend at fractional DPR) nor a zero-value "autres" bucket (a phantom
 * ARIA row). Their indices simply do not appear; an all-zero input stays 'zero-total'.
 *
 * Data errors (the family pin): negative values (incl. −Infinity) → 'negative-value';
 * NaN/+Infinity → 'nan-value' (any non-negative non-usable number); both row-sampled. A clean
 * sum of 0 (all zeros / empty input) → 'zero-total' (rows []); a finite-values sum overflowing
 * to Infinity → 'nan-value' with rows [] (pathological, documented). Config invalidity
 * (non-finite startDeg, totalDeg outside (0,360], negative minSweepDeg) THROWS — programmer
 * error, not data (table.ts convention).
 */
export function partition(values: ArrayLike<number>, opts: PartitionOpts = {}): PartitionResult {
  const startDeg = opts.startDeg ?? 90;
  const clockwise = opts.clockwise ?? true;
  const totalDeg = opts.totalDeg ?? 360;
  const minSweepDeg = opts.minSweepDeg ?? 0;
  const sortByValue = opts.sortByValue ?? true;
  if (!Number.isFinite(startDeg)) throw new Error(`partition: startDeg must be finite (got ${startDeg})`);
  if (!(totalDeg > 0 && totalDeg <= 360)) throw new Error(`partition: totalDeg must be in (0, 360] (got ${totalDeg})`);
  if (!(minSweepDeg >= 0) || !Number.isFinite(minSweepDeg)) throw new Error(`partition: minSweepDeg must be a finite number ≥ 0 (got ${minSweepDeg})`);

  // ── row validation (the family pin — never a silent abs) + total in INPUT order ──────────
  const n = values.length;
  const negRows: number[] = []; let negCount = 0;
  const nanRows: number[] = []; let nanCount = 0;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i];
    if (v < 0) { negCount++; if (negRows.length < ROW_SAMPLE_CAP) negRows.push(i); }
    else if (v !== v || v === Infinity) { nanCount++; if (nanRows.length < ROW_SAMPLE_CAP) nanRows.push(i); }
    else total += v;
  }
  const errors: PartitionError[] = [];
  if (negCount) errors.push({ code: 'negative-value', rows: negRows, message: rowMsg('negative', negCount, negRows) });
  if (nanCount) errors.push({ code: 'nan-value', rows: nanRows, message: rowMsg('non-finite', nanCount, nanRows) });
  if (errors.length) return { ok: false, errors };
  if (!Number.isFinite(total)) {
    return { ok: false, errors: [{ code: 'nan-value', rows: [], message: 'partition: the value sum overflows to Infinity — values are individually finite but not jointly usable' }] };
  }
  if (!(total > 0)) {
    return { ok: false, errors: [{ code: 'zero-total', rows: [], message: 'partition: the value total is 0 (all-zero or empty input) — the caller renders the defined empty state' }] };
  }

  // ── ordering: TARGET values desc, stable first-occurrence ties; numeric = locale-free ────
  // v = 0 rows drop HERE (header contract, F6): never a zero-width slice, never a zero-value
  // bucket member — absent, exactly like the stack's visible set.
  const order: number[] = [];
  for (let i = 0; i < n; i++) if (values[i] > 0) order.push(i);
  if (sortByValue) order.sort((a, b) => (values[b] - values[a]) || (a - b));

  // ── others bucket (strict <; sweep computed in the same v/total·totalDeg shape) ──────────
  let kept: number[];
  const small: number[] = [];
  if (minSweepDeg > 0) {
    kept = [];
    for (const i of order) {
      const sweep = (values[i] / total) * totalDeg;
      if (sweep < minSweepDeg) small.push(i); else kept.push(i);
    }
  } else kept = order;
  let othersValue = 0;
  for (const i of small) othersValue += values[i];   // summed in final-order sequence

  const m = kept.length + (small.length ? 1 : 0);
  const seqIdx = new Array<number>(m);
  const seqVal = new Array<number>(m);
  for (let k = 0; k < kept.length; k++) { seqIdx[k] = kept[k]; seqVal[k] = values[kept[k]]; }
  if (small.length) { seqIdx[m - 1] = -1; seqVal[m - 1] = othersValue; }

  // ── cumulative boundaries: prefix sums; the LAST boundary by ASSIGNMENT (exact closure) ──
  const dir = clockwise ? -1 : 1;
  const bounds = new Float64Array(m + 1);
  bounds[0] = startDeg;
  let prefix = 0;
  for (let k = 1; k < m; k++) {
    prefix += seqVal[k - 1];
    bounds[k] = startDeg + dir * ((prefix / total) * totalDeg);
  }
  bounds[m] = startDeg + dir * totalDeg;

  const slices: PartitionSlice[] = new Array(m);
  for (let k = 0; k < m; k++) {
    // adjacent slices SHARE the boundary double (bounds[k+1] assigned to both) — no seam.
    slices[k] = { index: seqIdx[k], value: seqVal[k], startDeg: bounds[k], endDeg: bounds[k + 1] };
  }
  return { ok: true, slices, othersValue };
}

function rowMsg(kind: string, count: number, rows: readonly number[]): string {
  const more = count > rows.length ? ', …' : '';
  return `partition: ${count} ${kind} value${count > 1 ? 's' : ''} at row${count > 1 ? 's' : ''} ${rows.join(', ')}${more} — the partition family pins this as a validation error (never a silent abs)`;
}

// ── hit-testing ─────────────────────────────────────────────────────────────────────────────
//
// Both hit-testers return the POSITION in the slices array (not the data row) — read
// slices[i].index for the row (−1 = others bucket). −1 = miss. Radial containment (donut
// hole / outer radius / ring) is the CALLER's test — these are purely angular.
//
// Full-circle detection: a partition built with totalDeg === 360 has its last boundary
// ASSIGNED as startDeg + dir*360; the detectors below recompute that exact expression, so the
// comparison is bit-exact against construction (a hand-built totalDeg within one ulp of 360
// would also match — geometrically indistinguishable, documented). Full partitions skip every
// end-boundary test: the wrap seam is owned by slice 0's inclusive start, and no point can
// miss.

/**
 * Angular hit-test by NUMERIC binary search over the cumulative boundaries. Half-open
 * [start, end) per slice, final slice closed, wrap-safe: any real angle is normalized into
 * the partition's range via exact fmod. A query angle equal to a stored boundary angle
 * reproduces that boundary's derived offset bit-exactly (same subtraction), so the half-open
 * convention holds to the bit. Returns the slices-array position, or −1.
 */
export function sliceAt(slices: readonly PartitionSlice[], angleDeg: number): number {
  const m = slices.length;
  if (m === 0 || !Number.isFinite(angleDeg)) return -1;
  const first = slices[0], last = slices[m - 1];
  const start = first.startDeg, end = last.endDeg;
  const dir = end >= start ? 1 : -1;
  let d = ((angleDeg - start) * dir) % 360;   // sweep distance in [0, 360) — fmod is exact
  if (d < 0) d += 360;
  const full = end === start + dir * 360;
  if (!full) {
    const cEnd = (end - start) * dir;
    if (d > cEnd) return -1;                  // beyond the closed final boundary → miss
  }
  let lo = 0, hi = m - 1;
  while (lo < hi) {                           // last k with boundaryOffset(k) ≤ d
    const mid = (lo + hi + 1) >> 1;
    if ((slices[mid].startDeg - start) * dir <= d) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * Point hit-test — the AUTHORITATIVE path: pure cross-product half-plane sign tests, no
 * arc-tangent anywhere (products and subtraction are correctly-rounded IEEE ops; the sign of
 * dx·by − dy·bx is cross-machine deterministic). (dx, dy) is SCREEN-space relative to the
 * center (y grows down). Boundary direction vectors are built with cos/sin — display-anchored
 * constants; the comparison consuming them is the exact cross sign. Convention matches
 * sliceAt: half-open [start, end), final slice closed, wrap-safe. The zero vector has no
 * angle → −1. Points within ~1 ulp of a boundary ray may classify to either side of it
 * (deterministically per machine) — the partition NUMBERS stay exact; only the sub-ulp
 * pointer sliver is ambiguous.
 */
export function sliceAtPoint(slices: readonly PartitionSlice[], dx: number, dy: number): number {
  const m = slices.length;
  if (m === 0 || !Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return -1;
  const start = slices[0].startDeg, end = slices[m - 1].endDeg;
  const dir = end >= start ? 1 : -1;
  const px = dx, py = -dy;                                   // screen → math frame (exact sign flip)
  const sx = Math.cos(start * RAD), sy = Math.sin(start * RAD);
  // sweep-space cross: > 0 ⟺ the rotation u→v runs (0°, 180°) IN the sweep direction.
  const csP = dir * (sx * py - sy * px);
  const dsP = sx * px + sy * py;
  const hP = csP > 0 ? 0 : csP < 0 ? 1 : (dsP > 0 ? 0 : 1);  // P's half: [0°,180°) vs [180°,360°)
  // sign of (sweepDist(P) − sweepDist(boundary at bDeg)) — the pure sign-test comparator.
  const cmp = (bDeg: number): number => {
    const bx = Math.cos(bDeg * RAD), by = Math.sin(bDeg * RAD);
    const csB = dir * (sx * by - sy * bx);
    const dsB = sx * bx + sy * by;
    const hB = csB > 0 ? 0 : csB < 0 ? 1 : (dsB > 0 ? 0 : 1);
    if (hP !== hB) return hP < hB ? -1 : 1;
    const c = dir * (px * by - py * bx);                     // same half → one cross decides
    return c > 0 ? -1 : c < 0 ? 1 : 0;                       // 0 = exactly on the boundary ray
  };
  const full = end === start + dir * 360;
  if (!full) {
    const ce = cmp(end);
    if (ce > 0) return -1;                                   // strictly past the end → miss
    if (ce === 0) return m - 1;                              // exactly on the end → final slice (closed)
  }
  let lo = 0, hi = m - 1;
  while (lo < hi) {                                          // last k with sweepDist(P) ≥ boundary k
    const mid = (lo + hi + 1) >> 1;
    if (cmp(slices[mid].startDeg) >= 0) lo = mid; else hi = mid - 1;
  }
  return lo;
}

/**
 * Display helper: SCREEN-space unit direction of an angle under the family convention
 * ((cos a, −sin a) — y grows down). Display-anchored (cos/sin); never a stored authoritative
 * number.
 */
export function degToVec(angleDeg: number): { dx: number; dy: number } {
  const r = angleDeg * RAD;
  return { dx: Math.cos(r), dy: -Math.sin(r) };
}

/**
 * Explode offset for a slice: unit mid-angle direction × distPx, SCREEN space (y down).
 * Display geometry (cos/sin fine). The exploded HIT-TEST is the caller subtracting this
 * offset from the pointer before sliceAtPoint (§6.3).
 */
export function explodeOffset(slice: PartitionSlice, distPx: number): { dx: number; dy: number } {
  const mid = (slice.startDeg + slice.endDeg) / 2;
  const r = mid * RAD;
  return { dx: Math.cos(r) * distPx, dy: -Math.sin(r) * distPx };
}

/**
 * DISPLAY-GRADE angle of a screen point, in (−180, 180] under the family convention. Built on
 * acos over a sqrt-normalized cosine (sqrt IS correctly rounded; the banned arc-tangent
 * family is not used) — accuracy ~1e-7° near 0°/180°, plenty for labels/tooltips/diagnostics.
 * NOT for authoritative comparisons: the authoritative point path is sliceAtPoint's sign
 * tests. Zero/non-finite input → NaN.
 */
export function angleOfPoint(dx: number, dy: number): number {
  const px = dx, py = -dy;
  const r = Math.sqrt(px * px + py * py);
  if (!(r > 0) || !Number.isFinite(r)) return NaN;
  let c = px / r;
  if (c > 1) c = 1; else if (c < -1) c = -1;
  const a = Math.acos(c) / RAD;                // [0, 180]
  return py >= 0 ? a : -a;
}

/**
 * The tween: lerp CUMULATIVE boundaries (and values) between two partitions of EQUAL length
 * (a retarget with a different slice count/order re-seeds — the caller's job, per §6.2's
 * mid-flight-retarget rule). The lerp form x + (y−x)·t is EXACT when x === y (y−x is exactly
 * 0), so closure and every boundary shared between a and b stay bit-exact at ANY t — the
 * mid-tween closure invariant. t === 0 returns a's numbers bit-exactly, t === 1 returns b's
 * (special-cased: the settle must equal the target partition to the bit). Adjacent slices in
 * the output still SHARE boundary doubles (the same fl expression on shared inputs). t
 * outside [0,1] extrapolates (overshoot easings) — the sharing/closure arguments still hold.
 * Slice identity (index) is taken from the TARGET b.
 */
export function lerpBoundaries(a: readonly PartitionSlice[], b: readonly PartitionSlice[], t: number): PartitionSlice[] {
  if (a.length !== b.length) throw new Error(`lerpBoundaries: slice counts differ (${a.length} vs ${b.length}) — a retarget across different partitions must re-seed from current boundaries`);
  const lerp = (x: number, y: number): number => (t === 1 ? y : x + (y - x) * t);
  const out: PartitionSlice[] = new Array(a.length);
  for (let k = 0; k < a.length; k++) {
    const sa = a[k], sb = b[k];
    out[k] = {
      index: sb.index,
      value: lerp(sa.value, sb.value),
      startDeg: lerp(sa.startDeg, sb.startDeg),
      endDeg: lerp(sa.endDeg, sb.endDeg),
    };
  }
  return out;
}
