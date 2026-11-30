// src/chart-render/drawings/pfcounts.ts — the WYCKOFF P&F COUNT + 45° engine kinds (DP-3 P5;
// DESIGN-price-representations §5 "Wyckoff counts"). Two kinds, both anchored in the P&F GRID's
// integer ordinal space (columnOrdinal, boxLevel):
//
//   • 'pfcount' — the Law of Cause & Effect counts. variant 'h' (horizontal): a column run
//     [colA..colB] across a trading range at a count-line LEVEL; the objective = columns·reversal
//     BOXES walked through the ACTIVE grid from that level (up AND down targets shown — accumulation
//     projects up, distribution down; the tool states both, the trader reads the context). variant
//     'v' (vertical): one column's pole; boxes = rows·reversal projected FROM the pole base (an X
//     thrust projects up) or from the pole top (an O thrust projects down).
//   • 'pftrend' — the 45° one-box-per-column trendline: level(col) = level0 + dir·(col − col0),
//     price via edgeOf — a GRID-LOCKED diagonal (admissible despite the product-wide "degrees" ban:
//     a box-grid geometric construct, not an angle read-out).
//
// THE TARGET MATH IS THE GRID ITSELF: `edgeOf(level ± n)` IS the §5 "walk n box edges through the
// active box→price grid" for every model — additive for fixed/ATR (k·box), multiplicative for
// percent (pRef·(1+r)^k), and the traditional tier ladder is already piecewise-closed in its edgeOf.
// No per-model branching exists here at all.
//
// ANCHOR DISCIPLINE (the §5 codec clause): the persisted SOURCE OF TRUTH is the integer ordinals
// (col*/level*/dir/span/reversal — self-contained, outside the codec's epoch/price delta base). The
// runtime drawing ALSO carries the standard p1/p2 {bar, price} anchors HYDRATED from the ordinals
// (bar = columnOrdinal — under the pf type the displayed series IS the column store, so the
// annotations x-axis is natively column-ordinal; price = edgeOf(level)) so the ENTIRE existing
// scene/hit/drag machinery works verbatim. Derived readouts (targets, box counts) are APP-STAMPED
// by the annotations refresh pass (the `_timeruler` precedent: stamped at pose/drag-settle/restore,
// never persisted) via the pure `stampPfCount`/`stampPfTrend` below — a geometry-keyed memo makes
// the drag-settle re-snap automatic (the settled p1/p2 change the key → the pass re-snaps the
// ordinals and rewrites p1/p2 onto the exact grid).
//
// Tier: T0 (chart-render/drawings). Pure; the grid arrives as the displayed store's PfGridStamp.

import type { Drawing, DrawCtx, Part, RegistryEntry } from './types.ts';

/** The P&F grid contract THIS engine consumes (structural — the displayed store's `__pf` stamp from
 *  pf-representation satisfies it; declaring it here keeps the drawings leaf a pure T0 with zero edge
 *  onto the representation layer). lo/rows/dir are per-COLUMN; edgeOf/levelOf are the grid closures;
 *  reversal is the grid's box multiplier (a grid param, so it rides the stamp). */
export interface PfGridStamp {
  lo: Float64Array;
  rows: Float64Array;
  dir: Int8Array;
  edgeOf(k: number): number;
  levelOf(p: number): number;
  reversal: number;
  /** The RESOLVED lattice's identity — NOT the params (the ATR model re-resolves its box from the raw
   *  bars on every rebuild, so identical params can mean a different lattice). The memo keys on it. */
  gridKey: string;
}

const f1 = (v: number): number => Math.round(v * 10) / 10;
function distToSeg(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const C = x2 - x1, D = y2 - y1, len = C * C + D * D;
  let t = len > 0 ? ((px - x1) * C + (py - y1) * D) / len : -1; t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (x1 + t * C), py - (y1 + t * D));
}

// ── the pure ordinal math (unit-pinned per model through REAL pfColumns stamps) ────────────────────

/** Nearest lattice level to a price (the pose/drag snap). */
export function pfSnapLevel(stamp: PfGridStamp, price: number): number {
  const x = stamp.levelOf(price);
  return Number.isFinite(x) ? Math.round(x) : 0;
}

