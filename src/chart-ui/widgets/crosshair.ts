// src/chart-ui/widgets/crosshair.ts — the TradingView-style crosshair (Tier 2 Phase 1b): a dashed cross
// following the cursor + a DATE pill in the bottom gutter + a PRICE pill on the (right)
// axis. Generalization of the editor's crosshair (editor.js updateCrosshair/onMouseMoveCoords
// — the P7c migration source; the editor variant is date-pill-only by user requirement, so
// the price pill here is an OPT-IN flag the editor will keep off).
//
// Lives in its OWN svg layer (pointer-events:none, NO viewBox → 1 svg unit = 1 client px),
// never wiped by chart renders, updated by direct setAttribute. Per-event pixel↔bar/price
// mapping reads the chart svg's stamped §5A geometry via the pure chart-render cores (call-time).
//
// DI port: { dateForBar(bar): string, formatPrice(price): string, isPanning(): boolean,
//            priceLine?: boolean, onMove?(bar, price) } — data formatting + interaction
// gates stay with the owner; sync() re-evaluates after a render so the pills never go stale
// under a wheel-zoom (the editor's syncCrosshair contract).

import { readChartGeometry, pixelToBarLegacy, legacyPixelX } from '../../chart-render/geometry.ts';
import { yToPrice } from '../../chart-render/price-scale.ts';
import { getDefaultScaleMode } from '../../chart-render/render-singletons.ts';

const XH_PILL_CH = 7.4; // px per mono char in the pills (74px static bg fit 10 chars → ~7.4/char)

const SVG_NS = 'http://www.w3.org/2000/svg';
function make(
  tag: string,                              // SVG element tag name
  cls?: string,                             // optional class attribute
  attrs: Record<string, string | number> = {}, // attribute name→value pairs (stringified)
): SVGElement {
  const n = document.createElementNS(SVG_NS, tag);
  if (cls) n.setAttribute('class', cls);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  return n;
}

/**
 * A rendered chart's resolved geometry frame the crosshair reads, plus the client size
 * fallbacks coords() stamps on. Fields come from readChartGeometry (chart-render/geometry.ts,
 * a Record<string, number>); this widget pins what it consumes.
 */
interface XhGeom {
  padX: number; padR: number; padT: number; chartH: number; slot: number;
  viewStart: number; viewEnd: number; priceMin: number; priceMax: number;
  cw: number; ch: number;
  /** The DISPLAY band when a percent+compare widen re-packs the display (render.ts's
   *  data-display-price-min/max side-channel, beside the §5A stash like paneH); NaN when
   *  absent → the stamped natural band applies (§8 pass-7). */
  dispMin: number; dispMax: number;
}

/** The viewport-coordinate bits of a pointer event localPoint reads. */
interface ClientPoint { clientX: number; clientY: number; }

/**
 * The 3D-relief seam the owner supplies per move (event-time — the widget stays camera-agnostic):
 * `pick` maps a local pointer point to the WORLD chart plane z=0 under perspective (null = the ray
 * misses the usable plane → hide); `project` maps a world plane point back to screen CSS-px (the
 * cross endpoints — a straight world line projects to a straight screen line, so two endpoints per
 * line suffice); `priceBand` is the band the TILTED scene is packed at (reveal-extended — the
 * price mapping source; null → fall back to the stamped 2D band).
 */
interface Crosshair3D {
  pick: (x: number, y: number) => ({ x: number; y: number } | null);
  project: (x: number, y: number) => { x: number; y: number };
  priceBand: { priceMin: number; priceMax: number } | null;
}

