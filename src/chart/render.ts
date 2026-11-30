// src/chart/render.ts — the ONE SHARED render pass (B2, docs/B2-DESIGN.md): size preamble +
// bail policy around the PURE shared skeleton (chart-frame's buildChartFrame, imported directly), the
// candle content via the owned opts.engine.renderCandles (required since P6 S2), and the atomic viewBox + dataset +
// writeChartGeometry stamp. TWO production surfaces consume it:
//  · the CHART page (axis-RIGHT, bottom time axis, indicators hosts, right price badge) —
//    every surface-config default below is its literal;
//  · the EDITOR (axis-LEFT, no time axis, bare priceTicks, markers host, left badge) via the
//    createChart instance — its MAIN chart + the MINI both reach renderInto through chart/index.js
//    (renderNow; the editor MINI renders via its own engine since P6 S2). Its renderChart died in B2.c; the ChartRenderPass bridge in Phase C.
//
// Invariants (docs/HANDOFF-chart-v1.md §4):
//  · the early bail reads AXIS_PADS[axisSide], the SAME constants the core renders with.
//  · viewBox and writeChartGeometry are written TOGETHER from frame.geom ∩ frame.stampFields
//    (RIGHT_FIELDS or LEFT_FIELDS per surface) — readChartGeometry is all-or-nothing.
//  · frame.lodBuckets ALIASES the process-wide LOD cache → read-only.
//  · `bars` is the cols-only BarStore — never indexed bars[i] anywhere on this path.
//
// No rAF retry loop here (the editor's hardened retry guards its drag-frozen panes and
// stays in ITS preamble, feeding opts.size): the chart's first render is data-driven
// (post-fetch, layout settled) and its ResizeObserver re-enters; a 0×0 pass just bails.

import { timeTicks } from '../chart-render/time-axis.ts';
import { pickRepresentation } from '../chart-render/representations.ts';   // D16 p2 MED-1: the zeroBaseline semantic gate
import { ordinalTicks } from '../chart-render/ordinal-axis.ts';
// P4 — render deps imported DIRECTLY (no window.* bridge).
import * as Geometry from '../chart-render/geometry.ts';
import * as PriceScale from '../chart-render/price-scale.ts';
import { priceToPercent, formatPercent } from '../chart-render/percent-scale.ts';   // L4-2: the price PILL reads % (vs the shared anchor) in percent mode — matching the axis labels (was: always $)
import * as YTransform from '../chart-render/y-transform.ts';
import * as BarStore from '../chart-render/bar-store.ts';
import * as ChartFrame from '../chart-render/chart-frame.ts';
import { SITE_TOKENS, hexToU32, parseCssColorU32 } from '../chart-render/chart-theme.ts';
import type { PriceTicksModel } from '../chart-render/chart-frame.ts';
import type { ResolvedDataLabel } from '../chart-render/overlay-markers.ts';
import { stackWithinBudget } from '../core/stack-labels.ts';
import type { TableSeriesError } from '../chart-render/table-series.ts';   // ③ the door's uniform error shape
import type { TextLabel } from '../chart-3d/webgpu/text/text-emitter.ts';
import { pickSeriesRenderer } from '../chart-render/representation.ts';   // F5: the renderSeries dispatch resolver (candle default + verbatim fallback)
import { lodVisibleBand } from '../chart-render/render-singletons.ts';   // scale-optim S1: the K>1 gesture band from the cached level (vol=null — the SAME key the full render's frame uses)
// P6 S2 (the deferred « Slice C ») : the singleton fallback is DEAD — every render carries its
// OWNED engine in opts.engine (chart/index threads it through surfaceCfg; the editor mini owns
// its own). A missing engine is a caller bug and throws loudly below.

// Last-price line colours (the editor's UP_COL/DN_COL): teal when the close ≥ open.
const UP_COL = '#26a69a', DN_COL = '#ef5350';
// ONE reused [o,h,l,c] tuple view of the last bar for the price-line/fast-path sites —
// every consumer reads it synchronously before the next fill (§10 editor _lastBarScratch).
const _lastBarScratch = [0, 0, 0, 0];

// Last-price geometry (y clamped to the visible band) — single source for the full draw
// and the live mutation so the two can't drift (the editor's livePriceGeom, right-axis).
function livePriceGeom(bar: number[], py: (p: number) => number, padT: number, chartH: number, dirRef?: number) {
  const lp = bar[3];
  // dirRef (pass-J minor): the direction REFERENCE — bar[0] (open) for candles, the PREVIOUS close
  // under non-candle types (the derived store has o≡c, so lp >= open would be constant-up teal).
  const ref = dirRef != null ? dirRef : bar[0];
  return { lp, yL: Math.max(padT, Math.min(padT + chartH, py(lp))), col: lp >= ref ? UP_COL : DN_COL };
}

// TradingView-style last-price line: a dashed horizontal at the most recent bar's CLOSE
// (the live forming close when the feed is on) + a coloured badge on the price axis —
// RIGHT (the chart page) or LEFT (the editor surface, ported byte-exact from its
// renderChart). Gate unified on all-four-OHLC>0 (B2 design prereq 5: NaN-safe for the
// log scale; the editor's fast paths already required it, its full draw only close>0 —
// divergent only on impossible semi-zero data).
// The price-pill label: in percent mode (with a positive anchor) the % vs that anchor — matching the axis's
// % tick labels — else the plain price. `scaleMode`/`anchor` default to the price path so a caller that omits
// them (or is in log/linear) is byte-identical to the old formatPrice(lp) call.
export function pillPriceText(lp: number, priceCtx: any, scaleMode?: string, anchor?: number | null): string {
  return (scaleMode === 'percent' && anchor != null && anchor > 0) ? formatPercent(priceToPercent(lp, anchor)) : PriceScale.formatPrice(lp, priceCtx);
}
function buildPriceLineEls(series: any, py: (p: number) => number, padX: number, padT: number, chartH: number, W: number, padR: number, priceCtx: any, side: string, snapLine: any, dirRef?: number, scaleMode?: string, percentAnchor?: number | null, emitText = true) {
  const N = series.length;
  if (!N) return '';
  const bar = BarStore.barInto(series.bars, N - 1, _lastBarScratch);
  if (!(bar[0] > 0 && bar[1] > 0 && bar[2] > 0 && bar[3] > 0)) return '';
  const { lp, yL: yLRaw, col } = livePriceGeom(bar, py, padT, chartH, dirRef);
  // vague 3 : centre snappé parité (stroke 1 css — pair à dsf2, impair à dsf1) sinon la
  // ligne la plus saillante de la page peint 3 rangées 50/100/50 (mesuré). Le badge et le
  // texte SUIVENT le y snappé (phase conservée). PARITÉ updateLivePriceLine obligatoire.
  const yL = snapLine ? snapLine(yLRaw, 1) : yLRaw;
  const f = snapLine ? 2 : 1;
  const price = pillPriceText(lp, priceCtx, scaleMode, percentAnchor);
  // S-D.2 — the gpu voice keeps the PILL + LINE (SVG chrome, the gridline stance) and moves
  // only the price TEXT to the GPU lane (badgeTextLabel below — the same geometry source).
  // S-D p2 MED — the badge text is a NUMERIC readout: FONT_NUM (JetBrains Mono) is its voice
  // in BOTH backends. The classless <text> historically inherited the body's Inter — the one
  // non-mono numeral in the chrome (every axis/pane label is mono-classed) and a visible
  // svg-vs-gpu divergence once the gpu lane (mono atlas) took the badge. Inline family, no
  // class: the badge styles were always inline-only.
  const badge = side === 'left'
    ? `<rect x="0" y="${(yL - 8).toFixed(f)}" width="${Math.max(0, padX - 2).toFixed(1)}" height="16" rx="2" fill="${col}"/>`
      + (emitText ? `<text x="${(padX - 5).toFixed(1)}" y="${(yL + 3.5).toFixed(f)}" text-anchor="end" fill="#fff" style="font-family:'JetBrains Mono',monospace;font-size:10px;font-weight:600">${price}</text>` : '')
    : `<rect x="${(W - padR + 2).toFixed(1)}" y="${(yL - 8).toFixed(f)}" width="${(padR - 4).toFixed(1)}" height="16" rx="2" fill="${col}"/>`
      + (emitText ? `<text x="${(W - padR + 6).toFixed(1)}" y="${(yL + 3.5).toFixed(f)}" text-anchor="start" fill="#fff" style="font-family:'JetBrains Mono',monospace;font-size:10px;font-weight:600">${price}</text>` : '');
  return `<g class="live-price" pointer-events="none">`
    + `<line x1="${padX.toFixed(1)}" y1="${yL.toFixed(f)}" x2="${(W - padR).toFixed(1)}" y2="${yL.toFixed(f)}" stroke="${col}" stroke-width="1" stroke-dasharray="4 3" opacity="0.85"/>`
    + badge + `</g>`;
}

/** S-D.2 — the badge's GPU voice: the SAME geometry/format source as buildPriceLineEls
 * (livePriceGeom + parity snap + pillPriceText), as ONE white 10px/600 RUN label. Null when
 * the badge would not render (no series / poisoned last bar). x/anchor are price-invariant
 * (the legacy mutation contract) — live ticks mutate ONLY text/y in place. */
export function badgeTextLabel(series: any, py: (p: number) => number, padX: number, padT: number, chartH: number, W: number, padR: number, priceCtx: any, side: string, snapLine: any, dirRef?: number, scaleMode?: string, percentAnchor?: number | null): TextLabel | null {
  const N = series.length;
  if (!N) return null;
  const bar = BarStore.barInto(series.bars, N - 1, _lastBarScratch);
  if (!(bar[0] > 0 && bar[1] > 0 && bar[2] > 0 && bar[3] > 0)) return null;
  const { lp, yL: yLRaw } = livePriceGeom(bar, py, padT, chartH, dirRef);
  const yL = snapLine ? snapLine(yLRaw, 1) : yLRaw;
  const text = pillPriceText(lp, priceCtx, scaleMode, percentAnchor);
  return side === 'left'
    ? { text, kind: 'badge', x: padX - 5, y: yL + 3.5, anchor: 'end', sizePx: 10, weight: 600, color: 0xffffffff }
    : { text, kind: 'badge', x: W - padR + 6, y: yL + 3.5, anchor: 'start', sizePx: 10, weight: 600, color: 0xffffffff };
}

// Mutate the <g class="live-price"> to the latest close — same geometry source as the full
// draw via livePriceGeom; x/font are price-invariant so they're left untouched.
// vague 3 : MÊME snap parité que buildPriceLineEls (lg.snapLine) — sans lui la mutation live
// ressortirait la ligne de la grille que le full render vient de poser.
export function updateLivePriceLine(live: Element, bar: number[], lg: any, py: (p: number) => number, priceCtx: any) {   // exported for the S-D.2 witness (the S-B serializePriceTicks precedent)
  const line = live.querySelector('line'), rect = live.querySelector('rect'), text = live.querySelector('text');
  if (!line || !rect) return;
  const { lp, yL: yLRaw, col } = livePriceGeom(bar, py, lg.padT, lg.chartH, lg.dirRef);
  const yL = lg.snapLine ? lg.snapLine(yLRaw, 1) : yLRaw;
  const f = lg.snapLine ? 2 : 1;
  line.setAttribute('y1', yL.toFixed(f)); line.setAttribute('y2', yL.toFixed(f)); line.setAttribute('stroke', col);
  rect.setAttribute('y', (yL - 8).toFixed(f)); rect.setAttribute('fill', col);
  if (text) { text.setAttribute('y', (yL + 3.5).toFixed(f)); text.textContent = pillPriceText(lp, priceCtx, lg.scaleMode, lg.percentAnchor); return; }
  // S-D.2 — the GPU badge voice: no <text> node (buildPriceLineEls muted it). Mutate the
  // stashed badge label IN PLACE (text/y only — x/anchor are price-invariant, the legacy
  // contract) and re-hand the SAME adopted array: the next frame/redraw posts it whole (the
  // worker clones at post time, so the in-place write is race-free on the main thread).
  if (lg._badgeGpu) {
    lg._badgeGpu.y = yL + 3.5;
    lg._badgeGpu.text = pillPriceText(lp, priceCtx, lg.scaleMode, lg.percentAnchor);
    if (typeof lg._onAxisLabels === 'function' && lg._axisLabels) lg._onAxisLabels(lg._axisLabels);
  }
}

// Gutters: padT leaves headroom above the highest candle (training uses 40); padB hosts
// the bottom time axis (labels sit centered in this strip).
const PAD_T = 40;
const PAD_B = 24;

