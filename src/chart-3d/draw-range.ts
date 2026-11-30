// src/chart-3d/draw-range.ts — Phase 2 of the 3D time axis: REVEAL MORE CANDLES at the foreshortened edge.
// Under YAW the receding side of the price plane compresses inward, vacating canvas between the plane's
// (now-inward) edge and the plot boundary. This computes how many EXTRA resident COLUMNS — at the SAME LOD
// stride and on-screen pitch (NO re-bucketing, NO LOD change) — fill that vacated band, by walking outward
// from the committed view until a column's projected x reaches the plot edge, goes sub-pixel, or hits the cap.
// PURE, node-tested (chart-3d/draw-range.test.mjs). The caller packs [drawStart..drawEnd] keeping the
// ORIGINAL slot/lodK and the COMMITTED-view extrema (so the in-view candles are byte-unchanged).
//
// A "column" is the unit the candle pack DRAWS: a raw bar at lodK===1, an absolute-index-anchored LOD bucket
// (span K bars) at lodK=K>1. The walk + the plot-edge bound run on the column CENTRE x (= where the box is
// actually drawn — instance-buffer packBuckets puts a bucket at its fractional centre), so the receding-side
// count is faithful at every zoom.
//
// WHY the bound is the PLOT RECT [padX, cw-padR] (not the full canvas) — and why this is a YAW-only effect:
// each column is projected at cy (the pitch pivot), where a PITCH has zero horizontal lean (cy-anchored x ==
// flat x — the Phase-1 insight). So under pure pitch the extra columns project to their FLAT x, just past the
// plot edge in the price gutter, and the plot-rect bound rejects them on the first step (no extension, no
// gutter spill). Only YAW (which compresses x at every y) pulls the receding columns INSIDE the plot rect,
// where they're added. At β=yaw=0 the projection is the identity → the bounds reject immediately → no
// horizontal reveal (the β=0 pixel-identity invariant is preserved BY CONSTRUCTION).
//
// PRECONDITION for the β=0 no-op: the committed view fills the plot rect horizontally, i.e. slot ==
// (cw-padX-padR)/nBars (the chart stamps slot = chartW/nBars, chart-render/chart-frame.js). Then at the
// identity projection px(viewEnd+1) = (cw-padR)+0.5·slot > rightBound, rejected on step 1. A future caller
// that left horizontal SLACK (a gutter) would spuriously extend at flat — keep the view plot-filling.
//
// LOD (lodK=K>1) — bucket-ALIGNED bounds, so the reveal has NO depth pop. The returned [drawStart,drawEnd]
// always snap OUT to bucket boundaries (drawStart = bStart·K, drawEnd = bLast·K+K−1), even with zero reveal.
// That makes every drawn bucket's representative bar fall strictly INSIDE the pack's depth window, so the
// packBuckets edge-clamp is a no-op → every bucket (in-view AND revealed) reads its TRUE per-bar depth, the
// SAME value at every reveal count → byte-identical in-view as the rotation grows (no ≤K/2-bar edge pop, the
// reason this path used to be disabled). The β=0 rounding draws the SAME buckets at the SAME x (the depth only
// changes, and depth is ×depthFactor(0)=0 at β=0 → pixel-identical to the flat 2D LOD grid).

import { bucketCentre, MAX_INSTANCES } from '../chart-render/instance-buffer.ts';   // the single-source LOD bucket centre + the pack's instance budget

const W_EPS = 1e-3;            // a column whose anchor crossed at/behind the image plane (w ≤ 0) → stop
const VP_PILE_EPS_PX = 0.05;  // the receding walk's TERMINUS: consecutive columns this close (px) ARE the vanishing-point
                              // pile-up — beyond it more columns overdraw the same pixel and add no coverage. This is ~0,
                              // NOT a visibility threshold: the compressed history between the committed edge and the
                              // vanishing point is genuinely visible (sub-pixel PITCH but a continuous smear) and MUST be
                              // drawn. The old 0.75px value terminated the walk on the FIRST sub-pixel gap — mid-band —
                              // so the receding reveal COLLAPSED back toward zero past ~70° yaw (a blank far-side void).
const MAX_EXTRA_STEPS = 4000; // TOTAL extra-column cap across both sides (a perf backstop on project() calls + instances).
                              // The plot-edge / vanishing-point-pile / data-edge stop fires first in every realistic case:
                              // the peak fill scales with off-view history + committed pitch but stays well under this cap
                              // (a documented BTC/1d probe — 5418 bars, 240 in view, lodK=1 — peaked ≈2625 columns at the
                              // ~-78° knee). Also clamped to the buffer headroom below so the WIDENED pack never strides the
                              // in-view bars.

/**
 * The bar range to PACK in 3D — the committed view, widened on each side by the columns that the rotation's
 * foreshortening pulled into the vacated plot band. Under LOD the bounds are bucket-aligned (see header).
 * @param {{ project: (x:number, y:number, z:number) => { px:number, w:number } }} cam  the live camera
 * @param {{ viewStart:number, viewEnd:number, slot:number, padX:number, padR:number, cw:number,
 *           padT:number, chartH:number, lodK?:number }} coords  the stamped plot geometry (ORIGINAL)
 * @param {number} seriesLen  the full resident bar count
 * @returns {{ drawStart:number, drawEnd:number }}  ⊇ [viewStart, viewEnd]
 */
