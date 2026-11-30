// src/chart-render/columns-representation.test.mjs — the DP-3 T2.2 columns/histogram node suite: the columnInstances
// BYTE-PARITY pin (T0 re-emits the chart-3d layout — a drift corrupts the GPU stream), the up/down direction
// PARTITION (value≥baseline → the up token; below → down), the aliased columnStore (fresh close-fit band incl. the
// baseline), the pack shape + validation, the engine-facing columnStreamsOf, and the full-render live contract.
// Hermetic node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COLUMNS_REPRESENTATION, COLUMNS_PIPELINE_KEY, COLUMN_INSTANCE_FLOATS, COLUMNS_BASELINE,
  columnStore, columnInstanceStreams, columnStreamsOf, columnsRenderPrimitive,
} from './columns-representation.ts';
import { validatePrimitivePack, reduceOhlcColumnar } from './representation.ts';
import { pickRepresentation, listRepresentations } from './representations.ts';
import { priceToValue } from './price-scale.ts';
// chart-3d import in the TEST ONLY (T0 source cannot import T1; the test pins the byte contract)
import { columnInstances, COLUMN_INSTANCE_FLOATS as CHART3D_COLUMN_FLOATS } from '../chart-3d/overlay-geometry.ts';

const store = (o, h, l, c) => ({
  o: Float64Array.from(o), h: Float64Array.from(h), l: Float64Array.from(l), c: Float64Array.from(c),
  vol: null, length: c.length, __barStore: true,
});
const GEOM = { padX: 8, slot: 20, padT: 40, chartH: 520, priceMin: -10, priceMax: 210 };
const frameOf = (over = {}) => ({
  renderStart: 0, renderEnd: 4, priceMin: GEOM.priceMin, priceMax: GEOM.priceMax,
  padX: GEOM.padX, slot: GEOM.slot, padT: GEOM.padT, chartH: GEOM.chartH,
  scaleMode: 'linear', lodK: 1, packOrigin: 0, vOrigin: 0, ...over,
});
const scopeOf = (s) => ({ bars: s, vol: null, lodBuckets: null, seriesLen: s.length, depths: new Float64Array(s.length) });

test('the re-emitted COLUMN stride matches chart-3d (byte-contract precondition)', () => {
  assert.equal(COLUMN_INSTANCE_FLOATS, CHART3D_COLUMN_FLOATS, 'COLUMN_INSTANCE_FLOATS ≡ chart-3d');
  assert.equal(COLUMN_INSTANCE_FLOATS, 3);
});

test('BYTE-PARITY + PARTITION: up/down streams ≡ chart-3d columnInstances for the value≥baseline split', () => {
  const closes = [1, -2, 3];   // mixed sign around baseline 0 → 2 up (bars 0,2), 1 down (bar 1)
  const s = store(closes, closes, closes, closes);
  const { up, down } = columnInstanceStreams(frameOf({ renderEnd: 2 }), s, 3, 0);
  const yOf = (p) => priceToValue(p, 'linear') - 0, yBase = yOf(0);
  // up = bars 0 (x0) + 2 (x2); down = bar 1 (x1). x = i − packOrigin(0). Data-space yOf.
  const upExpect = columnInstances([[0, yBase, yOf(1)], [2, yBase, yOf(3)]]);
  const downExpect = columnInstances([[1, yBase, yOf(-2)]]);
  assert.equal(up.count, 2); assert.equal(down.count, 1);
  assert.deepEqual([...up.data], [...upExpect], 'UP stream byte-identical to chart-3d columnInstances');
  assert.deepEqual([...down.data], [...downExpect], 'DOWN stream byte-identical');
});

test('columnInstanceStreams: a value EXACTLY at the baseline goes UP (value≥baseline); a NaN draws no column', () => {
  const s = store([0, NaN, 5], [0, NaN, 5], [0, NaN, 5], [0, NaN, 5]);
  const { up, down } = columnInstanceStreams(frameOf({ renderEnd: 2 }), s, 3, 0);
  assert.equal(up.count, 2, 'value 0 (==baseline) and 5 → up; the NaN bar drops (no column)');
  assert.equal(down.count, 0);
});

