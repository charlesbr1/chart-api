// src/chart-render/overlay-markers.ts — the OVERLAY resolution core (D15 §6.10:
// "outliers compose as a standard scatter overlay on the same axes" — charter #4, one concern
// per series). TWO doors live here, and they share ONE x contract by construction:
//
//   · setOverlayMarkers — (x, y) dots: event marks, signals, box outliers.
//   · setDataLabels (③) — (x, y, text): the per-datum CONTENT label, drawn through the ①
//     text emitter. The design line calls it "the setOverlayMarkers TWIN verbatim"; the
//     twinning is enforced HERE (resolveX + the x-channel messages are shared), not by two
//     copies that drift the first time one of them is fixed.
//
// The doors resolve x AT CALL TIME against the CURRENT series: a STRING x = a category name
// (the ordinal voice's dict — LOUD 'unknown-category' with the name, never a silent drop); a
// NUMBER x = a raw bar index (the engine's native x — the escape hatch for time charts; LOUD
// 'bad-index' outside [0, seriesLen)). y must be finite ('missing-y' — a marker has no gap
// sentinel: an unplottable marker is a data error, not a hole), and a data label's text must
// be a non-empty string ('missing-text' — same stance: a blank label is a data error, not an
// invisible row). Errors are row-sampled with the FULL list returned ({ok:false, errors[]}),
// the uniform door result. An EMPTY set is a valid CLEAR. Re-call the door after a data
// change that reorders categories — the binding is by-call, never live (documented; the
// replace-the-set contract of the overlay doors).
//
// Pure T0 — node-tested in overlay-markers.test.mjs. Consumed by chart/index.ts
// (setOverlayMarkers → the mode3d dots family; setDataLabels → the render.ts px bake).

import type { TableSeriesError } from './table-series.ts';

const ERROR_SAMPLE_CAP = 8;

export interface OverlayMarkerPoint { x: number | string; y: number }
export interface ResolvedOverlayMarker { bar: number; y: number }
export type ResolveOverlayMarkersResult =
  | { ok: true; resolved: ResolvedOverlayMarker[] }
  | { ok: false; errors: TableSeriesError[] };

export interface DataLabelPoint { x: number | string; y: number; text: string; cls?: string }
export interface ResolvedDataLabel {
  bar: number;
  y: number;
  text: string;
  /** ③-v2 — the CSS class this label paints as. Not a colour, and that is the design: a raw hex
   *  breaks the moment the theme flips, while a class re-resolves per render off the LIVE
   *  stylesheet through the probe pass ③-D2 already runs for `.ema-label`/`.pivot-label`/`.vp-tag`
   *  — which also decides, per class, whether the label gets a legibility halo. An author who
   *  genuinely needs a computed colour keeps the existing escape hatch: a label that already
   *  carries one is left alone by `applyOnChartPaint`. Absent ⇒ the chrome text colour, as before. */
  cls?: string;
}
export type ResolveDataLabelsResult =
  | { ok: true; resolved: ResolvedDataLabel[] }
  | { ok: false; errors: TableSeriesError[] };

/** the x-channel rejects, row-sampled (see ERROR_SAMPLE_CAP). */
interface XRejects { unknown: number[]; names: string[]; badIdx: number[] }

/** resolve ONE point's x to a bar index — the ONE contract both doors speak. Returns -1 on
 *  a reject, with the reason sampled into `rej` (the caller keeps scanning: the door reports
 *  the FULL error list, never the first failure). */
function resolveX(x: unknown, i: number, catIndex: Map<string, number>, seriesLen: number, rej: XRejects): number {
  if (typeof x === 'string') {
    const hit = catIndex.get(x);
    if (hit == null) { if (rej.unknown.length < ERROR_SAMPLE_CAP) { rej.unknown.push(i); rej.names.push(x); } return -1; }
    return hit;
  }
  if (typeof x === 'number' && Number.isInteger(x) && x >= 0 && x < seriesLen) return x;
  if (rej.badIdx.length < ERROR_SAMPLE_CAP) rej.badIdx.push(i);
  return -1;
}

const sample = (rows: readonly number[]): string => `${rows.join(', ')}${rows.length === ERROR_SAMPLE_CAP ? ', …' : ''}`;
const plural = (rows: readonly number[]): string => (rows.length > 1 ? 's' : '');

/** the two x-channel errors, worded ONCE for both doors. */
function xErrors(rej: XRejects, seriesLen: number): TableSeriesError[] {
  const out: TableSeriesError[] = [];
  if (rej.unknown.length) out.push({ channel: 'x', code: 'unknown-category', rows: rej.unknown, message: `unknown categor${rej.names.length > 1 ? 'ies' : 'y'} ${rej.names.map((n) => `"${n}"`).join(', ')} at point${plural(rej.unknown)} ${sample(rej.unknown)} — markers bind to the CURRENT series (re-call after a data change)` });
  if (rej.badIdx.length) out.push({ channel: 'x', code: 'bad-index', rows: rej.badIdx, message: `x must be a category name or an integer bar index in [0, ${seriesLen}) (violated at point${plural(rej.badIdx)} ${sample(rej.badIdx)})` });
  return out;
}

