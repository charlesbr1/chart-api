// src/chart-render/table.ts — the columnar non-OHLC `Table` data model (DESIGN-chart-types-general
// §0; the hard prerequisite of the whole general catalog). `Table` is `BarStore`'s sibling: where
// the trading chart reads OHLCV columns, a catalog chart (pie/scatter/bar/heatmap/datagrid…) reads
// TYPED NAMED COLUMNS bound to the type's CHANNELS (pie = label,value; scatter = x,y,size,color…).
//
// Shape discipline (the bar-store.ts doctrine):
//   • COLS-ONLY SoA — numeric/datetime data lives in Float64Array columns, categorical in a
//     Uint32Array code column + a first-occurrence dict. No per-row tuples anywhere.
//   • Explicit `__table` tag + predicate — never duck-typing (a {values: Float64Array} lookalike
//     must not pass; isBarStore learned this the hard way).
//   • INVARIANT: every column's backing array length === rowCount (validated at build).
//   • Missing cells: numeric/datetime = NaN (the engine's gap sentinel — a NaN splits primitive
//     runs); categorical = NULL_CODE. `null`/`undefined` inputs normalize to those sentinels.
//   • Determinism: the categorical dict is FIRST-OCCURRENCE ordered (two builds over the same
//     data emit identical codes — golden-able); no locale-dependent compares anywhere.
//   • Immutable by convention: builders copy plain arrays; a Float64Array passed to a column
//     builder is ADOPTED as-is (zero-copy — ownership transfers, the caller must not mutate).
//     Live/streaming updates rebuild the table (catalog tables are small next to a 100k-bar
//     store); an append/patch story lands with the flux live-dashboard phase if profiling asks.
//
// The COLUMN→CHANNEL BINDING (bindTable) is where per-type data contracts are enforced ONCE —
// e.g. the partition family (pie/donut/sunburst/funnel) pins `nonNegative` here: a negative slice
// is a VALIDATION ERROR listing the offending rows, never a silent abs() (apichart's own members
// disagree — pie abs-folds, sunburst sums raw; §4). NaN cells pass constraints (missing = the
// type's layout decides, e.g. a pie omits the slice); the constraint judges PRESENT values only.
//
// Pure, framework-free, node-tested in table.test.mjs. Tier: T0 (chart-render catch-all) — the T1
// descriptor registry imports this, never the reverse.

/** Categorical missing-cell sentinel (a code that can never index the dict). */
export const NULL_CODE = 0xFFFFFFFF;

export type ColumnKind = 'numeric' | 'datetime' | 'categorical';

/** A numeric column — Float64Array, NaN = missing. */
export interface NumericColumn {
  readonly kind: 'numeric';
  readonly name: string;
  readonly values: Float64Array;
}
/** A datetime column — epoch MILLISECONDS in a Float64Array, NaN = missing. (Numeric on purpose:
 *  the axis/scale layer consumes epoch numbers; callers convert Dates/ISO upstream.) */
export interface DatetimeColumn {
  readonly kind: 'datetime';
  readonly name: string;
  readonly values: Float64Array;
}
/** A categorical column — dictionary-encoded: `codes[i]` indexes `dict` (or NULL_CODE = missing).
 *  The dict is FIRST-OCCURRENCE ordered — deterministic, and the natural legend/palette order. */
export interface CategoricalColumn {
  readonly kind: 'categorical';
  readonly name: string;
  readonly codes: Uint32Array;
  readonly dict: readonly string[];
}
export type TableColumn = NumericColumn | DatetimeColumn | CategoricalColumn;

/** The columnar table: named typed columns, all rowCount long, tagged. */
export interface Table {
  readonly rowCount: number;
  readonly columns: readonly TableColumn[];
  readonly __table: true;
}

/** @returns true iff `x` carries the explicit `__table` tag (never duck-typed). */
export function isTable(x: { __table?: unknown } | null | undefined): x is Table {
  return x != null && x.__table === true;
}

/** Column lookup by name (linear — a table has a handful of columns, never thousands). */
export function columnOf(table: Table, name: string): TableColumn | null {
  for (const c of table.columns) if (c.name === name) return c;
  return null;
}

// ── column builders ─────────────────────────────────────────────────────────────────────────

type NumericCell = number | null | undefined;

function toF64(values: ArrayLike<NumericCell> | Float64Array): Float64Array {
  if (values instanceof Float64Array) return values;              // zero-copy adoption (ownership transfers)
  const out = new Float64Array(values.length);
  for (let i = 0; i < values.length; i++) { const v = values[i]; out[i] = v == null ? NaN : +v; }
  return out;
}

/** Build a numeric column. Plain arrays copy (null/undefined → NaN); a Float64Array is adopted. */
export function numericColumn(name: string, values: ArrayLike<NumericCell> | Float64Array): NumericColumn {
  return { kind: 'numeric', name, values: toF64(values) };
}

/** Build a datetime column (epoch ms). Same carrier + missing rules as numeric. */
export function datetimeColumn(name: string, values: ArrayLike<NumericCell> | Float64Array): DatetimeColumn {
  return { kind: 'datetime', name, values: toF64(values) };
}

/** Build a categorical column: dictionary-encode in FIRST-OCCURRENCE order; null/undefined →
 *  NULL_CODE. '' is a legal category (distinct from missing). */
