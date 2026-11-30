// src/chart-render/table-series.ts — the Table → SeriesCore adapter (DP-5 phase 1): the bridge
// that lets every cartesian XY representation (line/area/step/point-line/columns/scatter…) read
// ARBITRARY non-price data. A bound (x, y) column pair becomes the engine's native series shape —
// cols-only BarStore with o=h=l=c=y (a NaN y cell IS the engine's gap sentinel and splits
// primitive runs), timeAt/idxAt from the x column (uniform fast path, else the gapped binary
// map — the same duality asset-series ships).
//
// X semantics (v1, deliberate): a datetime column (epoch MILLISECONDS, the Table contract)
// converts to the engine's epoch SECONDS; a plain numeric x is passed through AS-IS in the
// engine's second-space — faithful positions/spacing, but the TIME axis will label it
// calendar-wise (the numeric/ordinal X-axis voice is the DESIGN-axes §11.6 general-catalog
// item, sequenced with the bar chart). Dashboards with real time use datetime.
// X must be STRICTLY increasing and gap-free (missing x = no position): the bar-index ordinal
// model requires it; an unsorted scatter cloud is the true-P3 X-free pack, a later slice.
//
// Pure T0 (imports table + the BarStore shape only); node-tested in table-series.test.mjs.

import { NULL_CODE, type CategoricalColumn, bindTable, type Table, type ChannelBinding, type TypeDataSpec, type ChannelSpec, type BindingError, type NumericColumn, type DatetimeColumn } from './table.ts';
import type { BarStore } from './bar-store.ts';
import type { LatticeStream } from './lattice-stream.ts';

/** A channel spec extended with the STORE ROLE its column feeds — how a bound value column maps
 *  into the engine's o/h/l/c store. 'close' = the single-value voice (o=h=l=c); 'high'/'low' =
 *  the band voices (area-range). A spec with high+low and no close derives c = (h+l)/2 (the
 *  read-out/badge/last-price voice; NaN on either side propagates = the gap sentinel, so a
 *  half-missing band row breaks the run on BOTH strokes and the band). */
export interface SeriesChannelSpec extends ChannelSpec {
  readonly storeRole?: 'close' | 'high' | 'low';
  /** Carry this bound column beside the store under series.aux[auxRole] (per-point channels that
   *  are NOT o/h/l/c voices — bubble size, future color codes). One copy; NaN cells pass through
   *  (the consumer owns missing policy — e.g. bubble renders a minimum-radius dot). */
  readonly auxRole?: string;
}
export interface SeriesDataSpec extends TypeDataSpec {
  readonly channels: readonly SeriesChannelSpec[];
  /** Cross-channel PER-ROW ordering contract: these channels must be non-decreasing within
   *  every row (the box five-number min ≤ q1 ≤ median ≤ q3 ≤ max). Rows with a NaN in any
   *  listed channel are HOLES (the gap sentinel — skipped, never judged); violations are
   *  row-sampled LOUD errors, never a silent sort/clamp (charter #7). */
  readonly rowOrder?: readonly string[];
  /** GRID mode (heatmap): rows are LATTICE CELLS (x × y → value), not per-bar points — x
   *  repeats across rows and the adapter reconstructs the (unique-x × unique-y) matrix. */
  readonly grid?: boolean;
  /** GRID mode only — a MESH-cell budget ((W−1)·(H−1) ≤ maxCells) for types that build per-cell
   *  GPU geometry (the surface's index buffer). Absent = no mesh cap (the heatmap: one quad,
   *  cell count irrelevant — only MAX_GRID_DIM applies). Violations are LOUD bind errors. */
  readonly maxCells?: number;
  /** The type owns an IN-PLACE row-mutation door (the box's updateLastBox). Its role/aux columns
   *  are then COPIED at bind, never adopted (S2 seal p1-L4): the zero-copy adoption and a prod
   *  mutation door must never share a column — a caller's retained Float64Array (or a second
   *  chart bound to the same Table) would silently see engine writes. Types without such a door
   *  keep the full zero-copy adoption. Always tiny for mutable types (categorical row counts). */
  readonly inPlaceMutable?: true;
  /** ④ — this type is a CLOUD: rows carry no order of their own, so the adapter SORTS them by x
   *  (stable, ties kept in input order) instead of refusing an unsorted column, and tolerates
   *  DUPLICATE x. Opt-in per type and deliberately narrow: for a line, a path or a step the row
   *  order IS meaning, and those keep the LOUD 'unsorted-x' refusal. Two consequences the door
   *  documents: input order is not preserved (a scatter has no z-order to preserve), and a sort
   *  COPIES the bound columns — the zero-copy adoption cannot survive a reorder without writing
   *  into the caller's arrays. Already-sorted input pays neither. */
  readonly sortX?: true;
}

/** The generic cartesian XY data contract — setTable's default spec (a type with a richer
 *  contract passes its own). */
export const XY_DATA_SPEC: SeriesDataSpec = {
  type: 'xy',
  channels: [
    { channel: 'x', kinds: ['numeric', 'datetime'], required: true },
    { channel: 'y', kinds: ['numeric'], required: true, storeRole: 'close' },
  ],
};

/** The two-value band contract (area-range): lo/hi columns → the store's low/high, c derived
 *  as the mid. A crossed row (hi < lo) renders as data says — never silently swapped. */
