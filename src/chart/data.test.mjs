// src/chart/data.test.mjs — the chart's data binding over MOCKED globals (no network, no real
// provider): listAssets/assetMeta mapping, loadSeries passthrough + error propagation, and
// the pure priceCtx derivation. Run: node --test src/chart/data.test.mjs (hermetic; in check).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { listAssets, assetMeta, loadSeries, priceCtx, buildSeries, appendToSeries, createWindowDataProvider } from './data.ts';
import { setDataProvider, setAssetSeries, getAssetSeries } from '../chart-ui/data-layer-registry.ts'; // mock the data singletons through the tier-safe seam (was globalThis.DataProvider / globalThis.AssetSeries)

const MANIFEST = {
  assets: {
    btc: { label: 'BTC', class: 'crypto', sc: 100, tf: { '1d': {}, '1h': {}, '5m': {} } },
    eurusd: { label: 'EUR/USD', class: 'forex', sc: 100000, tf: { '1d': {} } },
  },
};

let asStub;   // the mocked AssetSeries singleton; some tests mutate it in place (createWindowDataProvider reads getAssetSeries() at call time, so mutations are visible)
beforeEach(() => {
  setDataProvider({
    manifest: async () => MANIFEST,
    assets: async () => Object.entries(MANIFEST.assets).map(([id, a]) => ({ id, label: a.label, class: a.class, sc: a.sc, tfs: Object.keys(a.tf) })),
  });
  asStub = {
    ensure: async (asset, tf) => {
      if (!MANIFEST.assets[asset]) throw new Error('unknown asset ' + asset);
      return { asset, tf, length: 42, bars: { __barStore: true, length: 42 }, priceDecimals: Math.round(Math.log10(MANIFEST.assets[asset].sc)) };
    },
  };
  setAssetSeries(asStub);
});

test('listAssets surfaces the provider registry', async () => {
  const assets = await listAssets();
  assert.deepEqual(assets.map((a) => a.id), ['btc', 'eurusd']);
  assert.equal(assets[1].class, 'forex');
});

test('assetMeta maps one manifest entry; unknown asset → null', async () => {
  const meta = await assetMeta('btc');
  assert.deepEqual(meta, { id: 'btc', label: 'BTC', class: 'crypto', sc: 100, tfs: ['1d', '1h', '5m'] });
  assert.equal(await assetMeta('doge'), null);
});

test('loadSeries delegates to AssetSeries.ensure and propagates failures', async () => {
  const ser = await loadSeries('btc', '1h');
  assert.equal(ser.asset, 'btc');
  assert.equal(ser.tf, '1h');
  assert.equal(ser.bars.__barStore, true);
  await assert.rejects(() => loadSeries('doge', '1d'), /unknown asset/);
});

test('priceCtx: crypto $ formatting vs forex rate at series decimals', async () => {
  const btc = await loadSeries('btc', '1d');
  assert.deepEqual(priceCtx(btc, await assetMeta('btc')), { isFx: false, decimals: 2 });
  const fx = await loadSeries('eurusd', '1d');
  assert.deepEqual(priceCtx(fx, await assetMeta('eurusd')), { isFx: true, decimals: 5 });
  // degenerate inputs stay safe (no meta / no series → neutral $ context)
  assert.deepEqual(priceCtx(null, null), { isFx: false, decimals: 0 });
  assert.deepEqual(priceCtx({ priceDecimals: NaN }, undefined), { isFx: false, decimals: 0 });
});

test('createWindowDataProvider binds the full contract to the window layer', () => {
  asStub.resolve = (a, tf) => ({ asset: a, tf, length: 7 });
  asStub.stepSec = (tf) => (tf === '1d' ? 86400 : 3600);
  asStub.availableTfs = () => ['1d', '1h'];
  asStub.formatTf = (tf) => tf.toUpperCase();
  const p = createWindowDataProvider();
  assert.deepEqual(Object.keys(p).sort(), ['assetMeta', 'availableTfs', 'formatTf', 'loadSeries', 'resolve', 'stepSec']);
  assert.equal(p.resolve('btc', '1d').length, 7);
  assert.equal(p.stepSec('1d'), 86400);
  assert.deepEqual(p.availableTfs(['1d']), ['1d', '1h']);
  assert.equal(p.formatTf('1h'), '1H');
});

