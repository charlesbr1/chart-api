// src/chart-render/treemap-layout.ts — the D6 treemap LAYOUT core (DESIGN-chart-types §6.1):
// squarified subdivision (Bruls/Huizing/van Wijk) as a PURE, golden-able function, plus the
// slice-and-dice and strip tilings (the update-stability alternatives — Sondag local-moves
// rejected: layout = f(history) breaks the pure-fn golden). Kernel contract per the dossier:
// running sum/min/max worst-aspect (O(1) per candidate — never apichart's O(k²) allocation
// storm), `w*w` never Math.pow, (value, id) PAIRS end-to-end (the positional-pairing hazard
// apichart.js:43002 is the anti-pattern), ties value-DESC then input-index-ASC (deterministic),
// and the "others" bucket PRIMARY (tiny nodes aggregate — proportionality + exact tiling stay
// EXACT; a min-cell floor is explicitly out of v1: an area floor cannot even guarantee a
// visible extent). The header inset is OWNED here (child rects subdivide the parent MINUS its
// header band). Negative/NaN values are LOUD errors (the family contract — never a silent
// abs); parent-own-value is forbidden (a parent's value is Σchildren — validated).
//
// Pure T0; node-tested in treemap-layout.test.mjs (structure goldens bit-identical).

export interface TreemapNode {
  readonly id: string;
  /** LEAF value; internal nodes carry none (their weight = Σ descendants — validated). */
  readonly value?: number;
  readonly children?: readonly TreemapNode[];
}

export interface Rect { x: number; y: number; w: number; h: number }

export interface TreemapCell {
  id: string;
  /** −1 = an "others" aggregate bucket (its ids list the folded leaves). */
  index: number;
  depth: number;
  value: number;
  rect: Rect;
  parentId: string | null;
  othersIds?: string[];
}

export type Tiling = 'squarify' | 'slice-dice' | 'strip';

export interface TreemapOpts {
  tiling?: Tiling;
  /** Header band height (px) carved from each INTERNAL node's rect before its children pack. */
  headerPx?: number;
  /** Leaves whose area lands under this (px²) fold into one trailing "others" bucket per parent. */
  othersMinAreaPx?: number;
}

export type TreemapResult =
  | { ok: true; cells: TreemapCell[] }
  | { ok: false; errors: Array<{ code: 'negative-value' | 'nan-value' | 'non-finite-value' | 'parent-own-value' | 'empty-root'; ids: string[] }> };

interface Weighted { id: string; index: number; value: number; node: TreemapNode | null; othersIds?: string[] }

/** Σ leaf values below a node (internal values are structural errors, collected by validate). */
function weigh(node: TreemapNode): number {
  if (!node.children || node.children.length === 0) return node.value ?? 0;
  let s = 0;
  for (const c of node.children) s += weigh(c);
  return s;
}

/** Returns the subtree's roll-up sum + error-freeness so the ROLL-UP itself is guarded (D6
 *  p2 MED): FINITE leaves can overflow their sum to Infinity (1e308 + 1e308) and re-poison
 *  AFTER leaf validation — scale = area/∞ = 0 → NaN rects under ok:true, crashing the
 *  container's rAF chrome pass. The overflow flags AT the node whose children overflow, and
 *  ONLY on an otherwise-CLEAN subtree (D6 p3): erroring leaves contribute 0, so a partial
 *  sum can claim an overflow the caller's data does not have — [1.6e308, −1.6e308, 1.6e308]
 *  must voice negative-value ALONE (one honest code per cause; the layout aborts either
 *  way). On an all-legal tree this sum ≡ weigh()'s exactly, so the guard fully protects the
 *  geometry path; a child flagged non-finite returned clean=false, so ancestors never
 *  cascade. */