export const RANGE_DATA_SPEC: SeriesDataSpec = {
  type: 'xy-range',
  channels: [
    { channel: 'x', kinds: ['numeric', 'datetime'], required: true },
    { channel: 'lo', kinds: ['numeric'], required: true, storeRole: 'low' },
    { channel: 'hi', kinds: ['numeric'], required: true, storeRole: 'high' },
  ],
};

/** The lattice contract (heatmap): one row per CELL. x repeats across levels; y is the level
 *  coordinate; value is the intensity (NaN = a missing cell, styled explicitly — §9.3).
 *  All three channels pin 'finite' (review F7): a ±∞ x/y has no cell position and a ±∞ value
 *  has no colour — loud bind errors; NaN still passes the constraint (missing-cell sentinel —
 *  the bind judges PRESENT values only) and the grid door's own missing-x/-y checks own it. */
export const HEATMAP_DATA_SPEC: SeriesDataSpec = {
  type: 'heatmap-grid',
  grid: true,
  channels: [
    { channel: 'x', kinds: ['numeric', 'datetime'], required: true, constraint: 'finite' },
    { channel: 'y', kinds: ['numeric'], required: true, constraint: 'finite' },
    { channel: 'value', kinds: ['numeric'], required: true, constraint: 'finite' },
  ],
};

/** The CATEGORICAL BAR contract (DP-5 burndown, DESIGN-chart-types-general.md:102): x = a
 *  categorical column (codes+dict — the ordinal axis voice), y = the value. Row order IS the
 *  display order (categories have no natural sort); one bar per category (duplicates are a
 *  LOUD data error — aggregate upstream, never a silent last-wins). */
export const BAR_DATA_SPEC: SeriesDataSpec = {
  type: 'bar-categorical',
  channels: [
    { channel: 'x', kinds: ['categorical'], required: true },
    { channel: 'y', kinds: ['numeric'], required: true, storeRole: 'close' },
  ],
};

/** The BOX PLOT contract (D15, DESIGN-chart-types-general §6.10): categorical x + the
 *  five-number summary AS THE ROW (apichart splits it across figure setters — the recorded
 *  fault). Store mapping is pure roles: min→low, max→high, median→close (c=o=median — the
 *  value voice IS the median), q1/q3 ride aux (the bubble-size channel) — so the l/h band
 *  scan spans the whiskers with zero new autoscale code. ±∞ = LOUD bind errors (finite);
 *  a NaN in any of the five = the row is a HOLE (no box). rowOrder enforces the
 *  five-number ordering per row (LOUD, row-sampled — never a silent repair). */
export const BOX_DATA_SPEC: SeriesDataSpec = {
  type: 'box-categorical',
  inPlaceMutable: true,   // updateLastBox rewrites l/c/o/h + aux.q1/q3 in place → bind copies, never adopts
  rowOrder: ['min', 'q1', 'median', 'q3', 'max'],
  channels: [
    { channel: 'x', kinds: ['categorical'], required: true },
    { channel: 'min', kinds: ['numeric'], required: true, constraint: 'finite', storeRole: 'low' },
    { channel: 'q1', kinds: ['numeric'], required: true, constraint: 'finite', auxRole: 'q1' },
    { channel: 'median', kinds: ['numeric'], required: true, constraint: 'finite', storeRole: 'close' },
    { channel: 'q3', kinds: ['numeric'], required: true, constraint: 'finite', auxRole: 'q3' },
    { channel: 'max', kinds: ['numeric'], required: true, constraint: 'finite', storeRole: 'high' },
  ],
};

/** setTable's per-type spec dispatch (T0 data — the T3 facade indexes it by the CURRENT type).
 *  Types absent here bind through the generic XY contract. */
export const SERIES_DATA_SPECS: Record<string, SeriesDataSpec> = {
  'area-range': RANGE_DATA_SPEC,
  heatmap: HEATMAP_DATA_SPEC,
  bar: BAR_DATA_SPEC,
  box: BOX_DATA_SPEC,
};
// bubble registers its own spec at module-load (bubble-representation.ts) — a T1 spec cannot be
// imported HERE (T0); the registry object is the seam both sides write/read.

/** table-series errors extend the bind vocabulary with the X-order + grid contracts. */
export interface TableSeriesError {
  readonly channel: string;
  readonly code: BindingError['code'] | 'missing-x' | 'unsorted-x'
    | 'missing-y' | 'missing-text' | 'duplicate-cell' | 'duplicate-category' | 'unordered-row' | 'unknown-category' | 'bad-index' | 'bad-shape' | 'irregular-levels' | 'grid-too-wide' | 'grid-too-tall' | 'grid-too-many-cells';
  readonly message: string;
  readonly rows?: readonly number[];
}

/** GPU texture ceiling per grid dimension (WebGPU maxTextureDimension2D baseline). A larger
 *  lattice is a VALIDATED error, never a silently cropped render. */
export const MAX_GRID_DIM = 8192;

