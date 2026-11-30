// src/chart-render/nearest-point.ts — the catalog hit-test core (DESIGN-chart-types §8): the
// EXACT nearest data point to a screen cursor, for X-SORTED series (the ordinal model makes
// every cartesian series x-sorted BY CONSTRUCTION).
//
// Deliberately NOT a quadtree. §8 names "a quadtree / per-type analytic test"; for x-sorted
// points the analytic test IS a bounded strip search, and it beats a quadtree on every axis
// that matters here: ZERO build (no O(n log n) construction on data change), ZERO memory (no
// tree to invalidate — the series columns are the index), EXACT (no bucket-boundary
// approximations), trivially deterministic (one canonical scan order + a smallest-index tie
// break), and O(log n + k) per query (k = points within the winning distance's x-window).
// A quadtree earns its keep on UNSORTED 2-D point sets — the radial family's angle/radius
// tests and any future x-free scatter get their own analytic forms, per §8.
//
// Query model: everything in SCREEN px (the cursor lives there; data-space distances would mix
// incommensurable units). The caller provides per-index projections xOf/yOf (px; yOf NaN = a
// gap row — skipped) and a seed guess (idxAtPx). The scan walks outward from the seed and
// STOPS a side as soon as its |Δx| minus the largest possible hit radius exceeds the current
// best distance — correctness follows from x monotonicity; the seed only affects speed.
//
// Pure, framework-free, zero-alloc; node-tested in nearest-point.test.mjs (metamorphic: ≡ the
// naive O(n) argmin on seeded query batteries).

export interface NearestPointOpts {
  /** Cursor, CSS px. */
  px: number;
  py: number;
  /** Inclusive index window to search (the visible range, typically). */
  lo: number;
  hi: number;
  /** Screen-x of index i (monotonically non-decreasing over [lo, hi] — the ordinal contract). */
  xOf: (i: number) => number;
  /** Screen-y of index i; NaN = gap row (no point). */
  yOf: (i: number) => number;
  /** Seed index near the cursor's x (any clamped guess is CORRECT; a good one is fast). */
  seed: number;
  /** Per-point hit radius in px (bubble); also widens the accept test: a hit inside the radius
   *  counts as distance-to-EDGE (so a big bubble under the cursor beats a nearer tiny dot's
   *  centre only if truly closer). Absent → 0 (pure centre distance). */
  radiusOf?: (i: number) => number;
  /** Largest per-point radius radiusOf can return (the scan's stop bound must over-estimate;
   *  REQUIRED when radiusOf is given). */
  maxRadiusPx?: number;
  /** Reject hits farther than this (edge distance). Absent → unbounded (crosshair-snap voice). */
  maxDistPx?: number;
}

export interface NearestHit {
  index: number;
  /** Distance from the cursor to the point EDGE (centre distance − radius, floored at 0). */
  distPx: number;
}

/**
 * The exact nearest point, or null (empty window / everything gapped / beyond maxDistPx).
 * Ties (equal edge distance) break to the SMALLEST index — one canonical winner, cross-machine.
 */
/**
 * The LINEAR argmin twin — same tie/skip/radius/limit semantics, NO monotonicity assumption.
 * For projections where x-order breaks (a PERSPECTIVE camera scales x by depth, which depends
 * on the VALUE — §8 review pass-1: alternating-extreme series invert xOf from β≈15°, and the
 * strip search's early-stop then returns non-nearest hits). O(window); the visible window is
 * bounded, and tilt is the exceptional path — the strip search stays the flat default.
 */
export function nearestPointScan(o: NearestPointOpts): NearestHit | null {
  const { px, py, lo, hi, xOf, yOf, radiusOf } = o;
  if (!(hi >= lo)) return null;
  const limit = o.maxDistPx ?? Infinity;
  let bestI = -1;
  let bestD = Infinity;
  for (let i = lo; i <= hi; i++) {
    const y = yOf(i);
    if (!Number.isFinite(y)) continue;
    const centre = Math.hypot(xOf(i) - px, y - py);
    const d = Math.max(0, centre - (radiusOf ? radiusOf(i) : 0));
    if (d < bestD || (d === bestD && i < bestI)) { bestD = d; bestI = i; }
  }
  if (bestI < 0 || bestD > limit) return null;
  return { index: bestI, distPx: bestD };
}

export function nearestPoint(o: NearestPointOpts): NearestHit | null {
  const { px, py, lo, hi, xOf, yOf, radiusOf } = o;
  if (!(hi >= lo)) return null;
  const maxR = radiusOf ? (o.maxRadiusPx ?? 0) : 0;
  const limit = o.maxDistPx ?? Infinity;
  let bestI = -1;
  let bestD = Infinity;
  const consider = (i: number) => {
    const y = yOf(i);
    if (!Number.isFinite(y)) return;                     // gap row
    const dx = xOf(i) - px, dy = y - py;
    const centre = Math.hypot(dx, dy);
    const d = Math.max(0, centre - (radiusOf ? radiusOf(i) : 0));
    if (d < bestD || (d === bestD && i < bestI)) { bestD = d; bestI = i; }
  };
  const seed = Math.max(lo, Math.min(hi, Math.round(o.seed)));
  consider(seed);
  let l = seed - 1, r = seed + 1;
  let openL = l >= lo, openR = r <= hi;
  while (openL || openR) {
    if (openL) {
      // |Δx| alone already exceeds the best possible improvement → NO farther-left point can win
      // (x is sorted, radii are ≤ maxR): close the side.
      if (Math.abs(xOf(l) - px) - maxR > bestD) openL = false;
      else { consider(l); if (--l < lo) openL = false; }
    }
    if (openR) {
      if (Math.abs(xOf(r) - px) - maxR > bestD) openR = false;
      else { consider(r); if (++r > hi) openR = false; }
    }
  }
  if (bestI < 0 || bestD > limit) return null;
  return { index: bestI, distPx: bestD };
}