/** Horizontal count: columns·reversal boxes from the count line's level, both directions. */
export function pfHorizontalTargets(stamp: PfGridStamp, level: number, columns: number, reversal: number): { boxes: number; up: number; down: number } {
  const boxes = Math.max(1, columns) * Math.max(1, reversal);
  return { boxes, up: stamp.edgeOf(level + boxes), down: stamp.edgeOf(level - boxes) };
}

/** Vertical count of column `col`: rows·reversal boxes projected from the pole base (X → up) or the
 *  pole top (O → down; the seed-neutral column counts as up). Null when the column is out of range. */
export function pfVerticalTarget(stamp: PfGridStamp, col: number, reversal: number): { boxes: number; rows: number; up: boolean; base: number; top: number; target: number } | null {
  if (!(col >= 0) || col >= stamp.lo.length) return null;
  const B = stamp.lo[col], rows = stamp.rows[col];
  const up = stamp.dir[col] >= 0;
  const boxes = rows * Math.max(1, reversal);
  const T = B + rows - 1;
  return { boxes, rows, up, base: stamp.edgeOf(B), top: stamp.edgeOf(T), target: up ? stamp.edgeOf(B + boxes) : stamp.edgeOf(T - boxes) };
}

/** The 45° line's price at a column: one box per column from the anchor. */
export function pf45PriceAt(stamp: PfGridStamp, level0: number, col0: number, dir: 1 | -1, col: number): number {
  return stamp.edgeOf(level0 + dir * (col - col0));
}

// ── the app-stamp passes (pure; the annotations refresh loop calls them with the DISPLAYED store's
// stamp). Each SNAPS the ordinals from the current p1/p2 when they moved off-grid (pose / drag-settle),
// rewrites p1/p2 onto the exact grid, and refreshes the derived readout fields the renderer consumes.
// Both are idempotent on an already-snapped drawing (the geometry memo key stabilises). ──────────────

const clampCol = (stamp: PfGridStamp, bar: number): number => Math.max(0, Math.min(stamp.lo.length - 1, Math.round(Number.isFinite(bar) ? bar : 0)));

export function stampPfCount(d: Drawing, stamp: PfGridStamp, reversal: number): void {
  if (d.variant === 'v') {
    const col = clampCol(stamp, d.col0 !== undefined ? d.col0 : d.p1.bar);
    const v = pfVerticalTarget(stamp, col, reversal);
    if (!v) return;
    d.col0 = col; d.col1 = col; d.reversal = reversal;
    d.level = stamp.lo[col];
    d.p1 = { bar: col, price: v.base };
    d.p2 = { bar: col, price: v.top };
    d.boxes = v.boxes; d.rows = v.rows; d.up = v.up; d.target = v.target;
    return;
  }
  // horizontal: colA/colB from the two anchors, the count line's level from p1 (snap on first stamp)
  const colA = clampCol(stamp, d.col0 !== undefined ? d.col0 : Math.min(d.p1.bar, d.p2.bar));
  const colB = clampCol(stamp, d.col1 !== undefined ? d.col1 : Math.max(d.p1.bar, d.p2.bar));
  const level = d.level !== undefined ? (d.level as number) : pfSnapLevel(stamp, d.p1.price);
  const a = Math.min(colA, colB), b = Math.max(colA, colB);
  const t = pfHorizontalTargets(stamp, level, b - a + 1, reversal);
  d.col0 = a; d.col1 = b; d.level = level; d.reversal = reversal;
  const y = stamp.edgeOf(level);
  d.p1 = { bar: a, price: y };
  d.p2 = { bar: b, price: y };
  d.boxes = t.boxes; d.columns = b - a + 1; d.tUp = t.up; d.tDn = t.down;
}

