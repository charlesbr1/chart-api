// src/chart/reducer.test.mjs — pure transitions of the chart instance store.
// Run: node --test src/chart/reducer.test.mjs (hermetic; in `npm run check`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialState, defaultView, DEFAULT_VIEW_BARS, MIN_VIEW_BARS, EMPTY_VIEW } from './state.ts';
import { reduce, clampView } from './reducer.ts';

const boot = () => initialState({ asset: 'btc', tf: '1d' });
const loaded = (len = 1000) => reduce(boot(), { type: 'seriesLoaded', asset: 'btc', tf: '1d', length: len });

test('initialState is empty until a series loads', () => {
  const s = boot();
  assert.equal(s.seriesLen, 0);
  assert.deepEqual(s.view, { start: 0, end: -1 });
  assert.ok(Object.isFrozen(s));
});

test('seriesLoaded sets the default window (last DEFAULT_VIEW_BARS bars)', () => {
  const s = loaded(1000);
  assert.equal(s.seriesLen, 1000);
  assert.deepEqual(s.view, { start: 1000 - DEFAULT_VIEW_BARS, end: 999 });
});

test('seriesLoaded on a short series shows everything', () => {
  const s = loaded(50);
  assert.deepEqual(s.view, { start: 0, end: 49 });
});

test('seriesLoaded for a STALE asset:tf is ignored (slow ensure resolving late)', () => {
  let s = loaded(1000);
  s = reduce(s, { type: 'setAsset', asset: 'eth' });
  const after = reduce(s, { type: 'seriesLoaded', asset: 'btc', tf: '1d', length: 500 });
  assert.equal(after, s);                       // identity — nothing applied
  assert.equal(after.seriesLen, 0);
});

test('setAsset/setTf reset the loaded series and view; same value is a no-op', () => {
  const s = loaded(1000);
  assert.equal(reduce(s, { type: 'setAsset', asset: 'btc' }), s);
  assert.equal(reduce(s, { type: 'setTf', tf: '1d' }), s);
  const sw = reduce(s, { type: 'setTf', tf: '4h' });
  assert.equal(sw.tf, '4h');
  assert.equal(sw.seriesLen, 0);
  assert.deepEqual(sw.view, EMPTY_VIEW);
});

test('seriesLoaded with an ANCHOR re-uses the mapped era instead of the default window', () => {
  let s = boot();
  s = reduce(s, { type: 'seriesLoaded', asset: 'btc', tf: '1d', length: 5000, anchor: { start: 1200, end: 1439 } });
  assert.deepEqual(s.view, { start: 1200, end: 1439 });
  // a degenerate anchor (collapsed by idxAt on a much coarser tf) grows to the min span
  let s2 = reduce(reduce(boot(), { type: 'setTf', tf: '1w' }),
    { type: 'seriesLoaded', asset: 'btc', tf: '1w', length: 500, anchor: { start: 171, end: 173 } });
  assert.equal(s2.view.end - s2.view.start + 1, MIN_VIEW_BARS);
  assert.equal(s2.view.start, 171);
  // an out-of-data anchor clamps inside; a broken one (NaN) falls back to the default window
  let s3 = reduce(boot(), { type: 'seriesLoaded', asset: 'btc', tf: '1d', length: 100, anchor: { start: 90, end: 329 } });
  assert.deepEqual(s3.view, { start: 0, end: 99 });
  let s4 = reduce(boot(), { type: 'seriesLoaded', asset: 'btc', tf: '1d', length: 1000, anchor: { start: NaN, end: 50 } });
  assert.deepEqual(s4.view, defaultView(1000));
});

