// src/chart-3d/price-axis-3d.ts — the 3D PRICE AXIS (DESIGN-axes §3 — the mirror tracker). In 3D
// mode the side price labels must TRACK their price rows under rotation: project each tick through
// the SAME camera the candles use, so labels follow the PITCH (the rows they name lean with the
// plane) and de-overlap on the projected screen-y. Labels stay on the FIXED side gutter (the
// conventional strip — riding the tilted plane edge would drift them into the chart at steep
// tilt); only their Y follows. The same WHICH/thinning model as the 2D axis (chart-render/
// price-axis.ts priceTicks) — we just feed it the projected y. PURE (returns the <g class="grid">
// innerHTML; the caller sets it). Node-tested in chart-3d/price-axis-3d.test.mjs.
//
// ANCHOR ABSCISSA = cx (the yaw pivot, x = (padX + (cw − padR))/2), NOT the gutter edge. A
// horizontal price row projects to ONE screen-y under PITCH only at x-positions with no yaw lean;
// at cx the yaw depth term −(x−cx)·sinα is EXACTLY zero (cx lies on the yaw axis, which the
// yaw-first composition leaves fixed), so a cx-anchored label is invariant under yaw for ANY
// pitch and tracks pitch — the exact mirror of the time axis' cy anchor (whose pitch-invariance
// is yaw=0-only; the asymmetry is the composition order, camera.ts R = pitch ∘ yaw). Anchoring at
// the gutter edge instead would swing the labels under yaw while the rows near cx barely move.
//
// Under tilt the full-width gridlines are NOT redrawn on the tilted plane ("a full-height grid on
// a tilted plane reads as noise" — time-axis-3d): each kept label gets a SHORT tick mark in the
// gutter. At flat (β=yaw=0) the projection degenerates to the flat affine and this emits the full
// gridlines again, so the 3D-mode flat frame keeps the 2D look (labels un-snapped — the same
// sub-pixel glide trade-off the time axis documents).

import { priceTicks } from '../chart-render/price-axis.ts';
import { makePriceToY, type ScaleMode, type PriceCtx } from '../chart-render/price-scale.ts';
import type { PaneAxisSpec } from '../chart-render/pane-axis.ts';
import { PANE_INSET } from './mode3d-core.ts';   // the ONE pane inset (buildPaneViewport's 2D-parity contract)

const W_EPS = 1e-3;        // drop a tick whose anchor crossed at/behind the image plane (w ≤ 0 → not on screen)
const TICK_PX = 5;         // length of the short gutter tick mark beside each label under tilt (a conventional
                           // affordance, NOT a full-width grid line — see the header note)

/** The stamped plot geometry the tracker consumes (getCoords() / chartCoords — the RIGHT_FIELDS/
 *  LEFT_FIELDS stamp: the RAW band priceLo/priceHi feeds WHICH, the margined mode-space band
 *  priceMin/priceMax feeds the flat y map the camera projects). */
export interface PriceAxisCoords {
  padX: number; padR: number; padT: number; chartH: number; cw: number;
  priceLo: number; priceHi: number; priceMin: number; priceMax: number;
}

/** One sub-pane's axis parameter (§3/§8 ph.4): the band + rect from PaneRenderInfo (the SAME
 *  records the WebGPU slabs draw from) + the host-resolved voice (PaneRenderInfo.axis). The
 *  tracker maps a value into the pane's inset rect (the EXACT 2D yOf affine, PANE_INSET) and
 *  projects that anchor through the SHARED camera at the main cx — panes tilt about the MAIN
 *  pivot, so the labels track the tilted slab by construction. */
export interface PriceAxisPane3D {
  top: number;
  h: number;
  vMin: number;
  vMax: number;
  axis: PaneAxisSpec;
}