// The bottom time axis: vertical grid lines at the calendar ticks + their labels in the
// padB gutter. PIXEL-space (outside .chart-pan) → the pan fast path re-emits this layer
// every applied frame (cheap: O(labels)), the way the editor re-emits its view-markers.
//
// TEXT-UNIFY S-B.1 — split into MODEL + serializer (one source, two backends): the
// model computes every position/kind ONCE (the loop below, string-free); the SVG
// serializer derives its string FROM the model (byte-identical by construction — the
// same numbers through the same toFixed); the S-B.2 GPU text backend maps the same
// entries to TextLabel[] (labels only — grid LINES stay SVG chrome at every backend).
export interface TimeAxisModel {
  /** grid-line vertical extent + the label baseline, PRE-formatted at the emitter's
   * historical precision (y1/y2/ly are shared per frame — format once). */
  y1: string; y2: string; ly: string;
  /** the label-baseline Y as a NUMBER (the GPU backend's baseline; ly = its toFixed(1)). */
  lyNum: number;
  entries: Array<{
    /** snapped tick center X (number; xStr = its serialized form). */
    x: number;
    /** the serialized X — snapLine ? toFixed(2) : toFixed(1) (the golden precision). */
    xStr: string;
    /** boundary kind: 'year' | 'month' | 'day' | 'time' (period-separator strength +
     * the 600-weight label voice for year/month via CSS .time-year/.time-month). */
    kind: string;
    label: string;
  }>;
}

export function timeAxisModel(series: any, viewStart: number, viewEnd: number, slot: number, padX: number, padT: number, chartH: number, H: number, paneH: number, snapLine: any): TimeAxisModel {
  // the ORDINAL voice (categorical bar): the series carrying `categories` FLIPS the axis —
  // one label per category, no calendar semantics ever (ordinal-axis.ts; ticks are shaped
  // like the intraday rung so this loop consumes them unchanged)
  const ticks = series.categories
    ? ordinalTicks({ viewStart, viewEnd, slot, categories: series.categories })
    : timeTicks({ viewStart, viewEnd, slot, timeAt: series.timeAt, idxAt: series.idxAt });
  const y1 = padT.toFixed(1), y2 = (padT + chartH).toFixed(1);
  // optically centered in the time-axis strip BELOW the lower panes (paneH = the pane
  // stack's total height; without it the labels would overprint a MACD pane — chartH
  // shrinks for panes but the gutter math must skip them too)
  const stripTop = padT + chartH + (paneH || 0);
  const lyNum = stripTop + (H - stripTop) / 2 + 3.5;
  const entries: TimeAxisModel['entries'] = [];
  for (const t of ticks) {
    // vague 3 : centre X snappé parité (stroke 0.5 css = contrat .grid-line) — même loterie
    // tick-net/tick-lavé mesurée que les grid-lines prix ; le label suit le tick snappé.
    const xRaw = padX + (t.bar - viewStart + 0.5) * slot;
    // parité device par largeur de trait : un séparateur de période est rendu en 1px CSS
    // (time-sep--day/month/year), le grid intraday en 0.5px → snapper avec LA largeur du trait
    // sinon un 1px centré sur la parité 0.5 floute sur retina (3 rangées device 50/100/50, la
    // cible de la campagne netteté). Byte-identique au dpr=1 des goldens (0.5 et 1 coïncident).
    const x = snapLine ? snapLine(xRaw, t.kind === 'time' ? 0.5 : 1) : xRaw;
    const xStr = snapLine ? x.toFixed(2) : x.toFixed(1);
    entries.push({ x, xStr, kind: t.kind, label: t.label });
  }
  return { y1, y2, ly: lyNum.toFixed(1), lyNum, entries };
}

/** the model's SVG serializer (S-B.3b: split out so the full render computes the model
 * ONCE for both backends — the string here, the TextLabel[] via axisTextLabels). */
export function serializeTimeAxis(m: TimeAxisModel, emitText = true): string {
  let els = '';
  for (const e of m.entries) {
    // #7b period separators: the boundary KIND (crossKind: year>month>day) classes the grid
    // line so a calendar boundary renders as a solid SEPARATOR (year strongest), while intraday
    // ('time') stays the faint dashed minor grid. Zero extra ticks — strictly the bucket math
    // already computed for the labels, so the separator granularity follows the zoom for free.
    // S-B.3a: emitText:false = the textBackend:'gpu' voice (separators stay SVG, the
    // label <text> nodes are the GPU lane's — frame.text derives from the same model).
    els += `<line class="grid-line time-grid time-sep--${e.kind}" x1="${e.xStr}" y1="${m.y1}" x2="${e.xStr}" y2="${m.y2}"/>`
      + (emitText ? `<text class="time-label time-${e.kind}" x="${e.xStr}" y="${m.ly}" text-anchor="middle">${e.label}</text>` : '');
  }
  return els;
}

export function buildTimeAxisEls(series: any, viewStart: number, viewEnd: number, slot: number, padX: number, padT: number, chartH: number, H: number, paneH: number, snapLine: any, emitText = true) {
  return serializeTimeAxis(timeAxisModel(series, viewStart, viewEnd, slot, padX, padT, chartH, H, paneH, snapLine), emitText);
}

// ── TEXT-UNIFY S-B.3b — the GPU text lane producers ─────────────────────────

/** ③-D2: the CSS-colour parser moved to chart-theme beside hexToU32 — the indicators host needs
 * it too and cannot import this file. Re-exported so every existing caller still resolves here. */
export { parseCssColorU32 };
const hexTokenU32 = hexToU32;   // ③: ONE token→u32 conversion, in chart-theme beside the tokens

/** resolve the axis-label colors the GPU lane paints with — the resolveOverlayColor
 * probe pattern (mode3d.ts): computed style off in-tree probe elements carrying the
 * REAL label classes, so the theme (CSS vars, alternate palettes) wins; headless/jsdom
 * falls back to the SITE_TOKENS mirror (parity-tested against tokens.css). Resolved at
 * FULL renders only — the gesture fast path reuses the stash (zero per-frame probes). */
export function resolveAxisTextColors(svg: SVGSVGElement): { muted: number; strong: number } {
  const fb = { muted: hexTokenU32(SITE_TOKENS.muted), strong: hexTokenU32(SITE_TOKENS.text) };
  if (typeof getComputedStyle !== 'function' || !svg.ownerDocument) return fb;
  const mk = (cls: string) => {
    const t = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'text');
    t.setAttribute('class', cls);
    t.setAttribute('aria-hidden', 'true');
    (t as unknown as { style: CSSStyleDeclaration }).style.visibility = 'hidden';
    svg.appendChild(t);
    return t;
  };
  const pp = mk('price-label');
  const pt = mk('time-label time-year');
  let out = fb;
  try {
    out = { muted: parseCssColorU32(getComputedStyle(pp).fill, fb.muted), strong: parseCssColorU32(getComputedStyle(pt).fill, fb.strong) };
  } catch (_e) { /* headless: keep the token mirror */ }
  pp.remove(); pt.remove();
  return out;
}

/** ③-D2 — everything the stylesheet says about how ONE on-chart label class is painted. Both
 *  members are PAINT, never metrics: see resolveOnChartPalette for why that line matters. */
export interface OnChartPaint { readonly fill: number; readonly halo: { color: number; widthPx: number } | null }
/** class → paint. Resolved ONCE per full render and stashed — the gesture path re-applies it
 *  without touching the DOM. */
export type OnChartPalette = ReadonlyMap<string, OnChartPaint>;

/** ③-D2 — the on-chart CONTENT palette, read off the LIVE stylesheet rather than mirrored in
 * TS: `.ema-label.ema20` and its siblings are literal rgb() in chart.css, and a TS mirror would
 * drift silently the first time one is tuned. ONE probe group carrying every class this frame
 * needs, ONE append, then read — the resolveAxisTextColors pattern, batched because the class
 * set is data-dependent.
 *
 * PAINT vs METRICS — the line this draws, deliberately. `fill`, `stroke` and `stroke-width` are
 * pure paint: nothing downstream of them has already run, so they come from the stylesheet and
 * only from it. `font-size`, `font-weight` and `letter-spacing` stay TS mirrors in the producers
 * because the LAYOUT consumed them before this probe could exist — maLabelRows/vpTagRows already
 * de-overlapped the rows at those sizes, so probing them here would leave the geometry speaking
 * one size and the paint another. They belong to the layout, and they move with it.
 *
 * A class with no stroke (`.vp-tag`) resolves to `halo: null` — the stylesheet decides which
 * labels are haloed, not a `kind` test in TS. Headless (no getComputedStyle, jsdom, node) ⇒ an
 * EMPTY palette: there is no stylesheet to mirror, so applyOnChartPaint paints the caller's
 * fallback and no halo, rather than inventing one. */
export function resolveOnChartPalette(svg: SVGSVGElement, labels: readonly { cls?: string }[]): OnChartPalette {
  const out = new Map<string, OnChartPaint>();
  if (!labels.length || typeof getComputedStyle !== 'function' || !svg.ownerDocument) return out;
  const probes = new Map<string, SVGElement>();
  for (const l of labels) {
    if (l.cls === undefined || probes.has(l.cls)) continue;
    const t = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'text') as SVGElement;
    t.setAttribute('class', l.cls);
    t.setAttribute('aria-hidden', 'true');
    (t as unknown as { style: CSSStyleDeclaration }).style.visibility = 'hidden';
    probes.set(l.cls, t);
    svg.appendChild(t);
  }
  const fbFill = hexTokenU32(SITE_TOKENS.text), fbHalo = hexTokenU32(SITE_TOKENS.bg);
  try {
    for (const [cls, node] of probes) {
      const cs = getComputedStyle(node);
      const sw = parseFloat(cs.strokeWidth);
      const stroked = !!cs.stroke && cs.stroke !== 'none' && Number.isFinite(sw) && sw > 0;
      out.set(cls, {
        fill: parseCssColorU32(cs.fill, fbFill),
        halo: stroked ? { color: parseCssColorU32(cs.stroke, fbHalo), widthPx: sw } : null,
      });
    }
  } catch (_e) { out.clear(); }   // no readable stylesheet ⇒ no palette (the fallback paints)
  for (const t of probes.values()) t.remove();
  return out;
}

/** the CLASSED labels pushed since `from` — the data labels that named a CSS class and therefore
 *  want the stylesheet's paint rather than the chrome colour. Walks the TAIL only: the point of
 *  taking an index is not to re-scan a whole frame's label set on the gesture path. */
function classedFrom(labels: readonly TextLabel[], from: number): (TextLabel & { cls?: string })[] {
  const out: (TextLabel & { cls?: string })[] = [];
  for (let i = from; i < labels.length; i++) {
    const l = labels[i] as TextLabel & { cls?: string };
    if (l.cls !== undefined) out.push(l);
  }
  return out;
}

/** ③-D2 — stamp a resolved palette onto labels. The ONE application path: the full render and
 *  the gesture fast path both go through it, so a panned label cannot change colour (before this
 *  existed the fast path stamped the generic chrome colour and every pivot went white mid-pan).
 *  A label that already carries a colour — an inline --ind-color the host resolved — is left
 *  alone. The halo object is SHARED per class: read-only downstream, zero per-frame alloc. */
export function applyOnChartPaint(labels: readonly (TextLabel & { cls?: string })[], palette: OnChartPalette | null | undefined, fallbackFill: number): void {
  for (const l of labels) {
    const p = palette && l.cls !== undefined ? palette.get(l.cls) : undefined;
    if (!l.color) l.color = p ? p.fill : fallbackFill;
    if (p && p.halo) l.halo = p.halo;
  }
}

/** the GPU text lane: TextLabel[] from the SAME models the SVG serializers read (one
 * source, two backends). Sizes/weights mirror chart.css exactly: price 11px 400 muted;
 * time 10px 400 muted; year/month 10px 600 strong (.time-year/.time-month). */
export function axisTextLabels(tm: TimeAxisModel | null, pm: PriceTicksModel | null, colors: { muted: number; strong: number }): TextLabel[] {
  const out: TextLabel[] = [];
  if (pm) {
    for (const e of pm.entries) {
      if (!e.keptLabel) continue;
      out.push({ text: e.label, kind: 'axis-price', x: pm.labelX, y: e.labelY, anchor: pm.textAnchor, sizePx: 11, weight: 400, color: colors.muted });
    }
  }
  if (tm) {
    for (const e of tm.entries) {
      const period = e.kind === 'year' || e.kind === 'month';
      out.push({ text: e.label, kind: 'axis-time', x: e.x, y: tm.lyNum, anchor: 'middle', sizePx: 10, weight: period ? 600 : 400, color: period ? colors.strong : colors.muted });
    }
  }
  return out;
}

// ── ③ the DATA-LABEL lane ───────────────────────────────────────────────────
//
// The per-datum CONTENT label: author text anchored to (bar, price). Unlike the axis/badge
// chrome, the anchor lives in DATA space — and the text kernel's RUN strata is only crisp
// when its quad origins snap to device px, which the emitter can only do in LOGICAL px. So
// the lane is PX-BAKED AT BOTH PRODUCERS and re-posted whole, exactly like the ② axis-bands:
// the full render bakes against frame.displayPy, the gesture fast path against the moved
// pyDisp, and both use the SAME bar-centre formula the time axis speaks (ONE definition of
// where bar k sits). The TextLabel objects are built ONCE per setDataLabels call and only
// their x/y are rewritten per frame — zero per-frame object churn on a gesture path.

