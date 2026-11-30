// src/chart-render/interaction-registry.ts — the catalog INTERACTION REGISTRY (DESIGN-chart-types
// §8): per-type snap policy + tooltip voice for the GPU series — pixels have no DOM nodes, so
// hover semantics are DATA (this registry), solved by nearest-point.ts and rendered by the
// series-tooltip widget (chart-ui). The trading candle family is deliberately ABSENT: its
// read-out is the OHLC legend + crosshair pills (the SVG-chrome path §8 contrasts with).
//
// Snap policies:
//   'point'  — the 2D nearest data point (scatter/bubble/point-line: discrete marks; misses
//              beyond maxDistPx show nothing).
//   'column' — the nearest data COLUMN by |Δx| only (line/area/spline/area-range/columns:
//              continuous marks — hovering mid-band names that column's values, however far
//              the cursor sits from the stroke). Solved by the SAME nearestPoint core with a
//              constant yOf (gap rows stay NaN so gaps defer to their neighbours).
//
// bubble self-registers its entry at module load (bubble-representation.ts — the
// SERIES_DATA_SPECS seam pattern: a T1 radius can't be imported from this T0 module).
// Voices are French product voice; values via the caller's formatPrice (percent/fx aware),
// sizes via the unit-less quantity voice below. Node-tested in interaction-registry.test.mjs.

import { formatBarDate } from './time-axis.ts';

export interface SeriesLike {
  length: number;
  bars: { l: Float64Array; h: Float64Array; c: Float64Array };
  aux?: Record<string, Float64Array>;
  timeAt: (i: number) => number;
  st: number;
  /** Categorical bar: per-bar labels (row order) — the x voice titles by category. */
  categories?: readonly string[];
}

export interface TooltipContent {
  /** The date/x voice (the crosshair pill's formatBarDate). */
  title: string;
  /** One short line per value channel. */
  lines: string[];
}

export type SnapPolicy = 'point' | 'column';

export interface InteractionEntry {
  snap: SnapPolicy;
  /** Reject hits farther than this (edge distance, px). */
  maxDistPx: number;
  /** Per-point hit radius (bubble edge-hit); paired with maxRadiusPx (the scan bound). */
  radiusOf?: (s: SeriesLike, i: number) => number;
  maxRadiusPx?: number;
  /** ctx carries the CURSOR context a 2-D voice needs beyond the snapped column — the
   *  heatmap's row solve reads ctx.price (absent for point voices; additive). */
  voice: (s: SeriesLike, i: number, fmtPrice: (v: number) => string, ctx?: { price?: number }) => TooltipContent;
}

/** Unit-less quantity voice (bubble size): French thin-space grouping, ≤2 decimals, no unit. */
export function formatQty(v: number): string {
  if (!Number.isFinite(v)) return '—';
  const s0 = Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2).replace(/\.?0+$/, '');
  const s = s0 === '-0' ? '0' : s0;   // a tiny negative rounds to the signless zero (owner chore — '-0°' read as a glitch)
  const dot = s.indexOf('.');
  const end = dot === -1 ? s.length : dot;
  return s.slice(0, end).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + s.slice(end);
}

/** FIXED-decimals tabular voice (the D11 grid's per-column knob): the SAME thin-space
 *  grouping as formatQty above, at an EXACT decimals count — a price column keeps its cents
 *  (formatQty's compact ≥100 → integer rounding is the bubble/read-out voice, wrong for
 *  tabular figures). Lives HERE so the French number voice stays single-sourced. Non-finite
 *  is the '—' hole, like every family voice. */
export function formatQtyFixed(v: number, decimals: number): string {
  if (!Number.isFinite(v)) return '—';
  const s = v.toFixed(decimals).replace(/^-(?=0(\.0+)?$)/, '');   // all-zero digits drop the sign (formatQty's '-0' fix, fixed-decimals form: '-0.00' → '0.00')
  const dot = s.indexOf('.');
  const end = dot === -1 ? s.length : dot;
  return s.slice(0, end).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + s.slice(end);
}

