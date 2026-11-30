// src/chart-3d/last-price.ts — PURE math for the LAST-PRICE dashed line (W3-3). The TV convention: an
// always-on horizontal dashed line at the RAW last close, coloured by the price's own direction (close
// vs the previous close — deliberately NOT the badge's per-type dirRef: the line marks the PRICE, the
// badge marks the BAR). The line is ONE DATA-space ribbon instance on the MAIN pack's own origins
// (priceToValue−vOrigin / raw-bar-index−packOrigin), drawn with the main affine, so a camera-only
// redraw (pan / autoscale-Y fast path) re-maps it with ZERO re-bake — the gate-2b class by construction.
//
// GEOMETRY (the tilt-honesty contract): the LEFT end is pinned to the PACKED data range (the line never
// juts past the candles into the off-plane void a β>0 tilt would expose — at β=0 the plot clip crops
// anyway), while the RIGHT end overshoots the view by a PROPORTIONAL margin (max(64, viewLen) slots):
// TV-like, the line runs toward the price axis past the last bar, and the margin survives a same-K
// zoom-out (which can widen the view up to ~2× before the LOD boundary forces a re-pack) AND the
// overscan pan fast path — a FIXED margin dies at large-K views where one octave is thousands of slots.
//
// mode3d owns the impure half (reading the raw store, the pack viewport, the theme colours) and calls
// these; keeping the maths here makes every edge matrix-testable without a DOM or a GPU.
import { priceToValue } from '../chart-render/price-scale.ts';
import type { ScaleMode } from '../chart-render/price-scale.ts';
import { LINE_DASH_PRESETS } from '../chart-render/line-style.ts';
import type { DashLevelGroup } from './webgpu/draw-frame.ts';

export const LAST_PRICE_ALPHA = 0.55;   // subtle chrome — under the crosshair/badge emphasis, over the grid
/** The dash: the V2-1 dotted preset (5px / 0.32) — distinct from BOTH VP line dashes (8/0.5, 5/0.4). */
export const LAST_PRICE_DASH = LINE_DASH_PRESETS.dotted;

export interface LastPriceInputs {
  /** RAW last close + its predecessor (the caller reads the raw store; NO display fallback — a Class-B
   *  display close is a lattice value, not the price). */
  close: number;
  prevClose: number;
  mode: ScaleMode;
  /** The main pack's own origins (LastFrame.viewport). */
  vOrigin: number;
  packOrigin: number;
  /** The committed view (raw bar indices) + the PACKED range (ext.drawStart — covers any overscan). */
  viewStart: number;
  viewEnd: number;
  drawStart: number;
  /** Theme candle colours ([r,g,b] 0-1). Copied, never aliased. */
  upColor: number[];
  downColor: number[];
}

/** The price's own direction: up unless a FINITE previous close sits strictly above. A non-finite
 *  prev (corrupt row, n==1 feeds prev=close) must never poison the comparison — pin: treated as flat ⇒ up. */
export function lastPriceDir(close: number, prevClose: number): boolean {
  return !Number.isFinite(prevClose) || close >= prevClose;
}

/**
 * Bake the line, or refuse (null) when it cannot be truthful:
 *  - a non-finite close (empty/corrupt store);
 *  - close ≤ 0 in LOG mode only (log(≤0) is not a point on the scale; a LINEAR chart legitimately
 *    plots non-positive prices — spreads/futures — and the line must follow them).
 * The returned group is self-contained plain data (worker-cloneable); colours are DEFENSIVE COPIES
 * (the theme arrays stay unaliased — a later theme mutation must not recolour a baked frame, nor a
 * frame consumer corrupt the theme).
 */
export function computeLastPriceLine(inp: LastPriceInputs): DashLevelGroup | null {
  const { close, mode } = inp;
  if (!Number.isFinite(close)) return null;
  if (mode === 'log' && close <= 0) return null;
  const y = priceToValue(close, mode) - inp.vOrigin;
  if (!Number.isFinite(y)) return null;                              // a NaN/±Inf y would poison the vertex stream
  const viewLen = Math.max(0, inp.viewEnd - inp.viewStart);
  const x0 = (Math.min(inp.drawStart, inp.viewStart) - inp.packOrigin) - 1;   // pinned to the packed data's left edge (tilt honesty; min() guards a drawStart>viewStart pathology)
  const x1 = (inp.viewEnd - inp.packOrigin) + Math.max(64, viewLen);          // proportional right overshoot (axis-side, zoom-out-proof)
  const up = lastPriceDir(close, inp.prevClose);
  return {
    data: new Float32Array([x0, y, x1, y, 0, 0]),
    arc: new Float32Array([0, 0, x1 - x0, 0]),
    count: 1,
    color: (up ? inp.upColor : inp.downColor).slice(0, 3),
    alpha: LAST_PRICE_ALPHA,
    dash: LAST_PRICE_DASH,
  };
}

/**
 * O(1) live-tick refresh IN PLACE: move the y (both endpoints) and re-resolve the colour. The data
 * array is NEVER reallocated (the caller's stash/worker-redraw reference stays valid); the colour IS
 * replaced (a fresh copy — same no-alias rule as the bake). X is untouched: a tick never moves bars.
 * Returns false (line untouched) when the tick cannot be represented truthfully (same refusals as the
 * bake) — the caller's next full frame re-bakes from scratch anyway.
 */
export function updateLastPriceLine(
  lp: DashLevelGroup, close: number, prevClose: number, mode: ScaleMode, vOrigin: number,
  upColor: number[], downColor: number[],
): boolean {
  if (!Number.isFinite(close)) return false;
  if (mode === 'log' && close <= 0) return false;
  const y = priceToValue(close, mode) - vOrigin;
  if (!Number.isFinite(y)) return false;
  lp.data[1] = y; lp.data[3] = y;
  lp.color = (lastPriceDir(close, prevClose) ? upColor : downColor).slice(0, 3);
  lp.dirty = true;   // DP-4: the line MOVED — the next steady frame must re-upload its two tiny streams (the dash-lane skip honours this)
  return true;
}
