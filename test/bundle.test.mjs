import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import * as api from 'chart-api';

test('browser module exposes the chart factories and accepts caller data', () => {
  for (const name of ['createChart', 'createRadialChart', 'createTreemapChart', 'attachDatagrid']) {
    assert.equal(typeof api[name], 'function');
  }
  const table = api.tableOf([
    api.categoricalColumn('name', ['Alpha', 'Beta']),
    api.numericColumn('value', [30, 60]),
  ]);
  assert.equal(table.rowCount, 2);
  const series = api.buildSeries([
    { time: 1767225600, open: 100, high: 106, low: 96, close: 105 },
    { time: 1767312000, open: 105, high: 112, low: 101, close: 110 },
  ]);
  assert.equal(series.length, 2);
});

test('every emitted worker URL refers to a shipped JavaScript module', async () => {
  const bundle = await readFile(new URL('../dist/chart-api.js', import.meta.url), 'utf8');
  const workerPaths = [...bundle.matchAll(/new URL\(["'](\.\/[^"']+?-worker\.[jt]s)["'], import\.meta\.url\)/g)]
    .map(([, path]) => path).sort();
  assert.deepEqual(workerPaths, ['./indicator-worker.js', './path-worker.js', './render-worker.js', './stats-worker.js']);
  for (const worker of workerPaths) {
    const source = await readFile(new URL(worker, new URL('../dist/', import.meta.url)), 'utf8');
    assert.ok(source.length > 0, worker);
  }
});