/** SURFACE mesh-cell ceiling (review F5). The relief mesh builds (W−1)·(H−1)·6 u32 indices;
 *  the WebGPU maxBufferSize baseline is 256 MiB ⇒ (W−1)(H−1) ≤ 268 435 456 / 24 = 11 184 810
 *  cells. Rounded DOWN to 11 M — past it createBuffer fails ASYNC validation and the tilt view
 *  goes silently blank while flat renders fine. DISTINCT from MAX_GRID_DIM: the heat TEXTURE
 *  ceiling stays 8192 per dim (the heatmap draws one quad — cell count irrelevant); only the
 *  MESH is capped, so an over-cap lattice keeps its flat-only alternative (the heatmap type). */
export const MAX_SURFACE_CELLS = 11_000_000;

/** The engine-facing series a bound table becomes (matches chart/data.ts ChartSeries). */
export interface TableSeries {
  asset: string;
  tf: string;
  sc: number;
  t0: number;
  st: number;
  length: number;
  bars: BarStore;
  vol: Float64Array | null;
  /** Per-point aux channels (auxRole columns) — read by the type's renderPrimitive via scope.aux. */
  aux?: Record<string, Float64Array>;
  priceDecimals: number;
  /** The categorical bar's per-bar labels (row order, length n) — presence FLIPS the X axis
   *  to the ordinal voice (render/time-axis-3d) and titles hits/mirror rows by category. */
  categories?: readonly string[];
  /** D16-full: the live ring behind a STREAMING heat lattice (setHeatGrid) — the heatmap
   *  representation reads it FIRST (values = stream.values f32 zero-copy, uploads gated by
   *  (gridId, writes)); absent on the static table path (aux.heatValues, WeakMap-versioned). */
  heatStream?: LatticeStream;
  timeAt: (i: number) => number;
  idxAt: (sec: number) => number;
}

export type TableSeriesResult =
  | { readonly ok: true; readonly series: TableSeries }
  | { readonly ok: false; readonly errors: readonly TableSeriesError[] };

const ERROR_SAMPLE_CAP = 8;

/**
 * Bind a table's (x, y) channels and build the engine series. Validation happens ONCE here
 * (spec kinds/constraints via bindTable + the X order contract); the render loop never re-checks.
 */
/**
 * ④ — order a CLOUD's rows by x, stably. Returns the SAME record untouched when the column is
 * already non-decreasing, so the common case pays one O(N) scan and keeps the zero-copy
 * adoption; otherwise every bound numeric column is rewritten into a permuted COPY (adoption
 * and a reorder cannot coexist — permuting in place would rewrite the caller's own arrays, the
 * same hazard `inPlaceMutable` exists for).
 * The sort is STABLE — rows sharing an x keep their input order, the only sense in which a
 * cloud's input order is preserved. It is doubly so: the sort key is (x, then index), AND
 * TypedArray sort is spec-stable since ES2019. The explicit index term is deliberate belt: a
 * mutation battery showed that removing it changes nothing on any current engine, which is
 * exactly why leaving it in is free and makes the intent legible instead of inherited.
 * NaN x rows sort to the TAIL and are left for the missing-x check to report; sorting must not
 * turn a data error into a silent reordering. The permutation is RETURNED for exactly that
 * reason: an error the caller reads must name the caller's OWN row, and after a sort the
 * position a validator sees is no longer the row the caller wrote.
 * The permutation itself is a Uint32Array sorted in place — a 1M-point cloud has no business
 * materialising a JS array of boxed indices first.
 * EVERY column moves, categorical included: only its `codes` are positional (the dict is a
 * order-free lookup), so permuting those keeps the row intact. Passing a categorical channel
 * through unmoved would desync it from its own row the first time a cloud spec grows one —
 * neither scatter nor bubble has one today, which is precisely why the hazard would ship
 * silently.
 */
function sortRowsByX(bound: Record<string, NumericColumn | DatetimeColumn | CategoricalColumn>, n: number): {
  columns: Record<string, NumericColumn | DatetimeColumn | CategoricalColumn>;
  /** sorted position → the caller's own row index; null when nothing moved. */
  order: Uint32Array | null;
} {
  const xs = (bound.x as NumericColumn | DatetimeColumn).values;
  let sorted = true;
  for (let i = 1; i < n; i++) if (!(xs[i] >= xs[i - 1])) { sorted = false; break; }   // NaN ⇒ false ⇒ we sort, and the tail check reports it
  if (sorted) return { columns: bound, order: null };
  const idx = new Uint32Array(n);
  for (let i = 0; i < n; i++) idx[i] = i;
  idx.sort((a, b) => {
    const va = xs[a], vb = xs[b];
    if (Number.isNaN(va)) return Number.isNaN(vb) ? a - b : 1;   // NaN to the tail, then by input order
    if (Number.isNaN(vb)) return -1;
    return va === vb ? a - b : va - vb;                          // the (x, index) key
  });
  const out: Record<string, NumericColumn | DatetimeColumn | CategoricalColumn> = {};
  for (const k in bound) {
    const col = bound[k];
    if (col.kind === 'categorical') {
      const codes = new Uint32Array(n);
      for (let i = 0; i < n; i++) codes[i] = col.codes[idx[i]];
      out[k] = { ...col, codes };
      continue;
    }
    const src = (col as NumericColumn | DatetimeColumn).values;
    const dst = new Float64Array(n);
    for (let i = 0; i < n; i++) dst[i] = src[idx[i]];
    out[k] = { ...(col as NumericColumn | DatetimeColumn), values: dst };
  }
  return { columns: out, order: idx };
}