test('liveExtended follows the right edge when pinned, holds position when panned back', () => {
  let s = loaded(1000);                          // default view [760..999] — pinned at the edge
  s = reduce(s, { type: 'liveExtended', length: 1002 });
  assert.equal(s.seriesLen, 1002);
  assert.deepEqual(s.view, { start: 762, end: 1001 });           // span-preserving slide to the new edge
  // pan back, then grow again → the view must HOLD
  s = reduce(s, { type: 'setVisibleRange', start: 100, end: 339 });
  s = reduce(s, { type: 'liveExtended', length: 1005 });
  assert.equal(s.seriesLen, 1005);
  assert.deepEqual(s.view, { start: 100, end: 339 });
  // same length (forming tick) and unloaded states are identity
  assert.equal(reduce(s, { type: 'liveExtended', length: 1005 }), s);
  const empty = boot();
  assert.equal(reduce(empty, { type: 'liveExtended', length: 50 }), empty);
});

test('setVisibleRange clamps into the data and keeps the span', () => {
  const s = loaded(1000);
  assert.deepEqual(reduce(s, { type: 'setVisibleRange', start: 100, end: 339 }).view, { start: 100, end: 339 });
  // overflow right → shifted back, span preserved
  assert.deepEqual(reduce(s, { type: 'setVisibleRange', start: 900, end: 1139 }).view, { start: 760, end: 999 });
  // overflow left → shifted forward
  assert.deepEqual(reduce(s, { type: 'setVisibleRange', start: -50, end: 189 }).view, { start: 0, end: 239 });
});

test('setVisibleRange enforces the minimum span (grown rightward)', () => {
  const s = loaded(1000);
  const v = reduce(s, { type: 'setVisibleRange', start: 500, end: 502 }).view;
  assert.deepEqual(v, { start: 500, end: 500 + MIN_VIEW_BARS - 1 });
});

test('setVisibleRange wider than the series shows the whole series', () => {
  const s = loaded(100);
  assert.deepEqual(reduce(s, { type: 'setVisibleRange', start: -500, end: 700 }).view, { start: 0, end: 99 });
});

test('setVisibleRange rounds fractional bounds and orders a reversed pair', () => {
  const s = loaded(1000);
  assert.deepEqual(reduce(s, { type: 'setVisibleRange', start: 339.4, end: 100.2 }).view, { start: 100, end: 339 });
});

test('setVisibleRange is identity on no-op / unloaded / non-finite input', () => {
  const s = loaded(1000);
  const same = reduce(s, { type: 'setVisibleRange', start: s.view.start, end: s.view.end });
  assert.equal(same, s);
  const empty = boot();
  assert.equal(reduce(empty, { type: 'setVisibleRange', start: 0, end: 100 }), empty);
  assert.equal(reduce(s, { type: 'setVisibleRange', start: NaN, end: 100 }), s);
  assert.equal(reduce(s, { type: 'setVisibleRange', start: 0, end: Infinity }), s);
});

test('clampView: series shorter than MIN_VIEW_BARS clamps the span to the series', () => {
  assert.deepEqual(clampView(0, 100, 5), { start: 0, end: 4 });
  assert.equal(clampView(0, 10, 0), null);
  // 1-bar series corner: every request collapses to {0,0}, never an inverted/empty view
  assert.deepEqual(clampView(5, 5, 1), { start: 0, end: 0 });
  assert.deepEqual(clampView(-3, 9, 1), { start: 0, end: 0 });
});

test('defaultView on empty length is the EMPTY view', () => {
  assert.deepEqual(defaultView(0), EMPTY_VIEW);
});

test('unknown action is identity', () => {
  const s = loaded(10);
  assert.equal(reduce(s, /** @type {*} */ ({ type: 'nope' })), s);
});

// ── setType (P4.1 — the DP-3 representation swap; field-only, NO view/seriesLen reset) ──────────

test('setType: initial state defaults to candle with frozen empty params; config.type threads through', () => {
  const s = boot();
  assert.equal(s.type, 'candle');
  assert.deepEqual(s.typeParams, {});
  assert.ok(Object.isFrozen(s.typeParams));
  const line = initialState({ asset: 'btc', tf: '1d', type: 'line' });
  assert.equal(line.type, 'line');
});