/** ③ the door's style knobs. */
export interface DataLabelStyle {
  sizePx?: number;
  anchor?: 'start' | 'middle' | 'end';
  dy?: number;
  /**
   * ③-v2 — de-overlap budget in px. Absent or 0 ⇒ labels sit exactly where their point puts them
   * and may overlap, which is v1's behaviour byte-for-byte.
   *
   * A BUDGET rather than a switch, and that is the design. A moving-average row is anchored to the
   * right edge, so de-overlap may move it as far as it likes; a data label is anchored to a POINT,
   * and past a few pixels the reader can no longer tell which candle it belongs to. Bounding the
   * displacement is what removes the need for a leader line back to the point — the cartographic
   * answer, and the named v2 for when labels get dense enough that a budget cannot separate them.
   *
   * A group the budget cannot separate stays put and OVERLAPS. Nothing is dropped: silently
   * deleting an author's annotation is worse than drawing it over another one.
   *
   * DISPLAY-ONLY, and this must stay true: the label's ANCHOR is the point, only its drawn y moves.
   * Nothing downstream — hit-test, tooltip, any authoritative value — may read the dodged position.
   */
  dodge?: number;
}

/** ③ — the STYLE knobs answer to the same LOUD stance the ROWS do. The door rejects a blank
 *  `text` as a data error rather than drawing nothing; it would be incoherent to then accept
 *  `sizePx: NaN` in silence — that reaches the rasterizer as an invalid CSS font string, where
 *  the 2D context keeps whatever font it had and the label comes out at the wrong size with
 *  matching (wrong) metrics: the worst kind of wrong, because it looks deliberate. A TS caller
 *  is already fenced by the type; this is the runtime half of the same statement, and the
 *  published .d.ts makes JS callers a first-class audience.
 *  NOT validated on purpose: an ENORMOUS size. The SDF strata clamps to the [6, 64] bucket by
 *  documented policy, so a huge label degrades to 64 px rather than vanishing — an invented cap
 *  here would be a second policy disagreeing with that one. */
export function validateDataLabelStyle(style: DataLabelStyle | null | undefined): TableSeriesError[] {
  if (style == null) return [];
  const out: TableSeriesError[] = [];
  if (style.sizePx != null && !(Number.isFinite(style.sizePx) && style.sizePx > 0)) {
    out.push({ channel: 'sizePx', code: 'bad-shape', message: `setDataLabels: sizePx must be a finite size > 0 (got ${style.sizePx})` });
  }
  if (style.dy != null && !Number.isFinite(style.dy)) {
    out.push({ channel: 'dy', code: 'bad-shape', message: `setDataLabels: dy must be finite (got ${style.dy})` });
  }
  if (style.anchor != null && style.anchor !== 'start' && style.anchor !== 'middle' && style.anchor !== 'end') {
    out.push({ channel: 'anchor', code: 'bad-shape', message: `setDataLabels: anchor is 'start' | 'middle' | 'end' (got ${JSON.stringify(style.anchor)})` });
  }
  return out;
}

/** ③ what the door hands the render producers: index-aligned resolved rows + the reusable
 *  TextLabel objects. `dy` is the baseline offset in px applied at bake time. */
export interface DataLabelSet {
  readonly rows: readonly ResolvedDataLabel[];
  readonly labels: TextLabel[];
  readonly dy: number;
  /** ③-v2 — the de-overlap budget in px; 0 ⇒ no dodging (v1 behaviour, byte-identical). */
  readonly dodge: number;
}

/** the label sits just ABOVE its point by default (a baseline ON the price would cover the
 *  candle it annotates); dy:0 puts the baseline exactly at the price. */
export const DATA_LABEL_DEFAULTS = { sizePx: 10, anchor: 'middle' as const, dy: -6 };

/** ③ — build the reusable label objects for a resolved set (once per door call). Colour is
 *  stamped by the producers (the chrome text colour is read off the live SVG there — the
 *  pane-ref precedent); x/y are placeholders until the first bake. */
export function buildDataLabelSet(rows: readonly ResolvedDataLabel[], style?: DataLabelStyle): DataLabelSet {
  const sizePx = style && style.sizePx != null ? style.sizePx : DATA_LABEL_DEFAULTS.sizePx;
  const anchor = style && style.anchor != null ? style.anchor : DATA_LABEL_DEFAULTS.anchor;
  const dy = style && style.dy != null ? style.dy : DATA_LABEL_DEFAULTS.dy;
  const dodge = style && style.dodge != null && Number.isFinite(style.dodge) && style.dodge > 0 ? style.dodge : 0;
  const labels: TextLabel[] = [];
  // `cls` rides onto the label so the SAME palette pass the on-chart content labels use can paint
  // it; `color: 0` is the "the class decides" signal applyOnChartPaint reads (`!l.color`).
  for (const r of rows) {
    const l: TextLabel & { cls?: string } = { text: r.text, kind: 'data', x: 0, y: 0, anchor, sizePx, weight: 400, color: 0, font: 'ui' };
    if (r.cls !== undefined) l.cls = r.cls;
    labels.push(l);
  }
  return { rows, labels, dy, dodge };
}

/** ③ — bake the set into `out` for THIS frame. Data (bar, price) → chart-local px through
 *  the time axis' own bar-centre formula; an anchor outside the PLOT RECT is dropped, which
 *  is the documented composition contract: the renderer scissors chrome text to the whole
 *  attachment (the gutters carry axis labels), so an un-culled data label would paint over
 *  the axes. Author-placed, no auto-dodge (v1) — overlapping labels overlap. */
export function pushDataLabels(
  out: TextLabel[],
  set: DataLabelSet | null | undefined,
  g: { py: (p: number) => number; padX: number; padT: number; chartW: number; chartH: number; viewStart: number; viewEnd: number; slot: number },
  color: number,
): void {
  if (!set || set.rows.length === 0) return;
  const xMax = g.padX + g.chartW, yMax = g.padT + g.chartH;   // the plot rect (chartW = W − padX − padR)
  const start = out.length;
  for (let i = 0; i < set.rows.length; i++) {
    const r = set.rows[i];
    if (r.bar < g.viewStart || r.bar > g.viewEnd) continue;      // off-view: no work, no instance
    const x = g.padX + (r.bar - g.viewStart + 0.5) * g.slot;
    const y = g.py(r.y) + set.dy;
    if (!(x >= g.padX && x <= xMax && y >= g.padT && y <= yMax)) continue;   // NaN-safe: a non-finite y drops
    const l = set.labels[i];
    l.x = x; l.y = y;
    // ③-v2 — a CLASSED label keeps `color: 0`, the "resolve me from the stylesheet" signal the
    // palette pass reads. An unclassed one takes the chrome colour exactly as in v1.
    l.color = (l as TextLabel & { cls?: string }).cls === undefined ? color : 0;
    out.push(l);
  }
  // ③-v2 — DE-OVERLAP, under budget, per COLUMN. Labels at different x do not collide, so stacking
  // them all together would move labels that were never in each other's way (and would blow the
  // budget for nothing). Grouping by the baked x is exact here because x comes from the bar-centre
  // formula: two labels share a column iff they share a bar.
  // `set.dodge > 0` here is a PERF short-circuit, not a correctness gate — stackWithinBudget guards
  // the same condition itself, so a mutant that drops this survives every behavioural test. It earns
  // its place by skipping the Map allocation on the gesture path when nobody asked for dodging,
  // which is the three-zeros rule and not something a test can see.
  if (set.dodge > 0 && out.length - start > 1) {
    const byX = new Map<number, (TextLabel & { y: number })[]>();
    for (let i = start; i < out.length; i++) {
      const l = out[i];
      const col = byX.get(l.x);
      if (col) col.push(l); else byX.set(l.x, [l]);
    }
    for (const col of byX.values()) {
      if (col.length > 1) stackWithinBudget(col, g.padT, yMax, set.labels[0].sizePx + 1, set.dodge);
    }
  }
}

/**
 * Blank the chart AND drop its geometry side-channels (dataset sentinel + typed §5A stash,
 * kept in sync — the editor's renderEmptyEditor precedent), so no later consumer (crosshair,
 * pan, overlay) can read a stale frame off an empty svg.
 */
export function blankFrame(svg: SVGSVGElement) {
  svg.innerHTML = '';
  delete svg.dataset.padX;          // the presence sentinel geometry readers probe first
  // ⑥ (review p1′ NIT-3) — the VOICE stamp goes with the nodes it described. A blanked svg holds no
  // `<text>` in either voice, so a surviving 'gpu' would have the DOM claim a voice for labels that no
  // longer exist — and the render path now compares against this stamp to decide whether a voice change
  // needs a full render. It is the DEGENERATE exit that lands here; the OTHER two pre-stamp exits do
  // not, and do not need to (p1″ NIT-2 + p1‴ NIT-1): `!W || !H` and the in-flight-transition bail both
  // return without touching innerHTML, so their surviving stamp still truthfully describes what the
  // last render emitted — and the morph seed itself renders voice-less and deletes the stamp, so the
  // stamp cannot lie mid-morph either.
  delete svg.dataset.textBackend;
  Geometry.clearChartGeometry(svg);
  // Drop the arcade producer's geometry side-channel too (same contract as the stash above): a blanked
  // svg has no geometry, so the helpers' viewport filter goes wide-open — a surviving _arcadeData would
  // feed the running arcade the ENTIRE stale bar set at ghost coordinates (e.g. an asset/tf switch
  // blanks → renders the new series; without this the gap shows the OLD symbol's geometry).
  (svg as any)._arcadeData = null;
  invalidateFrame(svg);             // no candle DOM → the fast path must full-render next (+ timer settle nettoyé)
}

// Per-surface snapshot of the last FULL render (the chart's analogue of training's
// LAST_GEOMETRY): the transform fast path's gate inputs. The series REFERENCE is part of
// the key — a series swap (asset/tf switch, live reshape later) invalidates the candle DOM.
const _lastGeom = new WeakMap<SVGSVGElement, any>();

// L4-2: the % anchor the axis + price badge are CURRENTLY using (frame.percentAnchor, refreshed on the fast
// path when a lane resolves — render.ts:688). The crosshair pill reads THIS (not a live recompute) so its %
// can never disagree with the axis labels it sits beside — in every path: full render, fast-path pan (frozen
// build-time anchor when no lane, fresh aMain when a lane draws), and a pinned setScaleAnchor with no lane
// (both fall back to the rolling first-visible). Null before the first render / when no geometry is stashed.
export function getDisplayAnchor(svg: SVGSVGElement): number | null {
  const lg = _lastGeom.get(svg);
  return (lg && lg.percentAnchor != null) ? lg.percentAnchor : null;
}

// ── Asset-switch transition (chart/candle-reflow.ts) ──────────────────────────────────────
// While a reflow morph is in flight it OWNS the surface: it drives the candle DOM directly
// (per-frame attribute mutation, like applyLiveBar across the whole window), so the shared
// render paths MUST no-op — otherwise a stray resize / state render / live tick repaints over
// the morph mid-flight. Per-svg (a WeakSet, multi-instance-ready). The morph's OWN seed render
// (which lays down the per-<g> candles it then mutates) passes opts.morphSeed to bypass the gate.
const _transitionInFlight = new WeakSet<SVGSVGElement>();
/** Mark `svg` as owned by an in-flight morph — gates renderInto/applyViewTransform/applyLiveBar. */
export function beginTransition(svg: SVGSVGElement) { _transitionInFlight.add(svg); }
/** Release the surface back to the normal render paths (the morph's settle step). */
export function endTransition(svg: SVGSVGElement) { _transitionInFlight.delete(svg); }
/** is a reflow morph currently owning `svg`. */
export function isTransitionInFlight(svg: SVGSVGElement): boolean { return _transitionInFlight.has(svg); }

/**
 * Frozen geometry of the last FULL render — the OUTGOING frame the morph re-homes each candle
 * FROM (price band, pads, chartH, the device-snap quantum). null when nothing has rendered yet
 * (first-ever switch → the morph caller falls back to a plain load). Read-only snapshot: the
 * morph never mutates the live _lastGeom (a series swap would invalidate it anyway). The morph is
 * now DOM-driven (it reads candle positions from the rendered seeds), so it only needs the device
 * snap quantum from here — plus the null return, which is also the "has a prior frame rendered?"
 * eligibility check (no prior frame → no source to morph from → the caller falls back).
 */
export function getFrameSnapshot(svg: SVGSVGElement): Readonly<{ snapYUnit: number }> | null {
  const lg = _lastGeom.get(svg);
  if (!lg) return null;
  return Object.freeze({ snapYUnit: lg.snapYUnit });
}

