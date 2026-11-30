// src/chart/compare-facade.ts — the COMPARE facade's PURE core (L3b of DESIGN-compare-series §6): the
// colorblind-safe palette + the `getCompares()` PROJECTION that realizes the L3a↔L3b seam. index.ts owns the
// stateful, side-effectful half (the monotonic-key array, the async DataProvider load, the percent flip/
// restore, the render/emit); THIS module owns the pure derivation the renderer consumes — so the contract
// that feeds the sealed L3a lane (mode3d's getCompares opt) is node-testable with synthetic compares, exactly
// as compare-store (L1) / percent-scale (L2) / compare-lane (L3a) kept their cores pure and hermetic.

import type { CompareInstance } from './compare-store.ts';
import { priceToPercent } from '../chart-render/percent-scale.ts';   // L3b: the compare display %-ranges for the SVG axis widen

/**
 * A colorblind-safe qualitative palette (Okabe-Ito) assigned round-robin to compares. Distinct hues that
 * stay separable under the common CVD types; each is a CSS hex (the legend chip, L4, shows it verbatim; the
 * GPU lane converts it to [r,g,b] via the injected `cssToRgb`). Yellow last — weakest against a light plot.
 */
export const COMPARE_PALETTE: readonly string[] = [
  '#E69F00', '#56B4E9', '#009E73', '#CC79A7', '#0072B2', '#D55E00', '#F0E442',
];

/** The palette colour for the Nth compare ever added (monotonic index; wraps + is negative-safe). */
export function compareColor(n: number): string {
  const L = COMPARE_PALETTE.length;
  return COMPARE_PALETTE[((n % L) + L) % L];
}

/** The resolved compare a renderer draws — one element of L3a's `getCompares().list` (colour as GPU [r,g,b]). */
export interface ResolvedCompare {
  key: string;
  aligned: ArrayLike<number>;   // the as-of close column in MAIN-INDEX space (compare-store §3); NaN = hole
  anchorVal: number;            // THIS compare's close at the shared anchor bar (its 0% reference)
  color: number[];              // GPU [r,g,b] in 0..1
  visible: boolean;
}

/**
 * The `getCompares()` PROJECTION (DESIGN §4/§5, the L3a seam): from the facade's compare instances + the
 * main's close column + the shared ANCHOR bar index, derive `{ list, aMain }` — or `null` when there is no
 * drawable compare (empty / none loaded / a degenerate anchor). `aMain` = the main's close at the anchor (the
 * shared 0% reference); each compare's `anchorVal` = ITS aligned close at that same bar, so at the anchor every
 * series reads 0% and they diverge by relative performance (that IS Compare). A compare with no loaded/aligned
 * data — or a non-finite/≤0 close at the anchor (a hole: it didn't exist yet, or the feed gapped) — is DROPPED
 * (it has no valid 0% reference; the ratio pack would be all-NaN anyway). Visibility rides through UNfiltered:
 * L3a's lane owns the visible-filter + the union autoscale; this module only says WHICH compares are resolvable
 * and what their anchor is. PURE: both `alignedOf` and `cssToRgb` are INJECTED so this module imports no
 * engine/DOM code. `alignedOf(c)` returns c's as-of close column in main-index space — the caller wires it to
 * compare-store's IDENTITY-CACHED `getAligned(main, c.series)`, so a main/compare RELOAD (a new series object
 * per appendBars/tf-switch) is a cache miss ⇒ auto-recompute, with no stored-column staleness to manage here.
 * `anchorIdx` is the caller's choice (rolling = the first visible bar; pinned = idxAt(anchorT)).
 */
export function resolveCompareLane(
  compares: readonly CompareInstance[],
  mainClose: ArrayLike<number>,
  anchorIdx: number,
  alignedOf: (c: CompareInstance) => ArrayLike<number> | null,
  cssToRgb: (css: string) => number[],
): { list: ResolvedCompare[]; aMain: number } | null {
  const n = mainClose.length | 0;
  if (!Number.isInteger(anchorIdx) || anchorIdx < 0 || anchorIdx >= n) return null;   // no shared anchor bar in range
  const aMain = mainClose[anchorIdx];
  if (!(aMain > 0)) return null;   // percent needs a positive 0% reference (a NaN/≤0 main close can't anchor)
  const list: ResolvedCompare[] = [];
  for (const c of compares) {
    const aligned = alignedOf(c);
    if (!aligned) continue;                         // not yet loaded / aligned
    const anchorVal = aligned[anchorIdx];
    if (!(anchorVal > 0)) continue;                 // no finite positive data at the anchor → can't normalize this compare
    list.push({ key: c.key, aligned, anchorVal, color: cssToRgb(c.color), visible: c.visible });
  }
  return list.length ? { list, aMain } : null;      // no resolvable compare ⇒ null (index keeps/exits percent by its own last-compare rule)
}

/**
 * Each VISIBLE compare's display %-range [min, max] over the visible window [start, end] (DESIGN §4, the SVG
 * %-axis widen). The GPU widens the main candles to the union of every series' display range so they share ONE
 * % axis; the SVG axis must span the SAME union or its labels/grid won't line up with the widened candles. This
 * returns the compares' contribution — buildChartFrame unions it with the main's own natural display range and
 * maps the result back to a widened axis band (the main's band stays natural for mode3d, which widens itself).
 * NaN-safe; a compare with no finite point in the window contributes nothing. `list` is resolveCompareLane's.
 */
export function compareDisplayRanges(
  list: readonly ResolvedCompare[], start: number, end: number,
): Array<{ min: number; max: number }> {
  const out: Array<{ min: number; max: number }> = [];
  for (const c of list) {
    if (!c.visible) continue;
    const col = c.aligned;
    const s = Math.max(0, start | 0), e = Math.min((col.length | 0) - 1, end | 0);
    let min = Infinity, max = -Infinity;
    for (let i = s; i <= e; i++) { const v = col[i]; if (Number.isFinite(v)) { const p = priceToPercent(v, c.anchorVal); if (p < min) min = p; if (p > max) max = p; } }
    if (min <= max) out.push({ min, max });
  }
  return out;
}

/**
 * Each resolved compare's DISPLAY % at the (already-clamped) display index `i`, for the legend read-out
 * (L4). Each compare is rebased to ITS OWN anchor (`anchorVal`) — the same 0% reference the drawn line uses,
 * so the chip figure and the plotted line agree. An out-of-range index (`i` past this compare's aligned
 * length — e.g. a shorter compare, or a stale-lane index into a since-shrunk main) OR a hole (NaN) yields
 * null (the « — » read-out) — NEVER a value read at a wrong bar. PURE: the index façade (compareReadouts)
 * wraps this with the current lane + the crosshair-bar clamp, and fills null for compares absent from `list`.
 */
export function compareReadoutsFrom(
  list: readonly ResolvedCompare[], i: number,
): Array<{ key: string; percent: number | null }> {
  return list.map((c) => {
    const v = (i >= 0 && i < c.aligned.length) ? c.aligned[i] : NaN;
    return { key: c.key, percent: Number.isFinite(v) ? priceToPercent(v, c.anchorVal) : null };
  });
}