test('setType: same id + same params → SAME reference (the idempotence gate rides this)', () => {
  const s = loaded(1000);
  assert.equal(reduce(s, { type: 'setType', seriesType: 'candle' }), s);
  assert.equal(reduce(s, { type: 'setType', seriesType: 'candle', typeParams: {} }), s);
  const withParams = reduce(s, { type: 'setType', seriesType: 'line', typeParams: { k: 1 } });
  assert.equal(reduce(withParams, { type: 'setType', seriesType: 'line', typeParams: { k: 1 } }), withParams);
});

test('setType: a type change is FIELD-ONLY — seriesLen/view/asset/tf survive (shared-A time map, no blank)', () => {
  const s = reduce(loaded(1000), { type: 'setVisibleRange', start: 100, end: 400 });
  const t = reduce(s, { type: 'setType', seriesType: 'line' });
  assert.notEqual(t, s);
  assert.ok(Object.isFrozen(t));
  assert.equal(t.type, 'line');
  assert.equal(t.seriesLen, 1000, 'NO seriesLen reset (setAsset/setTf shape would blank the chart)');
  assert.deepEqual(t.view, { start: 100, end: 400 }, 'view survives the swap');
  assert.equal(t.asset, s.asset);
  assert.equal(t.tf, s.tf);
});

test('setType: params-only change on the same id is a real transition; params are copied + frozen', () => {
  const s = loaded(50);
  const p = { smoothing: 2 };
  const t = reduce(s, { type: 'setType', seriesType: 'candle', typeParams: p });
  assert.notEqual(t, s);
  assert.deepEqual(t.typeParams, { smoothing: 2 });
  assert.ok(Object.isFrozen(t.typeParams));
  assert.notEqual(t.typeParams, p, 'defensive copy — caller mutation cannot reach the state');
  const t2 = reduce(t, { type: 'setType', seriesType: 'candle', typeParams: { smoothing: 3 } });
  assert.notEqual(t2, t, 'a param VALUE change transitions');
  const t3 = reduce(t2, { type: 'setType', seriesType: 'candle' });
  assert.notEqual(t3, t2, 'dropping params (back to empty) transitions too');
  assert.deepEqual(t3.typeParams, {});
});

test('setType: an empty/absent id is a no-op (same reference)', () => {
  const s = loaded(50);
  assert.equal(reduce(s, { type: 'setType', seriesType: '' }), s);
});

test('setType: the type SURVIVES setAsset/setTf/seriesLoaded/liveExtended (a chart-level display mode, TV semantics)', () => {
  let s = reduce(loaded(1000), { type: 'setType', seriesType: 'line' });
  s = reduce(s, { type: 'setAsset', asset: 'eth' });
  assert.equal(s.type, 'line', 'setAsset keeps the type');
  s = reduce(s, { type: 'seriesLoaded', asset: 'eth', tf: '1d', length: 500 });
  assert.equal(s.type, 'line', 'seriesLoaded keeps the type');
  s = reduce(s, { type: 'setTf', tf: '4h' });
  assert.equal(s.type, 'line', 'setTf keeps the type');
  s = reduce(s, { type: 'seriesLoaded', asset: 'eth', tf: '4h', length: 800 });
  s = reduce(s, { type: 'liveExtended', length: 801 });
  assert.equal(s.type, 'line', 'liveExtended keeps the type');
});

test('setType: NaN params compare EQUAL (no spurious transition on an out-of-contract NaN value)', () => {
  const s = loaded(50);
  const t = reduce(s, { type: 'setType', seriesType: 'candle', typeParams: { k: NaN } });
  assert.notEqual(t, s, 'first NaN-params call transitions (params changed from empty)');
  assert.equal(reduce(t, { type: 'setType', seriesType: 'candle', typeParams: { k: NaN } }), t,
    'a second identical NaN-params call is a SAME-REF no-op (NaN-aware compare)');
});