/**
 * Render one frame into `svg`. Returns the built FRAME (truthy — the editor surface reads
 * frame.viewBoxAttr for its overlay sync) when drawn, false on a degenerate pane (svg
 * blanked or left as-is when unsized).
 *
 * SURFACE CONFIG (B2 — docs/B2-DESIGN.md): every default below IS the chart page's
 * literal, so the chart callers stay byte-identical with no opts change. The editor
 * surface (axis-LEFT, no time axis, bare priceTicks, left badge, markers host) passes
 * its own values through the createChart instance (chart/index.js renderNow) or its own engine (editor mini).
 */
export function renderInto(svg: SVGSVGElement, opts: any) {
  // A reflow morph owns the surface — no full render may repaint over it. Its OWN seed render
  // (the per-<g> candles it then mutates per frame) passes morphSeed to render through the gate.
  if (_transitionInFlight.has(svg) && !opts.morphSeed) return false;
  const { series, viewStart, viewEnd, priceCtx, indicators, markers, arcade } = opts;
  const axisSide: 'left' | 'right' | 'none' = opts.axisSide || 'right';
  const padT = opts.padT !== undefined ? opts.padT : PAD_T;
  const padB = opts.padB !== undefined ? opts.padB : PAD_B;
  const timeAxis = opts.timeAxis !== false;
  const gridWrap = opts.gridWrap !== false;
  const priceBadge = opts.priceBadge !== undefined ? opts.priceBadge : 'right';
  const CG = Geometry, CF = ChartFrame, CR = opts.engine;
  if (!CR) throw new Error('renderInto: opts.engine is required (the singleton fallback died in P6 S2 — pass the owned instance engine)');
  const svgId = svg.id;
  // size injectable (B2 prereq 2): the editor's drag-frozen cache + rAF retry stay in ITS
  // preamble and pass {W,H}; the chart reads live (its first render is post-fetch, settled).
  const W = (opts.size && opts.size.W) || svg.clientWidth;
  const H = (opts.size && opts.size.H) || svg.clientHeight;
  if (!W || !H) return false;                                  // unsized/hidden — ResizeObserver re-enters
  const { padX, padR } = CF.AXIS_PADS[axisSide];
  const nBars = viewEnd - viewStart + 1;
  // Early bail BEFORE building the frame (mirrors both production callers): a degenerate
  // window or a pane narrower/shorter than its gutters would feed negative-dimension rects
  // to the candle engine. Blank + bail; the ResizeObserver re-renders when the pane grows.
  if (nBars <= 0 || W - padX - padR <= 0 || H - padT - padB <= 0) { blankFrame(svg); return false; }

  // B2/P2 partial reveal: an opt-in 'quick' per-bar entrance on bars [introFromBar..viewEnd] (the game
  // answer-reveal's forward grow). `introAnimate` falsy — the default and EVERY non-reveal render — keeps
  // the steady merged-path render below byte-identical. 'quick' carries no style flags (the 32-style SVG
  // intro machinery was deleted in P5.6); it only needs per-<g> candles (collapse:false) so the per-bar
  // `cdl-emerge` keyframe has nodes.
  const introAnimate = opts.introAnimate || false;
  const introFromBar = opts.introFromBar != null ? opts.introFromBar : viewStart;
  const introStartBar = Math.max(viewStart, Math.min(viewEnd, introFromBar));

  // Percent axis anchor: the FIRST VISIBLE bar's close (the rolling "visible-left = 0 %" default). Only read
  // when the mode is percent; buildChartFrame gates it. Explicit re-anchor (setScaleAnchor) is L3. L3b: with
  // compares the axis 0% anchor is the GPU lane's aMain (honors a pinned setScaleAnchor) so the SVG axis and the
  // GPU candles share one 0%; null (no compare / rolling) ⇒ the first-visible close (byte-identical). Hoisted to
  // a local so the price PILL (L4-2) reads the SAME anchor as the axis labels.
  const percentAnchor = (opts.compareAnchor != null) ? opts.compareAnchor : ((series.bars && series.bars.c && viewStart >= 0 && viewStart < series.length) ? series.bars.c[viewStart] : null);
  const gpuText = opts.textBackend === 'gpu';   // TEXT-UNIFY S-B.3b — the axis-label voice: 'gpu' moves the <text> nodes to the frame.text lane (grid lines stay SVG)
  // the voice witness — stamped on the NON-DEFAULT voice ONLY (an earlier review's MED-1: an
  // unconditional stamp added a dataset key to every shipped 'svg' chart and broke the exact-JSON
  // golden nets; absent ⇒ the shipped voice, byte-identical). The headed proof reads it.
  // ⑥ (review p1 LOW-1) — AND IT FALLS WITH THE VOICE. It used to be deleted only by
  // onTextVoiceLost, so once the lane had spoken the stamp stayed 'gpu' for the element's life:
  // after a voice RETURN (a deactivated own-canvas chart, a morph seed) the DOM claimed a voice it
  // was not speaking, and an assertion on it could not fail — the review found exactly that vacuity
  // in this lot's witness. `delete` on an element that never carried the key is a no-op, so the
  // shipped 'svg' voice stays byte-identical and the golden nets are untouched.
  if (gpuText) svg.dataset.textBackend = 'gpu'; else delete svg.dataset.textBackend;
  const frame = CF.buildChartFrame({
    emitPriceLabels: !gpuText,                 // S-B.3a seam — captured into buildTicks so the fast path speaks the same voice
    axisSide, W, H, viewStart, viewEnd, padT, padB, scaleMode: opts.scaleMode,   // #3: this chart's scale mode (default = global pref)
    zeroAnchor: !!series.categories && pickRepresentation(opts.seriesType || 'candle').capabilities.zeroBaseline === true,   // D16 p2 MED-1: the SEMANTIC gate — only the magnitude type (bar) anchors at 0; the streamed heatmap/box carry categories yet frame their NATURAL band
    percentAnchor,
    compareRanges: opts.compareRanges ?? null,   // L3b: the visible compares' display %-ranges → the % axis widens to the shared union band (null ⇒ natural axis, byte-identical)
    dpr: (typeof window !== 'undefined' && window.devicePixelRatio) || 1,   // inject the device pixel ratio (buildChartFrame is pure — it no longer reads window)
    bars: series.bars, vol: null, totalBars: series.length,
    lowerPaneParts: indicators ? indicators.parts(H) : [],     // ORDERED, serially subtracted (IEEE-754 contract)
    // OPT-1b: the overlay-aware margin — ×4 when ≥8 series ride every rebuild (the default
    // vol+ema+macd config = 9), so K=1 pans rebuild every ~350 bars instead of ~50. K≥2 pans
    // don't rebuild at all (L1 below). Composes with the editor-chart base policy, no fork.
    // The editor surface passes an explicit overscanBars (DEFAULT for its main, 0 for the
    // no-pan mini) — same value its renderChart fed buildChartFrame.
    // morphSeed: NO overscan — the reflow morph needs EXACTLY the visible window's candles (one
    // per slot, addressable, count === plan.nS); an overscan margin would emit extra <g>s and the
    // controller's count guard would (correctly) reject the seed. introAnimate: NO overscan either —
    // a reveal is one-shot (never pans), and an overscan bar > viewEnd would also match `i >= introFromBar`
    // and needlessly animate off-screen (clipped) candles; zero it so only the visible new bars emerge.
    overscanBars: (opts.morphSeed || introAnimate) ? 0
      : (opts.overscanBars !== undefined ? opts.overscanBars
        : CG.overlayAwareOverscan(CG.DEFAULT_OVERSCAN_BARS, indicators ? indicators.seriesCount() : 1)),
    // L1: render the whole LOD level when bounded (geometry.js double budget) — pans at K≥2
    // never rebuild (paired with the edge-aware shouldRerender in applyViewTransform below).
    fullLevelPan: true,
    splitZoomGroup: true,  // anti-flou raster-scale (chart + éditeur via le render pass partagé) : translate seul sur la couche promue, scale sur .chart-zoom interne non promu
    fullLevelSeries: opts.fullLevelSeries !== undefined ? opts.fullLevelSeries : (indicators ? indicators.seriesCount() : 1),
    bandUsesBuckets: !!opts.bandUsesBuckets,
    // price-scale override (B2/P2): a caller-supplied RAW [lo,hi] that REPLACES the auto-scanned band
    // (buildChartFrame still ±3%-margins it via logBand). Drives the game answer-reveal's animating Y
    // axis (so it lerps instead of jumping). Null on every normal render → auto-scale, byte-identical.
    priceLoOverride: opts.priceLoOverride ?? null, priceHiOverride: opts.priceHiOverride ?? null,
    // price-band HINT (P3 money-management): WIDEN the auto-scanned band to AT LEAST include [lo,hi] (buildChartFrame:
    // lo=min(scan,lo), hi=max(scan,hi)), keeping off-screen SL/TP refs visible without pinning. Null → byte-identical.
    priceLoHint: opts.priceLoHint ?? null, priceHiHint: opts.priceHiHint ?? null,
    priceCtx, labelThinPx: 14, svgId,
  });

  // L3 — morphSeed (reflow d'asset) : le contrôleur mute les bougies en PIXELS (candle-reflow.js : dans son
  // monde le pan ne scale que X) → on garde .price-space à l'IDENTITÉ + émission pixel (tyBuild=0/invSyZoom=1,
  // emitE=py) pendant la transition. Le render de settle (normal) reprend le transform Y réel.
  if (opts.morphSeed) { frame.priceSpaceAttr = 'translate(0 0) scale(1 1)'; frame.emitE = frame.py; frame.tyBuild = 0; frame.invSyZoom = 1; }

  // P5.4 — the SVG series gate (b8 demolition, docs/DESIGN-b8-svg-demolition.md plank 3): the SVG
  // candle series emits ONLY when a caller explicitly opts in with `opts.svgSeries`. The SOLE caller
  // that sets it is the editor MINI's owned-engine render (a foreign svg with NO GPU canvas, the R1
  // residual). EVERY managed render (renderNow / tf-preview / morph seed) leaves it unset → an EMPTY
  // `<g class="candles">`: on a GPU-activated surface the GPU owns the candle visual (the SVG `.candles`
  // is CSS-hidden regardless — .chart-3d-on/.chart-intro-on), and the B7 GPU-unavailable boundary
  // shows its own panel, never SVG candles. (Was P4.2's `!opts.seriesType || 'candle'`; the candle
  // SVG path is now demolished everywhere but the editor mini.) When svgSeries IS on, pickSeriesRenderer
  // still resolves the emitter by opts.seriesType (candle default) below.
  const svgSeriesOn = !!opts.svgSeries;
  // pass-J minor: the price-line/badge DIRECTION reference is a REPRESENTATION concern, NOT an emission one — it
  // keys on the series TYPE, not svgSeriesOn. A CANDLE chart's direction is close-vs-OPEN (dirRef undefined → the
  // price-line reads bar[0], the open — TradingView convention); a NON-candle (line/area) has no per-bar open, so
  // its direction is close-vs-PREVIOUS-close. (P5.4: keep this keyed on seriesType — the P4.2 intent — so gating the
  // SVG candle emission does NOT silently flip a candle chart's badge colour to close-vs-prev-close.)
  const dirRef = (opts.seriesType && opts.seriesType !== 'candle' && series.length >= 2) ? series.bars.c[series.length - 2] : undefined;
  // #14b : la colonne u32 RGBA par-barre des instances flux `color bars:` — recolore les corps
  // de bougies (fill inline). null quand aucune instance barcolor → renderCandles byte-identique.
  // svgSeriesOn-gated (pass-G minor) : sous non-candle le groupe .candles est vide — l'alloc
  // Uint32Array + le merge O(n) seraient jetés à chaque full render (et calculés sur les colonnes
  // dérivées o=h=l=c, hors contrat D3) ; hasBarColors:false est correct, son seul lecteur (le bail
  // applyLiveBar) est déjà candle-scoped.
  const barColors = (svgSeriesOn && indicators && indicators.barColors) ? indicators.barColors(series) : null;
  let candles = '';
  if (CR && frame.transform && svgSeriesOn) {
    // F5 — keyed dispatch through the engine's renderSeries registry (the RepresentationDescriptor
    // render surface; resolver semantics unit-gated in representation.test.mjs). The candle default
    // ('candle' or absent) resolves the VERBATIM renderCandles — byte-golden-gated transparency
    // (renderchart-golden + chart-instance-golden).
    candles = pickSeriesRenderer(CR, opts.seriesType)({
      barColors,
      // morphSeed: per-<g> candles (addressable nodes the reflow morph mutates) instead of the
      // steady-state merged <path>s — and shadows dropped (morph) like the intros. Else: steady.
      // A 'quick' partial reveal also needs per-<g> candles (the animated range can't be a merged path).
      collapse: !opts.morphSeed && !introAnimate,              // steady state: merged paths + per-<g> last candle
      morph: !!opts.morphSeed,
      svgId, opts: { introAnimate },
      viewStart, viewEnd, renderStart: frame.renderStart, renderEnd: frame.renderEnd,
      padX, chartW: frame.chartW, chartH: frame.chartH, bw: frame.emitBw,
      xb: frame.emitXOf, sx: frame.emitSx, pxFromBar: frame.pxFromBar, py: frame.py,
      lodBuckets: frame.lodBuckets, slotData: frame.emitSlot,           // émission bornée (anti-code-barre) — identité quand split off
      snapUnit: frame.snapUnit,                                         // snapping device-pixel des rects collapse (anti-flou AA Chrome)
      snapYUnit: frame.snapYUnit,                                       // snap Y device des bords collapse (netteté §11 — 1/dpr px CSS)
      tyBuild: frame.tyBuild, invSyZoom: frame.invSyZoom,               // L3 : conversion px→localE des bougies (identité hors split / morphSeed)
      introRanges: [], introFromBar, introStartBar,   // the LIVE 'quick' answer-reveal (the 32-style intro args + NO_INTRO flags were dropped in P5.6 — renderCandles no longer reads them)
    }).candlesEls;
  }

  // Atomic stamp: viewBox + the dataset strings + the typed §5A stash, all from the SAME
  // frame.geom ∩ frame.stampFields subset, in the field-set's write order.
  svg.setAttribute('viewBox', frame.viewBoxAttr);
  const geomSub: Record<string, number> = {};
  for (const f of frame.stampFields) { geomSub[f] = frame.geom[f as keyof typeof frame.geom]; svg.dataset[f] = frame.geom[f as keyof typeof frame.geom]; }
  CG.writeChartGeometry(svg, geomSub);
  // L3b display-band stamp (§8 pass-7): under a percent+compare widen the axis ticks AND the GPU lane pack
  // at the UNION band while the stamped priceMin/priceMax stay NATURAL (mode3d reads them and widens once —
  // L3a; re-stamping the widened band would double-widen). Cursor-y chrome (crosshair pill, series tooltip,
  // xy-scale anchors) reads THIS pair first so it inverts through the displayed space; absent ⇒ the natural
  // stamp applies, byte-identical. dataset-only, beside the §5A stash like paneH (the stash field-set is
  // golden-pinned). The delete arm clears a widen that ENDED (last compare removed / mode left percent) —
  // presence-guarded so surfaces that never widened (editor goldens capture the raw dataset) are untouched.
  if (frame.displayBand) {
    svg.dataset.displayPriceMin = String(frame.displayBand.priceMin);
    svg.dataset.displayPriceMax = String(frame.displayBand.priceMax);
  } else if (svg.dataset.displayPriceMin !== undefined) {
    delete svg.dataset.displayPriceMin; delete svg.dataset.displayPriceMax;
  }
  // The LOD step for the 'rendered' event readout. The axis-RIGHT chart's stampFields (RIGHT_FIELDS)
  // omit lodK, so it isn't in the dataset/stash — expose it on a private property (NOT golden-captured;
  // the fast path bails to a full render whenever K changes, so this stays current across both paths).
  (svg as any)._lodK = frame.lodK;
  // The morph seeds render their OWN asset's indicators (the caller precomputes IND for the rendered
  // series before each seed render) so the reflow controller can READ + GLIDE them; the pane LAYOUT
  // (indicators.parts(H) below) is asset-independent, so chartH — hence every candle Y — matches the
  // source/settle. (Previously the target seed skipped indicator content; now both seeds draw them.)
  const ind = !indicators ? { pricePrePan: '', chromePrePan: '', postPan: '', labels: '', vpGeom: '', vpLabels: '', relabelVp: null, priceLabels: '', relabelPrice: null, paneRefText: null } : indicators.render(frame, series, H, priceCtx, gpuText);
  let paneH = 0;
  if (indicators) {
    for (const p of indicators.parts(H)) paneH += p;
    // gated on the host (B2 prereq 6): the editor surface must not grow a foreign dataset
    // field — its goldens capture the raw insertion-ordered dataset.
    svg.dataset.paneH = String(paneH);         // the crosshair's date pill centers below the panes too
  } else if (svg.dataset.paneH !== undefined) {
    // A surface that DROPPED to 0 indicators (the chart page: all removed via the legend ×, so createChart's
    // indForRender passes `indicators: undefined`) must not leave a STALE paneH: the crosshair reads
    // Number(dataset.paneH)||0 LIVE on every hover, so a leftover "120" would mis-centre the date pill in the
    // now-empty pane region. Clear it. Guarded on presence → a NO-OP on the editor svg (never stamped → its
    // goldens, which capture the raw dataset, are unaffected).
    delete svg.dataset.paneH;
  }
  // P6 S4 (§15) — note the two port-geometry fields the stash lacks, co-located with the stamp so
  // they can never drift: the FRAME-resolved scale mode (the same value the live fast path reads)
  // + this render's paneH (0 on the editor surface — the WeakMap note is invisible to its dataset
  // goldens, unlike a dataset stamp). portGeometryOf(svg) lazily aliases stash ⊕ this note.
  CG.notePortGeometryMeta(svg, paneH, frame.scaleMode);
  // morphSeed: wrap the indicator output (EMA/VOL/MACD pane/labels — interleaved siblings of .candles)
  // in .reflow-ind groups so the reflow controller can address them: the SHAPE groups (prePan/postPan,
  // inside .chart-pan) GLIDE from source→target geometry in lockstep with the candles; the LABELS group
  // (outside .chart-pan) fades with the chrome. morphSeed-only → every normal render is byte-identical.
  const ms = opts.morphSeed;
  // L3: prePan split en chrome (vol/ruban/panes — Y pixel, HORS .price-space) + price (band/cloud
  // — Y prix, DANS .price-space). Chacun garde son wrap .reflow-ind morphSeed (le contrôleur reflow
  // sélectionne `.chart-pan .reflow-ind` → les deux restent adressables, cf. candle-reflow.js).
  const chromePrePan = ms && ind.chromePrePan ? `<g class="reflow-ind">${ind.chromePrePan}</g>` : ind.chromePrePan;
  const pricePrePan = ms && ind.pricePrePan ? `<g class="reflow-ind">${ind.pricePrePan}</g>` : ind.pricePrePan;
  const postPan = ms && ind.postPan ? `<g class="reflow-ind">${ind.postPan}</g>` : ind.postPan;
  const indLabels = ms && ind.labels ? `<g class="reflow-ind">${ind.labels}</g>` : ind.labels;
  // L3 chrome-follow (review H1) : les labels MA/pivot (ancrés-prix) ont LEUR groupe .ma-labels, ré-émis au
  // fast path via lg.relabelPrice(pyNow) → ils SUIVENT l'axe Y au lieu de figer. (Les labels de pane restent dans
  // indLabels : ancrés au pane, pas à la bande prix.)
  const maLabels = ms && ind.priceLabels ? `<g class="reflow-ind">${ind.priceLabels}</g>` : ind.priceLabels;
  // L3 (H2) : la VPVR SUIT désormais l'axe. Sa GÉOMÉTRIE (rangées/lignes, émise en localE) va dans .vp-space — un
  // sous-groupe HORS .chart-pan (X ancré à l'écran, pas de pan horizontal) portant le MÊME transform Y que
  // .price-space. Ses LABELS (texte VAH/POC/VAL) vont dans .vp-tags, ré-stampés au fast path via relabelVp (le texte
  // ne peut scaler sans déformer la police). Données gelées au geste (re-binnées au settle) ; seule la POSITION suit.
  const vpGeom = ms && ind.vpGeom ? `<g class="reflow-ind">${ind.vpGeom}</g>` : ind.vpGeom;
  const vpLabels = ms && ind.vpLabels ? `<g class="reflow-ind">${ind.vpLabels}</g>` : ind.vpLabels;
  // S-B.3b — the time model computes ONCE per full render: the SVG string serializes
  // from it here, the GPU lane maps the same entries below (one source, two backends).
  const timeModel = timeAxis ? timeAxisModel(series, viewStart, viewEnd, frame.slot, padX, padT, frame.chartH, H, paneH, frame.snapLine) : null;
  svg.innerHTML = frame.viewportClipDefs
    + (gridWrap ? `<g class="grid">${frame.priceTicks}</g>` : frame.priceTicks)
    + (timeModel ? `<g class="time-axis">${serializeTimeAxis(timeModel, !gpuText)}</g>` : '')
    // the markers slot (B2 prereq 4): the WRAPPER is emitted whenever the host is present
    // (even when render() returns '' — the editor's no-puzzle render keeps the empty <g>);
    // absent host (the chart page) → zero bytes.
    + (markers ? `<g class="view-markers">${markers.render(frame)}</g>` : '')
    // L3 sous-groupe .price-space : SEULS les contenus projetés en PRIX (band/cloud + bougies + ema)
    // portent le transform Y (translate ty, scale syZoom) qui SUIT l'autoscale pendant le pan. Le
    // chrome (vol/ruban/panes) reste X-émis mais Y-pixel, hors du groupe. Transform identité tant que
    // frame.priceSpaceAttr n'est pas posé (stage structurel) → byte-identique au rendu pré-.price-space
    // (au wrapper près). z-ordre conservé : chrome < band/cloud < bougies < ema.
    + frame.chartPanOpen + chromePrePan
      + `<g class="price-space" transform="${frame.priceSpaceAttr || 'translate(0 0) scale(1 1)'}">`
      + pricePrePan + `<g class="candles">${candles}</g>` + postPan
      + `</g>`
    + frame.chartPanClose
    // L3 (H2) .vp-space : HORS .chart-pan (X ancré écran, pas de pan horizontal) MAIS portant le transform Y de
    // .price-space (translate ty, scale syZoom) → l'histogramme VPVR SUIT l'autoscale au pan. Géométrie émise en
    // localE ⟹ net = pixel de build à l'identité, suit à la dérive. .vp-tags (texte VAH/POC/VAL, pixel, ré-stampé)
    // juste APRÈS → texte au-dessus de ses barres mais le BLOC VPVR reste AVANT indLabels/ma-labels : Z STRICTEMENT
    // conservé (ex-VPVR dans indLabels, sous les labels MA — en side:left les tags restent sous les libellés EMA).
    // Les DEUX gatés sur vpGeom (VPVR active) ⟹ sans VPVR ZÉRO octet ajouté (goldens hors-VPVR byte-identiques) ;
    // .vp-tags présent dès que la VPVR est là (ré-stampable même si un tag sort du plot au build puis y rentre au pan).
    + (vpGeom ? `<g class="vp-space" transform="${frame.priceSpaceAttr || 'translate(0 0) scale(1 1)'}">${vpGeom}</g><g class="vp-tags">${vpLabels}</g>` : '')
    + indLabels
    + `<g class="ma-labels">${maLabels}</g>`
    // the game-overlays FRONT slot (B2/P2): the markers host's in-front-of-candles content — event lines +
    // every marker label — drawn here (after the candles + indicator chrome) as the frontmost annotation
    // layer, mirroring renderChart's outsideLabels. Emitted ONLY when the host provides renderFront (the
    // editor's level-markers host doesn't), so editor + chart-page renders stay byte-identical. Static/pixel
    // space (the host feeds pixel geometry, same as the behind `view-markers` slot).
    + (markers && markers.renderFront ? `<g class="view-markers-front">${markers.renderFront(frame)}</g>` : '')
    + (priceBadge ? buildPriceLineEls(series, frame.displayPy, padX, padT, frame.chartH, W, padR, priceCtx, priceBadge, frame.snapLine, dirRef, frame.scaleMode, percentAnchor, !gpuText) : '');   // L3b: the badge/line sit at the DISPLAY-band py (≡ frame.py when no widen — byte-identical) so they track the widened GPU candles, not the natural band; S-D.2: the gpu voice mutes the pill TEXT (badgeTextLabel carries it)
  // Stash the typed transform on the pan group (the producer-side write the pan fast path
  // + any transform reader consumes without re-parsing the attr).
  const pan = svg.querySelector('.chart-pan');
  if (pan && frame.transform) CG.writeChartTransform(pan, frame.transform);
  _lastGeom.set(svg, {
    hasBarColors: !!barColors,                 // #14b : une instance color-bars est active → le fast-path live BAIL (recalcul de la couleur du bar formant)
    seriesType: opts.seriesType,               // DP-3: the representation this frame rendered (metadata; the fast-path gate is svgSeriesOn below)
    svgSeriesOn,                               // P5.4: did this frame emit real SVG candle nodes? (only the editor mini via svgSeries) — applyLiveBar reads it: no candles ⇒ price-line-only tick, no candle mutation
    dirRef,                                    // pass-J minor: the price-line direction reference (prev close under non-candle; undefined = candle open semantics)
    scaleMode: frame.scaleMode,                // #3: this chart's scale mode → the live fast path (applyLiveBar) + prebuild use it
    series, cw: W, ch: H,
    padX, padT, chartW: frame.chartW, chartH: frame.chartH,
    viewStart, viewEnd, slot: frame.slot, lodK: frame.lodK,
    renderStart: frame.renderStart, renderEnd: frame.renderEnd,
    emitScale: frame.emitScale,                // émission bornée : sxBuild·EMIT_PX_FACTOR du DOM émis
    sxBuild: frame.sx,                         // le sx au build — le fast path forme le RATIO sx/sxBuild (1 EXACT au pan pur)
    emitZoomScale: frame.emitZoomScale,        // la scale .chart-zoom émise au build (single-source des bytes)
    priceMin: frame.priceMin, priceMax: frame.priceMax,
    priceLo: frame.lo, priceHi: frame.hi,      // RAW band extremes — the live fast path's refit gate
    paneH,                                     // the pane stack total (time-axis strip math on the fast path)
    snapYUnit: frame.snapYUnit,                // vague 3 : updateLastBar mute le candle live avec LE MÊME quantum Y que le render
    snapLine: frame.snapLine,                  // vague 3 : la mutation live-price + le time-axis du fast path snappent comme le build
    // L3 — repère Y canonique + transform stashés : le fast path recalcule (ty', syZoom') sur la NOUVELLE
    // bande visible SANS re-scanner ([rs,re] fixe sur un pan pur ⟹ origin/syBuild/spanRef invariants), et
    // applyLiveBar mute le candle live en localE avec les MÊMES tyBuild/invSyZoom que ce render.
    yOrigin: frame.yOrigin, ySyBuild: frame.ySyBuild, ySpanRef: frame.ySpanRef,
    tyBuild: frame.tyBuild, ySyZoom: frame.ySyZoom, invSyZoom: frame.invSyZoom,
    // L3 : bande AFFICHÉE (= build au full render, dérive au Y-follow) — ligne de prix live. L3b (§8 pass-7) :
    // sous un widen percent+compare la bande affichée est la bande UNION (frame.displayBand) — la ligne/badge
    // suivent les bougies GPU élargies, pas la bande naturelle.
    dispPriceMin: frame.displayBand ? frame.displayBand.priceMin : frame.priceMin,
    dispPriceMax: frame.displayBand ? frame.displayBand.priceMax : frame.priceMax,
    percentAnchor,                             // L4-2: the live-price pill reads % vs this anchor in percent mode (the fast path mutates the badge text via updateLivePriceLine)
    dispPriceLo: frame.lo, dispPriceHi: frame.hi,                 // L3 (review H4) : extrêmes RAW affichés — le gate d'expansion d'applyLiveBar suit la bande, pas la bande de build
    buildTicks: frame.buildTicks,                                 // L3 : re-émission de la grille de prix qui SUIT au Y-follow
    widenBand: frame.widenBand,                                   // L3b (§8 pass-7) : le jumeau display-band de buildTicks — le fast path re-stampe data-display-price-min/max dessus
    // TEXT-UNIFY S-B.3b — the GPU text lane stash: the Y-follow model twin, the colors
    // resolved ONCE per full render (never per gesture frame), the freshest price model
    // (seeded here, refreshed by the fast path's Y-follow), and the voice flag.
    ticksModelAt: frame.ticksModelAt,
    gpuText,
    axisColors: gpuText ? resolveAxisTextColors(svg) : null,
    _pmGpu: gpuText ? frame.priceModel : null,
    relabelPrice: ind.relabelPrice,                               // L3 chrome-follow (H1) : re-projette les labels MA/pivot sur pyNow au fast path
    relabelVp: ind.relabelVp,                                     // L3 (H2) : re-stamp les labels VAH/POC/VAL VPVR sur pyNow (le .vp-space géométrique suit via transform)
  });
  // Arcade producer slot (docs/HANDOFF-arcade-chart.md item 7): when an arcade is active the chart
  // surface passes its host here and it derives svg._arcadeData (LOGICAL bar geometry — a JS prop,
  // ZERO DOM / ZERO bytes) for arcade/helpers.js's 8 getters. Gated on `arcade` truthy → zero cost
  // when no arcade is mounted (the hard gate: chart goldens stay byte-stable without it). morphSeed
  // renders skip it (the reflow morph owns the surface; the arcade re-stashes on the settle render).
  if (arcade && !opts.morphSeed) arcade.stash(svg, frame, series, indicators);
  // TEXT-UNIFY S-B.3b — hand the GPU text lane its labels for THIS full render (the 2D
  // pass runs before the 3D paint in the orchestrator, so the frame that follows mounts
  // fresh labels — zero frames of lag). One model computation feeds both backends.
  // S-D.2 — the BADGE label joins the same array (same geometry source as the SVG pill:
  // badgeTextLabel), and the live-tick/fast paths mutate it IN PLACE through the stash
  // (lg._badgeGpu/_axisLabels/_onAxisLabels — see updateLivePriceLine).
  if (gpuText && typeof opts.onAxisLabels === 'function') {
    const lgNow = _lastGeom.get(svg);
    const colors = (lgNow && lgNow.axisColors) || { muted: hexTokenU32(SITE_TOKENS.muted), strong: hexTokenU32(SITE_TOKENS.text) };
    const labels = axisTextLabels(timeModel, frame.priceModel ?? null, colors);
    const badge = priceBadge ? badgeTextLabel(series, frame.displayPy, padX, padT, frame.chartH, W, padR, priceCtx, priceBadge, frame.snapLine, dirRef, frame.scaleMode, percentAnchor) : null;
    if (badge) labels.push(badge);
    // S-D.2b — the pane-ref VALUE labels (host-collected, color resolved HERE — the host
    // has no color probe): text-color u32 at the .pane-ref-label 0.4 opacity. x-static +
    // pane-local y ⇒ full-render cadence; the fast path re-pushes the stashed set.
    if (ind.paneRefText) { for (const l of ind.paneRefText) { l.color = colors.strong; labels.push(l); } }
    // ③ — the data labels, px-baked against THIS frame's display band (the same py the
    // badge and the GPU candles ride, so they track a widen). Stashed for the fast path,
    // which re-bakes them against the moved band exactly like the axis models.
    const dlAt = labels.length;
    pushDataLabels(labels, opts.dataLabels, { py: frame.displayPy, padX, padT, chartW: frame.chartW, chartH: frame.chartH, viewStart, viewEnd, slot: frame.slot }, colors.strong);
    // ③-D2 — the on-chart CONTENT labels (MA periods, pivot levels, VP tags). Price-anchored,
    // so they re-BAKE on the fast path like the data labels rather than re-push like the badge.
    // The palette is probed once here and stashed: the fast path must not touch the DOM.
    const onChart = [...(ind.priceText ?? []), ...(ind.vpText ?? [])];
    // ③-v2 — a CLASSED data label joins the SAME probe group. One append, one read, one palette:
    // adding a second probe pass for the door's labels would be a second stylesheet reader, and
    // the classes an author uses are exactly the classes the engine's own labels use. The data
    // labels are already IN `labels` (pushDataLabels put them there), so they are painted here and
    // NOT re-pushed — only `onChart` is.
    const classedData = classedFrom(labels, dlAt);
    const painted = classedData.length ? [...onChart, ...classedData] : onChart;
    const onChartPaint = painted.length ? resolveOnChartPalette(svg, painted) : null;
    applyOnChartPaint(painted, onChartPaint, colors.strong);
    for (const l of onChart) labels.push(l);
    if (lgNow) {
      lgNow._badgeGpu = badge; lgNow._paneRefLabels = ind.paneRefText; lgNow._dataLabels = opts.dataLabels ?? null;
      lgNow._relabelPriceText = ind.relabelPriceText; lgNow._relabelVpText = ind.relabelVpText; lgNow._onChartPaint = onChartPaint;
      lgNow._axisLabels = labels; lgNow._onAxisLabels = opts.onAxisLabels;
    }
    opts.onAxisLabels(labels);
  }
  return frame;
}