export function categoricalColumn(name: string, values: ArrayLike<string | null | undefined>): CategoricalColumn {
  const codes = new Uint32Array(values.length);
  const dict: string[] = [];
  const codeOf = new Map<string, number>();
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v == null) { codes[i] = NULL_CODE; continue; }
    let code = codeOf.get(v);
    if (code === undefined) { code = dict.length; dict.push(v); codeOf.set(v, code); }
    codes[i] = code;
  }
  return { kind: 'categorical', name, codes, dict };
}

// ── table builder ───────────────────────────────────────────────────────────────────────────

function lengthOf(c: TableColumn): number {
  return c.kind === 'categorical' ? c.codes.length : c.values.length;
}

/**
 * Assemble a table from built columns. Throws on structural invalidity (programmer error —
 * unequal lengths, duplicate/empty names): a malformed table must never reach a binding.
 */
export function tableOf(columns: readonly TableColumn[]): Table {
  const seen = new Set<string>();
  for (const c of columns) {
    if (!c.name) throw new Error('table: a column has an empty name');
    if (seen.has(c.name)) throw new Error(`table: duplicate column name "${c.name}"`);
    seen.add(c.name);
  }
  const rowCount = columns.length ? lengthOf(columns[0]) : 0;
  for (const c of columns) {
    if (lengthOf(c) !== rowCount) {
      throw new Error(`table: column "${c.name}" has ${lengthOf(c)} rows, expected ${rowCount} ("${columns[0].name}")`);
    }
  }
  return { rowCount, columns, __table: true };
}

// ── column → channel binding (the per-type data contract, validated ONCE) ───────────────────

/** Value constraint a channel pins at bind time — judged on PRESENT values only (NaN = missing
 *  passes; the type's layout owns missing-cell policy). 'nonNegative' is the partition family's
 *  pin (v ≥ 0, so -0 passes); 'positive' (v > 0) suits log-scaled sizes; 'finite' rejects ±∞. */
export type ChannelConstraint = 'nonNegative' | 'positive' | 'finite';

/** One channel a chart type consumes (x, y, value, label, size, color…). */
export interface ChannelSpec {
  readonly channel: string;
  readonly kinds: readonly ColumnKind[];
  readonly required: boolean;
  readonly constraint?: ChannelConstraint;
}

/** A chart type's full data contract. */
export interface TypeDataSpec {
  readonly type: string;
  readonly channels: readonly ChannelSpec[];
}

/** The caller's column assignment: channel → column name. */
export type ChannelBinding = { readonly [channel: string]: string | undefined };

export interface BindingError {
  readonly channel: string;
  readonly code: 'missing-channel' | 'unknown-column' | 'kind-mismatch' | 'constraint-violation';
  /** Human-readable, embeds names/kinds/sample rows — precise enough to fix the call. */
  readonly message: string;
  /** constraint-violation only: offending row indices, capped at 8 (diagnostic sample). */
  readonly rows?: readonly number[];
}

/** A successful bind: channel → its resolved column (typed access, zero-copy views). */
export type BoundColumns = { readonly [channel: string]: TableColumn };

export type BindResult =
  | { readonly ok: true; readonly bound: BoundColumns }
  | { readonly ok: false; readonly errors: readonly BindingError[] };

const CONSTRAINT_SAMPLE_CAP = 8;

function constraintRows(col: NumericColumn | DatetimeColumn, constraint: ChannelConstraint): number[] {
  const v = col.values, bad: number[] = [];
  for (let i = 0; i < v.length && bad.length < CONSTRAINT_SAMPLE_CAP; i++) {
    const x = v[i];
    if (Number.isNaN(x)) continue;                               // missing — the layout's business, not the bind's
    if (constraint === 'nonNegative' ? x < 0 : constraint === 'positive' ? !(x > 0) : !Number.isFinite(x)) bad.push(i);
  }
  return bad;
}

/**
 * Resolve + validate a channel binding against a type's data spec — ONCE, at bind time (never
 * per frame, never silently coerced). Collects EVERY error (a caller fixes one round-trip).
 */
export function bindTable(table: Table, spec: TypeDataSpec, binding: ChannelBinding): BindResult {
  const errors: BindingError[] = [];
  const bound: { [channel: string]: TableColumn } = {};
  for (const ch of spec.channels) {
    const colName = binding[ch.channel];
    if (colName == null) {
      if (ch.required) errors.push({ channel: ch.channel, code: 'missing-channel', message: `${spec.type}: required channel "${ch.channel}" has no bound column` });
      continue;
    }
    const col = columnOf(table, colName);
    if (!col) {
      errors.push({ channel: ch.channel, code: 'unknown-column', message: `${spec.type}: channel "${ch.channel}" is bound to "${colName}", which is not a column of the table` });
      continue;
    }
    if (!ch.kinds.includes(col.kind)) {
      errors.push({ channel: ch.channel, code: 'kind-mismatch', message: `${spec.type}: channel "${ch.channel}" needs a ${ch.kinds.join('/')} column, but "${colName}" is ${col.kind}` });
      continue;
    }
    if (ch.constraint && col.kind !== 'categorical') {
      const rows = constraintRows(col, ch.constraint);
      if (rows.length) {
        errors.push({
          channel: ch.channel, code: 'constraint-violation', rows,
          message: `${spec.type}: channel "${ch.channel}" requires ${ch.constraint} values, but "${colName}" violates at row${rows.length > 1 ? 's' : ''} ${rows.join(', ')}${rows.length === CONSTRAINT_SAMPLE_CAP ? ', …' : ''}`,
        });
        continue;
      }
    }
    bound[ch.channel] = col;
  }
  return errors.length ? { ok: false, errors } : { ok: true, bound };
}
