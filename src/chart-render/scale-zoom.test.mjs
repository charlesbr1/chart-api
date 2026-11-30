// Unit tests — scale-zoom.ts (§8 manual Y-scale + box-zoom band math).
// Run: node --test src/chart-render/scale-zoom.test.mjs
//
// The load-bearing properties: anchor prices stay EXACTLY fixed under zoom (u-space lerp),
// log zooms multiply RATIOS while linear zooms multiply DELTAS (matrix over modes), drags are
// total-delta reversible, and boxSelection inverts the exact projection the pixels use.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  zoomedBand, bandCenterPrice, draggedBandY, draggedSpanFactorX, boxSelection,
  Y_DRAG_GAIN,
} from './scale-zoom.ts';
import { priceToY, yToPrice, logBand } from './price-scale.ts';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: |${a} - ${b}| > ${tol}`);
const relNear = (a, b, rel, msg) => near(a, b, Math.abs(b) * rel, msg);

test('zoomedBand: anchor price is EXACTLY a fixed point (matrix: modes × factors × anchors)', () => {
  const band = { lo: 80, hi: 125 };
  for (const mode of ['log', 'linear', 'percent']) {
    for (const factor of [0.25, 0.5, 0.9, 1.1, 2, 4]) {
      for (const anchor of [80, 100, 125]) {
        const z = zoomedBand(band, anchor, factor, mode);
        assert.ok(z, `${mode} f=${factor} a=${anchor} produced a band`);
        // the anchor's RELATIVE position in scale space is preserved ⇒ re-zooming by 1/f returns the band
        const back = zoomedBand(z, anchor, 1 / factor, mode);
        relNear(back.lo, band.lo, 1e-12, `${mode} f=${factor} a=${anchor} lo round-trip`);
        relNear(back.hi, band.hi, 1e-12, `${mode} f=${factor} a=${anchor} hi round-trip`);
        // interior anchor stays interior; widening (f>1) grows the span in u-space
        if (anchor > band.lo && anchor < band.hi) {
          assert.ok(z.lo < anchor && anchor < z.hi, `${mode} f=${factor} anchor stays interior`);
        }
      }
    }
  }
});

test('zoomedBand semantics: log preserves the anchor RATIO structure, linear the DELTAS', () => {
  const band = { lo: 100, hi: 400 };
  const zLog = zoomedBand(band, 200, 2, 'log');
  // u-space doubling about ln(200): lo 100→ratio 2 → 200/(2²)=50 ; hi 400→ratio 2 → 200·2²=800
  relNear(zLog.lo, 50, 1e-12, 'log lo');
  relNear(zLog.hi, 800, 1e-12, 'log hi');
  const zLin = zoomedBand(band, 200, 2, 'linear');
  near(zLin.lo, 0, 1e-9, 'linear lo: 200 + (100-200)*2');
  near(zLin.hi, 600, 1e-9, 'linear hi: 200 + (400-200)*2');
});

test('zoomedBand guards: degenerate/invalid inputs return null (caller keeps the old band)', () => {
  const b = { lo: 10, hi: 20 };
  assert.equal(zoomedBand(b, 15, 1, 'linear'), null, 'factor 1 is a no-op');
  assert.equal(zoomedBand(b, 15, 0, 'linear'), null, 'factor 0');
  assert.equal(zoomedBand(b, 15, -2, 'linear'), null, 'negative factor');
  assert.equal(zoomedBand(b, 15, NaN, 'linear'), null, 'NaN factor');
  assert.equal(zoomedBand({ lo: 20, hi: 10 }, 15, 2, 'linear'), null, 'inverted band');
  assert.equal(zoomedBand({ lo: 10, hi: 10 }, 10, 2, 'linear'), null, 'zero-span band');
  assert.equal(zoomedBand({ lo: -5, hi: 10 }, 1, 2, 'log'), null, 'log rejects lo ≤ 0');
  assert.equal(zoomedBand(b, -1, 2, 'log'), null, 'log rejects anchor ≤ 0');
  assert.equal(zoomedBand(b, NaN, 2, 'linear'), null, 'NaN anchor');
  assert.ok(zoomedBand({ lo: -50, hi: 50 }, 0, 2, 'linear'), 'linear accepts negative prices (catalog data)');
});

test('zoomedBand clamps: cannot collapse below the span floor nor exit the representable window', () => {
  const b = { lo: 100, hi: 100 + 1e-7 };
  assert.equal(zoomedBand(b, 100, 1e-9, 'linear'), null, 'span floor holds');
  const wide = { lo: 1e-300, hi: 1e300 };
  assert.equal(zoomedBand(wide, 1, 4, 'log'), null, 'ln-space cap keeps prices finite');
});

test('bandCenterPrice: scale-space center (geometric for log, arithmetic for linear)', () => {
  relNear(bandCenterPrice({ lo: 100, hi: 400 }, 'log'), 200, 1e-12, 'log center = geometric mean');
  near(bandCenterPrice({ lo: 100, hi: 400 }, 'linear'), 250, 1e-9, 'linear center = midpoint');
});

test('draggedBandY: down widens, up narrows, total-delta reversible, anchor fixed', () => {
  const press = { lo: 90, hi: 110 };
  const down = draggedBandY(press, 60, 300, 100, 'linear');
  assert.ok(down.hi - down.lo > 20, 'drag down widens (candles flatten)');
  const up = draggedBandY(press, -60, 300, 100, 'linear');
  assert.ok(up.hi - up.lo < 20, 'drag up narrows');
  const back = draggedBandY(press, 0, 300, 100, 'linear');
  assert.equal(back, null, 'returning to the press point is a no-op (factor 1) — the caller keeps the press band');
  const full = draggedBandY(press, 300, 300, 100, 'linear');
  relNear((full.hi - full.lo) / 20, Math.exp(Y_DRAG_GAIN), 1e-9, 'full-gutter drag = the pinned gain');
  assert.equal(draggedBandY(press, 50, 0, 100, 'linear'), null, 'zero gutter guard');
  assert.equal(draggedBandY(press, NaN, 300, 100, 'linear'), null, 'NaN dy guard');
});

test('draggedSpanFactorX: right = zoom in (factor < 1), left = out, reversible, guards', () => {
  assert.ok(draggedSpanFactorX(100, 800) < 1, 'drag right stretches (span shrinks)');
  assert.ok(draggedSpanFactorX(-100, 800) > 1, 'drag left compresses (span grows)');
  relNear(draggedSpanFactorX(100, 800) * draggedSpanFactorX(-100, 800), 1, 1e-12, 'symmetric');
  assert.equal(draggedSpanFactorX(50, 0), 1, 'zero plot width = inert');
  assert.equal(draggedSpanFactorX(NaN, 800), 1, 'NaN = inert');
});

// ── boxSelection ───────────────────────────────────────────────────────────────────────────
const GEOM = (() => {
  const raw = { lo: 100, hi: 200 };
  const { priceMin, priceMax } = logBand(raw.lo, raw.hi, undefined, 'linear');
  return {
    padX: 40, padR: 56, padT: 10, chartH: 300, slot: 8, viewStart: 500, viewEnd: 592, cw: 840,
    priceMin, priceMax, raw,
  };
})();

test('boxSelection: inverts the exact pixel projection (metamorphic vs priceToY/legacyPixelX)', () => {
  // pick two bars + two prices, project them to pixels, box them, expect them back
  const barA = 520, barB = 560, pLo = 120, pHi = 180;
  const xA = GEOM.padX + (barA - GEOM.viewStart + 0.5) * GEOM.slot;
  const xB = GEOM.padX + (barB - GEOM.viewStart + 0.5) * GEOM.slot;
  const yHi = priceToY(pHi, GEOM.priceMin, GEOM.priceMax, GEOM.padT, GEOM.chartH, 'linear');
  const yLo = priceToY(pLo, GEOM.priceMin, GEOM.priceMax, GEOM.padT, GEOM.chartH, 'linear');
  const sel = boxSelection(xA, yHi, xB, yLo, GEOM, 'linear');
  assert.ok(sel, 'selection produced');
  assert.equal(sel.start, barA);
  assert.equal(sel.end, barB);
  relNear(sel.band.lo, pLo, 1e-9, 'band lo');
  relNear(sel.band.hi, pHi, 1e-9, 'band hi');
});

test('boxSelection: corner order + plot clamping are normalized; degenerate rects are null', () => {
  const a = boxSelection(200, 250, 300, 60, GEOM, 'linear');
  const b = boxSelection(300, 60, 200, 250, GEOM, 'linear');
  assert.deepEqual(a, b, 'any corner order');
  const clamped = boxSelection(-500, -500, 5000, 5000, GEOM, 'linear');
  assert.ok(clamped, 'a rect swallowing the plot clamps to it');
  assert.ok(clamped.band.hi > clamped.band.lo);
  assert.equal(boxSelection(100, 100, 101, 300, GEOM, 'linear'), null, 'a 1px-wide box is a click');
  assert.equal(boxSelection(100, 100, 300, 101, GEOM, 'linear'), null, 'a 1px-tall box is a click');
  assert.equal(boxSelection(100, 100, 300, 200, { ...GEOM, slot: 0 }, 'linear'), null, 'zero slot guard');
});

test('boxSelection: log mode round-trips through the log projection', () => {
  const { priceMin, priceMax } = logBand(100, 200, undefined, 'log');
  const g = { ...GEOM, priceMin, priceMax };
  const yHi = priceToY(180, priceMin, priceMax, g.padT, g.chartH, 'log');
  const yLo = priceToY(120, priceMin, priceMax, g.padT, g.chartH, 'log');
  const sel = boxSelection(200, yHi, 400, yLo, g, 'log');
  relNear(sel.band.lo, 120, 1e-9, 'log band lo');
  relNear(sel.band.hi, 180, 1e-9, 'log band hi');
  // and the returned band re-projects INSIDE the pixel rect it came from (self-consistency)
  const yCheck = priceToY(sel.band.hi, priceMin, priceMax, g.padT, g.chartH, 'log');
  near(yCheck, yHi, 1e-6, 'band hi re-projects to the box top');
});

test('boxSelection: a same-bar box still yields a ≥1-bar window (end > start)', () => {
  const x = GEOM.padX + (520 - GEOM.viewStart + 0.5) * GEOM.slot;
  const sel = boxSelection(x - 1.5, 60, x + 1.5, 250, GEOM, 'linear');
  assert.ok(sel, 'thin-but-valid box');
  assert.ok(sel.end > sel.start, 'window never collapses');
});


test('boxSelection: a rect dragged past the RIGHT plot edge clamps end to viewEnd (never viewEnd+1)', () => {
  const sel = boxSelection(700, 60, 5000, 250, GEOM, 'linear');
  assert.ok(sel, 'clamped rect is valid');
  assert.equal(sel.end, GEOM.viewEnd, 'the exclusive right edge never admits an unboxed bar');
  assert.ok(sel.start <= sel.end);
});