export function tableSeries(table: Table, binding: ChannelBinding, opts: { spec?: SeriesDataSpec; asset?: string; tf?: string; priceDecimals?: number } = {}): TableSeriesResult {
  const spec = opts.spec ?? XY_DATA_SPEC;
  const bound = bindTable(table, spec, binding);
  if (!bound.ok) return { ok: false, errors: bound.errors };
  // Cross-channel per-row ordering (spec.rowOrder — the box five-number): judged BEFORE the x
  // dispatch so both the numeric and the categorical paths carry the same contract. A NaN in
  // any listed channel makes the row a HOLE (skipped); a violation is a LOUD sampled error.
  if (spec.rowOrder && spec.rowOrder.length > 1) {
    const cols: Float64Array[] = [];
    for (const chName of spec.rowOrder) {
      const col = bound.bound[chName];
      if (col && col.kind !== 'categorical') cols.push((col as NumericColumn | DatetimeColumn).values);
    }
    if (cols.length === spec.rowOrder.length) {
      const bad: number[] = [];
      const nRows = table.rowCount;
      for (let i = 0; i < nRows && bad.length < ERROR_SAMPLE_CAP; i++) {
        let hole = false;
        for (const v of cols) if (Number.isNaN(v[i])) { hole = true; break; }
        if (hole) continue;
        for (let k = 1; k < cols.length; k++) if (!(cols[k][i] >= cols[k - 1][i])) { bad.push(i); break; }
      }
      if (bad.length) {
        return { ok: false, errors: [{ channel: spec.rowOrder.join('≤'), code: 'unordered-row', rows: bad, message: `rows must satisfy ${spec.rowOrder.join(' ≤ ')} (violated at row${bad.length > 1 ? 's' : ''} ${bad.join(', ')}${bad.length === ERROR_SAMPLE_CAP ? ', …' : ''}) — the chart never silently sorts or clamps a summary` }] };
      }
    }
  }
  if (spec.grid) return gridSeries(table, bound.bound as Record<string, NumericColumn | DatetimeColumn>, spec, opts);
  if (bound.bound.x.kind === 'categorical') return categoricalSeries(table, bound.bound, spec, opts);
  // ④ — a CLOUD may arrive in any order. Only the types that opt in (scatter/bubble) sort; for a
  // line or a path the row order IS meaning, so those keep the LOUD 'unsorted-x' refusal.
  const cloud = spec.sortX ? sortRowsByX(bound.bound, table.rowCount) : null;
  const columns = cloud ? cloud.columns : bound.bound;
  const xCol = columns.x as NumericColumn | DatetimeColumn;

  // x-side, ONE fused read-only pass (scale-optim S2 — the W1 ingest wall): missing cells +
  // strict order + uniformity vs the deterministic sampled-median step, straight off the RAW
  // column. The pre-S2 shape ran FOUR O(N) passes with two O(N)-byte allocations (an eager
  // ms→sec conversion copy + a full adjacent-delta array SORTED for the median) — ~2 s and
  // 1.6 GB of churn on a 100M-point setTable. Now a uniform series retains NO x array at all
  // (closed-form accessors over t0/st), and a gapped one ADOPTS the raw column, converting
  // datetime ms → engine seconds per accessor read (exact at any realistic epoch spacing).
  const n = table.rowCount;
  const fused = fusedXSummary(xCol.values, n, xCol.kind === "datetime", !!spec.sortX);
  if (!fused.ok) {
    // ④ — the validator scanned SORTED positions; the caller only ever knew its own row order,
    // so a reported row must be translated back through the permutation. Without this a cloud
    // with both an out-of-order x and a missing cell blames a row that was perfectly fine.
    const back = cloud && cloud.order ? (i: number) => (cloud.order as Uint32Array)[i] : (i: number) => i;
    const missing = fused.missing.map(back), unsorted = fused.unsorted.map(back);
    if (missing.length) {
      return { ok: false, errors: [{ channel: 'x', code: 'missing-x', rows: missing, message: `x column "${xCol.name}" has missing cells at row${missing.length > 1 ? 's' : ''} ${missing.join(', ')}${missing.length === ERROR_SAMPLE_CAP ? ', …' : ''} — every point needs a position` }] };
    }
    return { ok: false, errors: [{ channel: 'x', code: 'unsorted-x', rows: unsorted, message: `x column "${xCol.name}" must be strictly increasing (violated at row${unsorted.length > 1 ? 's' : ''} ${unsorted.join(', ')}${unsorted.length === ERROR_SAMPLE_CAP ? ', …' : ''}) — the ordinal series model positions by sorted x` }] };
  }

  return { ok: true, series: seriesShell(fused.x, rolesToBars(columns, spec, n), auxOf(columns, spec), opts) };
}

/** The x-side summary the fused validation pass produces (S2): a UNIFORM series retains no x
 *  array at all — `timeAt`/`idxAt` are O(1) closed forms over (t0, st); a GAPPED one adopts the
 *  raw column (`msToSec` marks a datetime column — the accessors convert per read). */
