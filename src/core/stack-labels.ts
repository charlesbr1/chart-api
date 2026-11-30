// src/core/stack-labels.ts — 1-D de-overlap for anything that carries a `y`.
//
// Lifted here from indicators-host (where it shipped as E7 for the MA/pivot rows) so the data
// labels can reuse it without a producer importing a host, and so the drawing tools and any future
// annotation surface get it for free. Pure, allocation-light, no DOM, no engine types: a T0 module
// two tiers may both import downward.
//
// PROPERTIES THE CALLERS RELY ON, in the order they matter:
//   · it does NOT reorder the input array. It sorts INDICES and writes `y` back in place, so a set
//     whose members never collide comes out byte-identical — which is what lets a golden survive
//     turning de-overlap on.
//   · it never stacks two entries on a boundary. When the pile cannot fit at `gap` it switches to
//     UNIFORM distribution (a smaller gap, still zero overlap) rather than clamping, because
//     clamping is how you get five labels drawn on top of each other at one edge.
//   · it is bounded: `for` loops only, no convergence loop, no recursion.

/**
 * Push `labels` apart to at least `gap` px, keeping them inside `[lo, hi]`, mutating only `y`.
 * Returns the same array for chaining.
 */
export function stackLabels<T extends { y: number }>(labels: T[], lo: number, hi: number, gap: number): T[] {
  const m = labels.length;
  if (!m) return labels;
  const idx = labels.map((_, i) => i).sort((a, b) => labels[a].y - labels[b].y);
  const ys = idx.map((i) => labels[i].y);
  if ((m - 1) * gap >= hi - lo) {
    for (let k = 0; k < m; k++) ys[k] = m === 1 ? (lo + hi) / 2 : lo + (k * (hi - lo)) / (m - 1);
  } else {
    for (let k = 1; k < m; k++) if (ys[k] - ys[k - 1] < gap) ys[k] = ys[k - 1] + gap;
    if (ys[m - 1] - ys[0] > hi - lo) {
      // after the push the pile spans MORE than the box (entries already near both edges) — over and
      // under would both pull and leave a label outside [lo, hi]. Uniform instead: smaller gap, zero overlap.
      for (let k = 0; k < m; k++) ys[k] = lo + (k * (hi - lo)) / (m - 1);
    } else {
      const over = ys[m - 1] - hi;
      if (over > 0) for (let k = 0; k < m; k++) ys[k] -= over;
      const under = lo - ys[0];
      if (under > 0) for (let k = 0; k < m; k++) ys[k] += under;
    }
  }
  for (let k = 0; k < m; k++) labels[idx[k]].y = ys[k];
  return labels;
}

/**
 * De-overlap under a BUDGET: no entry may end more than `maxShiftPx` from where it started.
 *
 * This is the shape an ANCHORED label needs, and it is the whole design decision. A moving-average
 * row is anchored to the right edge, so its y may travel as far as the de-overlap wants. A data
 * label is anchored to a POINT: moving its y detaches it from the thing it annotates, and past a
 * few pixels the reader can no longer tell which candle it belongs to. The cartographic answer to
 * that is a leader line back to the point; the cheap answer is to bound the displacement so no
 * leader is needed. This is the cheap answer, deliberately — the leader-line variant is the named
 * v2, and it is what to build when labels get dense enough that a budget cannot separate them.
 *
 * When the budget cannot separate a group, the entries stay where they are and OVERLAP. They are
 * never dropped: silently deleting an author's annotation is worse than drawing it over another.
 *
 * Returns how many entries actually moved — 0 means the input was already clear, which callers use
 * to skip the write-back entirely.
 */
export function stackWithinBudget<T extends { y: number }>(labels: T[], lo: number, hi: number, gap: number, maxShiftPx: number): number {
  const m = labels.length;
  if (m < 2 || !(gap > 0) || !(maxShiftPx > 0)) return 0;
  const before = labels.map((l) => l.y);
  stackLabels(labels, lo, hi, gap);
  // ALL OR NOTHING for the group, and the alternatives are both worse. Reverting only the
  // over-budget entries re-collides them with the ones that stayed — measured: three labels 0.4 px
  // apart came out at 102.4 / 104 / 113.4, two of them still overlapping AND one of them moved.
  // Clamping each displacement instead leaves the group "moved but still overlapping", which loses
  // the anchor accuracy without buying the legibility it was spent on. So: if the budget cannot
  // separate the whole group, every member goes back onto its point and they overlap — visibly,
  // honestly, and where the author put them.
  for (let i = 0; i < m; i++) {
    if (Math.abs(labels[i].y - before[i]) <= maxShiftPx) continue;
    for (let k = 0; k < m; k++) labels[k].y = before[k];
    return 0;
  }
  let moved = 0;
  for (let i = 0; i < m; i++) if (labels[i].y !== before[i]) moved++;
  return moved;
}