/** Axis chrome the host resolves per chart (the getAxisChrome seam): which gutter, the price
 *  voice, the scale mode, the live %-anchor (percent mode only), and whether the camera is flat
 *  (β=yaw=0 — full gridlines) or tilted (short gutter ticks). `panes` = the sub-pane axes —
 *  emitted ONLY under tilt (at flat the 2D pane chrome IS the voice; emitting here too would
 *  double it), thinned AFTER the main axis through occupiedYs (the main axis wins its labels). */
export interface PriceAxis3DOpts {
  mode: ScaleMode;
  flat: boolean;
  side: 'left' | 'right';
  priceCtx?: PriceCtx;
  percentAnchor?: number | null;
  panes?: readonly PriceAxisPane3D[];
  /** TEXT-UNIFY S-B.3b — false = the textBackend:'gpu' FLAT voice: the MAIN price
   * <text> labels ride the GPU frame lane (gridlines stay SVG). Pane ref labels keep
   * their SVG voice regardless (the pane chrome migrates at S-D, not here). Default
   * true = the shipped voice. */
  emitText?: boolean;
}

/**
 * Build the <g class="grid"> inner SVG for the live 3D camera.
 * @param cam the per-frame camera (chart-3d/camera.js makeCamera) — project() returns screen CSS-px + the homogeneous w.
 * @param coords the stamped plot geometry (see {@link PriceAxisCoords}).
 * @param opts axis chrome (see {@link PriceAxis3DOpts}).
 * @returns innerHTML for the .grid group (labels on the fixed side gutter at projected y; full
 *   gridlines at flat, short gutter ticks under tilt).
 */