function validate(node: TreemapNode, errs: Map<string, string[]>): { sum: number; clean: boolean } {
  const isLeaf = !node.children || node.children.length === 0;
  if (isLeaf) {
    const v = node.value ?? 0;
    if (Number.isNaN(v)) { push(errs, 'nan-value', node.id); return { sum: 0, clean: false }; }
    // D6 p1 MED-1: ±Infinity slipped the NaN/negative pair — scale = area/Infinity = 0 poisoned
    // every sibling to NaN rects under ok:true (and the sunburst's shared 1×1 layout to NaN
    // sweeps). The §9.6 principle-7 contract is LOUD, so non-finite is its OWN error code.
    if (!Number.isFinite(v)) { push(errs, 'non-finite-value', node.id); return { sum: 0, clean: false }; }
    if (v < 0) { push(errs, 'negative-value', node.id); return { sum: 0, clean: false }; }
    return { sum: v, clean: true };
  }
  let clean = true;
  if (node.value != null) { push(errs, 'parent-own-value', node.id); clean = false; }   // roll-up skew — the dossier's apichart trap
  let sum = 0;
  for (const c of node.children!) {
    const r = validate(c, errs);
    if (!r.clean) clean = false;
    sum += r.sum;
  }
  if (clean && !Number.isFinite(sum)) { push(errs, 'non-finite-value', node.id); clean = false; }   // flagged HERE ⇒ ancestors stay silent
  return { sum, clean };
}
function push(m: Map<string, string[]>, code: string, id: string): void {
  const a = m.get(code) ?? [];
  a.push(id);
  m.set(code, a);
}

/** Pack order: squarify sorts value DESC (index-ASC ties — Bruls' precondition); the ORDERED
 *  tilings (slice-dice/strip) keep INPUT order — their whole point is update stability. */
function ordered(children: readonly TreemapNode[], tiling: Tiling): Weighted[] {
  const w = children.map((node, index) => ({ id: node.id, index, value: weigh(node), node: node as TreemapNode | null }));
  if (tiling === 'squarify') w.sort((a, b) => (b.value - a.value) || (a.index - b.index));
  return w;
}

/** Fold sub-threshold leaves of ONE sibling set into a trailing bucket (deterministic order). */
function foldOthers(items: Weighted[], rect: Rect, minAreaPx: number, parentId: string | null): Weighted[] {
  if (!(minAreaPx > 0)) return items;
  const total = items.reduce((s, it) => s + it.value, 0);
  if (!(total > 0)) return items;
  const scale = (rect.w * rect.h) / total;
  const kept: Weighted[] = [];
  const folded: Weighted[] = [];
  for (const it of items) (it.value * scale < minAreaPx ? folded : kept).push(it);
  if (folded.length <= 1) return items;                    // folding ONE node is pure loss
  kept.push({
    id: `${parentId ?? 'root'}⧸others`, index: -1,
    value: folded.reduce((s, it) => s + it.value, 0),
    node: null, othersIds: folded.map((f) => f.id),
  });
  return kept;
}

/** Bruls worst aspect for a row of total `sum`, extremes `min`/`max`, at strip width `w`. */
function worst(sum: number, min: number, max: number, w: number): number {
  const s2 = sum * sum, w2 = w * w;
  return Math.max((w2 * max) / s2, s2 / (w2 * min));
}

/** The squarified row packer — running sum/min/max, O(1) per candidate. */
function squarify(items: Weighted[], rect: Rect, out: Array<{ it: Weighted; rect: Rect }>): void {
  let { x, y, w, h } = rect;
  const total = items.reduce((s, it) => s + it.value, 0);
  if (!(total > 0)) {                                      // an all-zero sibling set: defined zero-area cells at the corner
    for (const it of items) out.push({ it, rect: { x, y, w: 0, h: 0 } });
    return;
  }
  const scale = (w * h) / total;
  let i = 0;
  while (i < items.length) {
    const side = Math.min(w, h);                           // pack along the SHORT side
    let sum = 0, min = Infinity, max = 0;
    let j = i;
    let prevWorst = Infinity;
    while (j < items.length) {
      const a = items[j].value * scale;
      const nSum = sum + a, nMin = Math.min(min, a), nMax = Math.max(max, a);
      const wRow = worst(nSum, nMin || nSum, nMax, side);
      if (wRow > prevWorst) break;                         // aspect stopped improving → flush
      sum = nSum; min = nMin; max = nMax; prevWorst = wRow;
      j++;
    }
    if (j === i) j = i + 1;                                // a zero-area candidate joins alone (progress guaranteed)
    const rowItems = items.slice(i, j);
    const thick = side > 0 ? sum / side : 0;               // row thickness along the LONG side
    let off = 0;
    for (const it of rowItems) {
      const len = sum > 0 ? (it.value * scale) / thick : 0;
      const r: Rect = w <= h
        ? { x: x + off, y, w: len, h: thick }              // horizontal row across the top
        : { x, y: y + off, w: thick, h: len };             // vertical column down the left
      out.push({ it, rect: r });
      off += len;
    }
    if (w <= h) { y += thick; h -= thick; } else { x += thick; w -= thick; }
    i = j;
  }
  // exact tiling: the LAST row's far edge lands by assignment (float drift dies here)
  snapLastEdges(out, rect, items.length);
}

