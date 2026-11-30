// src/chart-render/bar-geom.ts — the ONE device-pixel "two-edges-then-derived-size" quantizer shared by
// every candle-geometry writer (the body top/height + the dense-mark wick rect), so the snap can never
// drift between the full draw, the live-tick fast path and the asset-switch reflow morph.
//
// THE RULE (netteté §11): snap the LOW edge AND the HIGH edge to the device grid, then DERIVE the size
// from the snapped pair — NEVER snap the low edge and the size independently (the two roundings would
// accumulate into a 1-device-pixel error on the far edge, the exact "blurry bottom" the campaign fixed).
// Clamp the result to ≥ one device pixel (SNY) so a sub-quantum body/wick can't collapse to nothing.
//   loS  = snapY(lo)                              // the caller snaps the low edge itself (trivial)
//   size = max(SNY, snapY(hi) − snapY(lo))        // this helper — the load-bearing derivation
// `hi` and `rawSize` are passed SEPARATELY (not derived as hi−lo) because in IEEE-754 `lo + rawSize`
// need not equal the call site's own `hi`, and the raw (un-snapped) branch must return the caller's
// exact original size — byte-parity is what the reflow morph's t=0/t=1 boundary tests enforce.
//
// SNY = 0 (training: no device snap) → identity, returns `rawSize`. `snapY` MUST be the caller's own
// quantum closure (`v => Math.round(v / SNY) * SNY`). Allocation-free: it runs in the per-candle hot
// render loop and the per-tick live path (see feedback_chart_data_zero_alloc).
//
// ESM is the single source, imported directly by every consumer (chart/candle-reflow.ts, chart-render.ts).
// The former `window.ChartBarGeom` bridge (for when chart-render was a classic-script IIFE) is GONE — F2
// window-drop: nothing reads it now that chart-render.ts imports `snapSpan` like everyone else.

/**
 * Device-pixel size of a span whose two edges are snapped to the grid (see the file header).
 * Returns max(SNY, snapY(hi) − snapY(lo)) when snapping, else `rawSize` verbatim.
 * @param snapY    the caller's device-grid snap closure
 * @param SNY      the device quantum (1/dpr css px in split mode; 0 = no snap)
 * @param lo       the low edge (e.g. body top, wick high-y)
 * @param hi       the high edge (e.g. body top+height, wick low-y)
 * @param rawSize  the exact un-snapped size (returned verbatim when SNY=0)
 */
export function snapSpan(
  snapY: (v: number) => number,
  SNY: number,
  lo: number,
  hi: number,
  rawSize: number,
): number {
  return SNY ? Math.max(SNY, snapY(hi) - snapY(lo)) : rawSize;
}
