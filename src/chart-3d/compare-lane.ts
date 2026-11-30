// src/chart-3d/compare-lane.ts — the COMPARE lane's PURE pack + viewport builder (L3a, DESIGN-compare-series
// §4/§5). Each compare draws as a close-LINE (ribbon) in RATIO space (y = p/a₀_cmp) on its OWN per-draw
// viewport that aligns it to the main chart's % axis via the shared union display %-range (§4). The main
// stays LINEAR-packed (L2's ratified chrome-only main); per-draw viewports let each series pack in its own
// f32-friendly space (main linear, compares ratio ~1.0) and the vps align them to a common display axis —
// so no main re-pack is needed (the compares still get the f32 firewall). PURE: composes the sealed
// packRatio/percentBand (percent-scale) + columnSegments/lineSegmentStream (line-representation) +
// makeViewport/bandCentre (viewport). Node-testable with synthetic aligned columns.

import { unionDisplayBand, packRatio, percentBand, priceToPercent, percentToPrice } from '../chart-render/percent-scale.ts';
import { columnSegments, lineSegmentStream } from '../chart-render/line-representation.ts';
import { makeViewport, bandCentre } from './viewport.ts';

/** The main frame's shared X + geometry the compare rides byte-for-byte (X axis == main; Y is the compare's own). */
export interface CompareLaneGeom {
  viewStart: number; slot: number; padX: number; packOrigin: number;
  padT: number; chartH: number; renderStart: number; renderEnd: number; lodK: number;
}

/** The internal pack base a₀ for a compare: its FIRST FINITE aligned close (any stable value — the display is
 * invariant under a₀, §8 metamorphic; a stable choice keeps the pack fixed across redraws). NaN if none. */
export function compareBase(aligned: ArrayLike<number>): number {
  for (let i = 0; i < aligned.length; i++) { const v = aligned[i]; if (Number.isFinite(v) && v > 0) return v; }
  return NaN;
}

/** The UNION display %-range [DMin, DMax] every VISIBLE series is framed to (§4 autoscale-Y = the union of each
 * series' display-space range). `main` = {lo, hi} raw price band + `aMain` (main close at anchorT); each
 * compare contributes priceToPercent over its aligned column vs its own anchorVal. NaN-safe; returns null if
 * nothing finite. */
export function compareUnionDisplayRange(
  main: { lo: number; hi: number; aMain: number },
  compares: Array<{ aligned: ArrayLike<number>; anchorVal: number; visible: boolean }>,
  start?: number, end?: number,
): { dMin: number; dMax: number } | null {
  let dMin = Infinity, dMax = -Infinity;
  const bump = (d: number) => { if (Number.isFinite(d)) { if (d < dMin) dMin = d; if (d > dMax) dMax = d; } };
  if (main.aMain > 0) { bump(priceToPercent(main.lo, main.aMain)); bump(priceToPercent(main.hi, main.aMain)); }
  for (const c of compares) {
    if (!c.visible || !(c.anchorVal > 0)) continue;
    const col = c.aligned;
    // Autoscale-Y is over the VISIBLE bars: iterate only [start, end] in MAIN-INDEX space (clamped into the
    // column). Absent ⇒ the whole column (the pure/full-range default the node tests exercise). Same units as
    // the main's [lo, hi] band (itself the visible autoscale), so the union is a like-for-like display range.
    const s = Math.max(0, start ?? 0);
    const e = Math.min(col.length - 1, end ?? col.length - 1);
    for (let i = s; i <= e; i++) { const v = col[i]; if (Number.isFinite(v)) bump(priceToPercent(v, c.anchorVal)); }
  }
  return dMin <= dMax ? { dMin, dMax } : null;
}

/**
 * The WIDENED price band the percent+compare scene actually packs at (the union range mapped
 * back through the main anchor) — DP-5 burndown: the 3D price-axis tracker labels this band,
 * not the natural one, so the rows stay glued to the widened scene under tilt. null when the
 * combo is inactive (no visible compares / no anchor / nothing finite) — the caller keeps the
 * natural band, byte-identical.
 */
/** Per-compare display %-ranges over the visible window (the aligned-point scan) — the input
 *  shape unionDisplayBand consumes. Extracted (widen-consumers factorization) so
 *  compareWidenedBand and the 2D axis PROVABLY share the one union implementation. A visible
 *  compare with zero finite points in the window contributes NO range. */
export function compareDisplayRanges(
  compares: Array<{ aligned: ArrayLike<number>; anchorVal: number; visible: boolean }>,
  start?: number, end?: number,
): Array<{ min: number; max: number }> {
  const out: Array<{ min: number; max: number }> = [];
  for (const c of compares) {
    if (!c.visible || !(c.anchorVal > 0)) continue;
    const col = c.aligned;
    const s = Math.max(0, start ?? 0);
    const e = Math.min(col.length - 1, end ?? col.length - 1);
    let mn = Infinity, mx = -Infinity;
    for (let i = s; i <= e; i++) {
      const v = col[i];
      if (!Number.isFinite(v)) continue;
      const d = priceToPercent(v, c.anchorVal);
      if (d < mn) mn = d;
      if (d > mx) mx = d;
    }
    if (mn <= mx) out.push({ min: mn, max: mx });
  }
  return out;
}

