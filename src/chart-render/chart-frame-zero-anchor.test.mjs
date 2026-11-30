// src/chart-render/chart-frame-zero-anchor.test.mjs — DP-5 bar review p1 MED-1: the
// CATEGORICAL bar's LINEAR band anchors at ZERO (a close-fit band [95,105] truncates bars
// into a 10-35× lie factor — the classic dataviz law). The rule is opt-in (zeroAnchor),
// linear-only (0 is log-illegal; an explicit-log positive bar chart keeps the data band),
// and inert when 0 already sits inside the band.
// Run: node --test src/chart-render/chart-frame-zero-anchor.test.mjs
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildChartFrame } from './chart-frame.ts';

function closeFit(values) {
  const n = values.length;
  const c = Float64Array.from(values);
  return { o: c, h: c, l: c, c, vol: null, length: n, __barStore: true };
}

const frameOf = (values, opts = {}) => buildChartFrame({
  axisSide: 'right', W: 900, H: 500, viewStart: 0, viewEnd: values.length - 1, padT: 20, padB: 30,
  bars: closeFit(values), vol: null, totalBars: values.length, svgId: 'za', ...opts,
});

const POS = [95, 96, 98, 101, 103, 105];                    // the lie-factor corpus (all-positive, far from 0)

describe('MED-1 — the zero-anchored linear band matrix (swept in one pin)', () => {
  test('all-positive + zeroAnchor + linear: the band floor IS 0 (bars rise from the truth, never a 10-35× lie)', () => {
    const f = frameOf(POS, { scaleMode: 'linear', zeroAnchor: true });
    assert.equal(f.lo, 0, 'lo unioned to 0');
    assert.equal(f.hi, 105, 'hi = the data max');
    assert.ok(f.priceMin <= 0, `the margined band keeps 0 visible (priceMin ${f.priceMin})`);
  });
  test('all-positive WITHOUT zeroAnchor: the close-fit band is untouched (columns/price series keep their seam)', () => {
    const f = frameOf(POS, { scaleMode: 'linear' });
    assert.equal(f.lo, 95, 'the opt-in guard never leaks into other types');
  });
  test('all-positive + zeroAnchor + LOG: the data band survives (0 is log-illegal; explicit-log bars are the caller\'s choice)', () => {
    const f = frameOf(POS, { scaleMode: 'log', zeroAnchor: true });
    assert.equal(f.lo, 95, 'log keeps the pure data band');
    assert.ok(Number.isFinite(f.priceMin), 'and the log band stays finite');
  });
  test('all-NEGATIVE + zeroAnchor + linear: the band CEILING is 0 (downward bars hang from the truth)', () => {
    const f = frameOf([-5, -3, -1], { scaleMode: 'linear', zeroAnchor: true });
    assert.equal(f.hi, 0);
    assert.equal(f.lo, -5);
  });
  test('straddling values: 0 already inside — the anchor is INERT (byte-identical band)', () => {
    const a = frameOf([-3, 5, 12], { scaleMode: 'linear', zeroAnchor: true });
    const b = frameOf([-3, 5, 12], { scaleMode: 'linear' });
    assert.equal(a.lo, b.lo);
    assert.equal(a.hi, b.hi);
  });
});