export function extendedDrawRange(cam: { project: (x: number, y: number, z: number) => { px: number; w: number } }, coords: { viewStart: number; viewEnd: number; slot: number; padX: number; padR: number; cw: number; padT: number; chartH: number; lodK?: number }, seriesLen: number) {
  const { viewStart, viewEnd, slot, padX, padR, cw, padT, chartH } = coords;
  let drawStart = viewStart, drawEnd = viewEnd;
  if (!cam || typeof cam.project !== 'function' || !(slot > 0) || !(seriesLen > 0) || !(viewEnd >= viewStart)) {
    return { drawStart, drawEnd };   // degenerate → no extension
  }
  const cy = padT + chartH / 2;                        // the pitch pivot: a pitch leaves cy-anchored x un-leaned
  const rightBound = cw - padR, leftBound = padX;
  const lodK = coords.lodK;                                  // number | undefined; absent ⇒ no LOD (treat as K=1)
  const K = lodK != null && lodK > 1 ? Math.floor(lodK) : 1; // column stride: 1 raw bar, or K bars per LOD bucket
  const lastCol = Math.floor((seriesLen - 1) / K);
  // the bar a column is drawn AT: a raw bar (K=1), or its LOD bucket's fractional centre (K>1, the SAME formula
  // packBuckets + the 3D date axis use — shared bucketCentre, so it can't drift between the three).
  const centreBar = (c: number) => (K === 1 ? c : bucketCentre(c, K, seriesLen));
  const px = (c: number) => cam.project(padX + (centreBar(c) - viewStart + 0.5) * slot, cy, 0);   // column centre's flat x, projected at cy
  // Walk outward (dir=+1 newer / −1 older) from column `from`, adding columns while each lands IN FRONT of the
  // plane (w>ε), INSIDE the plot edge (`inside`), and within the step budget. The receding side's gaps SHRINK
  // monotonically toward the vanishing point; we keep adding columns THROUGH the sub-pixel region (that compressed
  // history is a real, continuous smear — it must be drawn) and stop only at the vanishing-point PILE (gap ≈ 0,
  // < VP_PILE_EPS_PX). The `gap ≤ prevGap` guard scopes that terminus to the receding side: the LOOMING side's
  // gaps GROW from the edge (densest at the edge, e.g. 0.4px → 5px), so its first sub-pixel step is DEcompressing
  // → never a false terminus (it stops on the plot edge). (All measured against the real camera.)
  const walk = (from: number, dir: number, dataEdge: number, inside: (x: number) => boolean, maxSteps: number) => {
    let cur = from, prevPx = px(from).px, prevGap = 0;
    for (let n = 0; n < maxSteps && (dir > 0 ? cur < dataEdge : cur > dataEdge); n++) {
      const p = px(cur + dir);
      if (!(p.w > W_EPS) || !inside(p.px)) break;
      const gap = Math.abs(p.px - prevPx);
      if (gap < VP_PILE_EPS_PX && gap <= prevGap) break;   // at the vanishing-point pile (gap ≈ 0) AND not decompressing → terminus
      cur += dir; prevPx = p.px; prevGap = gap;
    }
    return cur;
  };
  const cStart = Math.floor(viewStart / K), cEnd = Math.floor(viewEnd / K);   // the in-view columns (raw bars / buckets)
  // ONE extra-column budget shared by both sides, clamped to the buffer headroom so the WIDENED pack never strides
  // the in-view bars (total columns ≤ MAX_INSTANCES → packInstances stays 1:1 → committed view byte-identical). The
  // striding it guards is the lodK=1 packInstances path only (packBuckets never strides — it packs exactly B buckets),
  // so for K>1 this clamp is a conservative no-op (the 2D LOD policy keeps the bucket count far below MAX_INSTANCES).
  let budget = Math.max(0, Math.min(MAX_EXTRA_STEPS, MAX_INSTANCES - (cEnd - cStart + 1)));
  const endCol = walk(cEnd, 1, lastCol, (x) => x < rightBound, budget);       // NEWER columns first (looming side usually adds ~0)
  budget -= (endCol - cEnd);                                                  // older side gets the remainder (keeps the TOTAL within budget)
  const startCol = walk(cStart, -1, 0, (x) => x > leftBound, budget);         // OLDER columns (more history): inside the left edge
  // back to bar indices. K=1: the columns ARE bars. K>1: snap OUT to the column's bucket span [c·K .. c·K+K−1]
  // (clamped to the data), so the depth window is bucket-aligned (header: no edge-clamp pop).
  drawStart = K === 1 ? startCol : Math.max(0, startCol * K);
  drawEnd = K === 1 ? endCol : Math.min(seriesLen - 1, endCol * K + K - 1);
  return { drawStart, drawEnd };
}