interface XSummary {
  n: number;
  t0: number;               // first x, engine seconds
  st: number;               // the (sampled-)median adjacent step, engine seconds
  uniform: boolean;
  xs: Float64Array | null;  // gapped only: the ADOPTED raw x column (null when uniform)
  msToSec: boolean;         // gapped datetime: divide by 1000 at every accessor read
}

/** Deterministic sampled-median cap: n−1 ≤ this → EVERY adjacent delta (exact — the pre-S2
 *  behavior the small-n tests pin); above it, this many deltas at a fixed fractional stride. */
const X_MEDIAN_SAMPLE_CAP = 4096;

function fusedXSummary(raw: Float64Array, n: number, msToSec: boolean, allowTies = false):
  | { ok: true; x: XSummary }
  | { ok: false; missing: number[]; unsorted: number[] } {
  // (a) the sampled-median ADJACENT step. Deltas are between CONSECUTIVE rows (sampled pairs at
  // a stride, never a long-range difference), sorted in a ≤32 KB scratch; NaN deltas sort to the
  // tail exactly as the full sort did. Small n (n−1 ≤ the cap) reproduces the old median index
  // byte-for-byte; above it the sample is deterministic (fixed fractional stride from the first
  // delta — the exact last delta may fall between sample points, immaterial to a median).
  let stRaw = 1;
  if (n > 1) {
    const m = Math.min(n - 1, X_MEDIAN_SAMPLE_CAP);
    const deltas = new Float64Array(m);
    const stride = (n - 1) / m;
    for (let k = 0; k < m; k++) { const i = Math.min(n - 2, Math.floor(k * stride)); deltas[k] = raw[i + 1] - raw[i]; }
    deltas.sort();
    stRaw = deltas[Math.floor((m - 1) / 2)] || 1;
  }
  // (b) THE pass: missing + strict order + uniformity, on the raw values. Order is judged on
  // adjacent RAW values — for a datetime column that is equivalent to the old converted-seconds
  // comparison at any realistic epoch (ms deltas ≥ 1 dwarf the /1000 rounding), and MORE LENIENT
  // exactly where two DISTINCT sub-µs-spaced ms would have collapsed to one f64 second (the old
  // converted comparison rejected those as unsorted ties; genuinely-increasing raw data now
  // binds — unreachable for integer-ms epochs; S2 review p1-L1). Datetime medians/uniformity run
  // in raw-ms space with ONE final /1000 (vs the old per-element-converted deltas) and the gapped
  // idxAt tie-break probes in ms space — both diverge from the old shape only at sub-µs scales
  // with no reachable consumer (p1-L2/L3). Unsorted samples are only reported when no missing
  // cells exist (the old two-pass report order), so the NaN-adjacent guard below never changes
  // an observable report.
  const missing: number[] = [];
  const unsorted: number[] = [];
  let uniform = stRaw > 0;
  if (n > 0 && Number.isNaN(raw[0])) missing.push(0);
  for (let i = 1; i < n; i++) {
    const v = raw[i], p = raw[i - 1];
    if (Number.isNaN(v)) { if (missing.length < ERROR_SAMPLE_CAP) missing.push(i); uniform = false; continue; }
    if (Number.isNaN(p)) { uniform = false; continue; }
    if (!(allowTies ? v >= p : v > p) && unsorted.length < ERROR_SAMPLE_CAP) unsorted.push(i);   // ④: a CLOUD may repeat an x
    if (v - p !== stRaw) uniform = false;
  }
  if (missing.length || unsorted.length) return { ok: false, missing, unsorted };
  const t0 = n ? (msToSec ? raw[0] / 1000 : raw[0]) : 0;
  return {
    ok: true,
    x: uniform
      ? { n, t0, st: msToSec ? stRaw / 1000 : stRaw, uniform: true, xs: null, msToSec: false }
      : { n, t0, st: msToSec ? stRaw / 1000 : stRaw, uniform: false, xs: raw, msToSec },
  };
}

/** The value columns, mapped by STORE ROLE — ADOPTED zero-copy (scale-optim S2, the W2 heap
 *  wall: this used to copy every column per bind, ~800 MB and a full pass at the 100M bench).
 *  Ownership already chains: a caller's Float64Array transferred ownership at the column
 *  builder (table.ts — "the caller must not mutate"; plain arrays were copied into fresh ones
 *  there), so the store rides the SAME arrays the table holds: close → o=h=l=c aliases (the
 *  derived close-store shape), high/low → the band voices, c derived as the mid ONLY when close
 *  is absent (a genuinely new column). Engine mutation seams (the box setRow door, the live
 *  debug tick) therefore write memory the ENGINE owns — re-binding the SAME Table object after
 *  such mutations sees them; build a fresh table for a fresh snapshot.
 *  Shared by the numeric/datetime and the categorical x paths. */