/**
 * Live-tick fast path — reshape ONLY the last (forming) candle + the last-price line in
 * place instead of a full rebuild (the editor's tryLiveFastPath, instance-shaped). The
 * OWNER pre-gates the flux conditions (no pending rAF, no tf preview, no shape growth, no
 * derived-tf seam merge); this checks the RENDER gates: same series identity at the same
 * size, lodK===1 (the last <g.cdl> is a raw bar), the view's last bar IS the series' last,
 * positive OHLC (log-scale NaN guard), and the new high/low within the RAW rendered band
 * (a band expansion needs a full render to re-pad the axis — strict, so the fast path
 * stays visually identical to a full render). The price line always ticks when present.
 * @param series  the DISPLAYED (live-extended) series
 */
export function applyLiveBar(svg: SVGSVGElement, series: any, priceCtx: any, arcade?: any, engine?: any) {
  if (_transitionInFlight.has(svg)) return false;             // the morph owns the surface (caller re-arms live at settle)
  const lg = _lastGeom.get(svg);
  if (!lg || lg.series !== series) return false;
  // no live clientWidth read (B2 prereq 2: a resize full-renders via both owners'
  // ResizeObservers; reading layout here would cost a reflow per live tick)
  if (lg.lodK !== 1) return false;
  // #14b : une instance `color bars:` colore le corps du bar FORMANT depuis close/open — le
  // fast-path ne recalcule PAS la couleur (il mute la géométrie + la classe dir), laissant un
  // fill STALE/contradictoire sur un flip intra-bar. Bail vers le full render (qui re-thread
  // barColors). SVG-CANDLE-only (pass-B minor) : sans candles SVG (P5.4 : tout sauf l'éditeur mini)
  // le groupe .candles est VIDE — aucun corps à re-colorer, et bail ici rendrait l'escape
  // price-line-only inatteignable (full render à chaque tick K=1 pour rien dès qu'une barColors existe).
  // hasBarColors ⟹ svgSeriesOn (barColors n'est calculé que sous svgSeriesOn), le garde reste explicite.
  if (lg.hasBarColors && lg.svgSeriesOn) return false;
  const N = series.length;
  const bar = BarStore.barInto(series.bars, N - 1, _lastBarScratch);
  if (!(bar[0] > 0 && bar[1] > 0 && bar[2] > 0 && bar[3] > 0)) return false;
  const py = PriceScale.makePriceToY(lg.priceMin, lg.priceMax, lg.padT, lg.chartH, lg.scaleMode);
  // L3 — le candle live mute en localE depuis la bande de BUILD (cohérent avec les bougies figées : py +
  // tyBuild/invSyZoom du build) ; la LIGNE de prix (chrome pixel) suit la bande AFFICHÉE (a pu dériver).
  const pyLine = (lg.dispPriceMin != null) ? PriceScale.makePriceToY(lg.dispPriceMin, lg.dispPriceMax, lg.padT, lg.chartH, lg.scaleMode) : py;
  if (lg.viewEnd === N - 1) {                                  // the forming bar is on screen
    if (bar[1] > (lg.dispPriceHi ?? lg.priceHi) || bar[2] < (lg.dispPriceLo ?? lg.priceLo)) return false; // L3 (review H4) : expansion vs la bande AFFICHÉE (≠ build après un Y-follow) → full render re-pad
    if (!lg.svgSeriesOn) {                                     // P5.4: no SVG candles emitted (GPU owns the visual; only the editor mini has them) — skip the SVG candle mutation, keep the price-line tick (else every K=1 tick would full-render for nothing)
      const live0 = svg.querySelector('.live-price');
      if (live0) updateLivePriceLine(live0, bar, lg, pyLine, priceCtx);
      // the forming bar still moved — re-stash its single _arcadeData entry (DATA-derived from bar + pyLine, no SVG
      // candle needed) so a candle-anchored arcade follows the live tick instead of freezing to the last full render.
      // (Preserves the pre-P5.4 candle-path behavior below now that the candle DOM is empty; the GPU repaints the candle.)
      if (arcade) arcade.onLiveBar(svg, bar, pyLine);
      return true;
    }
    const cg = svg.querySelector('.candles');
    const lastCdl = cg && cg.lastElementChild;
    const CR = engine;   // P6 S2: no singleton fallback — an engine-less call degrades to the full render (which throws loudly)
    if (!lastCdl || !CR || !CR.updateLastBar) return false;
    if (!CR.updateLastBar(lastCdl, bar, { py, snapYUnit: lg.snapYUnit, tyBuild: lg.tyBuild, invSyZoom: lg.invSyZoom })) return false;   // L3 : mute le candle live en localE (mêmes scalaires que le full render)
    // Arcade : the forming bar (the rightmost rendered candle) just moved in place — re-stash its single
    // _arcadeData entry against the DISPLAYED band (pyLine = where it's painted), so a candle-anchored game
    // follows the live tick instead of lagging to the last full render. vol/macd are pixel-anchored + the
    // live path doesn't touch the indicators, so only the candle/wick move. The chart dispatches
    // arcade:chart-rendered after, so the manager re-anchors. (bar = the reused scratch → read it now.)
    if (arcade) arcade.onLiveBar(svg, bar, pyLine);
  }
  const live = svg.querySelector('.live-price');               // ticks even when panned off the right edge
  if (live) updateLivePriceLine(live, bar, lg, pyLine, priceCtx);   // L3 : ligne sur la bande affichée
  return true;
}