test('createWindowDataProvider omits the optional members when window.AssetSeries is absent (graceful degrade)', () => {
  const saved = getAssetSeries();
  try {
    setAssetSeries(null);
    const p = createWindowDataProvider();
    assert.deepEqual(Object.keys(p).sort(), ['assetMeta', 'loadSeries']);   // hard requirements only
    assert.equal(p.resolve, undefined);                                     // engine guards `if (!provider.resolve)` → no throw
    assert.equal(p.stepSec, undefined);
  } finally {
    setAssetSeries(saved);
  }
});

test('buildSeries: a malformed bar (missing OHLC) forward-fills from the prior close — never NaN', () => {
  const s = buildSeries([
    { time: 0, open: 10, high: 12, low: 9, close: 11 },
    { time: 60, time2: 'x' },                                   // missing OHLC entirely
    { time: 120, open: 13, high: 14, low: 12, close: 13.5 },
  ]);
  for (const col of [s.bars.o, s.bars.h, s.bars.l, s.bars.c]) for (const x of col) assert.ok(Number.isFinite(x), 'no NaN in OHLC');
  assert.equal(s.bars.o[1], 11); assert.equal(s.bars.c[1], 11);   // forward-filled from prior close
  assert.equal(s.bars.h[1], 11); assert.equal(s.bars.l[1], 11);
});

