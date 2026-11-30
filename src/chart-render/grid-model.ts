// src/chart-render/grid-model.ts — the datagrid SIZING/SPAN/WINDOW model (DESIGN-chart-types
// §6.6 D11): the pure half SHARED by both density routes (the virtualized DOM table and the
// later P5 matrix). Mined from apichart's DataGrid as SEMANTICS only — per-column widths,
// content-driven sizing, cell spans — never its data structures (object-per-cell + linear
// `find` is the recorded O(N²) anti-pattern; everything here is SoA typed arrays + maps
// bounded by the DECLARED span area).
//
//   • Sizing is content-driven through an INJECTED measure fn (measure(text) → px): the DOM
//     half injects a canvas measurer, tests inject char-count×k — text measurement itself is
//     quarantined display-side (this module stays T0-pure). Big tables are sized on a
//     DETERMINISTIC row sample (sizingSampleRows — first/last always included), never O(R·C)
//     full measurement (apichart's full-cell re-measure wall). KNOWN LIMIT: a wide value
//     strictly interior to a > cap table can miss the stride and under-size its column — the
//     DOM half must ellipsize/overflow gracefully, never assume exact fit (D11 p1).
//   • Row geometry: uniform height (closed-form, O(1) lookups) or a per-row heights array
//     (PREFIX-SUM offsets + binary search — O(log R) windowOf; heights are immutable per
//     build, so prefix sums suffice — the Fenwick upgrade only matters if heights ever
//     mutate in place).
//   • The density ROUTER keys on what the SCREEN holds (max simultaneously-visible cells ×
//     content class × live-update rate), never total cells — a 10⁶×3 text table is routine
//     DOM, a 200×200 all-visible numeric matrix is GPU. routeWithHysteresis widens every
//     threshold ±15% in favour of the PREVIOUS route so a boundary case cannot flip-flop.
//   • French cell voice: numeric = formatQty (U+202F thousands — imported, never duplicated);
//     datetime = jj/mm/aaaa (UTC parts, no Intl — locale data varies per host, this must be
//     byte-deterministic); categorical = its dict string ('' for NULL_CODE).
//
// Pure T0 (no DOM, no ambient globals), node-tested in grid-model.test.mjs.

import { NULL_CODE, columnOf, tableOf, type Table, type TableColumn } from './table.ts';
import { formatQty, formatQtyFixed } from './interaction-registry.ts';

// ── columns: descriptors → resolved layout ──────────────────────────────────────────────────

export type GridAlign = 'left' | 'right';

/** Caller-facing column descriptor: `key` names a table column; width/align are optional
 *  overrides (absent ⇒ content-driven width, kind-driven align). */
export interface GridColumnSpec {
  readonly key: string;
  readonly title: string;
  readonly width?: number;
  readonly align?: GridAlign;
  /** Numeric cells only: EXACT decimals (formatQtyFixed — a price column keeps its cents).
   *  Absent = the family compact voice (formatQty: ≥100 rounds to integer — the documented
   *  read-out stance, fine for volumes/counts, wrong for prices: set decimals there). */
  readonly decimals?: number;
}

/** A resolved column: pixel width + alignment + its bound table column. `numeric` covers
 *  datetime too (both are right-aligned tabular figures — the FONT_NUM class). */
export interface GridColumnLayout {
  readonly key: string;
  readonly title: string;
  readonly width: number;
  readonly align: GridAlign;
  readonly numeric: boolean;
  /** The spec's fixed-decimals knob, carried so the DOM half voices cells EXACTLY as sized. */
  readonly decimals?: number;
  readonly col: TableColumn;
}

/** Horizontal cell padding the sizing adds on EACH side — keep in sync with the `.dgrid-td`
 *  padding in chart.css (the DOM half renders at exactly this inset). */
export const CELL_PAD_X = 12;

/** Content-driven sizing measures at most this many rows (deterministic sample). */
export const SIZING_SAMPLE_CAP = 512;

/** The deterministic sizing sample — TOTAL over cap (D11 p6/p7): R ≤ 0 → []; floor(cap) ≤ 1
 *  (incl. cap 1, NaN, negative) → [0] — the honest single sample, R-1 NOT included there;
 *  otherwise all rows when R ≤ floor(cap), else floor(cap) stride-spaced indices including
 *  0 AND R-1, strictly increasing (the stride exceeds 1 when R > floor(cap)). */