function rolesToBars(boundCols: Record<string, NumericColumn | DatetimeColumn | CategoricalColumn>, spec: SeriesDataSpec, n: number): BarStore {
  const roles: { close?: Float64Array; high?: Float64Array; low?: Float64Array } = {};
  for (const ch of spec.channels) {
    if (!ch.storeRole) continue;
    const col = boundCols[ch.channel];
    if (col && col.kind !== 'categorical') roles[ch.storeRole] = (col as NumericColumn | DatetimeColumn).values;
  }
  // An in-place-mutable type (spec.inPlaceMutable — the box) COPIES its role columns: its prod
  // mutation door writes them, and adoption must never share a written column with the caller.
  const own = spec.inPlaceMutable ? (a: Float64Array) => new Float64Array(a) : (a: Float64Array) => a;
  let c: Float64Array;
  if (roles.close) c = own(roles.close);
  else if (roles.high && roles.low) {
    c = new Float64Array(n);
    for (let i = 0; i < n; i++) c[i] = (roles.high[i] + roles.low[i]) / 2;   // NaN on either side propagates = gap
  } else {
    throw new Error(`table-series: spec "${spec.type}" binds no close and no high+low pair — a value role set is the spec author's contract`);
  }
  const h = roles.high ? own(roles.high) : c;
  const l = roles.low ? own(roles.low) : c;
  return { o: c, h, l, c, vol: null, length: n, __barStore: true };
}

/** Aux channels (auxRole columns), ADOPTED like the store roles (S2) — or copied for an
 *  in-place-mutable type (updateLastBox writes aux.q1/q3), shared by both x paths. */
function auxOf(boundCols: Record<string, NumericColumn | DatetimeColumn | CategoricalColumn>, spec: SeriesDataSpec): Record<string, Float64Array> | undefined {
  let aux: Record<string, Float64Array> | undefined;
  for (const ch of spec.channels) {
    if (!ch.auxRole) continue;
    const col = boundCols[ch.channel];
    if (col && col.kind !== 'categorical') {
      const v = (col as NumericColumn | DatetimeColumn).values;
      (aux ??= {})[ch.auxRole] = spec.inPlaceMutable ? new Float64Array(v) : v;
    }
  }
  return aux;
}

/**
 * The CATEGORICAL-X path (the bar chart): xs = row indices (0..n−1 — uniform st=1, so
 * timeAt(i)=i and idxAt(sec)=round(sec) come free from seriesShell), the dict rides the
 * series as per-bar `categories` (the ordinal voice's source). Row order is display order —
 * unsorted-x can never fire; instead the contracts are NULL_CODE cells (every bar needs a
 * category) and duplicate codes (one bar per category, LOUD — never a silent last-wins).
 */
function categoricalSeries(table: Table, boundCols: Record<string, NumericColumn | DatetimeColumn | CategoricalColumn>, spec: SeriesDataSpec, opts: { asset?: string; tf?: string; priceDecimals?: number }): TableSeriesResult {
  const xCol = boundCols.x as CategoricalColumn;
  const n = table.rowCount;
  const missing: number[] = [];
  const dupes: number[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < n; i++) {
    const code = xCol.codes[i];
    if (code === NULL_CODE) { if (missing.length < ERROR_SAMPLE_CAP) missing.push(i); continue; }
    if (seen.has(code)) { if (dupes.length < ERROR_SAMPLE_CAP) dupes.push(i); }
    else seen.add(code);
  }
  if (missing.length) {
    return { ok: false, errors: [{ channel: 'x', code: 'missing-x', rows: missing, message: `x column "${xCol.name}" has missing categories at row${missing.length > 1 ? 's' : ''} ${missing.join(', ')}${missing.length === ERROR_SAMPLE_CAP ? ', …' : ''} — every bar needs a category` }] };
  }
  if (dupes.length) {
    return { ok: false, errors: [{ channel: 'x', code: 'duplicate-category', rows: dupes, message: `x column "${xCol.name}" repeats a category at row${dupes.length > 1 ? 's' : ''} ${dupes.join(', ')}${dupes.length === ERROR_SAMPLE_CAP ? ', …' : ''} — one bar per category (aggregate upstream, the chart never silently merges)` }] };
  }
  const categories: string[] = new Array(n);
  for (let i = 0; i < n; i++) categories[i] = xCol.dict[xCol.codes[i]];
  // xs = row indices 0..n−1 by construction — the trivially-uniform summary, no array retained (S2)
  return { ok: true, series: seriesShell({ n, t0: 0, st: 1, uniform: true, xs: null, msToSec: false }, rolesToBars(boundCols, spec, n), auxOf(boundCols, spec), opts, categories) };
}

/**
 * The GRID path (heatmap): rows are lattice cells — reconstruct the (unique-x × unique-y)
 * matrix. The series' bars are the UNIQUE x columns (the ordinal axis works untouched); every
 * bar's l/h spans the whole level band ± half a level pitch (autoscale shows the full map);
 * the matrix rides `aux` as { heatValues: Float64Array(W·H) row-major, heatLevels:
 * Float64Array(H) } — no engine-type change, the same channel bubble's size uses.
 * Contracts (validated ONCE here): x/y present per cell · levels UNIFORMLY spaced (an
 * irregular lattice would put a per-fragment level search in the shader — a later mode, not a
 * silent wrong render) · one row per cell · both dims ≤ MAX_GRID_DIM (the texture ceiling) ·
 * mesh cells ≤ spec.maxCells when the spec pins one (the surface's index-buffer budget, F5).
 * A NaN value is a MISSING CELL (kept — §9.3 styles it explicitly).
 */
