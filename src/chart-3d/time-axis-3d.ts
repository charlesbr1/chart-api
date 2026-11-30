// src/chart-3d/time-axis-3d.ts — the 3D TIME AXIS. In 3D mode the bottom date labels must TRACK the
// candle columns under rotation: project each calendar date tick through the SAME camera the candles
// use, so the labels compress on the receding side / spread on the near side and DE-OVERLAP on the
// projected screen-x. The labels stay on the FIXED bottom strip (a conventional axis — chosen over
// riding the tilted plane edge, which would drift the dates up into the chart at steep tilt); only
// their X follows. The same calendar/thinning model as the 2D axis (chart-render/time-axis.ts timeTicks) —
// we just feed it the projected x. PURE (returns the <g class="time-axis"> innerHTML; the caller sets
// it). Node-tested in chart-3d/time-axis-3d.test.mjs.
//
// ANCHOR HEIGHT = cy (the pitch pivot, y = padT + chartH/2), NOT the plane bottom edge. A vertical bar
// column projects to ONE screen-x under YAW (rotation about the vertical → x is the same for every y on
// the column), and to its UN-leaned x at cy under PITCH (zR = (y−cy)·sinβ = 0 at cy → no perspective
// compression). So a cy-anchored label sits under the bar's neutral time-x: invariant under pitch (the
// candles don't move horizontally either — X is the rotation axis), compressed under yaw (matching the
// columns). Anchoring at the plane FOOT instead would compress the labels under pure pitch while the
// candle bodies (nearer cy) barely move → a visible label-vs-candle drift. cy is the faithful tracker.

import { timeTicks } from '../chart-render/time-axis.ts';
import { ordinalTicks } from '../chart-render/ordinal-axis.ts';
import { bucketCentre } from '../chart-render/instance-buffer.ts';   // the single-source LOD bucket centre (shared with packBuckets + draw-range)

const W_EPS = 1e-3;        // drop a tick whose anchor crossed at/behind the image plane (w ≤ 0 → not on screen)
const TICK_PX = 5;         // length of the short axis tick mark above each label (a conventional affordance,
                           // NOT a full-height grid line — vertical grid lines on a tilted plane read as noise)

/**
 * Bucket-representative model-x for a bar — the SAME x the candle pack draws it at, so the label sits
 * ON the box. At lodK>1 the candle is its LOD bucket's centre (instance-buffer packBuckets), so a label
 * anchored to the raw bar would drift up to ±K/2 bars off the box; anchor to the bucket centre instead.
 * @returns {number} model-space x in CSS px (the space the camera consumes)
 */
function repX(bar: number, viewStart: number, slot: number, padX: number, lodK: number, seriesLen: number) {
  if (!(lodK > 1)) return padX + (bar - viewStart + 0.5) * slot;
  const K = Math.floor(lodK);
  const centre = bucketCentre(Math.floor(bar / K), K, seriesLen);   // the SAME bucket centre packBuckets/draw-range use
  return padX + (centre - viewStart + 0.5) * slot;
}

/**
 * Build the <g class="time-axis"> inner SVG for the live 3D camera.
 * @param {{ project: (x: number, y: number, z: number) => { px: number, py: number, w: number } }} cam
 *   the per-frame camera (chart-3d/camera.js makeCamera) — project() returns screen CSS-px + the homogeneous w.
 * @param {{ viewStart: number, viewEnd: number, slot: number, padX: number, padT: number,
 *           chartH: number, ch: number, lodK?: number }} coords  the stamped plot geometry (getCoords()).
 * @param {{ timeAt: (i: number) => number, idxAt: (s: number) => number, length: number }} series
 * @param {number} [paneH]  the lower indicator-pane stack height (svg.dataset.paneH) — the gutter sits below it.
 * @returns {string} innerHTML for the .time-axis group (labels on the fixed strip at projected x + a short tick)
 */
export function buildTimeAxis3D(cam: { project: (x: number, y: number, z: number) => { px: number; py: number; w: number } }, coords: { viewStart: number; viewEnd: number; slot: number; padX: number; padT: number; chartH: number; ch: number; lodK?: number }, series: { timeAt: (i: number) => number; idxAt: (s: number) => number; length: number; categories?: readonly string[] }, paneH = 0, emitText = true) {
  if (!cam || typeof cam.project !== 'function' || !coords || !series) return '';
  const { viewStart, viewEnd, slot, padX, padT, chartH, ch } = coords;
  if (!(slot > 0) || !(viewEnd >= viewStart) || !Number.isFinite(padX) || !series.timeAt) return '';
  const lodK = coords.lodK || 1;
  const cy = padT + chartH / 2;                          // pitch pivot: the bar's no-lean time-x height
  const seriesLen = series.length;
  const px = (bar: number) => {                                  // projected screen-x of the bar's foot, or NaN if off-screen
    const p = cam.project(repX(bar, viewStart, slot, padX, lodK, seriesLen), cy, 0);
    return p && p.w > W_EPS && Number.isFinite(p.px) ? p.px : NaN;
  };
  // same calendar/classification model as the 2D axis, THINNED on the projected x (foreshortening-aware).
  // ordinal voice (categorical bar) under the SAME projected de-overlap contract as the
  // calendar rung — yaw compresses the receding side, both voices thin on projected x
  const ticks = series.categories
    ? ordinalTicks({ viewStart, viewEnd, slot, categories: series.categories, projectX: px })
    : timeTicks({ viewStart, viewEnd, slot, timeAt: series.timeAt, idxAt: series.idxAt, projectX: px });
  if (!ticks.length) return '';

  // FIXED bottom strip (identical gutter math to the 2D axis, render.js buildTimeAxisEls): the axis line
  // sits at the plot bottom (below any lower panes), the label optically centred in the gutter below it.
  const stripTop = padT + chartH + (paneH || 0);
  const ly = (stripTop + (ch - stripTop) / 2 + 3.5).toFixed(1);
  const tickTop = stripTop.toFixed(1), tickBot = (stripTop + TICK_PX).toFixed(1);
  let els = '';
  for (const t of ticks) {
    const x = px(t.bar);
    if (!Number.isFinite(x)) continue;                  // re-checked (timeTicks already dropped off-screen, defensive)
    const xs = x.toFixed(2);
    // a short tick at the axis line + the date below — the period KIND classes it (year > month > day >
    // intraday), so a stronger boundary gets the heavier separator stroke, exactly like the 2D axis.
    // TEXT-UNIFY S-B.3b: emitText:false = the textBackend:'gpu' FLAT voice (mode3d gates it —
    // the label <text> ride the GPU frame lane; ticks stay SVG; under tilt this emitter
    // keeps its projected text voice, the GPU lane goes silent).
    els += `<line class="grid-line time-grid time-sep--${t.kind}" x1="${xs}" y1="${tickTop}" x2="${xs}" y2="${tickBot}"/>`
      + (emitText ? `<text class="time-label time-${t.kind}" x="${xs}" y="${ly}" text-anchor="middle">${t.label}</text>` : '');
  }
  return els;
}