// ── DP-3 T3-E — displayLenChanged (the Class-B display-unit view re-fit) ──────────────────────────────────
test('displayLenChanged: span-preserving right-aligned re-fit; same-length and zero-length no-op', () => {
  const s0 = reduce(reduce(initialState({ asset: 'btc', tf: '1d' }), { type: 'seriesLoaded', asset: 'btc', tf: '1d', length: 1500 }), { type: 'setVisibleRange', start: 1200, end: 1439 });
  assert.equal(s0.view.end - s0.view.start, 239);
  // a Renko switch: 1500 raw bars → 80 columns — the 240-span clamps to the whole 80, right-aligned
  const b = reduce(s0, { type: 'displayLenChanged', length: 80 });
  assert.equal(b.seriesLen, 80);
  assert.deepEqual(b.view, { start: 0, end: 79 }, 'span > len ⇒ the whole series, right edge pinned');
  // back to an A type: 80 → 1500 — the (clamped-to-80) span rides right-aligned onto the raw length
  const back = reduce(b, { type: 'displayLenChanged', length: 1500 });
  assert.equal(back.seriesLen, 1500);
  assert.equal(back.view.end, 1499, 'right-aligned');
  assert.equal(back.view.end - back.view.start, b.view.end - b.view.start, 'span preserved across the round-trip');
  assert.equal(reduce(back, { type: 'displayLenChanged', length: 1500 }), back, 'same length ⇒ the SAME state (no churn)');
  assert.equal(reduce(back, { type: 'displayLenChanged', length: 0 }), back, 'zero length ⇒ no-op (the blank path owns empties)');
  // a small span stays a small span on a shrink (right-aligned window into the columns)
  const narrow = reduce(reduce(s0, { type: 'setVisibleRange', start: 1430, end: 1439 }), { type: 'displayLenChanged', length: 80 });
  assert.deepEqual(narrow.view, { start: 70, end: 79 }, '10-bar span → the last 10 columns');
});

test('displayLenChanged (review T3 pass-1 MEDIUM): pinned follows the edge; panned-back HOLDS — a live renko tick never yanks the view', () => {
  const s0 = reduce(reduce(initialState({ asset: 'btc', tf: '1d' }), { type: 'seriesLoaded', asset: 'btc', tf: '1d', length: 100 }), { type: 'setVisibleRange', start: 10, end: 40 });
  // the per-tick renko sequence: liveExtended clobbers seriesLen to RAW units, then the sync re-fits to columns
  const tick = reduce(reduce(s0, { type: 'liveExtended', length: 250 }), { type: 'displayLenChanged', length: 100 });
  assert.deepEqual(tick.view, { start: 10, end: 40 }, 'panned-back position HELD through the raw→column round-trip');
  assert.equal(tick.seriesLen, 100, 'the display-unit length landed');
  // pinned: the view rides the edge span-preserved when a reversal appends a column
  const pinned = reduce(reduce(s0, { type: 'setVisibleRange', start: 69, end: 99 }), { type: 'displayLenChanged', length: 101 });
  assert.deepEqual(pinned.view, { start: 70, end: 100 }, 'pinned follows the new edge, span preserved');
});

test('displayLenChanged (pass-3, col>raw regime): a DISPLAY-unit liveExtended holds a panned-back column view', () => {
  // columns (300) exceed raw bars (100): the seams now dispatch liveExtended with the DISPLAYED length,
  // so the column-unit view is never clamped through the smaller raw space (the pass-3 squash+yank shape).
  const s0 = reduce(reduce(initialState({ asset: 'btc', tf: '1d' }), { type: 'seriesLoaded', asset: 'btc', tf: '1d', length: 300 }), { type: 'setVisibleRange', start: 200, end: 240 });
  const tick = reduce(s0, { type: 'liveExtended', length: 301 });   // one column appended (a reversal)
  assert.deepEqual(tick.view, { start: 200, end: 240 }, 'panned-back HELD (not pinned: 240 < 299)');
  assert.equal(reduce(tick, { type: 'displayLenChanged', length: 301 }), tick, 'the sync no-ops (same displayed length)');
  const pinned0 = reduce(s0, { type: 'setVisibleRange', start: 260, end: 299 });
  const pinnedTick = reduce(pinned0, { type: 'liveExtended', length: 301 });
  assert.deepEqual(pinnedTick.view, { start: 261, end: 300 }, 'pinned follows, span preserved');
});