/**
 * Drop a surface's last-full-render snapshot so the NEXT render takes the full path —
 * for state the fast-path gates can't see (the process-wide log/linear scale mode lives
 * in the PriceScale bridge, not in the frame inputs).
 */
export function invalidateFrame(svg: SVGSVGElement) {
  const lg = _lastGeom.get(svg);
  if (lg) clearTimeout(lg.panSettleTimer);   // un timer settle en vol meurt avec son stash (review finale BASSE-1 : sinon il fire post-invalidation — no-op gardé, mais autant le nettoyer)
  _lastGeom.delete(svg);
}

/**
 * Transform-only pan/zoom fast path — the chart's port of the editor's applyViewTransform /
 * training's updateChartTransform. When the candle DOM from the last FULL render is still
 * valid for the new view, swap the <g class="chart-pan"> transform (the candles + their
 * overscan margin ride it) instead of rebuilding: no candle path rebuild, no full innerHTML
 * reparse. Returns false (→ caller full-renders) when any gate fails. The candle DOM is
 * valid iff: same series + surface size, (1) the LOD granularity K is unchanged, (2) the new
 * view sits inside the rendered overscan window (with shouldRerender's edge threshold so the
 * next full render re-centers the margin before it runs out), and (3) L3 — the visible band's
 * CANONICAL rebase still holds (driftExceeds: f32 centre headroom + span-ratio gate). Within the
 * gate the Y axis FOLLOWS the band continuously via the .price-space transform (TradingView), no
 * rebuild ; past it, a full render re-centers origin/syBuild + re-snaps the grid. Handles pan AND
 * a K-preserving zoom uniformly (computeTransform carries both tx and sx).
 */