export function sizingSampleRows(rowCount: number, cap: number = SIZING_SAMPLE_CAP): number[] {
  if (rowCount <= 0) return [];
  // D11 p5+p6 LOW: the exported primitive is TOTAL — cap 1 divided by zero → a [NaN] sample,
  // and a fractional/NaN cap ≥ 2 raw-threw RangeError at new Array(). A fractional cap floors
  // (2.5 → 2), anything not > 1 (incl. NaN) collapses to the honest [0]. The OPTION door in
  // buildGridModel stays LOUD (API discipline); the pure helper never throws (pure-fn
  // discipline — the anticipated direct P5-matrix caller gets defined behavior).
  const n = Math.floor(cap);
  if (!(n > 1)) return [0];
  if (rowCount <= n) return Array.from({ length: rowCount }, (_, i) => i);
  const out = new Array<number>(n);
  for (let i = 0; i < n; i++) out[i] = Math.floor((i * (rowCount - 1)) / (n - 1));
  return out;
}

// ── cell text (the French display voice) ────────────────────────────────────────────────────

const pad2 = (n: number): string => (n < 10 ? '0' + n : String(n));

/** Datetime cell voice: jj/mm/aaaa from UTC parts (NaN = missing → '—'). No Intl — host
 *  locale data would break byte-determinism; Date UTC getters are pure computation. */
export function formatDateCell(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms);
  // D11 p1 MED: a FINITE ms beyond Date's ±8.64e15 range builds an Invalid Date whose UTC
  // getters return NaN — the cell then read the literal "NaN/NaN/NaN" instead of the hole
  // (the realistic trigger is unit confusion upstream: nanoseconds where ms were meant).
  if (Number.isNaN(d.getTime())) return '—';
  return `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
}

/** One cell's display text: numeric → formatQty (French U+202F grouping; `decimals` routes
 *  the fixed tabular voice instead), datetime → jj/mm/aaaa, categorical → dict string (''
 *  when NULL_CODE = missing). */
export function cellTextAt(col: TableColumn, row: number, decimals?: number): string {
  if (col.kind === 'categorical') {
    const code = col.codes[row];
    return code === NULL_CODE ? '' : col.dict[code];
  }
  return col.kind === 'datetime' ? formatDateCell(col.values[row])
    : decimals != null ? formatQtyFixed(col.values[row], decimals)
    : formatQty(col.values[row]);
}

// ── cell spans (apichart setCellContent semantics — never object-per-cell) ──────────────────

export interface GridSpan {
  readonly row: number;
  readonly col: number;
  readonly rowSpan: number;
  readonly colSpan: number;
}

/** What a (row, col) cell is under the span map: its own cell, a span's top-left ANCHOR
 *  (carries the merged extent), or COVERED by another cell's span (layout skips it). */
export type CellCover =
  | { readonly kind: 'plain' }
  | { readonly kind: 'anchor'; readonly rowSpan: number; readonly colSpan: number }
  | { readonly kind: 'covered'; readonly anchorRow: number; readonly anchorCol: number };

/** Resolved span lookup: packed (row·colCount + col) → span index. Memory is bounded by the
 *  DECLARED span area (anchors + covered cells), never rowCount×colCount. */
export interface ResolvedSpans {
  readonly anchors: ReadonlyMap<number, number>;
  readonly covered: ReadonlyMap<number, number>;
  readonly spans: readonly GridSpan[];
}

const EMPTY_SPANS: ResolvedSpans = { anchors: new Map(), covered: new Map(), spans: [] };

/**
 * Validate + index a span map. Throws on structural invalidity (programmer error — the
 * tableOf convention): non-integer/≤0 extents, out-of-bounds, or two spans claiming one cell.
 */
export function resolveSpans(spans: readonly GridSpan[], rowCount: number, colCount: number): ResolvedSpans {
  if (spans.length === 0) return EMPTY_SPANS;
  const anchors = new Map<number, number>();
  const covered = new Map<number, number>();
  const claim = (key: number, s: number, other: number | undefined): void => {
    if (other !== undefined) {
      throw new Error(`grid-model: spans #${other} and #${s} overlap at cell (${Math.floor(key / colCount)}, ${key % colCount})`);
    }
  };
  for (let s = 0; s < spans.length; s++) {
    const { row, col, rowSpan, colSpan } = spans[s];
    if (!Number.isInteger(row) || !Number.isInteger(col) || !Number.isInteger(rowSpan) || !Number.isInteger(colSpan)) {
      throw new Error(`grid-model: span #${s} has non-integer fields`);
    }
    if (rowSpan < 1 || colSpan < 1) throw new Error(`grid-model: span #${s} needs rowSpan/colSpan ≥ 1, got ${rowSpan}×${colSpan}`);
    if (row < 0 || col < 0 || row + rowSpan > rowCount || col + colSpan > colCount) {
      throw new Error(`grid-model: span #${s} (${row},${col})+${rowSpan}×${colSpan} exceeds the ${rowCount}×${colCount} grid`);
    }
    for (let r = row; r < row + rowSpan; r++) {
      for (let c = col; c < col + colSpan; c++) {
        const key = r * colCount + c;
        claim(key, s, anchors.get(key) ?? covered.get(key));
        if (r === row && c === col) anchors.set(key, s); else covered.set(key, s);
      }
    }
  }
  return { anchors, covered, spans };
}