const titleOf = (s: SeriesLike, i: number): string => formatBarDate(s.timeAt(i), s.st);

/** The categorical bar's title: the CATEGORY, never a date (an ordinal series' timeAt is a
 *  row index — formatBarDate would voice "1 janv. 1970"). Falls back to the date voice on a
 *  series without categories (defensive; the bar spec always carries them). */
const catTitleOf = (s: SeriesLike, i: number): string => s.categories?.[i] ?? titleOf(s, i);

/** The single-value voice, category-titled (the bar chart). */
function catValueVoice(s: SeriesLike, i: number, fmt: (v: number) => string): TooltipContent {
  return { title: catTitleOf(s, i), lines: [fmt(s.bars.c[i])] };
}

/** The single-value voice (close store). Category-titled when the series carries categories
 *  (catTitleOf is BYTE-IDENTICAL without them): a categorical series force-typed via the raw
 *  api.setType('line'|'area'|…) must never voice a synthetic 1970 date against the ordinal
 *  axis's category labels — the D16 defensive-consistency chore. */
function valueVoice(s: SeriesLike, i: number, fmt: (v: number) => string): TooltipContent {
  return { title: catTitleOf(s, i), lines: [fmt(s.bars.c[i])] };
}

/** The band voice (low→high) — category-titled like valueVoice (the same defensive rule). */
function bandVoice(s: SeriesLike, i: number, fmt: (v: number) => string): TooltipContent {
  return { title: catTitleOf(s, i), lines: [`${fmt(s.bars.l[i])} à ${fmt(s.bars.h[i])}`] };
}

/** The BOX five-number voice (D15) — category-titled, one labeled line per number in VISUAL
 *  order (max on top, min at the bottom — the rows read like the box itself). The summary IS
 *  the row (design §6.10); a hole in any of the five voices nothing extra. */
function boxFiveNumberVoice(s: SeriesLike, i: number, fmt: (v: number) => string): TooltipContent {
  const q1 = s.aux?.['q1']?.[i], q3 = s.aux?.['q3']?.[i];
  const mn = s.bars.l[i], md = s.bars.c[i], mx = s.bars.h[i];
  if (!Number.isFinite(mn) || !Number.isFinite(q1 as number) || !Number.isFinite(md) || !Number.isFinite(q3 as number) || !Number.isFinite(mx)) {
    return { title: catTitleOf(s, i), lines: ['—'] };
  }
  return {
    title: catTitleOf(s, i),
    lines: [`max ${fmt(mx)}`, `Q3 ${fmt(q3 as number)}`, `médiane ${fmt(md)}`, `Q1 ${fmt(q1 as number)}`, `min ${fmt(mn)}`],
  };
}

const POINT_DIST_PX = 24;    // discrete marks: a miss is a miss
const COLUMN_DIST_PX = 80;   // continuous marks: generous x reach before the tooltip lets go

/** typeId → interaction entry. Types absent here have NO catalog tooltip (candle family =
 *  legend/pills; Class-B types own their drawings slots). */
export const INTERACTIONS: Record<string, InteractionEntry> = {
  scatter: { snap: 'point', maxDistPx: POINT_DIST_PX, voice: valueVoice },
  'point-line': { snap: 'point', maxDistPx: POINT_DIST_PX, voice: valueVoice },
  'line-markers': { snap: 'point', maxDistPx: POINT_DIST_PX, voice: valueVoice },
  line: { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: valueVoice },
  area: { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: valueVoice },
  spline: { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: valueVoice },
  columns: { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: valueVoice },
  bar: { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: catValueVoice },   // DP-5 categorical bar — the category titles the tooltip
  'step-line': { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: valueVoice },
  baseline: { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: valueVoice },
  'area-range': { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: bandVoice },
  box: { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: boxFiveNumberVoice },   // D15 — the five-number summary, category-titled, visual order
  hlc: { snap: 'column', maxDistPx: COLUMN_DIST_PX, voice: bandVoice },
};