function gridSeries(table: Table, bound: Record<string, NumericColumn | DatetimeColumn>, spec: SeriesDataSpec, opts: { asset?: string; tf?: string; priceDecimals?: number }): TableSeriesResult {
  const xCol = bound.x, yCol = bound.y, vCol = bound.value;
  const n = table.rowCount;
  const msToSec = xCol.kind === 'datetime';
  const missX: number[] = [], missY: number[] = [];
  for (let i = 0; i < n; i++) {
    if (Number.isNaN(xCol.values[i]) && missX.length < ERROR_SAMPLE_CAP) missX.push(i);
    if (Number.isNaN(yCol.values[i]) && missY.length < ERROR_SAMPLE_CAP) missY.push(i);
  }
  if (missX.length) return { ok: false, errors: [{ channel: 'x', code: 'missing-x', rows: missX, message: `x column "${xCol.name}" has missing cells at row${missX.length > 1 ? 's' : ''} ${missX.join(', ')} — every lattice cell needs a column coordinate` }] };
  if (missY.length) return { ok: false, errors: [{ channel: 'y', code: 'missing-y', rows: missY, message: `y column "${yCol.name}" has missing cells at row${missY.length > 1 ? 's' : ''} ${missY.join(', ')} — every lattice cell needs a level coordinate` }] };

  const uniq = (values: ArrayLike<number>, convert: (v: number) => number): Float64Array => {
    const set = new Set<number>();
    for (let i = 0; i < n; i++) set.add(convert(values[i]));
    return Float64Array.from(set).sort();
  };
  const ux = uniq(xCol.values, msToSec ? (v) => v / 1000 : (v) => v);
  const uy = uniq(yCol.values, (v) => v);
  const W = ux.length, H = uy.length;
  if (W > MAX_GRID_DIM) return { ok: false, errors: [{ channel: 'x', code: 'grid-too-wide', message: `heatmap lattice is ${W} columns wide — the GPU texture ceiling is ${MAX_GRID_DIM}` }] };
  if (H > MAX_GRID_DIM) return { ok: false, errors: [{ channel: 'y', code: 'grid-too-tall', message: `heatmap lattice is ${H} levels tall — the GPU texture ceiling is ${MAX_GRID_DIM}` }] };
  // F5 — the MESH budget (spec-pinned: surface only). LOUD here, never a silent blank under
  // tilt: past the cap the (W−1)(H−1)·6 u32 index buffer exceeds WebGPU's 256 MiB maxBufferSize
  // and createBuffer fails ASYNC validation (flat keeps rendering — the worst failure shape).
  if (spec.maxCells != null && (W - 1) * (H - 1) > spec.maxCells) {
    return { ok: false, errors: [{ channel: 'value', code: 'grid-too-many-cells', message: `${spec.type} lattice has ${(W - 1) * (H - 1)} mesh cells (${W}×${H} nodes) — the relief mesh budget is ${spec.maxCells} cells (the index buffer would exceed the GPU's 256 MiB buffer ceiling); render this lattice flat with the heatmap type instead` }] };
  }

  // uniform-level contract (relative tolerance — float lattices from arithmetic are fine)
  if (H > 2) {
    const pitch0 = uy[1] - uy[0];
    const span = Math.abs(uy[H - 1] - uy[0]);
    for (let i = 2; i < H; i++) {
      if (Math.abs((uy[i] - uy[i - 1]) - pitch0) > span * 1e-9) {
        return { ok: false, errors: [{ channel: 'y', code: 'irregular-levels', message: `heatmap levels must be uniformly spaced (level ${i} steps ${uy[i] - uy[i - 1]}, expected ${pitch0}) — an irregular lattice is a later mode, never a silently distorted render` }] };
      }
    }
  }

  const xIdx = new Map<number, number>(), yIdx = new Map<number, number>();
  for (let i = 0; i < W; i++) xIdx.set(ux[i], i);
  for (let i = 0; i < H; i++) yIdx.set(uy[i], i);
  const values = new Float64Array(W * H).fill(NaN);
  const seen = new Uint8Array(W * H);
  const dups: number[] = [];
  for (let i = 0; i < n; i++) {
    const col = xIdx.get(msToSec ? xCol.values[i] / 1000 : xCol.values[i])!;
    const row = yIdx.get(yCol.values[i])!;
    const at = row * W + col;
    if (seen[at]) { if (dups.length < ERROR_SAMPLE_CAP) dups.push(i); continue; }
    seen[at] = 1;
    values[at] = vCol.values[i];
  }
  if (dups.length) return { ok: false, errors: [{ channel: 'value', code: 'duplicate-cell', rows: dups, message: `duplicate lattice cell${dups.length > 1 ? 's' : ''} at row${dups.length > 1 ? 's' : ''} ${dups.join(', ')} — one row per (x, y) cell` }] };

  const pitch = H > 1 ? uy[1] - uy[0] : 1;                 // single-level map: an arbitrary-but-defined 1.0 band
  const yLo = (H ? uy[0] : 0) - pitch / 2, yHi = (H ? uy[H - 1] : 0) + pitch / 2;
  const c = new Float64Array(W).fill((yLo + yHi) / 2);
  const h = new Float64Array(W).fill(yHi);
  const l = new Float64Array(W).fill(yLo);
  const bars: BarStore = { o: c, h, l, c, vol: null, length: W, __barStore: true };
  const aux: Record<string, Float64Array> = { heatValues: values, heatLevels: Float64Array.from(uy) };
  return { ok: true, series: seriesShell(localXSummary(ux, W), bars, aux, opts) };
}

