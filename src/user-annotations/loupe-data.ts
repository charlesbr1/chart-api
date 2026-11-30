'use strict';
/**
 * user-annotations/loupe-data.js — the COMMIT-TIME data side of the Loupe (#71).
 *
 * Computes the child-candle payload (`line._kids`) a loupe renders, OUTSIDE the render path (the
 * drawing ctx has no OHLCV — P1 — and does not need it: hosts call this at commit / drag-settle /
 * tf-cycle / data-change and stamp the result onto the line; the pure engine just draws it).
 *
 * Pure + DI'd: no window globals — callers pass the chart series and an AssetSeries-like resolver, so
 * the whole policy (default-TF pick, budget, coverage refusal) is headless-testable.
 *
 *   computeLoupeKids(line, opts) -> kids        (the d._kids contract, see chart-render/drawings/loupe.ts)
 *   pickLoupeTf(spanSec, chartStepSec, opts)    (the default/cycle ladder policy, exported for tests)
 *
 * opts: {
 *   series,                  // the CHART series ({ timeAt, idxAt, length, st }) — bar↔epoch boundary
 *   resolve(asset, tf),      // sync resolver (AssetSeries.resolve) → child Series | null (not cached yet)
 *   asset, chartTf,          // what the chart displays
 *   stepSec(tf),             // tf token → seconds (AssetSeries.stepSec)
 *   tfCandidates,            // ordered FINEST→COARSEST candidate tokens (host: ladder/TF_ORDER slice)
 * }
 *
 * HONESTY: a refusal is always a written reason (« hors couverture », « > budget ») — never a silent
 * clamp; partial coverage slices what exists and stamps a `note` (« ≥ 2017 ») instead of interpolating.
 */

// ── DI'd shapes (structural; only the members this module actually reads — accepts the real
// AssetSeries `Series` AND the headless test mocks, no over-claiming) ─────────────────────────────

/** The CHART series — the bar↔epoch boundary. */
interface ChartSeries {
  timeAt(idx: number): number;
  idxAt(timeSec: number): number;
  length: number;
}

/** A resolved CHILD (finer-TF) series — the CHART boundary members + its OHLCV columns. */
interface ChildSeries extends ChartSeries {
  bars: { o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array };
  vol: Float64Array | null;
}

/** A loupe drawing record — only the geometry/tf this data builder reads (the render-side record is richer). */
interface LoupeLine {
  p1: { bar: number };
  p2: { bar: number };
  tf?: string;
}

/** The DI'd policy/data inputs (mirrors the optsFor() factory in index.ts). */
interface LoupeOpts {
  series: ChartSeries | null | undefined;
  resolve(asset: string, tf: string): ChildSeries | null | undefined;
  asset: string;
  chartTf: string;
  stepSec(tf: string): number;
  tfCandidates: Iterable<string>;
  /** Reveal/edge clamp (graded puzzles): the host's displayed boundary epoch. */
  maxEpoch?: number | null;
}

/**
 * The stamped child-candle payload (the d._kids contract). Discriminated by `state`; the 'ok' variant
 * carries the parallel typed-array columns + footprint + the optional partial-coverage `note`.
 * Mirrors the consumer's LoupeKids in chart-render/drawings/loupe.ts.
 */
type LoupeKids =
  | { state: 'ok'; tf?: string; count: number; b0: number; b1: number;
      o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array;
      vol: Float64Array | null; kx: Float64Array; kw: number; note?: string }
  | { state: 'loading'; tf?: string }
  | { state: 'refused'; reason: string };

/** A single dividing-finer candidate rung (token + its step seconds + child count). */
interface TfCandidate { tf: string; s: number; count: number; }

export const LOUPE_BUDGET = 600;        // hard cap on rendered children (perf + honesty: refuse, never sample)
export const LOUPE_DEFAULT_MAX = 240;   // the default pick aims at a comfortably readable panel

/** Whole-parent-bar span of a loupe line (rounded, ordered) — mirrors loupe.js loupeSpan. */
export function loupeSpanBars(line: LoupeLine): { b0: number; b1: number } {
  const a = Math.round(Math.min(line.p1.bar, line.p2.bar)), b = Math.round(Math.max(line.p1.bar, line.p2.bar));
  return { b0: a, b1: b };
}

/**
 * Default-TF policy: the finest candidate that (a) is strictly finer than the chart step, (b) divides it
 * (children tile their parents exactly), and (c) yields ≤ LOUPE_DEFAULT_MAX children. If every dividing
 * candidate overshoots, fall back to the coarsest one within LOUPE_BUDGET; null when none fits at all.
 */
export function pickLoupeTf(spanSec: number, chartStepSec: number, opts: LoupeOpts): string | null {
  const cands: TfCandidate[] = [];
  for (const tf of opts.tfCandidates) {
    const s = opts.stepSec(tf);
    if (!(s > 0) || s >= chartStepSec || chartStepSec % s !== 0) continue;
    cands.push({ tf, s, count: Math.ceil(spanSec / s) });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => a.s - b.s);                                   // finest first
  for (const c of cands) if (c.count <= LOUPE_DEFAULT_MAX) return c.tf;
  for (let i = cands.length - 1; i >= 0; i--) if (cands[i].count <= LOUPE_BUDGET) return cands[i].tf;
  return null;
}

