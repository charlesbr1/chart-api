// src/chart-render/chart-aria.ts — the catalog's ACCESSIBLE DATA VOICE (DESIGN-chart-types §8):
// a GPU series is pixels — invisible to a screen reader — so every catalog type emits (a) a
// one-line French summary (the aria-label voice) and (b) a bounded off-screen DATA TABLE
// mirroring the series (the parallel-ARIA-tree half; the host inserts it, this module only
// BUILDS strings — pure T0, golden-tested).
//
// Row policy (the SOTA screen-reader budget): a 10k-row mirror is a DOM massacre and unusable
// in a reader — rows are UNIFORMLY SAMPLED (stride = ceil(N / rowCap), the LAST point always
// included: the freshest datum is the one a reader asks for) and flagged `truncated`. Uniform
// sampling preserves the series' SHAPE for sequential reading, unlike head/tail slices.
// Min/max scan the l/h columns (close-only stores alias them, so the same scan serves both
// single-value and band types). All NaN-skipping, deterministic, locale-fixed French.

import { formatBarDate } from './time-axis.ts';
import { formatPriceFull, type PriceCtx } from './price-scale.ts';
import type { BarStore } from './bar-store.ts';

/** French display names of the catalog types (the trading voice stays with the host). */
export const ARIA_TYPE_NAMES: Record<string, string> = {
  scatter: 'nuage de points',
  bubble: 'graphique à bulles',
  'area-range': 'bande min-max',
  spline: 'courbe lissée',
  bar: 'diagramme en barres',       // DP-5 categorical bar — the mirror voices categories (buildSeriesAria's categorical branch)
  box: 'boîte à moustaches',        // D15 box plot — the mirror voices the five-number per row (aux.q1/q3 + l/c/h)
};

export interface AriaSeriesInput {
  type: string;
  length: number;
  bars: Pick<BarStore, 'l' | 'h' | 'c'>;
  timeAt: (i: number) => number;
  /** Series step (drives the date voice's intraday HH:MM suffix). */
  st: number;
  priceCtx?: PriceCtx;
  /** Row budget of the mirror table (default 60). */
  rowCap?: number;
  /** Categorical bar: per-bar labels (row order) — the mirror voices categories, never
   *  dates (an ordinal timeAt is a row index; formatBarDate would read "1 janv. 1970"). */
  categories?: readonly string[];
  /** Lattice voice (heatmap): rows = level count, values = the W·H row-major grid. When
   *  present, the label reads columns × levels + the INTENSITY domain, and each mirror row is
   *  that column's finite intensity range (the min/max a reader actually asks a heatmap). */
  grid?: { rows: number; values: Float64Array; headCol?: number };   // headCol: the D16 ring head — logical column d reads physical (d+headCol)%W (absent/0 = static)
  /** Per-point aux channels (table-series auxRole). The BOX voice reads q1/q3 here — with the
   *  store's l/c/h (min/median/max) each mirror row speaks the full five-number summary. */
  aux?: Record<string, Float64Array> | null;
}

export interface AriaSeriesSummary {
  /** The aria-label voice: « nuage de points, 60 points, du 2024-01-01 au 2024-02-29, valeurs de 90.39$ à 125.20$, dernière 95.40$ ». */
  label: string;
  /** One "date : value" (or "date : lo à hi" for bands) string per sampled row. */
  rows: string[];
  truncated: boolean;
}

const DEFAULT_ROW_CAP = 60;