test('columnStore: o=h=l=c=close ALIAS (the CLOSE-FIT band — never extends to the baseline, so log stays valid)', () => {
  const raw = store([9, 9], [1, 1], [0, 0], [5, 6]);   // only close should survive into the derived store
  const d = columnStore(raw);
  assert.equal(d.o, raw.c, 'o aliases close (not the baseline — the band must not reach 0 for log)');
  assert.equal(d.h, raw.c); assert.equal(d.l, raw.c); assert.equal(d.c, raw.c, 'all columns alias close (close-fit band, like line/area)');
});

test('columnInstanceStreams: the baseline is CLAMPED into [priceMin,priceMax] for the origin y (a below-range baseline → the pane floor, never a log-invalid price)', () => {
  const s = store([5, 5, 5], [5, 5, 5], [5, 5, 5], [5, 5, 5]);
  const { up } = columnInstanceStreams(frameOf({ renderEnd: 2, priceMin: 3, priceMax: 8 }), s, 3, 0);   // baseline 0 is BELOW priceMin 3
  const yFloor = priceToValue(3, 'linear') - 0;   // clamp(0,3,8)=3 → the origin y is the pane floor, not yOf(0)
  assert.equal(up.count, 3);
  assert.equal(up.data[1], yFloor, 'yA (origin) = yOf(clamped baseline = priceMin), never yOf(0)');
});

test('columnInstanceStreams: at K>1 it emits ONE column per K-bar BUCKET (LOD parity with candle/line), NOT one per bar', () => {
  const closes = Array.from({ length: 20 }, (_v, i) => 10 + i);   // all up (baseline 0), no holes
  const s = store(closes, closes, closes, closes);
  const { up, down } = columnInstanceStreams(frameOf({ renderEnd: 19, lodK: 4 }), s, 20, 0);
  assert.equal(up.count + down.count, 5, '20 bars / K=4 = 5 buckets → 5 columns, NOT 20 (the unbounded-instance HIGH fix)');
  assert.equal(down.count, 0);
  assert.equal(columnInstanceStreams(frameOf({ renderEnd: 19, lodK: 1 }), s, 20, 0).up.count, 20, 'K=1 emits every bar (decimation is real, not a coincidence)');
});

test('columnStreamsOf: reads up (instance) + down (vertex); down empty on an all-up pack; throws on non-quad', () => {
  const pack = columnsRenderPrimitive(frameOf(), scopeOf(store([1, 2, 3, 4, 5], [1, 2, 3, 4, 5], [1, 2, 3, 4, 5], [1, 2, 3, 4, 5])));
  assert.equal(pack.kind, 'quad');
  assert.equal(pack.pipelineKey, COLUMNS_PIPELINE_KEY);
  assert.equal(validatePrimitivePack(pack), true);
  const { up, down } = columnStreamsOf(pack);
  assert.equal(up.count, 5, 'all 5 values ≥ baseline 0 → all up');
  assert.equal(down.count, 0, 'the down token is empty (v1 price/baseline-0 → all-green)');
  assert.equal(pack.uniforms.upCount, 5); assert.equal(pack.uniforms.downCount, 0);
  assert.equal(pack.uniforms.baseline, COLUMNS_BASELINE);
  assert.throws(() => columnStreamsOf({ kind: 'ribbon', buffers: {}, uniforms: {} }), /quad/);
});

test('descriptor assembly: registered id `columns`, A2, reduceOhlcColumnar, arcade:false / shared-A; live tick FULL-RENDERS', () => {
  assert.ok(listRepresentations().includes('columns'));
  assert.equal(pickRepresentation('columns'), COLUMNS_REPRESENTATION);
  assert.equal(COLUMNS_REPRESENTATION.klass, 'A2');
  assert.equal(COLUMNS_REPRESENTATION.reduce, reduceOhlcColumnar);
  assert.equal(COLUMNS_REPRESENTATION.capabilities.arcade, false);
  assert.equal(COLUMNS_REPRESENTATION.capabilities.persistenceScope, 'shared-A');
  const raw = { bars: store([9, 9], [9, 9], [9, 9], [5, 6]), vol: null, length: 2, idxAt: (t) => t, timeAt: (i) => i };
  assert.equal(COLUMNS_REPRESENTATION.transform(raw, {}).bars.c, raw.bars.c, 'transform aliases close');
  assert.equal(COLUMNS_REPRESENTATION.updateLastUnit({ data: new Float32Array(0), count: 0 }, {}), false, 'columns full-render the tick (v1)');
  assert.equal(COLUMNS_REPRESENTATION.liveReduce({ bars: raw.bars }, {}).kind, 'extend');
});