export function stampPfTrend(d: Drawing, stamp: PfGridStamp): void {
  const col0 = clampCol(stamp, d.col0 !== undefined ? d.col0 : d.p1.bar);
  const level0 = d.level0 !== undefined ? (d.level0 as number) : pfSnapLevel(stamp, d.p1.price);
  // dir and span are DECOUPLED (review pass-2 MEDIUM): dir is inferred ONLY at pose (d.dir not yet ±1
  // — the 2nd click's side); a handle drag clears span but PRESERVES dir (the reducer contract: the drag
  // re-picks anchor/span, never the diagonal's direction — re-deriving dir here flipped a down-slope when
  // its anchor was dragged past the far handle, and persisted the flip). span re-derives on its own.
  const dCol = Math.round((Number.isFinite(d.p2.bar) ? d.p2.bar : col0 + 1) - col0);
  let dir: 1 | -1;
  if (d.dir === 1 || d.dir === -1) dir = d.dir;
  else {
    const dLvl = stamp.levelOf(d.p2.price) - level0;
    dir = (Number.isFinite(dLvl) ? dLvl : dCol) >= 0 ? 1 : -1;
  }
  let span = d.span !== undefined ? (d.span as number) : Math.max(1, Math.abs(dCol));
  span = Math.max(1, Math.round(span));
  d.col0 = col0; d.level0 = level0; d.dir = dir; d.span = span;
  d.p1 = { bar: col0, price: stamp.edgeOf(level0) };
  d.p2 = { bar: col0 + span, price: pf45PriceAt(stamp, level0, col0, dir, col0 + span) };
}

/**
 * The stamp memo key — CONTENT-based, so a re-stamp happens exactly when the derivation's inputs moved and
 * never otherwise. The derived read-outs are a pure function of (ordinals, grid), so ask what each kind
 * actually READS:
 *   • horizontal count + 45° — their ordinals are FIXED once snapped, so their only live input is the LATTICE
 *     itself (`stamp.gridKey`). It is constant for the traditional/percent/plain-fixed grids (the slot freezes
 *     the params and `pRef` is the FIRST close — append-invariant) ⇒ they never re-stamp on a tick. It MOVES
 *     under `boxModel:'atr'`, whose box re-resolves from a Wilder ATR over all raw bars on every rebuild ⇒ they
 *     correctly re-derive their prices onto the new lattice (review pass-5 HIGH: keying on the params alone
 *     froze an ATR chart's counts on a lattice that no longer existed).
 *   • vertical count — it reads the POLE at its column (`lo`/`rows`/`dir`), and the trailing PROVISIONAL column
 *     grows on every tick (the Wyckoff case: counting the thrust in progress). Its key carries that triple, so
 *     it re-stamps iff its own pole actually moved — at tick granularity, and never for a quiet tick.
 * `storeLen` stays in the base for the CLAMP: a shrink (a data revision) must re-derive the clamped ordinals.
 */
export function pfStampKey(d: Drawing, stamp: PfGridStamp, storeLen: number, reversal: number): string {
  const base = `${d.p1.bar}:${d.p1.price}:${d.p2.bar}:${d.p2.price}:${storeLen}:${reversal}:${stamp.gridKey}`;
  if (d.kind !== 'pfcount' || d.variant !== 'v') return base;   // grid-locked kinds: the LATTICE is their only live term
  const c = d.col0;
  if (!(c >= 0) || c >= stamp.lo.length) return base + ':-';    // un-posed / out of range — the base carries it
  return `${base}:${stamp.lo[c]}:${stamp.rows[c]}:${stamp.dir[c]}`;
}

// ── the render/hit engine entries (Part-spec producers; app cosmetics ride via scene-types) ────────

const DASH = '4 3';
const HANDLE_R = 4.5;
const stateCls = (d: Drawing, ctx: DrawCtx): string => (ctx.selectedId === d.id ? ' selected' : ctx.hoverId === d.id ? ' hover' : '');

function anchorParts(d: Drawing, ctx: DrawCtx, pts: Array<{ key: string; bar: number; price: number }>): Part[] {
  const out: Part[] = [];
  const active = ctx.hoverId === d.id || ctx.selectedId === d.id;
  if (!active) return out;
  for (const p of pts) {
    out.push({ key: `a-${p.key}`, tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(ctx.barToX(p.bar)), cy: f1(ctx.priceToY(p.price)), r: HANDLE_R } });
  }
  return out;
}

