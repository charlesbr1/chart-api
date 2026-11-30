// Unit tests — table.ts (the columnar non-OHLC Table + the column→channel binding).
// Run: node --test src/chart-render/table.test.mjs
//
// Matrix + metamorphic coverage: builders per kind × input carrier (plain array / typed array /
// empty / nulls / unicode / dupes), the tag predicate, structural invariants (lengths / names),
// dict determinism, zero-copy adoption, and the full binding matrix (required/optional ×
// present/absent/unknown/kind-mismatch/constraint) with the partition family's nonNegative pin.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NULL_CODE, isTable, columnOf, numericColumn, datetimeColumn, categoricalColumn, tableOf, bindTable,
} from './table.ts';

const scatterSpec = {
  type: 'scatter',
  channels: [
    { channel: 'x', kinds: ['numeric', 'datetime'], required: true },
    { channel: 'y', kinds: ['numeric'], required: true },
    { channel: 'size', kinds: ['numeric'], required: false, constraint: 'nonNegative' },
    { channel: 'color', kinds: ['categorical'], required: false },
  ],
};
const pieSpec = {
  type: 'pie',
  channels: [
    { channel: 'label', kinds: ['categorical'], required: true },
    { channel: 'value', kinds: ['numeric'], required: true, constraint: 'nonNegative' },
  ],
};

// ── builders: matrix over kinds × carriers ──────────────────────────────────────────────────
test('numeric: plain array copies, null/undefined → NaN, ±Infinity and -0 are VALUES', () => {
  const c = numericColumn('v', [1, null, undefined, -0, Infinity, -Infinity, 2.5]);
  assert.equal(c.kind, 'numeric');
  assert.equal(c.values.length, 7);
  assert.equal(c.values[0], 1);
  assert.ok(Number.isNaN(c.values[1]) && Number.isNaN(c.values[2]));
  assert.ok(Object.is(c.values[3], -0), '-0 preserved');
  assert.equal(c.values[4], Infinity);
  assert.equal(c.values[5], -Infinity);
});

test('numeric: a Float64Array is ADOPTED zero-copy (same identity)', () => {
  const src = new Float64Array([1, 2, 3]);
  const c = numericColumn('v', src);
  assert.equal(c.values, src, 'no copy — ownership transferred');
});

test('datetime: epoch-ms carrier with the same missing rules', () => {
  const t0 = Date.UTC(2026, 0, 1);
  const c = datetimeColumn('t', [t0, null, t0 + 86400000]);
  assert.equal(c.kind, 'datetime');
  assert.equal(c.values[0], t0);
  assert.ok(Number.isNaN(c.values[1]));
});

test('categorical: dictionary-encodes in FIRST-OCCURRENCE order; dupes share a code', () => {
  const c = categoricalColumn('region', ['EU', 'US', 'EU', 'APAC', 'US']);
  assert.deepEqual(c.dict, ['EU', 'US', 'APAC'], 'first-occurrence order');
  assert.deepEqual([...c.codes], [0, 1, 0, 2, 1]);
});

test('categorical: null/undefined → NULL_CODE; empty string is a REAL category; unicode survives', () => {
  const c = categoricalColumn('k', ['', null, 'été 🌞', undefined, '']);
  assert.deepEqual(c.dict, ['', 'été 🌞']);
  assert.deepEqual([...c.codes], [0, NULL_CODE, 1, NULL_CODE, 0]);
});

test('metamorphic: two builds over the same data are deeply equal (dict/code determinism)', () => {
  const data = ['b', 'a', 'b', null, 'c', 'a'];
  const c1 = categoricalColumn('k', data), c2 = categoricalColumn('k', data);
  assert.deepEqual(c1.dict, c2.dict);
  assert.deepEqual([...c1.codes], [...c2.codes]);
  const n1 = numericColumn('v', [1, NaN, 3]), n2 = numericColumn('v', [1, NaN, 3]);
  assert.deepEqual([...n1.values].map(String), [...n2.values].map(String));
});

test('empty columns build empty tables; a zero-column table has rowCount 0', () => {
  assert.equal(tableOf([]).rowCount, 0);
  const t = tableOf([numericColumn('v', [])]);
  assert.equal(t.rowCount, 0);
  assert.equal(t.columns.length, 1);
});

// ── tableOf structural invariants ───────────────────────────────────────────────────────────
test('tableOf: rowCount = shared column length; the tag is set; columnOf resolves', () => {
  const t = tableOf([numericColumn('v', [1, 2]), categoricalColumn('k', ['a', 'b'])]);
  assert.equal(t.rowCount, 2);
  assert.equal(t.__table, true);
  assert.ok(isTable(t));
  assert.equal(columnOf(t, 'k')?.kind, 'categorical');
  assert.equal(columnOf(t, 'nope'), null);
});

test('tableOf throws on unequal lengths, duplicate names, empty names (fail-closed structure)', () => {
  assert.throws(() => tableOf([numericColumn('a', [1, 2]), numericColumn('b', [1])]), /"b" has 1 rows, expected 2/);
  assert.throws(() => tableOf([numericColumn('a', [1]), categoricalColumn('a', ['x'])]), /duplicate column name "a"/);
  assert.throws(() => tableOf([numericColumn('', [1])]), /empty name/);
});