/** Build the summary + mirror rows for a catalog series. Pure; empty series → a stated-empty label. */
export function buildSeriesAria(o: AriaSeriesInput): AriaSeriesSummary {
  const name = ARIA_TYPE_NAMES[o.type] ?? o.type;
  const n = o.length;
  if (!n) return { label: `${name}, aucune donnée`, rows: [], truncated: false };
  if (o.grid && o.grid.rows > 0) return buildGridAria(o, name, n);
  const { l, h, c } = o.bars;
  const isBand = l !== c || h !== c;                    // band stores carry distinct lo/hi columns; close-only alias all three
  let lo = Infinity, hi = -Infinity, last = NaN;
  for (let i = 0; i < n; i++) {
    const vl = l[i], vh = h[i];
    if (vl < lo) lo = vl;                               // NaN comparisons are false — gaps skip themselves
    if (vh > hi) hi = vh;
    if (Number.isFinite(c[i])) last = c[i];
  }
  const fmt = (v: number) => formatPriceFull(v, o.priceCtx);
  const xOf = (i: number) => o.categories ? (o.categories[i] || '—') : formatBarDate(o.timeAt(i), o.st);
  const dates = o.categories
    ? `${n} catégorie${n > 1 ? 's' : ''}, de ${xOf(0)} à ${xOf(n - 1)}`
    : `du ${xOf(0)} au ${xOf(n - 1)}`;
  const values = Number.isFinite(lo) && Number.isFinite(hi) ? `, valeurs de ${fmt(lo)} à ${fmt(hi)}` : '';
  const lastTxt = Number.isFinite(last) ? `, dernière ${fmt(last)}` : '';
  const label = o.categories
    ? `${name}, ${dates}${values}${lastTxt}`
    : `${name}, ${n} point${n > 1 ? 's' : ''}, ${dates}${values}${lastTxt}`;

  const cap = Math.max(1, o.rowCap ?? DEFAULT_ROW_CAP);
  const stride = Math.max(1, Math.ceil(n / cap));
  const rows: string[] = [];
  const q1c = o.type === 'box' && o.aux ? o.aux['q1'] : null;
  const q3c = o.type === 'box' && o.aux ? o.aux['q3'] : null;
  const rowOf = (i: number) => {
    const date = xOf(i);
    // D15 box: the five-number row (min/Q1/médiane/Q3/max) — the summary IS the datum a
    // reader asks a box plot; a row with any hole voices « — » (no partial summary).
    if (q1c && q3c) {
      const mn = l[i], q1 = q1c[i], md = c[i], q3 = q3c[i], mx = h[i];
      return (Number.isFinite(mn) && Number.isFinite(q1) && Number.isFinite(md) && Number.isFinite(q3) && Number.isFinite(mx))
        ? `${date} : min ${fmt(mn)}, Q1 ${fmt(q1)}, médiane ${fmt(md)}, Q3 ${fmt(q3)}, max ${fmt(mx)}`
        : `${date} : —`;
    }
    if (isBand) {
      const a = l[i], b = h[i];
      return Number.isFinite(a) && Number.isFinite(b) ? `${date} : ${fmt(a)} à ${fmt(b)}` : `${date} : —`;
    }
    return Number.isFinite(c[i]) ? `${date} : ${fmt(c[i])}` : `${date} : —`;
  };
  for (let i = 0; i < n; i += stride) rows.push(rowOf(i));
  if ((n - 1) % stride !== 0) rows.push(rowOf(n - 1));  // the freshest datum, always
  return { label, rows, truncated: stride > 1 };
}

/** French plain-quantity voice (intensities are unit-less — never the price '$' voice). */
function fmtIntensity(v: number): string {
  const s1 = Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2).replace(/\.?0+$/, '');
  const s = s1 === '-0' ? '0' : s1;   // the formatQty '-0' guard's twin (D16 p2 LOW-1: the chore fixed one voice and split the two)
  const dot = s.indexOf('.');
  const end = dot === -1 ? s.length : dot;
  return s.slice(0, end).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202F') + s.slice(end);   // thin-space grouping — the module's ONE French voice (formatPriceFull's convention; pass-5 LOW: this was a plain ASCII space)
}

/** The lattice voice: « carte de chaleur, 64 colonnes × 12 niveaux, du .. au .., intensités
 *  de 0.1 à 0.9 » + per-sampled-column finite intensity ranges. */
function buildGridAria(o: AriaSeriesInput, name: string, n: number): AriaSeriesSummary {
  const g = o.grid!;
  const H = g.rows;
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < g.values.length; i++) {
    const v = g.values[i];
    if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
  }
  const titleAt = (i: number): string => o.categories?.[i] ?? formatBarDate(o.timeAt(i), o.st);   // ordinal lattices title by category (the relative-window voice); time lattices keep dates
  const dates = o.categories ? `colonnes ${titleAt(0)} à ${titleAt(n - 1)}` : `du ${formatBarDate(o.timeAt(0), o.st)} au ${formatBarDate(o.timeAt(n - 1), o.st)}`;
  const dom = lo < Infinity ? `, intensités de ${fmtIntensity(lo)} à ${fmtIntensity(hi)}` : '';
  const label = `${name}, ${n} colonne${n > 1 ? 's' : ''} × ${H} niveau${H > 1 ? 'x' : ''}, ${dates}${dom}`;
  const cap = Math.max(1, o.rowCap ?? DEFAULT_ROW_CAP);
  const stride = Math.max(1, Math.ceil(n / cap));
  // D16 p1 MED: a streamed ring stores columns PHYSICALLY rotated — the mirror walks LOGICAL
  // order (i is the display column; the shader un-rotates identically), so after a wrap the
  // newest column voices last, never first (the mirror was lying post-scroll).
  const head = g.headCol ?? 0;
  const rowOf = (i: number): string => {
    const phys = (i + head) % n;
    let cLo = Infinity, cHi = -Infinity;
    for (let r = 0; r < H; r++) {
      const v = g.values[r * n + phys];
      if (Number.isFinite(v)) { if (v < cLo) cLo = v; if (v > cHi) cHi = v; }
    }
    const date = titleAt(i);
    return cLo < Infinity ? `${date} : ${fmtIntensity(cLo)} à ${fmtIntensity(cHi)}` : `${date} : —`;
  };
  const rows: string[] = [];
  for (let i = 0; i < n; i += stride) rows.push(rowOf(i));
  if ((n - 1) % stride !== 0) rows.push(rowOf(n - 1));
  return { label, rows, truncated: stride > 1 };
}