/** The x-summary for a LOCALLY-built engine-seconds axis (the grid paths' unique-x columns —
 *  strictly increasing, NaN-free, ≤ MAX_GRID_DIM by construction; a fused-pass refusal here
 *  would be a builder bug, never a data error). */
function localXSummary(xs: Float64Array, n: number): XSummary {
  const fused = fusedXSummary(xs, n, false);
  if (!fused.ok) throw new Error('table-series: a locally-built axis must be strictly increasing and NaN-free (builder bug)');
  return fused.x;
}

/** D16-full: the STREAMING lattice series — the ring IS the storage (values live in
 *  stream.values, f32, ring-physical; the representation's stream mode reads them zero-copy
 *  and uploads by (gridId, writes)). X = logical column indices 0..W−1 (bar space, the
 *  window repaints in place; a time-per-column map is a scoped-out later knob); bars carry
 *  the level band on l/h (autoscale frames the map — the gridSeries contract); aux carries
 *  heatLevels ONLY (heatValues would freeze a copy — the ring is the one source). */
export function gridStreamSeries(stream: LatticeStream, level0: number, pitch: number, opts: { asset?: string; tf?: string; priceDecimals?: number } = {}): TableSeries {
  const W = stream.W, H = stream.H;
  const levels = new Float64Array(H);
  for (let i = 0; i < H; i++) levels[i] = level0 + i * pitch;
  const yLo = level0 - pitch / 2, yHi = levels[H - 1] + pitch / 2;
  const c = new Float64Array(W).fill((yLo + yHi) / 2);
  const h = new Float64Array(W).fill(yHi);
  const l = new Float64Array(W).fill(yLo);
  const bars: BarStore = { o: c, h, l, c, vol: null, length: W, __barStore: true };
  // x = logical column indices 0..W−1 — the trivially-uniform summary, no array built (S2)
  const series = seriesShell({ n: W, t0: 0, st: 1, uniform: true, xs: null, msToSec: false }, bars, { heatLevels: levels }, opts);
  series.heatStream = stream;
  // the scrolling window's X voice: RELATIVE column labels (−(W−1) … 0, newest = 0) — they
  // stay TRUE under every append with zero churn (absolute logical indices would need a
  // re-label per append; synthetic epoch DATES lied — the D16 p1 LOW). The categorical
  // presence flips the axis to the ordinal voice (the D15 mechanism, shipped).
  series.categories = Array.from({ length: W }, (_, i) => String(i - (W - 1)));
  return series;
}

/** The engine-series shell around a positioned x column: uniform vs gapped time map (st = the
 *  MEDIAN step, gap-robust — the asset-series duality) + identity fields. Shared by the point
 *  path and the grid path. */
function seriesShell(x: XSummary, bars: BarStore, aux: Record<string, Float64Array> | undefined, opts: { asset?: string; tf?: string; priceDecimals?: number }, categories?: readonly string[]): TableSeries {
  // S2: the x semantics arrive PRE-COMPUTED by the fused pass (the old shell re-derived them
  // here with an O(N)-alloc full delta sort + an O(N) uniformity scan — the biggest single
  // slice of the W1 wall). A uniform series carries NO x array (closed forms over t0/st); a
  // gapped one reads the ADOPTED raw column, converting datetime ms per read (`p` below probes
  // in the column's OWN units — ×1000 is order-preserving, so the binary search is exact).
  const { n, t0, st, uniform, xs, msToSec } = x;
  const idxAtGapped = (sec: number) => {
    if (!n) return 0;
    const a = xs as Float64Array;
    const p = msToSec ? sec * 1000 : sec;
    if (p <= a[0]) return 0;
    // ④ — `>` not `>=`: with a DUPLICATED last x the old early-out returned the LAST occurrence
    // while every other tie resolves to the FIRST (the lower_bound below lands on it). One extra
    // binary search in the exact-last-x case buys one rule for the whole column. Byte-identical
    // on a strictly-increasing series, where the search returns n−1 anyway.
    if (p > a[n - 1]) return n - 1;
    let lo = 0, hi = n - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < p) lo = m + 1; else hi = m; }
    return (lo > 0 && Math.abs(a[lo - 1] - p) <= Math.abs(a[lo] - p)) ? lo - 1 : lo;
  };
  const priceDecimals = opts.priceDecimals ?? 2;
  return {
    asset: opts.asset ?? 'table', tf: opts.tf ?? '1d', sc: Math.pow(10, priceDecimals),
    t0, st, length: n, bars, vol: null, aux, priceDecimals,
    ...(categories ? { categories } : {}),
    timeAt: uniform
      ? (i: number) => t0 + i * st
      : (msToSec ? (i: number) => (xs as Float64Array)[i] / 1000 : (i: number) => (xs as Float64Array)[i]),
    idxAt: uniform
      ? (sec: number) => { if (!n) return 0; const i = Math.round((sec - t0) / st); return Number.isNaN(i) ? 0 : (i <= 0 ? 0 : (i >= n ? n - 1 : i)); }
      : idxAtGapped,
  };
}