export function compareWidenedBand(
  main: { lo: number; hi: number; aMain: number },
  compares: Array<{ aligned: ArrayLike<number>; anchorVal: number; visible: boolean }>,
  start?: number, end?: number,
): { priceMin: number; priceMax: number } | null {
  // widen-consumers factorization: the union DELEGATES to percent-scale.unionDisplayBand —
  // the same implementation the 2D axis (chart-frame widenAxis) uses; drift is structurally
  // impossible. The SEALED semantic (compare-lane.test :143) is preserved exactly: an ACTIVE
  // lane (some visible compare) whose window holds zero finite points still yields the
  // round-tripped margined band (empty ranges = round-trip in the factored core); an
  // INACTIVE lane is null here, before the core. compareUnionDisplayRange stays untouched
  // for its own consumer (the §4 autoscale union in mode3d).
  if (!(main.aMain > 0)) return null;
  if (!compares.some((c) => c.visible && c.anchorVal > 0)) return null;
  return unionDisplayBand(main.lo, main.hi, main.aMain, compareDisplayRanges(compares, start, end));
}

/** Build ONE compare's per-draw viewport in ISOLATION (no pack) — the redraw fast path: a camera move
 * (pan/zoom/autoscale-Y) reuses the RESIDENT ratio pack and rebuilds ONLY this affine (the union display
 * range and/or the X geometry moved; the ratio column did not). Same math buildComparePack folds in, so a
 * point maps to the identical pixel. Returns null on the SAME degenerate inputs (base/anchorVal ≤ 0, an
 * inverted display range, or a makeViewport-degenerate geometry) so the caller skips the draw. */
export function buildCompareViewport(
  base: number, anchorVal: number, dispMin: number, dispMax: number, geom: CompareLaneGeom,
): NonNullable<ReturnType<typeof makeViewport>> | null {
  if (!(base > 0) || !(anchorVal > 0) || !(dispMax >= dispMin)) return null;
  // The ratio-space band that frames [dispMin, dispMax] under (base, anchorVal); vOrigin rebases for f32.
  const { vMin, vMax } = percentBand(dispMin, dispMax, base, anchorVal);
  if (!(vMax > vMin)) return null;
  const vOrigin = bandCentre(vMin, vMax);
  return makeViewport(
    { viewStart: geom.viewStart, slot: geom.slot, padX: geom.padX, packOrigin: geom.packOrigin },
    { vMin, vMax, padT: geom.padT, chartH: geom.chartH, vOrigin },
  );
}

/** Build ONE compare's ratio-space ribbon pack + its per-draw viewport.
 * @param aligned   the compare's as-of close column in MAIN-INDEX space (NaN = hole / no data) — from getAligned.
 * @param base      a₀_cmp (see {@link compareBase}).
 * @param anchorVal a_cmp — the compare's close at the shared anchor time (its 0% reference).
 * @param dispMin/dispMax the UNION display %-range (see {@link compareUnionDisplayRange}).
 * @param geom      the main frame's shared X + geometry.
 * @returns { pack:{data,count}, viewport } — or null on degenerate input (caller skips this compare's draw). */
export function buildComparePack(
  aligned: ArrayLike<number>, base: number, anchorVal: number, dispMin: number, dispMax: number, geom: CompareLaneGeom,
): { pack: { data: Float32Array; count: number }; viewport: NonNullable<ReturnType<typeof makeViewport>> } | null {
  // The per-draw viewport (single-sourced with the redraw fast path — buildCompareViewport folds the same
  // percentBand∘makeViewport). Its degenerate guards (base/anchorVal ≤ 0, inverted range, degenerate geom)
  // are the pack's too ⇒ a null vp means skip this compare's draw.
  const vp = buildCompareViewport(base, anchorVal, dispMin, dispMax, geom);
  if (!vp) return null;
  const n = aligned.length | 0;
  // Ratio column: p/a₀ where finite, NaN where the aligned column has no data (a hole BREAKS the ribbon).
  const ratio = new Float64Array(n);
  for (let i = 0; i < n; i++) ratio[i] = Number.isFinite(aligned[i]) ? packRatio(aligned[i], base) : NaN;
  // Segments in DATA space: percent's priceToValue is identity, so columnSegments' yOf(ratio) = ratio − vOrigin,
  // matching the vp's vRel = value − vOrigin exactly (vOrigin taken FROM the vp ⇒ they cannot desync). Topology
  // (NaN breaks) is driven by the ratio column's own holes (= the aligned holes). The frame's priceMin/priceMax
  // feed only the (unused) pixel-fallback branch — the data-space branch reads vOrigin alone; kept as the band
  // for honesty. The frame is a synthetic data-space frame for this pure builder.
  const { vMin, vMax } = percentBand(dispMin, dispMax, base, anchorVal);
  const bars = { o: ratio, h: ratio, l: ratio, c: ratio, vol: null, length: n, __barStore: true };
  const frame = {
    packOrigin: geom.packOrigin, vOrigin: vp.vOrigin, scaleMode: 'percent',
    renderStart: geom.renderStart, renderEnd: geom.renderEnd, lodK: geom.lodK,
    padX: geom.padX, slot: geom.slot, priceMin: vMin, priceMax: vMax, padT: geom.padT, chartH: geom.chartH,
  } as unknown as Parameters<typeof columnSegments>[0];
  const segments = columnSegments(frame, bars as unknown as Parameters<typeof columnSegments>[1], n, ratio);
  const { data, count } = lineSegmentStream(segments);
  return { pack: { data, count }, viewport: vp };
}