/**
 * The catalog ARIA-mirror MEMO KEYER (P5+P9 pass-4 + pass-8 LOWs): change detection rides
 * TWO complementary signals per data family, because tables are minted-immutable (a fresh
 * bind ⇒ fresh Float64Arrays) while LIVE ticks mutate the last bar in place:
 *   · IDENTITY generations — gridGen ticks when the lattice values array is a different
 *     object (pass-4: c[last] is the level-band MID, blind to intensities), and closeGen
 *     ticks when bars.c is a different object (pass-8: the non-grid twin — a trailing-NaN
 *     pending bar stringifies to the constant "NaN", so c[last] alone deterministically
 *     collided across re-binds and the mirror froze on the FIRST render of live data).
 *   · c[last] — the in-place live-tick signal the identity terms cannot see (same array,
 *     mutated last bar).
 * Re-keying the SAME series stays stable (the memo must keep serving per-frame no-ops
 * cheaply). Pure state-in-closure — no DOM, no clock; node-tested in chart-aria-key.test.mjs.
 */
export function makeAriaMirrorKeyer(): (type: string, s: { length: number; bars: { c: ArrayLike<number> }; aux?: { heatValues?: Float64Array } } | null, catalog: boolean) => string {
  let gridRef: Float64Array | undefined;
  let gridGen = 0;
  let closeRef: ArrayLike<number> | undefined;
  let closeGen = 0;
  return (type, s, catalog) => {
    if (!catalog || !s) return '';
    const grid = s.aux?.heatValues;
    if (grid && grid !== gridRef) { gridRef = grid; gridGen++; }
    const c = s.bars.c;
    if (c !== closeRef) { closeRef = c; closeGen++; }
    return `${type}|${s.length}|${s.length ? c[s.length - 1] : ''}|c${closeGen}|g${grid ? gridGen : 0}`;
  };
}

/** One author annotation as the aria voice needs it: where it sits and what it says. */
export interface AriaAnnotation { bar: number; text: string }

/** the default number of annotation TEXTS a phrase spells out before it starts counting. */
const ANNOTATION_VOICE_CAP = 4;

/**
 * ③-v2 — the ANNOTATION voice: what the author wrote on the chart, for a reader who cannot see it.
 *
 * Until this existed the aria summary described the DATA and nothing else, so a chart whose whole
 * point was a label reading « Spring » at bar 412 announced its price range and stopped. That was
 * the honest same-as-`setOverlayMarkers` stance — the mirror carries data, annotations are display
 * composition — and it is accessible in FORM while losing the substance.
 *
 * Three decisions, each against an obvious alternative:
 *
 * · POSITIONAL, not enumerated up front. An annotation is anchored to a bar, so it belongs to the
 *   view that contains it; the phrase covers `[viewStart, viewEnd]` and moves with the reader. The
 *   alternative — every annotation in the name — floods the one string a reader hears first, and
 *   five hundred labels would make the summary useless for the data it is actually about.
 *
 * · COUNT ALWAYS, TEXTS UP TO A CAP. The count is O(1) to hear and tells a reader detail exists;
 *   spelling out four is enough to recognise the chart; past that it says how many more. A reader
 *   who wants them all has the mirror table, which is the surface built for enumeration.
 *
 * · READING ORDER IS BAR ORDER — left to right, the order the chart is looked at, never the order
 *   the author happened to pass them in.
 *
 * Pure, bounded, locale-fixed French, like everything else in this module.
 */
export function annotationVoice(
  annotations: readonly AriaAnnotation[] | null | undefined,
  viewStart: number,
  viewEnd: number,
  cap: number = ANNOTATION_VOICE_CAP,
): string {
  if (!annotations || annotations.length === 0) return '';
  const inView: AriaAnnotation[] = [];
  for (const a of annotations) if (a.bar >= viewStart && a.bar <= viewEnd) inView.push(a);
  if (inView.length === 0) return '';
  inView.sort((x, y) => x.bar - y.bar);
  const n = inView.length;
  const head = inView.slice(0, Math.max(1, cap)).map((a) => `« ${a.text} »`);
  const rest = n - head.length;
  const spelled = rest > 0 ? `${head.join(', ')} et ${rest} autre${rest > 1 ? 's' : ''}` : head.join(', ');
  return `, ${n} annotation${n > 1 ? 's' : ''} : ${spelled}`;
}