export function attachCrosshair(
  el: HTMLElement,        // pointer-event surface (the chart host)
  svg: SVGSVGElement,     // the rendered chart (stamped geometry)
  layer: SVGSVGElement,   // the dedicated crosshair svg (sibling overlay, no viewBox)
  port: {
    dateForBar: (bar: number) => string,
    suppress?: (e: any) => boolean, formatPrice: (price: number) => string,
    isPanning: () => boolean, getTotal: () => number,
    priceLine?: boolean, onMove?: (bar: number, price: number) => void,
    getScaleMode?: () => ('log' | 'linear' | 'percent'),
    onHide?: () => void,
    // §8 port SPLIT: a foreign pin (showAtBar) DISPLACED a live local cross (tap-sticky, or a
    // resting hover under multi-input) — reset the LOCAL read-out chrome (legend, tooltip) without
    // the onHide broadcast: a crosshairHide here would fan out through panel-sync and extinguish
    // the SOURCE panel's live cross (§8 pass-2).
    onDisplace?: () => void,
    // 3D relief seam: null while the chart is FLAT (the exact 2D path below runs unchanged); when the
    // relief is tilted, returns the per-move pick/project pair + the tilted price band (Crosshair3D).
    camera3D?: () => (Crosshair3D | null),
  },
): { sync: () => void, hide: () => void, showAt: (clientX: number, clientY: number) => void, showAtBar: (bar: number) => void, showEchoAt: (bar: number, y: number | null) => void, clearEcho: () => void, unpin: () => void, dismiss: () => void, unstick: () => void, dispose: () => void } {
  const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

  // scaffold (built once; geometry via setAttribute per move — never innerHTML)
  const v = make('line', 'xh-line xh-v');
  const h = make('line', 'xh-line xh-h');
  const dateG = make('g', 'xh-date', { transform: 'translate(-99,-99)' });
  const dateBg = make('rect', 'xh-pill-bg', { x: -37, y: -7.5, width: 74, height: 15, rx: 4, ry: 4 });
  const dateTx = make('text', 'xh-pill-tx', { x: 0, y: 0, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
  dateG.append(dateBg, dateTx);
  layer.append(v, h, dateG);
  let priceG = (null as SVGElement | null), priceBg = (null as SVGElement | null), priceTx = (null as SVGElement | null);
  if (port.priceLine !== false) {
    priceG = make('g', 'xh-price', { transform: 'translate(-99,-99)' });
    priceBg = make('rect', 'xh-pill-bg', { x: 0, y: -7.5, width: 54, height: 15, rx: 4, ry: 4 });
    priceTx = make('text', 'xh-pill-tx', { x: 0, y: 0, 'text-anchor': 'start', 'dominant-baseline': 'central' });
    priceG.append(priceBg, priceTx);
    layer.append(priceG);
  }

  let lastEvt = (null as PointerEvent | ClientPoint | null);       // last pointer event → sync() re-evaluates after a geometry change
  let inChart = false;
  let _lastBar = -1, _lastPrice = NaN; // last EMITTED crosshairMove payload (dedupe)

  const coords = (): XhGeom | null => {
    const g = readChartGeometry(svg);   // a Record<string, number> bag; XhGeom is the read subset
    if (!g || !Number.isFinite(g.padX)) return null;
    return {
      padX: g.padX, padR: g.padR, padT: g.padT, chartH: g.chartH, slot: g.slot,
      viewStart: g.viewStart, viewEnd: g.viewEnd, priceMin: g.priceMin, priceMax: g.priceMax,
      cw: g.cw || svg.clientWidth, ch: g.ch || svg.clientHeight,
      // the L3b widen side-channel rides the dataset (Number(undefined) = NaN — the absent sentinel)
      dispMin: Number(svg.dataset.displayPriceMin), dispMax: Number(svg.dataset.displayPriceMax),
    };
  };
  const localPoint = (e: ClientPoint): { x: number, y: number } => {
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return { x: 0, y: 0 };
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }; // layer has no viewBox → client px ARE svg units
  };
  /** A pointer point resolved onto the WORLD chart plane: identity when flat (x/y === local), the
   *  perspective plane-pick when the 3D relief is tilted (the flat pixel↔bar/price mapping is wrong
   *  there — the plane's screen image is a perspective quad). null = the tilted ray misses the usable
   *  plane → hide. `cam` rides along so update() can project the cross endpoints + read the tilted
   *  price band without re-asking the port mid-move. */
  const resolveWorld = (local: { x: number, y: number }): { x: number, y: number, cam: Crosshair3D | null } | null => {
    const cam = port.camera3D ? port.camera3D() : null;
    if (!cam) return { x: local.x, y: local.y, cam: null };
    const w = cam.pick(local.x, local.y);
    return w ? { x: w.x, y: w.y, cam } : null;
  };

  function update(c: XhGeom, local: { x: number, y: number }, wp: { x: number, y: number, cam: Crosshair3D | null }, vOnly: boolean = false): void {
    const plotR = c.cw - c.padR;
    const plotB = c.padT + c.chartH;
    if (vOnly) {   // synced-panel mode (showAtBar): the vertical line + date pill only — the
      // horizontal line + price pill name THIS panel's y, meaningless for a cross-panel time pin
      h.setAttribute('x1', '-99'); h.setAttribute('x2', '-99');
      h.setAttribute('y1', '-99'); h.setAttribute('y2', '-99');
    }
    // cross geometry: flat → screen-space 1px-crisp lines at the cursor (the original 2D path, byte-
    // identical); tilted → the two WORLD-plane lines through the picked point (the bar column + the
    // price level), projected per endpoint — a straight world line stays straight on screen, so the
    // cross visually LIES ON the tilted plane instead of floating in screen space over it.
    let dateAnchorX = local.x;          // where the date pill tracks (the v-line's bottom end)
    let priceAnchorY = (Math.round(local.y) + 0.5).toFixed(1);   // where the price pill tracks (the h-line's right end)
    if (wp.cam) {
      const vT = wp.cam.project(wp.x, c.padT), vB = wp.cam.project(wp.x, plotB);
      v.setAttribute('x1', vT.x.toFixed(1)); v.setAttribute('y1', vT.y.toFixed(1));
      v.setAttribute('x2', vB.x.toFixed(1)); v.setAttribute('y2', vB.y.toFixed(1));
      if (!vOnly) {
        const hL = wp.cam.project(c.padX, wp.y), hR = wp.cam.project(plotR, wp.y);
        h.setAttribute('x1', hL.x.toFixed(1)); h.setAttribute('y1', hL.y.toFixed(1));
        h.setAttribute('x2', hR.x.toFixed(1)); h.setAttribute('y2', hR.y.toFixed(1));
        priceAnchorY = hR.y.toFixed(1);
      }
      dateAnchorX = vB.x;
    } else {
      const vx = (Math.round(local.x) + 0.5).toFixed(1);         // +0.5 → crisp 1px lines
      v.setAttribute('x1', vx); v.setAttribute('x2', vx);
      v.setAttribute('y1', c.padT.toFixed(1)); v.setAttribute('y2', plotB.toFixed(1));
      if (!vOnly) {
        const hy = (Math.round(local.y) + 0.5).toFixed(1);
        h.setAttribute('x1', c.padX.toFixed(1)); h.setAttribute('x2', plotR.toFixed(1));
        h.setAttribute('y1', hy); h.setAttribute('y2', hy);
      }
    }
    // date pill (bottom gutter, clamped inside the plot) — the bar under the WORLD point
    const bar = clamp(Math.round(pixelToBarLegacy(wp.x, c.viewStart, c.padX, c.slot)), 0, Math.max(0, port.getTotal() - 1));
    const lbl = port.dateForBar(bar);
    dateTx.textContent = lbl;
    const pillW = Math.max(74, Math.round(lbl.length * XH_PILL_CH));
    dateBg.setAttribute('width', String(pillW)); dateBg.setAttribute('x', (-pillW / 2).toFixed(1));
    const half = pillW / 2;
    const cx = (plotR - c.padX >= pillW) ? clamp(dateAnchorX, c.padX + half, plotR - half) : (c.padX + plotR) / 2;
    // centered in the time-axis strip BELOW any lower indicator panes (the producer
    // stamps the pane-stack total on the svg; 0/absent on pane-less surfaces)
    const stripTop = plotB + (Number(svg.dataset.paneH) || 0);
    const cy = (stripTop + c.ch) / 2 - 1.5;
    dateG.setAttribute('transform', `translate(${cx.toFixed(1)},${cy.toFixed(1)})`);
    // price pill (right axis gutter, tracking the horizontal line)
    let price = NaN;
    if (vOnly && priceG) priceG.setAttribute('transform', 'translate(-99,-99)');
    if (!vOnly && priceG && priceBg && priceTx) {   // the three pill nodes are set together (priceLine on) → narrow all from the one guard
      // tilted: the scene packs at the REVEAL-extended band — map the world y through THAT band, else
      // the read-out disagrees with the candles it hovers. FLAT twin (§8 pass-7): a percent+compare
      // widen packs the DISPLAY at the union band while the stamped band stays natural (mode3d's L3a
      // contract) — invert through the display pair when present, or the pill speaks natural-band %
      // over widened pixels (measured: 99.8 points off at the axis's +100% gridline). No pair → the
      // stamped natural band, as ever.
      const band = (wp.cam && wp.cam.priceBand)
        || (Number.isFinite(c.dispMin) && Number.isFinite(c.dispMax) ? { priceMin: c.dispMin, priceMax: c.dispMax } : null)
        || { priceMin: c.priceMin, priceMax: c.priceMax };
      price = yToPrice(wp.y, band.priceMin, band.priceMax, c.padT, c.chartH, port.getScaleMode ? port.getScaleMode() : getDefaultScaleMode());   // #3: this chart's mode (omitted → global)
      const ptxt = port.formatPrice(price);
      priceTx.textContent = ptxt;
      const pw = Math.max(40, Math.round(ptxt.length * XH_PILL_CH) + 10);
      priceBg.setAttribute('width', String(pw));
      priceTx.setAttribute('x', '5');
      // clamp the pill's right edge to the surface: a sub-$1/forex price string is wider
      // than the 56px axis gutter and would otherwise clip under overflow:hidden
      const px = Math.min(plotR + 2, c.cw - pw);
      priceG.setAttribute('transform', `translate(${px.toFixed(1)},${priceAnchorY})`);
    }
    layer.classList.add('on');
    // dedupe: sync() re-evaluates after every render (geometry moved, cursor didn't) — only
    // a real (bar, price) change reaches subscribers
    if (port.onMove && !vOnly && !echoOn && (bar !== _lastBar || !Object.is(price, _lastPrice))) {   // !echoOn (P6 S7 U2): the PRICE-echo pin draws full (vOnly=false) but must NEVER re-broadcast — the §8 pass-1 re-pin loop, price flavour // Object.is: NaN-stable for the price-pill-off variant. !vOnly: a foreign PIN never re-broadcasts (§8 pass-1 MED — the quantized echo re-pinned the other panels)
      _lastBar = bar; _lastPrice = price;
      port.onMove(bar, price);
    }
  }

  function hideQuiet() {
    layer.classList.remove('on');
    _lastBar = -1; _lastPrice = NaN;             // a re-entry on the same bar is a fresh move to subscribers
  }
  function hideVisual() {
    const wasOn = layer.classList.contains('on');
    setEcho(false);
    hideQuiet();
    if (wasOn && port.onHide) port.onHide();     // shown→hidden transition only (hide() fires per out-of-plot move)
  }
  function hide() {
    pinnedBar = -1;                              // a public/pointer hide always unpins a synced bar
    hideVisual();
  }
  function showAtBarImpl(bar: number): void {
    // the PIN is a foreign echo, not a local interaction — its hide paths stay QUIET (no
    // onHide → no crosshairHide fan-out that would extinguish the SOURCE panel's live cross)
    const c = coords(); if (!c) { hideQuiet(); return; }
    const b = clamp(Math.round(bar), 0, Math.max(0, port.getTotal() - 1));
    // a LIVE local cross is being displaced by the pin: complete ITS lifecycle — read-outs go idle
    // via the port split (never onHide — see the port doc), and the move dedupe resets so the next
    // local interaction on the same bar re-emits fresh (the hideQuiet contract). Pin re-derives
    // (sync()) arrive with lastEvt already null, so this fires once per real displacement.
    if (lastEvt !== null) { _lastBar = -1; _lastPrice = NaN; if (port.onDisplace) port.onDisplace(); }
    pinnedBar = b;
    sticky = true;
    lastEvt = null;                              // the pin re-derives from the bar, never a stale pointer
    const px = legacyPixelX(b, c.viewStart, c.padX, c.slot);
    if (px < c.padX || px > c.cw - c.padR) { hideQuiet(); return; }   // off-view: stay pinned, draw nothing (a pan-back re-shows via sync)
    const cam = port.camera3D ? port.camera3D() : null;
    const local = { x: px, y: c.padT + c.chartH / 2 };
    update(c, local, { x: px, y: local.y, cam }, true);
  }

  // P6 S7 U2 (S7-R2) — the GROUP-SYNC echo: showAtBar's sibling with an optional PRICE line.
  // y is PRECOMPUTED by the caller (the api layer projects through adapter.main.priceToY —
  // the axis's own mapping, every scale mode correct by construction; null = time-only).
  // The `xh-echo` class attenuates the WHOLE pin (echo voice) and is scoped to THIS path —
  // showAtBar stays byte-untouched (the learning pages' panel-sync look is sealed).
  let echoOn = false;
  function setEcho(on: boolean): void {
    if (on === echoOn) return;
    echoOn = on;
    if (on) layer.classList.add('xh-echo'); else layer.classList.remove('xh-echo');
  }
  function clearEchoImpl(): void {
    // echo-scoped clear: a pane whose cross is LOCAL again (onMove dropped the echo class)
    // must NOT lose its live cross when the source's hide fans out — noop unless echoing.
    if (!echoOn) return;
    setEcho(false);
    hide();
  }
  function showEchoAtImpl(bar: number, y: number | null): void {
    const c = coords(); if (!c) { hideQuiet(); return; }
    setEcho(true);
    if (y === null || !Number.isFinite(y) || y < c.padT || y > c.padT + c.chartH) { showAtBarImpl(bar); return; }
    const b = clamp(Math.round(bar), 0, Math.max(0, port.getTotal() - 1));
    if (lastEvt !== null) { _lastBar = -1; _lastPrice = NaN; if (port.onDisplace) port.onDisplace(); }
    pinnedBar = b;
    sticky = true;
    lastEvt = null;
    const px = legacyPixelX(b, c.viewStart, c.padX, c.slot);
    if (px < c.padX || px > c.cw - c.padR) { hideQuiet(); return; }
    const cam = port.camera3D ? port.camera3D() : null;
    update(c, { x: px, y }, { x: px, y, cam }, false);   // full cross AT the echo price — H line + price pill in THIS chart's voice
  }

  let sticky = false;                          // a tap placed the cross — survives the touch pointerleave
  let pinnedBar = -1;                          // showAtBar's synced-panel pin (−1 = none); re-derived per sync()

  function onMove(e: PointerEvent): void {
    if (e.pointerType === 'touch') return;       // touch is tap-driven (showAt); moves are gestures
    setEcho(false);                              // a local interaction takes the cross back — full voice
    sticky = false;                              // the mouse takes the cross back to hover mode
    pinnedBar = -1;                              // …and unpins a synced-panel bar
    if (port.suppress && port.suppress(e)) { hide(); return; }  // owner chrome under the cursor (editor zoom buttons)
    lastEvt = e;
    const c = coords(); if (!c) { hide(); return; }
    const local = localPoint(e);
    const wp = resolveWorld(local);              // identity when flat; the plane pick when tilted (null = ray miss)
    if (!wp) { hide(); return; }
    // in-plot on the WORLD point: the same rect test as ever, exact under tilt too (the pick already
    // inverted the projection — a screen-rect test against the perspective quad would be wrong)
    const inPlot = wp.x >= c.padX && wp.x <= c.cw - c.padR
                && wp.y >= c.padT && wp.y <= c.padT + c.chartH;
    // free hover only: hidden during a pan so it doesn't clutter the grab (it reappears on
    // the next move / on sync() at release)
    if (inPlot && !port.isPanning()) update(c, local, wp);
    else hide();
  }
  function onLeave(e: PointerEvent): void {
    if (sticky && (!e || e.pointerType !== 'mouse')) return; // a tap-placed cross outlives the lift (some engines leave pointerType empty on touch leaves)
    inChart = false; lastEvt = null; hide();
  }
  function onEnter() { inChart = true; }

  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerenter', onEnter);
  el.addEventListener('pointerleave', onLeave);

  return {
    /** Re-place from the last pointer position after a render (zoom under a stationary
     * cursor moves the geometry, not the mouse) — the editor's syncCrosshair contract. */
    sync() {
      if (pinnedBar >= 0) { showAtBarImpl(pinnedBar); return; }   // synced pin: re-derive from the bar (geometry moved)
      if (sticky && lastEvt) {
        const cc = coords(); if (!cc) return;
        const local = localPoint(lastEvt);
        const wp = resolveWorld(local);          // a tilt under a sticky cross re-picks (or hides on a miss)
        if (wp) update(cc, local, wp); else hide();
        return;
      }
      if (inChart && lastEvt) onMove((lastEvt as PointerEvent)); // hover path: lastEvt is a real PointerEvent here (the ClientPoint showAt-variant is sticky → handled above)
      else hide();
    },
    /** Tap-place the cross (touch has no hover): show at the given client point and keep
     * it until a pan/zoom gesture or a mouse hover takes over. */
    showAt(clientX, clientY) {
      // §8 pass-4 F1: a tap while a gesture/preview owns the surface would place a MIXED-geometry
      // cross (preview-stamped pixels, committed date map) and broadcast a wrong-time move to
      // linked panels — the tooltip's solve() already refuses busy surfaces; this door must too.
      if (port.isPanning()) return;
      const c = coords(); if (!c) return;
      const e = { clientX, clientY };
      const local = localPoint(e);
      const wp = resolveWorld(local);
      if (!wp) { sticky = false; hide(); return; }   // tilted ray miss = no place to pin the cross
      const inPlot = wp.x >= c.padX && wp.x <= c.cw - c.padR
                  && wp.y >= c.padT && wp.y <= c.padT + c.chartH;
      if (!inPlot) { sticky = false; hide(); return; }
      pinnedBar = -1;                            // a tap is a LOCAL interaction — it reclaims the surface from a foreign pin
      sticky = true;
      lastEvt = e;
      update(c, local, wp);
    },
    /** Pin the cross at a BAR (cross-panel time sync): vertical line + date pill only —
     * this panel's horizontal/price voice is meaningless for a foreign time pin. Sticky
     * until a local hover/gesture reclaims the surface; a bar outside the view stays
     * pinned but draws nothing (a pan-back re-shows via sync()). */
    showAtBar: showAtBarImpl,
    showEchoAt: showEchoAtImpl,
    clearEcho: clearEchoImpl,
    /** Drop a foreign pin QUIETLY (no onHide fan-out) — the facade calls it when the series
     *  identity changes (asset/tf commit): a pin stored as a BAR would re-derive at the same
     *  INDEX of the new series, i.e. the wrong time (§8 pass-1). Local hover state survives
     *  (sync() re-places from lastEvt on the next render). */
    unpin() { if (pinnedBar >= 0) { pinnedBar = -1; hideQuiet(); } },
    /** Drop ALL local cross state — the pin AND the sticky/hover anchor — completing the visible
     *  lifecycle (loud when shown: read-outs go idle and the crosshairHide broadcast lets linked
     *  panels unpin). The facade calls it when a LOCAL re-grid gesture takes the surface (a
     *  tf-preview establish): a surviving sticky cross would re-solve through PREVIEW geometry
     *  each frame and re-broadcast committed-map times off preview pixels (§8 pass-3 F2). */
    dismiss() { sticky = false; lastEvt = null; hide(); },
    /** Drop a TOUCH-sticky anchor only (§8 pass-4 F2): tap anchors are PIXEL-anchored with no
     *  finger present — after a series IDENTITY change they re-solve to a bar the user never
     *  tapped and re-broadcast a phantom move. Mouse hover state is untouched (the cursor is
     *  physically present; its re-solve on the new series is the pass-1 blessed behavior). */
    unstick() { if (sticky) { sticky = false; lastEvt = null; hide(); } },
    hide,
    dispose() {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerenter', onEnter);
      el.removeEventListener('pointerleave', onLeave);
      layer.replaceChildren();
      hide();
    },
  };
}