/** Snap the final packed edges onto the container (Σareas == container, bit-stable). */
function snapLastEdges(out: Array<{ it: Weighted; rect: Rect }>, rect: Rect, count: number): void {
  if (!count) return;
  const right = rect.x + rect.w, bottom = rect.y + rect.h;
  for (let k = out.length - count; k < out.length; k++) {
    const r = out[k].rect;
    if (Math.abs(r.x + r.w - right) < 1e-6) r.w = right - r.x;
    if (Math.abs(r.y + r.h - bottom) < 1e-6) r.h = bottom - r.y;
  }
}

/** slice-and-dice: alternate the split axis per DEPTH — order-preserving, update-stable. */
function sliceDice(items: Weighted[], rect: Rect, depth: number, out: Array<{ it: Weighted; rect: Rect }>): void {
  const total = items.reduce((s, it) => s + it.value, 0);
  const horizontal = depth % 2 === 0;
  let off = 0;
  for (let k = 0; k < items.length; k++) {
    const it = items[k];
    const frac = total > 0 ? it.value / total : 0;
    const last = k === items.length - 1;
    if (horizontal) {
      const wSeg = last ? rect.w - off : rect.w * frac;
      out.push({ it, rect: { x: rect.x + off, y: rect.y, w: wSeg, h: rect.h } });
      off += wSeg;
    } else {
      const hSeg = last ? rect.h - off : rect.h * frac;
      out.push({ it, rect: { x: rect.x, y: rect.y + off, w: rect.w, h: hSeg } });
      off += hSeg;
    }
  }
}

/** strip (Bederson/Shneiderman/Wattenberg): fixed-direction rows, order-preserving, the
 *  stability/aspect sweet spot for ORDERED data. Row breaks when average aspect worsens. */
function strip(items: Weighted[], rect: Rect, out: Array<{ it: Weighted; rect: Rect }>): void {
  const total = items.reduce((s, it) => s + it.value, 0);
  if (!(total > 0)) { for (const it of items) out.push({ it, rect: { x: rect.x, y: rect.y, w: 0, h: 0 } }); return; }
  const scale = (rect.w * rect.h) / total;
  let y = rect.y;
  let i = 0;
  while (i < items.length) {
    let sum = 0;
    let j = i;
    let prevAvg = Infinity;
    while (j < items.length) {
      const nSum = sum + items[j].value * scale;
      const thick = nSum / rect.w;
      // average aspect of the candidate row (w_k = a_k/thick; aspect_k = max(w/t, t/w))
      let avg = 0;
      for (let k = i; k <= j; k++) {
        const wk = thick > 0 ? (items[k].value * scale) / thick : 0;
        avg += wk > thick ? (thick > 0 ? wk / thick : Infinity) : (wk > 0 ? thick / wk : Infinity);
      }
      avg /= (j - i + 1);
      if (avg > prevAvg) break;
      sum = nSum; prevAvg = avg;
      j++;
    }
    if (j === i) j = i + 1;
    const thick = rect.w > 0 ? sum / rect.w : 0;           // D6 p4 LOW: w=0 divides to NaN h under ok:true — the zero-width degenerate is DEFINED zero-area (squarify's side>0 guard, mirrored)
    let x = rect.x;
    for (let k = i; k < j; k++) {
      const wk = thick > 0 ? (items[k].value * scale) / thick : 0;
      out.push({ it: items[k], rect: { x, y, w: wk, h: thick } });
      x += wk;
    }
    y += thick;
    i = j;
  }
  // D6 p4 LOW: strip's row math DRIFTS like any f64 running sum (each row's tail ~1e-13 off
  // the right edge, the last row off the bottom) — snap over ALL cells: interior cells sit
  // nowhere near an edge, each row's tail lands the right, the last row the bottom (§6.1(c)).
  snapLastEdges(out, rect, out.length);
}