test('buildSeries: uniform bars → O(1) index↔time + cols-only BarStore', () => {
  const bars = [
    { time: 1000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
    { time: 1060, open: 1.5, high: 2.5, low: 1, close: 2, volume: 20 },
    { time: 1120, open: 2, high: 3, low: 1.5, close: 2.5, volume: 30 },
  ];
  const s = buildSeries(bars, { asset: 'demo', tf: '1m', priceDecimals: 2 });
  assert.equal(s.asset, 'demo');
  assert.equal(s.tf, '1m');
  assert.equal(s.length, 3);
  assert.equal(s.st, 60);
  assert.equal(s.t0, 1000);
  assert.equal(s.sc, 100);
  assert.equal(s.priceDecimals, 2);
  assert.equal(s.bars.__barStore, true);
  assert.ok(s.bars.o instanceof Float64Array && s.bars.o.length === 3);
  assert.equal(s.bars.c[2], 2.5);
  assert.ok(s.vol instanceof Float64Array && s.vol[1] === 20);
  // O(1) uniform mapping
  assert.equal(s.timeAt(0), 1000);
  assert.equal(s.timeAt(2), 1120);
  assert.equal(s.idxAt(1060), 1);
  assert.equal(s.idxAt(99999), 2);   // clamps high
  assert.equal(s.idxAt(-5), 0);      // clamps low
});

test('buildSeries: irregular spacing → gapped binary-search idxAt; no-volume → vol null; empty → safe', () => {
  const gapped = buildSeries([
    { time: 0, open: 1, high: 1, low: 1, close: 1 },
    { time: 60, open: 1, high: 1, low: 1, close: 1 },
    { time: 300, open: 1, high: 1, low: 1, close: 1 },   // gap (weekend-like)
  ]);
  assert.equal(gapped.vol, null);                         // no volume on any bar
  assert.equal(gapped.bars.vol, null);
  assert.equal(gapped.timeAt(2), 300);                    // retained timestamps, not t0+i*st
  assert.equal(gapped.idxAt(300), 2);
  assert.equal(gapped.idxAt(70), 1);                      // nearest bucket
  const empty = buildSeries([]);
  assert.equal(empty.length, 0);
  assert.equal(empty.idxAt(123), 0);
  assert.equal(empty.bars.__barStore, true);
});

// ── appendToSeries (B3 · §7.9 BYO-streaming): the ONE invariant — appending is byte-identical
//    to having built the merged series in one shot (finishSeries is shared, so time semantics,
//    forward-fill, and vol detection can never drift between the two constructors). ──

const row = (time, o, h, l, c, volume) => ({ time, open: o, high: h, low: l, close: c, ...(volume != null ? { volume } : {}) });

function assertSeriesEqual(a, b, label) {
  assert.equal(a.length, b.length, label + ': length');
  assert.deepEqual([...a.bars.o], [...b.bars.o], label + ': o');
  assert.deepEqual([...a.bars.h], [...b.bars.h], label + ': h');
  assert.deepEqual([...a.bars.l], [...b.bars.l], label + ': l');
  assert.deepEqual([...a.bars.c], [...b.bars.c], label + ': c');
  assert.deepEqual(a.vol ? [...a.vol] : null, b.vol ? [...b.vol] : null, label + ': vol');
  assert.deepEqual({ t0: a.t0, st: a.st, sc: a.sc, asset: a.asset, tf: a.tf, priceDecimals: a.priceDecimals },
    { t0: b.t0, st: b.st, sc: b.sc, asset: b.asset, tf: b.tf, priceDecimals: b.priceDecimals }, label + ': meta');
  for (let i = 0; i < a.length; i++) assert.equal(a.timeAt(i), b.timeAt(i), label + `: timeAt(${i})`);
  const probes = [a.timeAt(0) - 10, a.timeAt(0), a.timeAt(a.length >> 1) + 1, a.timeAt(a.length - 1), a.timeAt(a.length - 1) + 999];
  for (const s of probes) assert.equal(a.idxAt(s), b.idxAt(s), label + `: idxAt(${s})`);
}

test('appendToSeries ≡ buildSeries(one-shot) — uniform, with volume', () => {
  const oldRows = [row(1000, 1, 2, 0.5, 1.5, 10), row(1060, 1.5, 2.5, 1.0, 2.0, 20)];
  const newRows = [row(1120, 2.0, 3.0, 1.8, 2.6, 30), row(1180, 2.6, 2.8, 2.2, 2.4, 40)];
  const appended = appendToSeries(buildSeries(oldRows, { asset: 'x', tf: '1m', priceDecimals: 3 }), newRows);
  const oneShot = buildSeries([...oldRows, ...newRows], { asset: 'x', tf: '1m', priceDecimals: 3 });
  assertSeriesEqual(appended, oneShot, 'uniform+vol');
});

test('appendToSeries ≡ buildSeries(one-shot) — gap introduced by the append (uniform → gapped flip)', () => {
  const oldRows = [row(1000, 1, 2, 0.5, 1.5), row(1060, 1.5, 2.5, 1.0, 2.0)];
  const newRows = [row(1300, 2.0, 3.0, 1.8, 2.6)];               // a hole: the merged series is NOT uniform
  const appended = appendToSeries(buildSeries(oldRows, {}), newRows);
  const oneShot = buildSeries([...oldRows, ...newRows], {});
  assertSeriesEqual(appended, oneShot, 'gapped-flip');
  assert.equal(appended.timeAt(2), 1300, 'gapped timeAt reads the true timestamp');
});

test('appendToSeries ≡ buildSeries(one-shot) — single-bar base (st re-derived, not pinned to the 86400 default)', () => {
  const oldRows = [row(1000, 1, 2, 0.5, 1.5)];
  const newRows = [row(1060, 1.5, 2.5, 1.0, 2.0), row(1120, 2.0, 3.0, 1.8, 2.6)];
  assertSeriesEqual(appendToSeries(buildSeries(oldRows, {}), newRows), buildSeries([...oldRows, ...newRows], {}), 'single-base');
});

test('appendToSeries: forward-fill seeds from the OLD last close (malformed first appended bar heals identically)', () => {
  const oldRows = [row(1000, 1, 2, 0.5, 1.5)];
  const badNew = [{ time: 1060 }, row(1120, 2.0, 3.0, 1.8, 2.6)];   // bar 0 of the batch has NO OHLC
  const appended = appendToSeries(buildSeries(oldRows, {}), badNew);
  const oneShot = buildSeries([...oldRows, ...badNew], {});
  assertSeriesEqual(appended, oneShot, 'forward-fill-seam');
  assert.equal(appended.bars.o[1], 1.5, 'the malformed bar opens at the OLD last close');
});

test('appendToSeries: volume appearing ONLY in the appended batch mints the vol column (zeros for history)', () => {
  const oldRows = [row(1000, 1, 2, 0.5, 1.5)];                     // no volume in history
  const newRows = [row(1060, 1.5, 2.5, 1.0, 2.0, 777)];
  const appended = appendToSeries(buildSeries(oldRows, {}), newRows);
  assertSeriesEqual(appended, buildSeries([...oldRows, ...newRows], {}), 'vol-mint');
  assert.deepEqual([...appended.vol], [0, 777]);
});