const indexCategories = (categories: readonly string[] | null | undefined): Map<string, number> => {
  const m = new Map<string, number>();
  if (categories) for (let i = 0; i < categories.length; i++) m.set(categories[i], i);
  return m;
};

/** Resolve + validate a marker set against the current series (categories may be null — a
 *  non-categorical chart accepts only numeric x). See the module header for the contract. */
export function resolveOverlayMarkers(
  points: readonly OverlayMarkerPoint[] | null | undefined,
  categories: readonly string[] | null | undefined,
  seriesLen: number,
): ResolveOverlayMarkersResult {
  if (!Array.isArray(points)) {
    return { ok: false, errors: [{ channel: 'points', code: 'bad-shape', message: 'setOverlayMarkers expects an array of { x, y } points (x = category name or bar index)' }] };
  }
  const catIndex = indexCategories(categories);
  const rej: XRejects = { unknown: [], names: [], badIdx: [] };
  const badY: number[] = [];
  const resolved: ResolvedOverlayMarker[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const bar = resolveX(p ? p.x : undefined, i, catIndex, seriesLen, rej);
    if (bar < 0) continue;
    const y = p.y;
    if (!Number.isFinite(y)) { if (badY.length < ERROR_SAMPLE_CAP) badY.push(i); continue; }
    resolved.push({ bar, y });
  }
  const errors = xErrors(rej, seriesLen);
  if (badY.length) errors.push({ channel: 'y', code: 'missing-y', rows: badY, message: `y must be finite (violated at point${plural(badY)} ${sample(badY)}) — an unplottable marker is a data error, never a hole` });
  return errors.length ? { ok: false, errors } : { ok: true, resolved };
}

/** ③ — Resolve + validate a DATA LABEL set: the marker twin plus the text channel. The
 *  resolved rows carry (bar, price, text); the px bake happens per frame at the render
 *  producers, never here (T0 stays pure and display-agnostic). */
export function resolveDataLabels(
  points: readonly DataLabelPoint[] | null | undefined,
  categories: readonly string[] | null | undefined,
  seriesLen: number,
): ResolveDataLabelsResult {
  if (!Array.isArray(points)) {
    return { ok: false, errors: [{ channel: 'points', code: 'bad-shape', message: 'setDataLabels expects an array of { x, y, text } points (x = category name or bar index)' }] };
  }
  const catIndex = indexCategories(categories);
  const rej: XRejects = { unknown: [], names: [], badIdx: [] };
  const badY: number[] = [], badText: number[] = [], badCls: number[] = [];
  const resolved: ResolvedDataLabel[] = [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const bar = resolveX(p ? p.x : undefined, i, catIndex, seriesLen, rej);
    if (bar < 0) continue;
    const y = p.y;
    if (!Number.isFinite(y)) { if (badY.length < ERROR_SAMPLE_CAP) badY.push(i); continue; }
    // the text channel is validated AFTER y so a row with both faults reports the same
    // primary channel a marker row would — the twin's error ordering, not a new one.
    if (typeof p.text !== 'string' || p.text.length === 0) { if (badText.length < ERROR_SAMPLE_CAP) badText.push(i); continue; }
    // ③-v2 the class channel. Validated for SHAPE only — a class the stylesheet does not carry is
    // not an error, it resolves to the fallback paint exactly as a headless render does, and
    // refusing it here would be a second stylesheet the door has no business owning. What IS
    // refused is a non-string or a blank: those can only be a caller mistake, and a silently
    // ignored one paints the wrong colour and looks deliberate.
    const cls = p.cls;
    if (cls !== undefined && (typeof cls !== 'string' || cls.trim().length === 0)) {
      if (badCls.length < ERROR_SAMPLE_CAP) badCls.push(i);
      continue;
    }
    resolved.push(cls === undefined ? { bar, y, text: p.text } : { bar, y, text: p.text, cls });
  }
  const errors = xErrors(rej, seriesLen);
  if (badY.length) errors.push({ channel: 'y', code: 'missing-y', rows: badY, message: `y must be finite (violated at point${plural(badY)} ${sample(badY)}) — an unplottable label is a data error, never a hole` });
  if (badText.length) errors.push({ channel: 'text', code: 'missing-text', rows: badText, message: `text must be a non-empty string (violated at point${plural(badText)} ${sample(badText)}) — a blank label is a data error, never an invisible row` });
  if (badCls.length) errors.push({ channel: 'cls', code: 'bad-shape', rows: badCls, message: `cls must be a non-empty string when present (violated at point${plural(badCls)} ${sample(badCls)}) — it names the CSS class the label paints as` });
  return errors.length ? { ok: false, errors } : { ok: true, resolved };
}