/**
 * Lay out a tree into cells. Deterministic: same tree + rect + opts ⇒ bit-identical cells.
 * Internal nodes emit their OWN cell (the header band carrier); children subdivide the rect
 * minus the header. Zero-total sibling sets render zero-area cells (defined, never NaN).
 */
export function treemapLayout(root: TreemapNode, rect: Rect, opts: TreemapOpts = {}): TreemapResult {
  const errs = new Map<string, string[]>();
  validate(root, errs);
  if (!root.children || root.children.length === 0) errs.set('empty-root', [root.id]);
  if (errs.size) {
    return { ok: false, errors: [...errs.entries()].map(([code, ids]) => ({ code: code as 'negative-value', ids })) };
  }
  const tiling = opts.tiling ?? 'squarify';
  const headerPx = opts.headerPx ?? 0;
  const cells: TreemapCell[] = [];
  const walk = (node: TreemapNode, r: Rect, depth: number): void => {
    const kids = ordered(node.children!, tiling);
    const inner: Rect = headerPx > 0
      ? { x: r.x, y: r.y + Math.min(headerPx, r.h), w: r.w, h: Math.max(0, r.h - headerPx) }
      : { ...r };
    const packed: Array<{ it: Weighted; rect: Rect }> = [];
    const folded = foldOthers(kids, inner, opts.othersMinAreaPx ?? 0, node.id);
    if (tiling === 'slice-dice') sliceDice(folded, inner, depth, packed);
    else if (tiling === 'strip') strip(folded, inner, packed);
    else squarify(folded, inner, packed);
    for (const { it, rect: cellRect } of packed) {
      cells.push({ id: it.id, index: it.index, depth: depth + 1, value: it.value, rect: cellRect, parentId: node.id, othersIds: it.othersIds });
      if (it.node && it.node.children && it.node.children.length) walk(it.node, cellRect, depth + 1);
    }
  };
  cells.push({ id: root.id, index: 0, depth: 0, value: weigh(root), rect: { ...rect }, parentId: null });
  walk(root, rect, 0);
  return { ok: true, cells };
}

/** The one-off parent index treemapHit descends (§6.1's "O(depth·k̄) after a one-off parent
 *  index"). D6 p1 LOW-4: the container caches this beside its layout memo and passes it in —
 *  building it inline made every pointermove an O(N) rebuild at treemap N. */
export function treemapParentIndex(cells: TreemapCell[]): Map<string, TreemapCell[]> {
  const byParent = new Map<string, TreemapCell[]>();
  for (const c of cells) {
    if (c.parentId == null) continue;
    const a = byParent.get(c.parentId) ?? [];
    a.push(c);
    byParent.set(c.parentId, a);
  }
  return byParent;
}

/** Point hit: the DEEPEST cell containing (x, y) — the layout tree IS the spatial index
 *  (no quadtree: a point-in-rect DESCENT, O(depth·k̄) with the parent index above; shared
 *  edges resolve deterministically via half-open [x, x+w) × [y, y+h)). `index` is optional
 *  so the pure door stays self-contained — a caller without a cache pays the build. */
export function treemapHit(cells: TreemapCell[], x: number, y: number, index?: Map<string, TreemapCell[]>): TreemapCell | null {
  if (!cells.length) return null;
  const byParent = index ?? treemapParentIndex(cells);
  const inside = (c: TreemapCell): boolean => x >= c.rect.x && x < c.rect.x + c.rect.w && y >= c.rect.y && y < c.rect.y + c.rect.h;
  let cur = cells[0].parentId == null ? cells[0] : null;
  if (!cur || !inside(cur)) return null;
  for (;;) {
    let next: TreemapCell | null = null;
    for (const child of byParent.get(cur.id) ?? []) {
      if (inside(child)) { next = child; break; }          // half-open rects: exactly one sibling can match
    }
    if (!next) return cur;
    cur = next;
  }
}