test('isTable is tag-based, never duck-typed (a lookalike with columns does not pass)', () => {
  assert.equal(isTable(null), false);
  assert.equal(isTable(undefined), false);
  assert.equal(isTable({ rowCount: 1, columns: [] }), false, 'no tag → not a table');
  assert.equal(isTable({ __table: 1 }), false, 'tag must be exactly true');
});

// ── binding matrix ──────────────────────────────────────────────────────────────────────────
const T = tableOf([
  numericColumn('xs', [1, 2, 3]),
  numericColumn('ys', [4, 5, 6]),
  numericColumn('sizes', [1, 0, 2]),
  categoricalColumn('regions', ['EU', 'US', 'EU']),
  datetimeColumn('days', [1, 2, 3]),
]);

test('bind: full valid binding resolves every channel to its column (zero-copy views)', () => {
  const r = bindTable(T, scatterSpec, { x: 'xs', y: 'ys', size: 'sizes', color: 'regions' });
  assert.equal(r.ok, true);
  assert.equal(r.bound.x, columnOf(T, 'xs'), 'same column identity');
  assert.equal(r.bound.color.kind, 'categorical');
});

test('bind: optional channels may be omitted; required ones may not', () => {
  const ok = bindTable(T, scatterSpec, { x: 'xs', y: 'ys' });
  assert.equal(ok.ok, true);
  assert.equal(ok.bound.size, undefined);
  const missing = bindTable(T, scatterSpec, { x: 'xs' });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.errors.map((e) => [e.channel, e.code]), [['y', 'missing-channel']]);
});

test('bind: datetime satisfies a numeric|datetime channel (the x axis takes either)', () => {
  const r = bindTable(T, scatterSpec, { x: 'days', y: 'ys' });
  assert.equal(r.ok, true);
  assert.equal(r.bound.x.kind, 'datetime');
});

test('bind: unknown column + kind mismatch are precise, and ALL errors are collected in one pass', () => {
  const r = bindTable(T, scatterSpec, { x: 'regions', y: 'ghost', size: 'regions' });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors.map((e) => [e.channel, e.code]), [
    ['x', 'kind-mismatch'], ['y', 'unknown-column'], ['size', 'kind-mismatch'],
  ]);
  assert.match(r.errors[0].message, /needs a numeric\/datetime column, but "regions" is categorical/);
  assert.match(r.errors[1].message, /"ghost", which is not a column/);
});

test('bind: the partition nonNegative pin — negatives are ERRORS with row indices, never abs()', () => {
  const t = tableOf([categoricalColumn('label', ['a', 'b', 'c', 'd', 'e']), numericColumn('value', [3, -1, NaN, -0, -7])]);
  const r = bindTable(t, pieSpec, { label: 'label', value: 'value' });
  assert.equal(r.ok, false);
  assert.equal(r.errors.length, 1);
  assert.equal(r.errors[0].code, 'constraint-violation');
  assert.deepEqual(r.errors[0].rows, [1, 4], 'NaN row skipped (missing), -0 passes (≥0), negatives caught');
  assert.match(r.errors[0].message, /rows 1, 4/);
});

test('bind: constraint row sample is capped at 8 and flagged with an ellipsis', () => {
  const t = tableOf([categoricalColumn('label', Array(12).fill('x')), numericColumn('value', Array(12).fill(-1))]);
  const r = bindTable(t, pieSpec, { label: 'label', value: 'value' });
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].rows.length, 8);
  assert.match(r.errors[0].message, /…/);
});

test('bind: positive rejects 0 and negatives; finite rejects ±Infinity; NaN always passes as missing', () => {
  const posSpec = { type: 't', channels: [{ channel: 'v', kinds: ['numeric'], required: true, constraint: 'positive' }] };
  const finSpec = { type: 't', channels: [{ channel: 'v', kinds: ['numeric'], required: true, constraint: 'finite' }] };
  const t = tableOf([numericColumn('a', [1, 0, NaN, 2]), numericColumn('b', [1, Infinity, NaN, -Infinity])]);
  const p = bindTable(t, posSpec, { v: 'a' });
  assert.equal(p.ok, false);
  assert.deepEqual(p.errors[0].rows, [1], '0 is not positive; NaN skipped');
  const f = bindTable(t, finSpec, { v: 'b' });
  assert.equal(f.ok, false);
  assert.deepEqual(f.errors[0].rows, [1, 3], '±Infinity rejected; NaN skipped');
});

test('bind: constraints never run on categorical columns (kinds gate them first)', () => {
  const spec = { type: 't', channels: [{ channel: 'v', kinds: ['categorical'], required: true, constraint: 'nonNegative' }] };
  const r = bindTable(T, spec, { v: 'regions' });
  assert.equal(r.ok, true, 'categorical + constraint spec: the constraint is a numeric guard, not applicable');
});

test('metamorphic: bind is idempotent — two identical binds are deeply equal', () => {
  const a = bindTable(T, scatterSpec, { x: 'xs', y: 'ys', size: 'sizes' });
  const b = bindTable(T, scatterSpec, { x: 'xs', y: 'ys', size: 'sizes' });
  assert.deepEqual(a, b);
});

test('bind on an EMPTY table: structure validates, constraints are vacuous', () => {
  const t = tableOf([categoricalColumn('label', []), numericColumn('value', [])]);
  const r = bindTable(t, pieSpec, { label: 'label', value: 'value' });
  assert.equal(r.ok, true, 'no rows → no violations; empty-data policy is the type layout\'s call');
});