const pfcount: RegistryEntry = {
  barExtent(d: Drawing) { const a = Math.min(d.p1.bar, d.p2.bar), b = Math.max(d.p1.bar, d.p2.bar); return { b0: a, b1: b }; },
  screenSize(d: Drawing, ctx: DrawCtx) {   // size-cull intent: the on-screen bbox spanning the count line AND its targets
    const w = Math.abs(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar));
    const ys = [ctx.priceToY(d.p1.price), ctx.priceToY(d.p2.price)];
    if (Number.isFinite(d.tUp)) ys.push(ctx.priceToY(d.tUp));
    if (Number.isFinite(d.tDn)) ys.push(ctx.priceToY(d.tDn));
    if (Number.isFinite(d.target)) ys.push(ctx.priceToY(d.target));
    return Math.max(w, Math.max(...ys) - Math.min(...ys));
  },
  priceExtent(d: Drawing) {
    const ps = [d.p1.price, d.p2.price];
    if (Number.isFinite(d.tUp)) ps.push(d.tUp);
    if (Number.isFinite(d.tDn)) ps.push(d.tDn);
    if (Number.isFinite(d.target)) ps.push(d.target);
    return { p0: Math.min(...ps), p1: Math.max(...ps) };
  },
  render(d: Drawing, ctx: DrawCtx): Part[] {
    const parts: Part[] = [];
    const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
    const y1 = ctx.priceToY(d.p1.price), y2 = ctx.priceToY(d.p2.price);
    if (d.variant === 'v') {
      // the pole bracket + the single directional target
      parts.push({ key: 'pole', tag: 'line', group: 'pan', cls: 'user-line' + stateCls(d, ctx), attrs: { x1: f1(x1), y1: f1(y1), x2: f1(x1), y2: f1(y2) } });
      parts.push({ key: 'cap1', tag: 'line', group: 'pan', cls: 'user-line', attrs: { x1: f1(x1 - 4), y1: f1(y1), x2: f1(x1 + 4), y2: f1(y1) } });
      parts.push({ key: 'cap2', tag: 'line', group: 'pan', cls: 'user-line', attrs: { x1: f1(x1 - 4), y1: f1(y2), x2: f1(x1 + 4), y2: f1(y2) } });
      if (Number.isFinite(d.target)) {
        const yT = ctx.priceToY(d.target);
        parts.push({ key: 'tline', tag: 'line', group: 'pan', cls: 'user-line pf-target', attrs: { x1: f1(x1 - 4), y1: f1(yT), x2: f1(x1 + 24), y2: f1(yT), 'stroke-dasharray': DASH } });
        parts.push({ key: 'tlab', tag: 'text', group: 'pan', cls: 'pf-count-label', attrs: { x: f1(x1 + 28), y: f1(yT + 3.5), 'text-anchor': 'start' }, text: `${d.up ? '↑' : '↓'} ${ctx.fmt(d.target)}` });
        parts.push({ key: 'clab', tag: 'text', group: 'pan', cls: 'pf-count-label', attrs: { x: f1(x1 + 8), y: f1((y1 + y2) / 2 + 3.5), 'text-anchor': 'start' }, text: `${d.rows}×${d.reversal} = ${d.boxes}`, titleText: `Compte vertical : ${d.rows} cases × réversal ${d.reversal} = ${d.boxes} cases projetées ${d.up ? 'depuis la base' : 'depuis le sommet'} du pole` });
      }
      return parts.concat(anchorParts(d, ctx, [{ key: 'p1', bar: d.p1.bar, price: d.p1.price }, { key: 'p2', bar: d.p2.bar, price: d.p2.price }]));
    }
    // horizontal: the count line + both dashed targets + the cause label
    parts.push({ key: 'cline', tag: 'line', group: 'pan', cls: 'user-line' + stateCls(d, ctx), attrs: { x1: f1(x1), y1: f1(y1), x2: f1(x2), y2: f1(y1) } });
    const midX = (x1 + x2) / 2;
    if (Number.isFinite(d.tUp)) {
      const yU = ctx.priceToY(d.tUp);
      parts.push({ key: 'tup', tag: 'line', group: 'pan', cls: 'user-line pf-target', attrs: { x1: f1(x1), y1: f1(yU), x2: f1(x2), y2: f1(yU), 'stroke-dasharray': DASH } });
      parts.push({ key: 'tuplab', tag: 'text', group: 'pan', cls: 'pf-count-label', attrs: { x: f1(x2 + 6), y: f1(yU + 3.5), 'text-anchor': 'start' }, text: `↑ ${ctx.fmt(d.tUp)}` });
    }
    if (Number.isFinite(d.tDn)) {
      const yD = ctx.priceToY(d.tDn);
      parts.push({ key: 'tdn', tag: 'line', group: 'pan', cls: 'user-line pf-target', attrs: { x1: f1(x1), y1: f1(yD), x2: f1(x2), y2: f1(yD), 'stroke-dasharray': DASH } });
      parts.push({ key: 'tdnlab', tag: 'text', group: 'pan', cls: 'pf-count-label', attrs: { x: f1(x2 + 6), y: f1(yD + 3.5), 'text-anchor': 'start' }, text: `↓ ${ctx.fmt(d.tDn)}` });
    }
    parts.push({ key: 'clab', tag: 'text', group: 'pan', cls: 'pf-count-label', attrs: { x: f1(midX), y: f1(y1 - 6), 'text-anchor': 'middle' }, text: `${d.columns}×${d.reversal} = ${d.boxes}`, titleText: `Compte horizontal : ${d.columns} colonnes × réversal ${d.reversal} = ${d.boxes} cases projetées depuis la ligne de compte` });
    return parts.concat(anchorParts(d, ctx, [{ key: 'p1', bar: d.p1.bar, price: d.p1.price }, { key: 'p2', bar: d.p2.bar, price: d.p2.price }]));
  },
  hitTest(d: Drawing, px: number, py: number, ctx: DrawCtx): string | null {
    const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
    const y1 = ctx.priceToY(d.p1.price), y2 = ctx.priceToY(d.p2.price);
    if (Math.hypot(px - x1, py - y1) <= HANDLE_R + 2) return 'p1';
    if (Math.hypot(px - x2, py - y2) <= HANDLE_R + 2) return 'p2';
    if (distToSeg(px, py, x1, y1, x2, y2) <= 6) return 'line';
    return null;
  },
};

