// src/chart/panes.test.mjs — the pane stack model, incl. the plan's IEEE-754 risk row: the
// frame's SERIAL chartH subtraction over `parts` must byte-match the direct
// `H - padT - padB - h - gap` chain at integer H with a FRACTIONAL pane height (a
// pre-summed h+gap diverges by 1 ULP there and flips toFixed(1) y-coords).
// Run: node --test src/chart/panes.test.mjs (hermetic; in `npm run check`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { panesFor, paneTop } from './panes.ts';

const MACD = { key: 'macd', paneHeight: (H) => Math.min(80, Math.max(50, H * 0.22)), paneGap: 14 };
const OTHER = { key: 'x', paneHeight: () => 40.5, paneGap: 10 };

test('parts come out ORDERED [h, gap, …], one pair per enabled pane', () => {
  const { parts, panes } = panesFor([MACD, OTHER], 300);
  assert.deepEqual(parts, [Math.min(80, Math.max(50, 300 * 0.22)), 14, 40.5, 10]);
  assert.equal(panes.length, 2);
  assert.deepEqual(panesFor([], 300), { parts: [], panes: [] });
});

test('IEEE-754: serial subtraction over parts byte-matches the direct chain at fractional heights', () => {
  // H ∈ {236..240} puts macdH = H·0.22 ∈ (51.9, 52.8) — fractional, the documented ULP trap
  for (let H = 236; H <= 240; H++) {
    const { parts } = panesFor([MACD], H);
    const padT = 40, padB = 24;
    let serial = H - padT - padB;
    for (const p of parts) serial = serial - p;            // what buildChartFrame does
    const direct = H - padT - padB - parts[0] - parts[1];  // the legacy expression
    assert.ok(Object.is(serial, direct), `H=${H}: serial ${serial} !== direct ${direct}`);
    // and the trap is REAL: pre-summing CAN diverge (assert at least one H differs, below)
  }
  // demonstrate the divergence the serial contract guards against (any H in range)
  let diverged = false;
  for (let H = 200; H <= 400; H++) {
    const h = Math.min(80, Math.max(50, H * 0.22));
    const serial = H - 40 - 24 - h - 14;
    const presummed = H - 40 - 24 - (h + 14);
    if (!Object.is(serial, presummed)) { diverged = true; break; }
  }
  assert.ok(diverged, 'expected at least one ULP divergence between serial and pre-summed in [200..400]');
});

test('paneTop stacks below the plot with each gap ABOVE its pane', () => {
  const { panes } = panesFor([MACD, OTHER], 300);
  const padT = 40, chartH = 150;
  assert.equal(paneTop(panes, 0, padT, chartH), padT + chartH + 14);
  assert.equal(paneTop(panes, 1, padT, chartH), padT + chartH + 14 + panes[0].h + 10);
});