/** The valid cycle ring for the chip click: every dividing finer candidate within budget, finest→coarsest. */
export function loupeTfRing(spanSec: number, chartStepSec: number, opts: LoupeOpts): string[] {
  const ring: { tf: string; s: number }[] = [];
  for (const tf of opts.tfCandidates) {
    const s = opts.stepSec(tf);
    if (!(s > 0) || s >= chartStepSec || chartStepSec % s !== 0) continue;
    if (Math.ceil(spanSec / s) > LOUPE_BUDGET) continue;
    ring.push({ tf, s });
  }
  ring.sort((a, b) => a.s - b.s);
  return ring.map((r) => r.tf);
}

export function computeLoupeKids(line: LoupeLine, opts: LoupeOpts): LoupeKids {
  const series = opts.series;
  const chartStep = opts.stepSec(opts.chartTf);
  if (!series || !(chartStep > 0)) return { state: 'refused', reason: 'série indisponible' };
  const { b0, b1 } = loupeSpanBars(line);
  const e0 = series.timeAt(Math.max(0, b0));                          // span = [open of b0, open of b1 + one step)
  let e1 = series.timeAt(Math.min(series.length - 1, b1)) + chartStep;
  // Reveal/edge clamp (graded puzzles): never slice children past the host's displayed boundary — a span
  // snapped to round(bar) can overshoot the last revealed parent by a fraction and would otherwise leak
  // the FIRST unrevealed bar's children.
  if (Number.isFinite(opts.maxEpoch)) e1 = Math.min(e1, opts.maxEpoch as number);
  const spanSec = Math.max(chartStep, e1 - e0);

  const tf = (typeof line.tf === 'string' && line.tf) ? line.tf : pickLoupeTf(spanSec, chartStep, opts);
  if (!tf) return { state: 'refused', reason: 'aucune UT plus fine disponible' };
  const childStep = opts.stepSec(tf);
  const label = tf.toUpperCase();
  if (!(childStep > 0) || childStep >= chartStep) return { state: 'refused', reason: label + ' : pas plus fine que le graphique' };
  if (Math.ceil(spanSec / childStep) > LOUPE_BUDGET) {
    return { state: 'refused', reason: label + ' : ' + Math.ceil(spanSec / childStep) + ' bougies > budget ' + LOUPE_BUDGET + ' — réduisez la fenêtre' };
  }

  const child = opts.resolve(opts.asset, tf);
  if (!child) return { state: 'loading', tf };                        // host ensure()s the base then re-stamps

  // slice the child bars whose bucket falls inside [e0, e1) — idxAt is nearest, so nudge to the boundary
  let i0 = child.idxAt(e0), i1 = child.idxAt(e1);
  while (i0 < child.length && child.timeAt(i0) < e0) i0++;
  while (i0 > 0 && child.timeAt(i0 - 1) >= e0) i0--;
  while (i1 > 0 && child.timeAt(i1 - 1) >= e1) i1--;
  while (i1 < child.length && child.timeAt(i1) < e1) i1++;            // i1 = EXCLUSIVE end
  const count = i1 - i0;
  if (count <= 0) {
    return { state: 'refused', reason: label + ' : hors couverture (données depuis ' + isoDay(child.timeAt(0)) + ')' };
  }

  // Child center → CHART bar coordinate, positioned WITHIN ITS PARENT's visual footprint
  // [parentBar−0.5, parentBar+0.5] by its epoch offset inside the parent's chartStep-wide bucket.
  // NOT fracBarAt(): that interpolates between CONSECUTIVE parent opens, and on a gapped (FX) series the
  // bar before a weekend has a ~63h gap to its neighbour — every child of that parent would collapse onto
  // its left edge. Parent lookup: idxAt(open) is nearest — nudge down when it rounded up past the open.
  const kx = new Float64Array(count);
  for (let j = 0; j < count; j++) {
    const tOpen = child.timeAt(i0 + j);
    let pi = series.idxAt(tOpen);
    if (pi > 0 && series.timeAt(pi) > tOpen) pi--;
    const frac = (tOpen - series.timeAt(pi) + childStep / 2) / chartStep;
    kx[j] = pi - 0.5 + Math.min(0.999, Math.max(0, frac));
  }
  const kids: LoupeKids = {
    state: 'ok', tf, count, b0, b1,   // the span these children belong to — the renderer draws them ONLY while it matches (mid-drag = band only)
    o: child.bars.o.subarray(i0, i1), h: child.bars.h.subarray(i0, i1),
    l: child.bars.l.subarray(i0, i1), c: child.bars.c.subarray(i0, i1),
    vol: child.vol ? child.vol.subarray(i0, i1) : null,
    kx, kw: childStep / chartStep,
  };
  if (child.timeAt(i0) - e0 >= chartStep) kids.note = '≥ ' + isoDay(child.timeAt(i0));   // partial coverage, said out loud
  return kids;
}

function isoDay(sec: number): string {
  const d = new Date(sec * 1000);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