export function buildPriceAxis3D(cam: { project: (x: number, y: number, z: number) => { px: number; py: number; w: number } }, coords: PriceAxisCoords, opts: PriceAxis3DOpts): string {
  if (!cam || typeof cam.project !== 'function' || !coords || !opts) return '';
  const { padX, padR, padT, chartH, cw, priceLo, priceHi, priceMin, priceMax } = coords;
  if (!Number.isFinite(padX) || !Number.isFinite(cw) || !(chartH > 0) || !(priceHi > priceLo)) return '';
  const cx = (padX + (cw - padR)) / 2;                   // yaw pivot: the row's no-lean price-y abscissa (camera.ts)
  const pyFlat = makePriceToY(priceMin, priceMax, padT, chartH, opts.mode);
  const posY = (price: number) => {                      // projected screen-y of the price row at cx, or NaN if off-screen
    const yF = pyFlat(price);
    if (!Number.isFinite(yF)) return NaN;
    const p = cam.project(cx, yF, 0);
    return p && p.w > W_EPS && Number.isFinite(p.py) ? p.py : NaN;
  };
  // same WHICH/density/strength model as the 2D axis, THINNED on the projected y (pitch-aware).
  const ticks = priceTicks({ lo: priceLo, hi: priceHi, posY, mode: opts.mode, heightPx: chartH, priceCtx: opts.priceCtx, percentAnchor: opts.percentAnchor });
  if (!ticks.length) return '';

  const left = opts.side === 'left';
  const labelX = left ? (padX - 6).toFixed(1) : (cw - padR + 6).toFixed(1);
  const textAnchor = left ? 'end' : 'start';
  const plotL = padX.toFixed(1), plotR = (cw - padR).toFixed(1);
  // under tilt the tick mark sits IN the gutter, pointing at its label (never scoring the plot);
  // at flat the full gridline spans the plot exactly like the 2D emit (§8 strength classes and
  // all — the same classFor voice as buildPriceTicks).
  const tickX1 = left ? (padX - TICK_PX).toFixed(1) : plotR;
  const tickX2 = left ? plotL : (cw - padR + TICK_PX).toFixed(1);
  const clsFor = (s: 0 | 1 | 2) => (s === 2 ? 'grid-line grid-line--zero' : s === 1 ? 'grid-line grid-line--major' : 'grid-line');
  let els = '';
  for (const t of ticks) {
    const ys = t.y.toFixed(2);
    els += opts.flat
      ? `<line class="${clsFor(t.strength)}" x1="${plotL}" y1="${ys}" x2="${plotR}" y2="${ys}"/>`
      : (t.keptLabel ? `<line class="grid-line price-grid-3d" x1="${tickX1}" y1="${ys}" x2="${tickX2}" y2="${ys}"/>` : '');
    if (t.keptLabel && opts.emitText !== false) els += `<text class="price-label" x="${labelX}" y="${(t.y + 4).toFixed(2)}" text-anchor="${textAnchor}">${t.label}</text>`;
  }

  // ── §8 ph.4 — the SUB-PANE axes, tilt only (at flat the 2D pane chrome is the voice). Each
  // pane speaks through the SAME generator on its own band, positioned by the SAME camera at
  // the SAME cx (the pane slabs tilt about the MAIN pivot — shared-camera MVP), and thins
  // AFTER everything already kept in the gutter (occupiedYs: main first, then panes top-down —
  // a cross-axis crowd under pitch compression drops the pane label, never the main's). REFS
  // track the tilted slab as PROJECTED full-width segments (projective maps keep lines
  // straight, so the two projected edge points span EXACTLY the slab's value row); ladder
  // ticks stay short gutter marks (the full-grid-reads-as-noise doctrine). Pane labels keep
  // the 2D pane voice (.pane-ref-label at the RIGHT gutter +3 — the shipped pane emit is
  // right-fixed regardless of the main side). ──
  if (!opts.flat && opts.panes && opts.panes.length) {
    const occupied: number[] = [];
    for (const t of ticks) if (t.keptLabel) occupied.push(t.y);
    const paneLabelX = (cw - padR + 3).toFixed(1);
    for (const p of opts.panes) {
      if (!p || !p.axis || !(p.vMax > p.vMin) || !(p.h - 2 * PANE_INSET > 0)) continue;
      const yFlatPane = (v: number) => p.top + PANE_INSET + ((p.vMax - v) / (p.vMax - p.vMin)) * (p.h - 2 * PANE_INSET);
      const posYPane = (v: number) => {
        const pr = cam.project(cx, yFlatPane(v), 0);
        return pr && pr.w > W_EPS && Number.isFinite(pr.py) ? pr.py : NaN;
      };
      const pTicks = priceTicks({
        lo: p.vMin, hi: p.vMax, mode: 'linear', posY: posYPane,
        heightPx: p.h - 2 * PANE_INSET, minLabelPx: p.axis.minLabelPx,
        ladder: p.axis.ladder ? undefined : false, refs: p.axis.refs, fmt: p.axis.fmt,
        occupiedYs: occupied,
      });
      for (const t of pTicks) {
        const ys = t.y.toFixed(2);
        // an AUTO-PROMOTED zero (minmax band crossing 0, no registry ref) = the shipped
        // pane-zero voice, line-only — mirrors the 2D emit exactly
        const promotedZero = t.strength === 2 && t.cls == null;
        if (t.strength === 2) {
          const yF = yFlatPane(t.price);
          const eL = cam.project(padX, yF, 0), eR = cam.project(cw - padR, yF, 0);
          if (eL && eR && eL.w > W_EPS && eR.w > W_EPS && Number.isFinite(eL.px) && Number.isFinite(eR.px)) {
            els += `<line class="${t.cls ?? 'pane-zero'} pane-ref-3d" x1="${eL.px.toFixed(2)}" y1="${eL.py.toFixed(2)}" x2="${eR.px.toFixed(2)}" y2="${eR.py.toFixed(2)}"/>`;
          }
        } else if (t.keptLabel) {
          els += `<line class="grid-line price-grid-3d pane-grid-3d" x1="${plotR}" y1="${ys}" x2="${(cw - padR + TICK_PX).toFixed(1)}" y2="${ys}"/>`;
        }
        if (t.keptLabel && !promotedZero) {
          els += `<text class="pane-ref-label${t.strength === 2 ? '' : ' pane-tick'}" x="${paneLabelX}" y="${(t.y + 3).toFixed(2)}">${t.label}</text>`;
          occupied.push(t.y);
        }
      }
    }
  }
  return els;
}