/** Span lookup for one cell — O(1) map probes, the query the window renderers make. */
export function cellSpanAt(resolved: ResolvedSpans, colCount: number, row: number, col: number): CellCover {
  const key = row * colCount + col;
  const a = resolved.anchors.get(key);
  if (a !== undefined) return { kind: 'anchor', rowSpan: resolved.spans[a].rowSpan, colSpan: resolved.spans[a].colSpan };
  const c = resolved.covered.get(key);
  if (c !== undefined) return { kind: 'covered', anchorRow: resolved.spans[c].row, anchorCol: resolved.spans[c].col };
  return { kind: 'plain' };
}

// ── structural mutation: row removal by REBUILD (the anti-`_uniqueRows` doctrine) ───────────

function withoutIndex<T extends Float64Array | Uint32Array>(src: T, i: number): T {
  const out = new (src.constructor as new (n: number) => T)(src.length - 1);
  out.set(src.subarray(0, i) as never, 0);
  out.set(src.subarray(i + 1) as never, i);
  return out;
}

/**
 * A NEW table without row i (columnar splice — table.ts's rebuild doctrine for streaming
 * updates). The categorical dict is kept verbatim (codes stay valid; an orphaned entry is
 * harmless and keeps encoding deterministic). Consumers re-derive every index from the new
 * table — no cached row-identity set exists to go stale (the apichart regression class).
 */
export function removeTableRow(table: Table, i: number): Table {
  if (!Number.isInteger(i) || i < 0 || i >= table.rowCount) {
    throw new Error(`grid-model: removeTableRow index ${i} out of range [0, ${table.rowCount})`);
  }
  return tableOf(table.columns.map((c): TableColumn => (
    c.kind === 'categorical'
      ? { kind: 'categorical', name: c.name, codes: withoutIndex(c.codes, i), dict: c.dict }
      : { kind: c.kind, name: c.name, values: withoutIndex(c.values, i) }
  )));
}

// ── the model ───────────────────────────────────────────────────────────────────────────────

export interface GridModelOptions {
  /** Uniform row height, px (default 28). Ignored for rows when `heights` is given. */
  readonly rowHeight?: number;
  /** Per-row heights (finite, ≥ 0; length must equal rowCount) — the prefix-sum path. */
  readonly heights?: ArrayLike<number>;
  /** Injected pure text measurer (px). Required iff any column omits `width`. */
  readonly measure?: (text: string) => number;
  /** Header-title measurer — headers may render in a different style (uppercase/tracking/
   *  weight), which only the display half knows. Defaults to `measure`. */
  readonly measureTitle?: (text: string) => number;
  /** Cell span map (validated; see resolveSpans). */
  readonly spans?: readonly GridSpan[];
  /** Sizing sample cap override (tests; default SIZING_SAMPLE_CAP). */
  readonly sizingSampleCap?: number;
}

export interface GridModel {
  readonly rowCount: number;
  readonly columns: readonly GridColumnLayout[];
  /** Uniform row height (the closed-form path; meaningful iff offsets === null). */
  readonly rowHeight: number;
  /** Prefix-sum row offsets, length rowCount+1 (offsets[0]=0 … offsets[R]=totalH) — present
   *  iff heterogeneous heights were given; null ⇒ offset(i) = i·rowHeight. */
  readonly offsets: Float64Array | null;
  readonly totalH: number;
  readonly spans: ResolvedSpans;
}

export const DEFAULT_ROW_H = 28;

