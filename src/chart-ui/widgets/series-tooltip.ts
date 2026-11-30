// src/chart-ui/widgets/series-tooltip.ts — the catalog HOVER TOOLTIP (DESIGN-chart-types §8):
// snaps the cursor to the series' nearest DATA point (nearest-point.ts, the exact strip
// search) under the per-type policy of the interaction registry (point vs column snap, bubble
// edge-radius), and renders a halo ring + a value card from the type's French voice. Types
// absent from the registry (the whole candle family) leave this widget INERT — their read-out
// is the OHLC legend + crosshair pills.
//
// Solving runs in SCREEN px: point i sits at the COLUMN CENTER (legacyPixelX) at its value's
// projected y; under 3D tilt both project through the same camera seam the crosshair uses
// (port.camera3D — identity when flat), and the cursor stays the raw local point (screen
// distances against screen positions — never mixed spaces). The LIVE/replay re-solve is
// sync(): the facade calls it on 'rendered', so a data change under a stationary cursor
// re-snaps (the mined _autoUpdatePosition behavior). Touch tap-places via showAt (the
// crosshair's tap contract). DOM: one HTML overlay div (halo + card), pointer-events none,
// styled in chart.css (.series-tooltip*).

import { readChartGeometry, legacyPixelX, pixelToBarLegacy } from '../../chart-render/geometry.ts';
import { priceToY, yToPrice, type ScaleMode } from '../../chart-render/price-scale.ts';
import { nearestPoint, nearestPointScan } from '../../chart-render/nearest-point.ts';
import { INTERACTIONS, type InteractionEntry, type SeriesLike } from '../../chart-render/interaction-registry.ts';

interface Geom {
  padX: number; padR: number; padT: number; chartH: number; slot: number;
  viewStart: number; viewEnd: number; priceMin: number; priceMax: number; cw: number; ch: number;
  /** The DISPLAY band when a percent+compare widen re-packs the display (render.ts's
   *  data-display-price-min/max side-channel); NaN when absent → the stamped natural band (§8 pass-7). */
  dispMin: number; dispMax: number;
}

/** The crosshair's 3D seam shape (identity when null). priceBand = the band the TILTED scene
 *  actually packs at (reveal-extended) — projecting through the stamped band diverges from
 *  the drawn pixels the moment a reveal widens it (§8 review pass-1). */
interface Camera3DSeam {
  project: (x: number, y: number) => { x: number; y: number };
  priceBand?: { priceMin: number; priceMax: number } | null;
}

export interface SeriesTooltipPort {
  getType: () => string;
  /** The DISPLAYED series (live-extended), incl. aux — null while empty. */
  getSeries: () => (SeriesLike | null);
  /** The read-out price voice (percent/fx aware — the crosshair pill's formatter). */
  formatPrice: (v: number) => string;
  getScaleMode: () => ScaleMode;
  /** null when flat; when tilted, the same project the scene draws with. */
  camera3D: () => (Camera3DSeam | null);
  /** Suppressed while a pan/rotate/preview owns the surface (crosshair parity). */
  isPanning: () => boolean;
  /** Registry override for tests; defaults to the module registry. */
  registry?: Record<string, InteractionEntry>;
}

const CARD_OFFSET_PX = 14;   // gap between the snapped point and the card edge
const HALO_PAD_PX = 5;       // halo ring radius = hit radius + this