const pftrend: RegistryEntry = {
  barExtent(d: Drawing) { return { b0: Math.min(d.p1.bar, d.p2.bar), b1: Math.max(d.p1.bar, d.p2.bar) }; },
  screenSize(d: Drawing, ctx: DrawCtx) {   // size-cull intent: the diagonal's on-screen length
    return Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(d.p2.price) - ctx.priceToY(d.p1.price));
  },
  priceExtent(d: Drawing) { return { p0: Math.min(d.p1.price, d.p2.price), p1: Math.max(d.p1.price, d.p2.price) }; },
  render(d: Drawing, ctx: DrawCtx): Part[] {
    const x1 = ctx.barToX(d.p1.bar), y1 = ctx.priceToY(d.p1.price);
    const x2 = ctx.barToX(d.p2.bar), y2 = ctx.priceToY(d.p2.price);
    const parts: Part[] = [
      { key: 'line', tag: 'line', group: 'pan', cls: 'user-line pf-trend45' + stateCls(d, ctx), attrs: { x1: f1(x1), y1: f1(y1), x2: f1(x2), y2: f1(y2) } },
      { key: 'lab', tag: 'text', group: 'pan', cls: 'pf-count-label', attrs: { x: f1(x2 + 6), y: f1(y2 + 3.5), 'text-anchor': 'start' }, text: '45°', titleText: 'Ligne à 45° : une case par colonne à travers la grille P&F' },
    ];
    return parts.concat(anchorParts(d, ctx, [{ key: 'p1', bar: d.p1.bar, price: d.p1.price }, { key: 'p2', bar: d.p2.bar, price: d.p2.price }]));
  },
  hitTest(d: Drawing, px: number, py: number, ctx: DrawCtx): string | null {
    const x1 = ctx.barToX(d.p1.bar), y1 = ctx.priceToY(d.p1.price);
    const x2 = ctx.barToX(d.p2.bar), y2 = ctx.priceToY(d.p2.price);
    if (Math.hypot(px - x1, py - y1) <= HANDLE_R + 2) return 'p1';
    if (Math.hypot(px - x2, py - y2) <= HANDLE_R + 2) return 'p2';
    if (distToSeg(px, py, x1, y1, x2, y2) <= 6) return 'line';
    return null;
  },
};

export const PF_COUNT_ENGINE = { pfcount, pftrend };