export function buildGridModel(table: Table, columns: readonly GridColumnSpec[], opts: GridModelOptions = {}): GridModel {
  if (columns.length === 0) throw new Error('grid-model: needs ≥1 column');
  const rowHeight = opts.rowHeight ?? DEFAULT_ROW_H;
  if (!Number.isFinite(rowHeight) || rowHeight <= 0) throw new Error(`grid-model: rowHeight must be a finite px > 0, got ${rowHeight}`);

  // columns: resolve kind → align/font class, content-driven width via the injected measurer
  // D11 p5 LOW: the lone unvalidated sizing knob — a degenerate cap silently under-sized
  // columns ([NaN] sample) or threw a raw RangeError instead of the module voice (door 7)
  if (opts.sizingSampleCap !== undefined && (!Number.isInteger(opts.sizingSampleCap) || opts.sizingSampleCap < 1)) {
    throw new Error(`grid-model: sizingSampleCap must be an integer ≥ 1, got ${opts.sizingSampleCap}`);
  }
  const sample = sizingSampleRows(table.rowCount, opts.sizingSampleCap ?? SIZING_SAMPLE_CAP);
  const resolved: GridColumnLayout[] = columns.map((spec) => {
    const col = columnOf(table, spec.key);
    if (!col) throw new Error(`grid-model: column key "${spec.key}" is not a column of the table`);
    const numeric = col.kind !== 'categorical';
    if (spec.decimals !== undefined && (!Number.isInteger(spec.decimals) || spec.decimals < 0 || spec.decimals > 8)) {
      throw new Error(`grid-model: column "${spec.key}" decimals must be an integer 0–8, got ${spec.decimals}`);
    }
    // D11 p2 LOW: the knob is NUMERIC-only — on datetime/categorical it was a silent no-op
    // (cellTextAt routes those kinds before the decimals read), against the module's
    // LOUD-on-programmer-error doctrine
    if (spec.decimals !== undefined && col.kind !== 'numeric') {
      throw new Error(`grid-model: column "${spec.key}" is ${col.kind} — decimals applies to numeric columns only`);
    }
    let width = spec.width;
    if (width === undefined) {
      const measure = opts.measure;
      if (!measure) throw new Error(`grid-model: column "${spec.key}" has no width and no measure fn was injected`);
      let w = (opts.measureTitle ?? measure)(spec.title);
      for (const r of sample) { const cw = measure(cellTextAt(col, r, spec.decimals)); if (cw > w) w = cw; }
      width = Math.ceil(w) + 2 * CELL_PAD_X;
      // D11 p1 LOW: the measurer is INJECTED — a NaN/∞/negative return silently minted a
      // degenerate column; the computed path is as LOUD as the explicit one above
      if (!Number.isFinite(width) || width <= 0) {
        throw new Error(`grid-model: column "${spec.key}" measured to a degenerate width ${width} — the injected measure fn must return finite px`);
      }
    } else if (!Number.isFinite(width) || width <= 0) {
      throw new Error(`grid-model: column "${spec.key}" width must be a finite px > 0, got ${width}`);
    }
    return { key: spec.key, title: spec.title, width, align: spec.align ?? (numeric ? 'right' : 'left'), numeric, col, decimals: spec.decimals };
  });

  // row geometry: closed-form uniform, or prefix sums over an explicit heights array
  let offsets: Float64Array | null = null;
  let totalH = table.rowCount * rowHeight;
  if (opts.heights !== undefined) {
    const h = opts.heights;
    if (h.length !== table.rowCount) throw new Error(`grid-model: heights has ${h.length} entries, expected ${table.rowCount}`);
    offsets = new Float64Array(table.rowCount + 1);
    let acc = 0;
    for (let i = 0; i < table.rowCount; i++) {
      const hi = h[i];
      if (!Number.isFinite(hi) || hi < 0) throw new Error(`grid-model: heights[${i}] must be finite ≥ 0, got ${hi}`);
      offsets[i] = acc;
      acc += hi;
    }
    offsets[table.rowCount] = acc;
    totalH = acc;
  }

  return {
    rowCount: table.rowCount,
    columns: resolved,
    rowHeight,
    offsets,
    totalH,
    spans: resolveSpans(opts.spans ?? [], table.rowCount, columns.length),
  };
}

// ── window math (O(log R) worst case — the whole point of D11) ──────────────────────────────

/** Top offset of row i (0 ≤ i ≤ rowCount; i = rowCount yields totalH). */
export function offsetOfRow(model: GridModel, i: number): number {
  return model.offsets ? model.offsets[i] : i * model.rowHeight;
}