export function attachSeriesTooltip(el: HTMLElement, svg: SVGSVGElement, port: SeriesTooltipPort): {
  sync: () => void; hide: () => void; dismiss: () => void; unstick: () => void; showAt: (clientX: number, clientY: number) => void; dispose: () => void;
} {
  const overlay = document.createElement('div');
  overlay.className = 'series-tooltip-layer';
  overlay.setAttribute('aria-hidden', 'true');
  const halo = document.createElement('div');
  halo.className = 'series-tooltip-halo';
  const card = document.createElement('div');
  card.className = 'series-tooltip-card';
  const title = document.createElement('div');
  title.className = 'series-tooltip-title';
  const lines = document.createElement('div');
  lines.className = 'series-tooltip-lines';
  card.append(title, lines);
  overlay.append(halo, card);
  el.appendChild(overlay);

  let lastEvt: { clientX: number; clientY: number } | null = null;   // sync() re-solves from here
  let sticky = false;                                                // tap-placed (touch) survives leave
  let shownKey = '';                                                 // dedupe DOM writes per (index, contentish)

  const coords = (): Geom | null => {
    const g = readChartGeometry(svg);
    if (!g || !Number.isFinite(g.padX) || !(g.slot > 0)) return null;
    return {
      padX: g.padX, padR: g.padR, padT: g.padT, chartH: g.chartH, slot: g.slot,
      viewStart: g.viewStart, viewEnd: g.viewEnd, priceMin: g.priceMin, priceMax: g.priceMax,
      cw: g.cw || svg.clientWidth, ch: g.ch || svg.clientHeight,
      // the L3b widen side-channel rides the dataset (Number(undefined) = NaN — the absent sentinel)
      dispMin: Number(svg.dataset.displayPriceMin), dispMax: Number(svg.dataset.displayPriceMax),
    };
  };
  const localPoint = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  };

  function hide(): void {
    if (shownKey) { overlay.classList.remove('on'); shownKey = ''; }
  }

  function solve(local: { x: number; y: number }): void {
    const entry = (port.registry ?? INTERACTIONS)[port.getType()];
    const s = entry ? port.getSeries() : null;
    const c = s ? coords() : null;
    if (!entry || !s || !c || !s.length || port.isPanning()) { hide(); return; }
    const inPlot = local.x >= c.padX && local.x <= c.cw - c.padR && local.y >= c.padT && local.y <= c.padT + c.chartH;
    if (!inPlot) { hide(); return; }
    const cam = port.camera3D();
    const mode = port.getScaleMode();
    const lo = Math.max(0, Math.floor(c.viewStart));
    const hi = Math.min(s.length - 1, Math.ceil(c.viewEnd));
    if (hi < lo) { hide(); return; }
    const val = s.bars.c;
    const flatX = (i: number) => legacyPixelX(i, c.viewStart, c.padX, c.slot);
    // tilted scenes pack at the REVEAL-extended band (cam.priceBand) — the crosshair's own rule.
    // FLAT twin (§8 pass-7): a percent+compare widen packs the display at the UNION band (the display
    // stamp) while the stamped band stays natural — snap positions/distances must project through the
    // band the pixels are actually packed at, or the halo/card float off the drawn series.
    const flatBand = (Number.isFinite(c.dispMin) && Number.isFinite(c.dispMax))
      ? { priceMin: c.dispMin, priceMax: c.dispMax } : { priceMin: c.priceMin, priceMax: c.priceMax };
    const band = (cam && cam.priceBand) || flatBand;
    const flatY = (i: number) => priceToY(val[i], band.priceMin, band.priceMax, c.padT, c.chartH, mode);
    // screen-space projections: identity when flat; through the scene camera when tilted
    const xOf = cam ? (i: number) => cam.project(flatX(i), flatY(i)).x : flatX;
    const yOf = entry.snap === 'column'
      ? (i: number) => (Number.isFinite(val[i]) ? local.y : NaN)     // |Δx| metric, gaps skipped
      : cam ? (i: number) => (Number.isFinite(val[i]) ? cam.project(flatX(i), flatY(i)).y : NaN)
            : (i: number) => flatY(i);                               // priceToY(NaN) is NaN — the gap sentinel
    const seed = Math.round(pixelToBarLegacy(local.x, c.viewStart, c.padX, c.slot));
    // under a PERSPECTIVE camera xOf is not monotone in i (depth scales x by the VALUE) — the
    // strip search's early-stop contract breaks (§8 pass-1, confirmed from β≈15° on
    // alternating extremes) → the bounded linear twin takes over; flat keeps the strip search.
    const solver = cam ? nearestPointScan : nearestPoint;
    const hit = solver({
      px: local.x, py: local.y, lo, hi, xOf, yOf, seed,
      radiusOf: entry.radiusOf ? (i: number) => entry.radiusOf!(s, i) : undefined,
      maxRadiusPx: entry.maxRadiusPx,
      maxDistPx: entry.maxDistPx,
    });
    if (!hit) { hide(); return; }
    const i = hit.index;
    // the halo sits on the point's VALUE position even under column snap
    const hx = xOf(i);
    const hy = cam ? cam.project(flatX(i), flatY(i)).y : flatY(i);
    // ctx.price = the price under the CURSOR (the heatmap row solve) — flat only (a tilted
    // pick would need the plane inversion; the catalog containers are flat). Inverts through
    // flatBand: the display pair under a widen, the stamped band otherwise (§8 pass-7).
    const cursorPrice = cam ? NaN : yToPrice(local.y, flatBand.priceMin, flatBand.priceMax, c.padT, c.chartH, mode);
    const voice = entry.voice(s, i, port.formatPrice, { price: cursorPrice });
    const key = `${i}|${voice.title}|${voice.lines.join('|')}`;
    if (key !== shownKey) {
      shownKey = key;
      title.textContent = voice.title;
      lines.replaceChildren(...voice.lines.map((t) => {
        const d = document.createElement('div');
        d.textContent = t;
        return d;
      }));
      overlay.classList.add('on');
    }
    const r = (entry.radiusOf ? entry.radiusOf(s, i) : 3) + HALO_PAD_PX;
    halo.style.width = halo.style.height = `${2 * r}px`;
    halo.style.transform = `translate(${(hx - r).toFixed(1)}px, ${(hy - r).toFixed(1)}px)`;
    // card placement: right of the point, flipped left at the edge, clamped vertically
    const cw = card.offsetWidth || 120, chh = card.offsetHeight || 44;
    let cx = hx + CARD_OFFSET_PX;
    if (cx + cw > c.cw - c.padR) cx = hx - CARD_OFFSET_PX - cw;
    const cy = Math.max(c.padT, Math.min(c.padT + c.chartH - chh, hy - chh / 2));
    card.style.transform = `translate(${cx.toFixed(1)}px, ${cy.toFixed(1)}px)`;
  }

  function onMove(e: PointerEvent): void {
    if (e.pointerType === 'touch') return;         // touch is tap-driven (showAt)
    sticky = false;
    lastEvt = e;
    solve(localPoint(e));
  }
  function onLeave(e: PointerEvent): void {
    if (sticky && (!e || e.pointerType !== 'mouse')) return;
    lastEvt = null; hide();
  }

  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerleave', onLeave);

  return {
    /** Re-solve from the last pointer position after a render — the live/replay re-snap. */
    sync() {
      if (lastEvt) solve(localPoint(lastEvt)); else hide();
    },
    /** Tap-place (touch): solve at the given client point and keep it until the next gesture. */
    showAt(clientX, clientY) {
      // §8 pass-5: refuse BEFORE arming — solve() would hide on a busy surface but leave
      // sticky+lastEvt half-armed, and sync() would resurrect the refused tap at settle (the
      // displaced-anchor class of passes 3-4; the crosshair's showAt refuses the same way).
      if (port.isPanning()) return;
      sticky = true;
      lastEvt = { clientX, clientY };
      solve(localPoint(lastEvt));
    },
    hide,
    /** Drop the sticky/hover anchor entirely (a foreign pin displaced the local interaction).
     *  Unlike hide(), sync() must NOT re-solve from the stale point on the next render — the
     *  resurrect-on-render contract belongs to the foreign-HIDE path (crosshairAtTime(null)),
     *  never to a displacement (§8 pass-3 F1: a zoomed re-solve of a displaced tap spoke a
     *  fourth voice agreeing with nothing). */
    dismiss() { sticky = false; lastEvt = null; hide(); },
    /** Drop a TOUCH-sticky anchor only (§8 pass-4 F2 — the identity-change twin of the
     *  crosshair's unstick; mouse hover re-solves legitimately, the cursor is present). */
    unstick() { if (sticky) { sticky = false; lastEvt = null; hide(); } },
    dispose() {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
      overlay.remove();
    },
  };
}