export function applyViewTransform(svg: SVGSVGElement, { series, viewStart, viewEnd, indicators, markers, priceCtx, onApplied, onSettleResnap, arcade, priceLoHint, priceHiHint, compareRanges, compareAnchor, onAxisLabels }: any) {
  if (_transitionInFlight.has(svg)) return false;             // pan/zoom fast path suppressed during the morph
  const CG = Geometry, PS = PriceScale;
  if (!CG || !PS) return false;
  const lg = _lastGeom.get(svg);
  if (!lg || lg.series !== series) return false;               // never rendered / series swapped
  if (!Number.isInteger(viewStart) || !Number.isInteger(viewEnd) || viewStart > viewEnd) return false;
  // no live clientWidth read (B2 prereq 2 — the editor calls this per drag frame; a layout
  // read here would re-introduce the reflow its drag-frozen cache exists to avoid)
  if (markers && !svg.querySelector('.view-markers')) return false; // structure unexpected → full render (the editor's legacy gate)
  const chartW = lg.chartW;
  if (!(chartW > 0) || !(lg.chartH > 0)) return false;
  const nBars = viewEnd - viewStart + 1;
  const lodK = CG.lodStep(nBars, CG.lodTarget(chartW));
  if (lodK !== lg.lodK) return false;                          // different K → drawn buckets are the wrong size
  if (CG.shouldRerender(viewStart, viewEnd, lg.renderStart, lg.renderEnd, Math.floor(CG.DEFAULT_OVERSCAN_BARS / 2), series.length)) return false; // L1: edge-aware — un bord de range SUR un bord de série ne s'améliore pas en re-rendant (incl. le range full-level 0..n−1)
  // Anti-flou (review pass 1 HIGH-1) : un zoom-in K-constant scale le DOM rendu — si son
  // étendue post-transform dépasse le budget de texture GPU, bail → le full render re-gate
  // vers la plage overscan bornée (plus de downscale du layer → plus de flou).
  if (CG.layerExtentOverBudget(lg.renderStart, lg.renderEnd, viewStart, viewEnd, chartW, (typeof window !== 'undefined' && window.devicePixelRatio) || 1)) return false;
  // (3) price-band stability — the visible min/max. At K>1 it is served from the cached LOD level
  // (scale-optim S1: byte-identical lo/hi, O(visible buckets) — the raw pass was an O(N)-per-
  // gesture-frame wall on a zoomed-out huge series); K=1 / a cache miss keeps the raw pass
  // (BarStore locality: columns bound before the loop). vol=null mirrors the full render's frame
  // key (render.ts buildChartFrame opts) so both paths share ONE cache entry.
  let lo = Infinity, hi = -Infinity;
  const served = lodK > 1 ? lodVisibleBand(series.bars, null, lodK, viewStart, viewEnd) : null;
  if (served) { lo = served.lo; hi = served.hi; }
  else {
    const lCol = series.bars.l, hCol = series.bars.h;
    for (let i = viewStart; i <= viewEnd; i++) { if (lCol[i] < lo) lo = lCol[i]; if (hCol[i] > hi) hi = hCol[i]; }
  }
  // Apply the same WIDEN-to-include band hint the full render does (chart-frame priceLoHint/priceHiHint) BEFORE the
  // drift check + transform — without it the fast path scans visible candles ONLY, so a money-management pan that
  // engages the fast path would re-fit Y to the candles and CLIP the off-screen SL/TP refs (and, since the stashed
  // origin carries the hinted band, would otherwise drift-bail every tick). Null on every other chart → unchanged.
  if (priceLoHint != null) lo = Math.min(lo, priceLoHint);
  if (priceHiHint != null) hi = Math.max(hi, priceHiHint);
  if (!(lo > 0) || !(hi >= lo)) return false;
  // DP-5 bar (review p2 MED-1): the ZERO-ANCHORED band must hold DURING the gesture too - the
  // raw visible band would slide the baseline off-screen and stretch the bars mid-pan/zoom
  // (the exact lie the build-time zeroAnchor closes), snapping back only at settle. Anchoring
  // lo makes band == the build band, so driftExceeds reads ratio ~1 and the axis follows
  // without breathing. Negatives never reach here (the lo>0 guard above bails to full render).
  if (series.categories && lg.scaleMode === 'linear' && pickRepresentation(lg.seriesType || 'candle').capabilities.zeroBaseline === true) lo = 0;   // D16 p2 MED-1: the same semantic gate on the Y-follow fast path
  const spanVisBuild = lg.priceMax - lg.priceMin;
  if (!(spanVisBuild > 0)) return false;
  const band = PS.logBand(lo, hi, undefined, lg.scaleMode);   // ±3% MARGIN_MAIN, THIS chart's mode (#3: lg.scaleMode, NOT the global — twin of applyLiveBar)
  // L3 — Y-FOLLOW : au lieu de GELER l'axe (ancien gate 5 %), on SUIT la bande visible via le transform du
  // sous-groupe .price-space, autour de l'origine canonique FIGÉE au build (lg.yOrigin). On ne bascule en
  // full render que si le repère perd sa validité (driftExceeds : centre hors voisinage f32 |c−origin| >
  // 4·span OU ratio de span hors [1/4,4] = quantum baked trop étiré) ; ce full render recale origin/syBuild
  // sur la nouvelle plage + re-snappe la grille. ySyBuild>0 garanti en split ; sinon → full render (safe).
  const YT = YTransform;
  if (!YT || !(lg.ySyBuild > 0) || YT.driftExceeds(lg.yOrigin, band.priceMin, band.priceMax, 4, spanVisBuild, 4)) return false;
  const pyNow = PS.makePriceToY(band.priceMin, band.priceMax, lg.padT, lg.chartH, lg.scaleMode);   // py de la bande COURANTE (axe/ligne/crosshair) — #3 this chart's mode
  const pan = svg.querySelector('.chart-pan');
  if (!pan) return false;
  const transform = CG.computeTransform(viewStart, nBars, chartW, lg.padX);
  if (!transform) return false;
  // splitZoomGroup : la translation va sur la couche promue (composite-only) ; le scale sur
  // le groupe interne NON promu (re-raster à l'échelle idéale sur un zoom K-constant). Le
  // stash typé reste le transform LOGIQUE combiné (consommateurs inchangés).
  // Promotion AU GESTE : la couche n'existe que pendant le pan/zoom actif (classe .panning,
  // cf. chart.css) ; ~200 ms après le dernier mouvement on dé-promeut → repaint in-document
  // à netteté pleine (le flou Chrome ne survit pas au repos). Un timer par svg.
  // vague 5 « flou au LOD » (report user, sonde _lod_blur_probe) : un render re-déclenché
  // SANS mouvement du transform — les ticks live à K>1 repassent ici plusieurs fois par
  // seconde (applyLiveBar bail sur lodK≠1 → scheduleRender → ce pass re-valide trivialement
  // la même vue) — ne doit PAS promouvoir la couche : .panning re-posé en continu = promotion
  // PERMANENTE = raster dégradé ×0,61-0,65 (l'invariant §6 « will-change UNIQUEMENT pendant
  // le geste » ; mesuré : panning=true au repos à K≥8, rampe raster 2 px device, géométrie
  // émise pourtant exacte). Transform inchangé ⇒ seule la ligne de prix live a pu bouger :
  // maj ciblée, ZÉRO toucher à la couche/aux timers (un timer settle en vol survit et fera
  // sa dé-promotion/resnap), pas de re-émission axe/markers (rien n'a bougé), pas d'onApplied.
  if (lg.lastTx === transform.tx && lg.lastSx === transform.sx) {
    if (priceCtx) {
      const live = svg.querySelector('.live-price');
      if (live && series.length) {
        const bar = BarStore.barInto(series.bars, series.length - 1, _lastBarScratch);
        if (bar[0] > 0 && bar[1] > 0 && bar[2] > 0 && bar[3] > 0) {
          // L3 : bande AFFICHÉE stashée (no-move = même vue ⟹ le stash est courant ; = bande naturelle hors
          // widen — bytes identiques — et la bande UNION L3b sous un widen percent+compare, §8 pass-7).
          const pyLine0 = (lg.dispPriceMin != null) ? PS.makePriceToY(lg.dispPriceMin, lg.dispPriceMax, lg.padT, lg.chartH, lg.scaleMode) : pyNow;
          updateLivePriceLine(live, bar, lg, pyLine0, priceCtx);
        }
      }
    }
    return true;
  }
  lg.lastTx = transform.tx; lg.lastSx = transform.sx;
  // L3b (§8 pass-7) : la bande DISPLAY de CE frame — l'union widen recalculée sur la fenêtre déplacée avec les
  // ranges/anchor FRAIS (les mêmes que buildTicks reçoit plus bas) ; null ⇒ pas de widen (percent sans compare,
  // autres modes) ⟹ chaque chemin non-compare reste byte-identique.
  const dispBand = lg.widenBand ? lg.widenBand(lo, hi, compareRanges ?? null, compareAnchor ?? null) : null;
  // widen-consumers: price-anchored chrome (MA/VP labels, view-markers) follows the DISPLAY
  // band mid-gesture (the candles pack there); the axis ticks keep pyNow — buildTicks widens
  // internally off the fresh compareRanges (the sealed L3b path)
  const pyDisp = dispBand ? PS.makePriceToY(dispBand.priceMin, dispBand.priceMax, lg.padT, lg.chartH, lg.scaleMode) : pyNow;
  // L3 — Y-FOLLOW : (ty, syZoom) recalculés sur la bande COURANTE autour de l'origine canonique figée au
  // build (lg.yOrigin/ySyBuild invariants sur un pan pur : la plage [rs,re] ne bouge pas). Les bougies/
  // overlays émis en localE s'y re-mappent ⟹ l'axe suit sans rebuild. yMoved ⟹ re-snap au settle (la grille
  // Y snappée se déphase en geste, comme la grille X au zoom K-constant ; se re-pose au settle/full render).
  const ps = svg.querySelector('.price-space');
  const tfY = (ps && YT) ? YT.makeYTransform(band.priceMin, band.priceMax, lg.padT, lg.chartH, lg.yOrigin) : null;
  const syZoomNow = tfY ? tfY.sy / (lg.ySyBuild * 10) : 1;
  const yMoved = !!tfY && (tfY.ty !== lg.tyBuild || syZoomNow !== lg.ySyZoom);
  pan.classList.add('panning');
  clearTimeout(lg.panSettleTimer);
  // Settle-resnap (vague 3 netteté / HANDOFF-l3 §4.6, « le coin connu ») : un zoom K-constant
  // resté sur le fast path laisse .chart-zoom à un ratio ≠ 1 AU REPOS → toute la grille
  // snappée (corps/mèches/vol/macd) est déphasée et la couche re-rasterise à une échelle non
  // entière (mesuré live : 686/686 colonnes hors grille, persistant, page entière douce).
  // Au settle, si le sx du geste diverge du build, le hook OWNER déclenche UN full render
  // (le chart force renderInto, l'éditeur renderZonesLive — leurs opts diffèrent, le pass ne
  // peut pas re-rendre lui-même). Gardé par l'identité du stash : un full render intermédiaire
  // remplace lg → timer périmé no-op.
  const needResnap = transform.sx !== lg.sxBuild || yMoved;   // L3 : la dérive Y déphase aussi la grille snappée → re-snap au settle
  lg.panSettleTimer = setTimeout(() => {
    pan.classList.remove('panning');
    if (needResnap && _lastGeom.get(svg) === lg && onSettleResnap) onSettleResnap();
  }, 200);
  // ÉMISSION BORNÉE : le DOM est émis en (dataX − renderStart·BWD)·sxBuild → la compensation
  // est translate(padX − (viewStart−renderStart)·BWD·sx) sur l'externe et scale(sx/sxBuild)
  // sur l'interne (=1 tant que le zoom ne change pas — pan pur = translate-only, composite).
  const dprFP = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const txOuter = Math.round((lg.padX - (viewStart - lg.renderStart) * CG.BAR_WIDTH_DATA * transform.sx) * dprFP) / dprFP;   // snappé device (grille d'émission préservée au composite)
  pan.setAttribute('transform', `translate(${txOuter} 0) scale(1 1)`);
  const zoomG = pan.firstElementChild;
  // RATIO d'abord (sx/sxBuild === 1 EXACT au pan pur → 1 · emitZoomScale = les bytes du
  // build, « scale(0.1 1) ») — PAS sx/(sxBuild·10) : le double-arrondi IEEE émettait
  // « 0.09999999999999999 » et cassait le contrat byte du fast path (golden pan-fast-path).
  if (zoomG && zoomG.classList && zoomG.classList.contains('chart-zoom')) zoomG.setAttribute('transform', `scale(${(transform.sx / lg.sxBuild) * lg.emitZoomScale} 1)`);
  CG.writeChartTransform(pan, transform);                      // attr + typed stash stay in lockstep
  // L3 — applique le SUIVI Y : transform de .price-space (bougies/overlays localE s'y re-mappent) + stamps
  // prix (crosshair/drawings/yToPrice projettent via les stamps → ils SUIVENT) + grille de prix re-émise
  // (labels d'axe, bornée ~4 ticks) + bande AFFICHÉE stashée (ligne de prix live, ≠ bande de build).
  if (tfY && ps) {                                             // tfY is non-null only when (ps && YT) (see its definition) → ps is provably present here; the `&& ps` just lets TS see it (zero behavior change)
    const psAttr = `translate(0 ${tfY.ty}) scale(1 ${syZoomNow})`;
    ps.setAttribute('transform', psAttr);
    const vpsEl = svg.querySelector('.vp-space');                  // L3 (H2) : la VPVR géométrique SUIT l'axe — MÊME transform Y, X ancré écran (hors .chart-pan ⟹ pas de pan X)
    if (vpsEl) vpsEl.setAttribute('transform', psAttr);
    svg.dataset.priceMin = String(band.priceMin); svg.dataset.priceMax = String(band.priceMax);
    CG.writeChartGeometry(svg, { priceMin: band.priceMin, priceMax: band.priceMax });
    lg.dispPriceMin = band.priceMin; lg.dispPriceMax = band.priceMax; lg.dispPriceLo = lo; lg.dispPriceHi = hi;   // bande AFFICHÉE (lg.priceMin/Max = bande de BUILD, gardée pour driftExceeds + localE du candle live)
    // L3b (§8 pass-7) : re-stamp du couple DISPLAY sur l'union fraîche (le stamp NATUREL ci-dessus reste —
    // mode3d re-widen dessus, contrat L3a scellé) + le stash suit pour la ligne de prix live. Un widen qui
    // CESSE en cours de geste (ranges vides après pan) efface le couple — jamais de stamp périmé.
    if (dispBand) {
      svg.dataset.displayPriceMin = String(dispBand.priceMin); svg.dataset.displayPriceMax = String(dispBand.priceMax);
      lg.dispPriceMin = dispBand.priceMin; lg.dispPriceMax = dispBand.priceMax;
    } else if (svg.dataset.displayPriceMin !== undefined) {
      delete svg.dataset.displayPriceMin; delete svg.dataset.displayPriceMax;
    }
    const gridEl = svg.querySelector('.grid');
    if (gridEl && lg.buildTicks) {
      if (lg.gpuText && lg.ticksModelAt) {
        // S-B.3b — ONE model pass serves both: the label-less SVG grid AND the fresh
        // price model the GPU labels read below (buildTicks would re-run the same widen).
        lg._pmGpu = lg.ticksModelAt(lo, hi, pyNow, compareRanges ?? null, compareAnchor ?? null);
        gridEl.innerHTML = ChartFrame.serializePriceTicks(lg._pmGpu, lg.padX, false);
      } else {
        gridEl.innerHTML = lg.buildTicks(lo, hi, pyNow, compareRanges ?? null, compareAnchor ?? null);   // L3b: the FRESH per-frame compare ranges/anchor (moved window) so the % axis follows the GPU re-widen mid-pan (null ⇒ the captured build-time values, byte-identical)
      }
    }
    const maEl = svg.querySelector('.ma-labels');                  // L3 chrome-follow : labels MA/pivot suivent l'axe + la valeur au viewEnd COURANT (review HIGH-1)
    if (maEl && lg.relabelPrice) maEl.innerHTML = lg.relabelPrice(pyDisp, viewEnd);
    const vpEl = svg.querySelector('.vp-tags');                    // L3 (H2) : labels VAH/POC/VAL re-stampés sur pyNow (texte pixel → suit ses lignes, sans déformer la police)
    if (vpEl && lg.relabelVp) vpEl.innerHTML = lg.relabelVp(pyDisp);
  }
  const slot = chartW / nBars;
  // the pixel-space time axis must track the moved candles (the editor's markers-re-emit pattern)
  const axisEl = svg.querySelector('.time-axis');
  // S-B.3b — one time-model pass per gesture frame serves both backends; under the gpu
  // voice the labels re-post from the freshest models (price = the Y-follow refresh
  // above, or the seeded/last model on a pure pan — the same staleness contract as the
  // SVG grid, which only re-emits inside the Y-follow block).
  const tamFast = axisEl ? timeAxisModel(series, viewStart, viewEnd, slot, lg.padX, lg.padT, lg.chartH, lg.ch, lg.paneH, lg.snapLine) : null;
  if (axisEl && tamFast) axisEl.innerHTML = serializeTimeAxis(tamFast, !lg.gpuText);
  if (lg.gpuText && typeof onAxisLabels === 'function' && lg.axisColors) {
    const labels = axisTextLabels(tamFast, lg._pmGpu ?? null, lg.axisColors);
    // S-D.2 — the badge rides every hand: re-push the STASHED object and re-stash the
    // fresh array FIRST — the fast path's own updateLivePriceLine runs later in this same
    // gesture frame, mutates the badge in place and re-hands lg._axisLabels (this array),
    // so the frame that paint3D posts carries the badge at its followed y. Live ticks
    // between gestures re-hand the same array the same way.
    if (lg._badgeGpu) labels.push(lg._badgeGpu);
    if (lg._paneRefLabels) for (const l of lg._paneRefLabels) labels.push(l);   // S-D.2b: x-static, pane-local y — the stashed set rides every fast hand as-is
    // ③ — data labels are the opposite case: BOTH coordinates move with the gesture (x with
    // the view, y with the followed band), so they re-bake here rather than re-push. pyDisp
    // is the DISPLAY band — the one the moved candles sit on.
    const dlAt = labels.length;
    pushDataLabels(labels, lg._dataLabels, { py: pyDisp, padX: lg.padX, padT: lg.padT, chartW, chartH: lg.chartH, viewStart, viewEnd, slot }, lg.axisColors.strong);
    // ③-v2 — the classed ones re-take their paint from the STASHED palette, through the same one
    // application path. Probing the DOM at gesture rate would cost a layout flush per frame, and a
    // stylesheet cannot change mid-gesture — the ③-D2 argument, now covering the door's labels too.
    const classedData = classedFrom(labels, dlAt);
    if (classedData.length) applyOnChartPaint(classedData, lg._onChartPaint, lg.axisColors.strong);
    // ③-D2 — re-BAKE the on-chart content labels against the moved band, exactly like their SVG
    // twins above (relabelPrice/relabelVp): they are price-anchored, so their y follows the axis.
    // Paint comes from the STASHED palette, through the SAME applyOnChartPaint the full render
    // uses — probing the DOM at gesture rate would cost a layout flush per frame, and a
    // stylesheet cannot change mid-gesture. One application path is the point: re-deriving the
    // paint here is how every un-recoloured pivot went white the moment the user panned.
    if (lg._relabelPriceText || lg._relabelVpText) {
      const onChart = [...(lg._relabelPriceText ? lg._relabelPriceText(pyDisp, viewEnd) : []), ...(lg._relabelVpText ? lg._relabelVpText(pyDisp) : [])];
      applyOnChartPaint(onChart, lg._onChartPaint, lg.axisColors.strong);
      for (const l of onChart) labels.push(l);
    }
    lg._axisLabels = labels;
    lg._onAxisLabels = onAxisLabels;
    onAxisLabels(labels);
  }
  // the editor's X-anchored markers layer is pixel-space too — re-emit through the host
  // (bounded nodes; the exact legacy fast-path block, now owner-supplied)
  if (markers && markers.onFastPan) {
    const mEl = svg.querySelector('.view-markers');
    if (mEl) mEl.innerHTML = markers.onFastPan({ lg, slot, viewStart, viewEnd, pyNow: pyDisp });   // L3 (H3) : pyNow = py de la bande COURANTE → les markers ancrés-prix suivent l'axe Y
  }
  // Arcade fast-path re-stash (zero cost without an arcade): candle/wick/EMA geometry is price-anchored
  // (the getters' .chart-pan stash keeps ty=0, so a Y-follow needs a re-stash) and the EMA path bakes
  // sx (a K-preserving zoom needs its x rebuilt). vol/macd are pixel-anchored → untouched. The host
  // no-ops when neither the band (yMoved) nor sx changed.
  if (arcade) arcade.onFastPan(svg, transform.sx, pyDisp, yMoved);   // widen-consumers post-seal chore 'arcade-restash-pyDisp': symmetric with the markers re-emit (inert today — arcade and compare never coexist, pyDisp ≡ pyNow without a widen)
  // keep the last-price line current (the editor's legacy fast-path behavior, now shared):
  // a grew bar reaching here via a view slide must track the latest close. On a pure pan
  // the recomputed values are IDENTICAL (price unchanged, py frozen) → byte-stable.
  // L4-2: keep the price-pill % anchor in lockstep with the axis on the fast path — with compares the axis
  // re-anchors to the FRESH aMain (line 661); mirror it so the pill % follows. When compareAnchor is null
  // (plain percent / no compare) both the axis and the pill keep the build-time anchor ⇒ byte-identical.
  if (compareAnchor != null) lg.percentAnchor = compareAnchor;
  if (priceCtx) {
    const live = svg.querySelector('.live-price');
    if (live && series.length) {
      const bar = BarStore.barInto(series.bars, series.length - 1, _lastBarScratch);
      if (bar[0] > 0 && bar[1] > 0 && bar[2] > 0 && bar[3] > 0) {
        // L3 : bande COURANTE (suit l'axe) ; L3b : la bande UNION quand un widen percent+compare est actif
        // (la ligne/badge suivent les bougies GPU élargies — pyNow inchangé pour tout le reste du chrome).
        const pyLine = dispBand ? PS.makePriceToY(dispBand.priceMin, dispBand.priceMax, lg.padT, lg.chartH, lg.scaleMode) : pyNow;
        updateLivePriceLine(live, bar, lg, pyLine, priceCtx);
      }
    }
  }
  // dataset + typed stash merge (the editor's exact fast-path writes) — slot moves on a
  // K-preserving zoom, and the NEXT wheel event's pixel→bar map reads these back.
  svg.dataset.viewStart = String(viewStart); svg.dataset.viewEnd = String(viewEnd); svg.dataset.slot = String(slot);
  CG.writeChartGeometry(svg, { viewStart, viewEnd, slot });
  const prevVs = lg.viewStart;
  lg.viewStart = viewStart; lg.viewEnd = viewEnd; lg.slot = slot;
  // L2: behind-the-margin prebuild — when the pan direction's remaining margin drops under
  // 60% of the policy overscan, build the PROJECTED next window's overlay lines off-thread
  // (host.kickPrebuild: exact key incl. the projected band; dedupes; never rejects). By the
  // time the margin exhausts (~40% later), the strings are usually landed → the rebuild's
  // overlay share is a string swap instead of a build.
  if (indicators && indicators.kickPrebuild && viewStart !== prevVs) {
    const dir = viewStart > prevVs ? 1 : -1;
    const margin = dir > 0 ? lg.renderEnd - viewEnd : viewStart - lg.renderStart;
    const ov = CG.overlayAwareOverscan(CG.DEFAULT_OVERSCAN_BARS, indicators.seriesCount());
    if (margin < 0.6 * ov) indicators.kickPrebuild(lg, series, dir, Math.abs(viewStart - prevVs));
  }
  if (onApplied) onApplied({ lg, slot, viewStart, viewEnd });  // owner post-hook (the editor refreshes its overlay)
  return true;
}