/** The row containing content-y `y` — clamped to [0, R-1]. A boundary y exactly on a row's
 *  top edge belongs to THAT row. Uniform: one division; heterogeneous: binary search for the
 *  last r with offsets[r] ≤ y (zero-height rows are skipped for the row OCCUPYING y). */
export function rowAtY(model: GridModel, y: number): number {
  const R = model.rowCount;
  if (R <= 0) return 0;
  if (!(y > 0)) return 0;                                     // y ≤ 0 and NaN clamp to the first row
  if (y >= model.totalH) return R - 1;
  const off = model.offsets;
  if (!off) return Math.min(R - 1, Math.floor(y / model.rowHeight));
  let lo = 0, hi = R - 1;                                     // invariant: off[lo] ≤ y < off[hi+1]
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (off[mid] <= y) lo = mid; else hi = mid - 1;
  }
  return lo;
}

export interface GridWindow {
  readonly first: number;
  readonly last: number;                                       // -1 when rowCount = 0 (empty window)
  readonly offsetY: number;                                    // = offsetOfRow(first) — the pool translate
  readonly totalH: number;
}

/**
 * The render window: rows intersecting [scrollTop, scrollTop+viewportH] widened by `overscan`
 * rows each side, clamped to [0, R-1]. O(1) uniform / O(log R) heterogeneous — never a scan.
 */
export function windowOf(model: GridModel, scrollTop: number, viewportH: number, overscan: number): GridWindow {
  if (!Number.isFinite(scrollTop) || !Number.isFinite(viewportH) || viewportH < 0) {
    throw new Error(`grid-model: windowOf needs finite scrollTop and viewportH ≥ 0, got ${scrollTop}/${viewportH}`);
  }
  if (!Number.isInteger(overscan) || overscan < 0) throw new Error(`grid-model: overscan must be an integer ≥ 0, got ${overscan}`);
  if (model.rowCount === 0) return { first: 0, last: -1, offsetY: 0, totalH: model.totalH };
  const first = Math.max(0, rowAtY(model, scrollTop) - overscan);
  const last = Math.min(model.rowCount - 1, rowAtY(model, scrollTop + viewportH) + overscan);
  return { first, last, offsetY: offsetOfRow(model, first), totalH: model.totalH };
}

// ── the density router (route by what the SCREEN holds, §6.6) ───────────────────────────────

export type GridRoute = 'dom' | 'gpu';

export interface RouteInputs {
  /** Max simultaneously-VISIBLE cells (viewport ÷ min cell size) — never total cells. */
  readonly visibleCellsMax: number;
  readonly contentClass: 'text' | 'numeric';
  readonly updatesPerSec: number;
}

const GPU_CELLS_DENSE = 4000;    // dense numeric matrix wall (a 200×200 correlation grid)
const GPU_CELLS_LIVE = 1500;     // live-repaint wall
const GPU_LIVE_HZ = 30;
/** Hysteresis band: thresholds widen ±15% in favour of the previous route. */
export const ROUTE_HYSTERESIS = 0.15;

/** Route with thresholds scaled by k (k > 1 = harder to reach GPU, k < 1 = easier). */
function routeAt(inp: RouteInputs, k: number): GridRoute {
  if (inp.contentClass === 'numeric' && inp.visibleCellsMax > GPU_CELLS_DENSE * k) return 'gpu';
  if (inp.updatesPerSec >= GPU_LIVE_HZ * k && inp.visibleCellsMax > GPU_CELLS_LIVE * k) return 'gpu';
  return 'dom';
}

/** The memoryless router: text/mixed stays DOM until the live wall; dense numeric goes GPU. */
export function route(inp: RouteInputs): GridRoute {
  return routeAt(inp, 1);
}

/**
 * The sticky router: pass the previous route and inputs hovering AT a boundary keep it —
 * leaving `prev` requires clearing the threshold widened by ROUTE_HYSTERESIS in the OTHER
 * route's favour (so ±small oscillation around 4000/1500/30 Hz never flip-flops).
 */
export function routeWithHysteresis(prev: GridRoute | null, inp: RouteInputs): GridRoute {
  const k = prev === 'gpu' ? 1 - ROUTE_HYSTERESIS : prev === 'dom' ? 1 + ROUTE_HYSTERESIS : 1;
  return routeAt(inp, k);
}
