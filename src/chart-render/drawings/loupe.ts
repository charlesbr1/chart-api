/**
 * Loupe / X-Ray (#71) — see a span of the chart at a FINER timeframe, in place.
 * UX spec: .scratch_review/DESIGN-loupe-ux-2026-06-11.md. Pure/headless engine type (registered in
 * types.js REGISTRY); the APP stamps the child-candle data onto the drawing (commit-time, no P1 —
 * user-annotations/loupe-data.js), this module only draws what is stamped.
 *
 * Data model: { kind:'loupe', p1:{bar,price}, p2:{bar,price}, tf?:string } — p1/p2 are the SPAN edges
 * (the prices ride along for the generic reducer/codec machinery; vertical fit is automatic). The span
 * renders over whole parent bars [round(min)−0.5, round(max)+0.5].
 *
 * Stamped child data (d._kids — APP-OWNED, never persisted; reading code must tolerate absence):
 *   { state:'ok',     tf, count, o,h,l,c:Float64Array, vol:Float64Array|null,
 *     kx:Float64Array (chart-series CONTINUOUS bar coord of each child's bucket CENTER),
 *     kw:number (child width in parent bars), note?:string (e.g. partial-coverage suffix) }
 *   { state:'loading', tf }                — base series being fetched; chip says so
 *   { state:'refused', reason:string }     — coverage/budget refusal; the chip prints WHY (honesty: a
 *                                            refusal is always written out, never silent)
 *
 * TWO presentation states, ONE visible rule (the chip prints it): children ≥ INLINE_MIN_PX wide render
 * IN PLACE over an opaque cover (« incrusté » — the chart gains local resolution; children tile their
 * parents exactly by construction of the aggregation), else the content ELEVATES into a magnified panel
 * tethered to the span by a trapezoid (« élevé ×k »).
 */

type Part = import('./types.js').Part;

/**
 * Render/hit-test context handed by scene.js (the subset the loupe reads). Coordinates are at the
 * render-time transform; `fmt` is the price formatter, hover/selectedId are the interaction ids (-1 = none).
 */
export interface LoupeCtx {
  barToX: (bar: number) => number;
  priceToY: (price: number) => number;
  xR: number;    // right plot edge (px)
  padX: number;  // left plot padding (px)
  fmt: (v: number) => string;
  hoverId: number;
  selectedId: number;
}

/** One span edge — a {bar, price} anchor (price rides along for the generic reducer/codec machinery). */
type LoupeAnchor = { bar: number; price: number };

/**
 * Stamped child-candle payload (d._kids — APP-OWNED, see the file header). Discriminated by `state`.
 * The 'ok' variant carries the parallel typed arrays + footprint; b0/b1 (when present) pin the epoch.
 */
type LoupeKids = (
  { state: 'ok', tf?: string, count: number, o: Float64Array, h: Float64Array, l: Float64Array, c: Float64Array,
    vol: Float64Array | null, kx: Float64Array, kw: number, note?: string, b0?: number, b1?: number }
  | { state: 'loading', tf?: string }
  | { state: 'refused', reason?: string }
);

/** A loupe drawing record (kind:'loupe'). `_kids` is the app-stamped child data (may be absent). */
export interface LoupeLine {
  id: number;
  kind?: string;
  type?: string;
  p1: LoupeAnchor;
  p2: LoupeAnchor;
  tf?: string;
  _kids?: LoupeKids;
}

/** The 'ok'-narrowed kids variant (the only one carrying drawable child arrays). */
type LoupeKidsOk = Extract<LoupeKids, { state: 'ok' }>;

/** Placement box of the magnified panel (élevé mode). */
type LoupePanel = { x: number; y: number; w: number; h: number; above: boolean };

/** Shared geometry derivation (band edges, mode, panel, chip rect) — the single source for render + hitTest. */
interface LoupeGeom {
  b0: number;
  b1: number;
  xL: number;
  xR: number;
  yTop: number;
  yBot: number;
  pHi: number;
  pLo: number;
  kids: LoupeKidsOk | null;
  mode: 'band' | 'inline' | 'panel';
  panel: LoupePanel | null;
  k: number;
  chip?: { x: number; y: number; w: number; h: number; text: string };
}

const INLINE_MIN_PX = 2;        // child width below this → elevate to the panel
const PANEL_TARGET_PX = 3;      // panel sizes itself toward ≥3px per child (capped by chart width)
const PANEL_MIN_H = 110, PANEL_MAX_H = 220;
const PANEL_GAP = 14;           // vertical gap between the span's price band and the panel
const VOL_H = 18;               // volume strip height inside the panel
const CHIP_H = 16, CHIP_PAD = 6, CHIP_CHAR_PX = 6.2;
const f1 = (v: number): number => (Math.round(v * 10) / 10);
const stateCls = (d: LoupeLine, ctx: LoupeCtx, base: string): string => base + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : ''));

/** Whole-parent-bar span (rounded, ordered). */
export function loupeSpan(d: LoupeLine): { b0: number, b1: number } {
  const a = Math.round(Math.min(d.p1.bar, d.p2.bar)), b = Math.round(Math.max(d.p1.bar, d.p2.bar));
  return { b0: a, b1: b };
}

/**
 * Chip text for the current state — ONE string, shared by render + hit-test (geometry follows it).
 */
function chipText(d: LoupeLine, kids: LoupeKids | undefined | null, mode: string, k: number): string {
  if (!kids) return '…';
  if (kids.state === 'loading') return '… chargement ' + (kids.tf || '').toUpperCase();
  if (kids.state === 'refused') return kids.reason || 'indisponible';
  let base = (kids.tf || '').toUpperCase() + (mode === 'inline' ? ' · incrusté' : ' · élevé ×' + k) + ' · ' + kids.count;
  if (kids.note) base += ' · ' + kids.note;
  if (kids.vol === null) base += ' · vol indispo';   // honesty: the missing volume strip is SAID, not silent
  return base;
}

/**
 * The ONE geometry derivation shared by render() and hitTest() (and mirrored by the app bridge via this
 * very import) — band, mode, panel placement, chip rect. Pure; never touches the DOM.
 */
export function loupeGeom(d: LoupeLine, ctx: LoupeCtx): LoupeGeom {
  const { b0, b1 } = loupeSpan(d);
  const xL = ctx.barToX(b0 - 0.5), xR = ctx.barToX(b1 + 0.5);
  // children are drawn ONLY while they belong to the CURRENT span (kids.b0/b1 stamped at compute time):
  // mid-drag the band slides freely (clean rubber-band) and the settle re-stamp brings them back —
  // stale children pinned to their old epochs would visually detach from the moving band otherwise.
  const k0 = d._kids;
  const kids = k0 && k0.state === 'ok' && k0.count > 0 && (k0.b0 === undefined || (k0.b0 === b0 && k0.b1 === b1)) ? k0 : null;
  // span price band: from the children's true high/low when stamped, else from the edge anchors
  let pHi, pLo;
  if (kids) {
    pHi = -Infinity; pLo = Infinity;
    for (let i = 0; i < kids.count; i++) { if (kids.h[i] > pHi) pHi = kids.h[i]; if (kids.l[i] < pLo) pLo = kids.l[i]; }
  } else { pHi = Math.max(d.p1.price, d.p2.price); pLo = Math.min(d.p1.price, d.p2.price); }
  // band edges (6px breathing room) — min/max so the geometry never degenerates if a host hands a
  // non-inverted price scale (screen scales are inverted; headless mocks may not be)
  const ya = ctx.priceToY(pHi), yb = ctx.priceToY(pLo);
  const yTop = Math.min(ya, yb) - 6, yBot = Math.max(ya, yb) + 6;
  const g: LoupeGeom = { b0, b1, xL, xR, yTop, yBot, pHi, pLo, kids, mode: 'band', panel: null, k: 1 };
  if (kids) {
    const childW = (xR - xL) / kids.count;
    if (childW >= INLINE_MIN_PX) g.mode = 'inline';
    else {
      g.mode = 'panel';
      const maxW = (ctx.xR - ctx.padX) - 16;
      const w = Math.min(maxW, Math.max(xR - xL, kids.count * PANEL_TARGET_PX));
      let x = (xL + xR) / 2 - w / 2;                                   // centered on the span…
      x = Math.max(ctx.padX + 8, Math.min(ctx.xR - 8 - w, x));         // …clamped into the plot
      const h = Math.max(PANEL_MIN_H, Math.min(PANEL_MAX_H, (yBot - yTop) * 1.2));
      // above the band when there is room, else below (deterministic — no flicker while panning)
      const above = yTop - PANEL_GAP - h >= 8;
      const y = above ? yTop - PANEL_GAP - h : yBot + PANEL_GAP;
      g.panel = { x, y, w, h, above };
      g.k = Math.round((w / Math.max(1, xR - xL)) * 10) / 10;
    }
  }
  const text = chipText(d, d._kids, g.mode, g.k);
  const cw = Math.max(36, text.length * CHIP_CHAR_PX + CHIP_PAD * 2);
  const chipX = g.mode === 'panel' ? (g.panel as LoupePanel).x + 4 : xL;
  const chipY = g.mode === 'panel' ? (g.panel as LoupePanel).y + 4 : Math.max(8, yTop - CHIP_H - 4);
  g.chip = { x: chipX, y: chipY, w: cw, h: CHIP_H, text };
  return g;
}

/**
 * Tile the child candles into `parts` (wick line + body rect each). Pure layout — coords come from the callers.
 * xOf = child center x (px); wPx = child slot width (px); yOf = price→y (px).
 */
function pushCandles(parts: Part[], kids: LoupeKidsOk, xOf: (i: number) => number, wPx: number, yOf: (p: number) => number, group: string): void {
  const bw = Math.max(1, wPx * 0.7);
  for (let i = 0; i < kids.count; i++) {
    const up = kids.c[i] >= kids.o[i];
    const cls = up ? 'lp-up' : 'lp-dn';
    const cx = xOf(i);
    const yH = yOf(kids.h[i]), yL = yOf(kids.l[i]);
    const yO = yOf(kids.o[i]), yC = yOf(kids.c[i]);
    const bTop = Math.min(yO, yC), bH = Math.max(1, Math.abs(yC - yO));
    parts.push({ key: 'w' + i, tag: 'line', group, cls: 'lp-wick ' + cls, attrs: { x1: f1(cx), y1: f1(yH), x2: f1(cx), y2: f1(yL) } });
    parts.push({ key: 'b' + i, tag: 'rect', group, cls, attrs: { x: f1(cx - bw / 2), y: f1(bTop), width: f1(bw), height: f1(bH) } });
  }
}

export const loupe = {
  // CULL EXEMPTION: the élevé panel + chip are SCREEN-space chrome that can sit hundreds of px away from
  // the band's data-space bbox (the panel clamps into the viewport even when the span scrolls half off) —
  // a data-space extent would cull the loupe while its panel is still visible. Loupes are FEW per chart
  // (each costs a budget of children), so always-render is cheaper than a wrong vanish: infinite (no bar
  // cull) + an unbounded price band (no price cull).
  infinite: true,
  barExtent(d: LoupeLine): { b0: number, b1: number } { const s = loupeSpan(d); return { b0: s.b0, b1: s.b1 }; },
  priceExtent(): { p0: number, p1: number } { return { p0: -1e15, p1: 1e15 }; },
  // LOD size = the loupe's visible FOOTPRINT: the span width — or the (≥3px/child) panel width when the
  // content elevates, so zooming out never silently fades the very loupes whose panel is the readable part.
  screenSize(d: LoupeLine, ctx: LoupeCtx): number {
    const s = loupeSpan(d);
    const spanPx = Math.abs(ctx.barToX(s.b1 + 0.5) - ctx.barToX(s.b0 - 0.5));
    const k = d._kids;
    return (k && k.state === 'ok' && k.count > 0) ? Math.max(spanPx, k.count * PANEL_TARGET_PX) : spanPx;
  },
  render(d: LoupeLine, ctx: LoupeCtx): Part[] {
    const g = loupeGeom(d, ctx);
    const parts: Part[] = [];
    // the span band — always present (it IS the drawing while data loads / refuses)
    parts.push({ key: 'band', tag: 'rect', group: 'pan', cls: stateCls(d, ctx, 'user-loupe-band'),
      attrs: { x: f1(g.xL), y: f1(g.yTop), width: f1(g.xR - g.xL), height: f1(Math.max(2, g.yBot - g.yTop)) } });
    if (g.kids && g.mode === 'inline') {
      const kids = g.kids;   // narrow once; the const stays non-null inside the xOf/yOf closures
      // cover the parent candles, then dissolve them into their children, in place
      parts.push({ key: 'cover', tag: 'rect', group: 'pan', cls: 'user-loupe-cover',
        attrs: { x: f1(g.xL), y: f1(g.yTop), width: f1(g.xR - g.xL), height: f1(g.yBot - g.yTop) } });
      // width from the child's TRUE footprint (kw in parent bars), not from count — partial coverage
      // yields fewer children than slots and count-based widths would overlap their neighbours
      const wPx = (g.xR - g.xL) * kids.kw / ((g.b1 + 0.5) - (g.b0 - 0.5));
      pushCandles(parts, kids, (i) => ctx.barToX(kids.kx[i]), wPx, (p) => ctx.priceToY(p), 'pan');
    } else if (g.kids && g.mode === 'panel') {
      const kids = g.kids;   // narrow once; the const stays non-null inside the xOf/yOf closures
      const P = (g.panel as LoupePanel);   // mode==='panel' ⟺ panel set (loupeGeom co-sets them)
      // tether: span band edge → panel edge (the lens metaphor)
      const ty = P.above ? g.yTop : g.yBot, py = P.above ? P.y + P.h : P.y;
      parts.push({ key: 'trap', tag: 'polygon', group: 'pan', cls: 'user-loupe-trap',
        attrs: { points: `${f1(g.xL)},${f1(ty)} ${f1(g.xR)},${f1(ty)} ${f1(P.x + P.w)},${f1(py)} ${f1(P.x)},${f1(py)}` } });
      parts.push({ key: 'panel', tag: 'rect', group: 'pan', cls: stateCls(d, ctx, 'user-loupe-panel'),
        attrs: { x: f1(P.x), y: f1(P.y), width: f1(P.w), height: f1(P.h), rx: 5 } });
      // y-fit inside the panel (linear over the children's range; volume strip reserved at the bottom)
      const vol = kids.vol;   // Float64Array|null — guarding on this (not the hasVol flag) keeps it narrowed below
      const hasVol = !!vol;
      const priceH = P.h - 10 - (hasVol ? VOL_H + 4 : 0);
      const pSpan = Math.max(1e-12, g.pHi - g.pLo);
      const yOf = (p: number) => P.y + 5 + (g.pHi - p) / pSpan * priceH;
      // x by TIME inside the panel (gaps preserved): child center mapped from its chart-bar coordinate
      const bSpan = (g.b1 + 0.5) - (g.b0 - 0.5);
      const xOf = (i: number) => P.x + ((kids.kx[i] - (g.b0 - 0.5)) / bSpan) * P.w;
      const wPx = (kids.kw / bSpan) * P.w;
      pushCandles(parts, kids, xOf, wPx, yOf, 'pan');
      if (vol) {
        let vMax = 0;
        for (let i = 0; i < kids.count; i++) if (vol[i] > vMax) vMax = vol[i];
        if (vMax > 0) {
          const vy = P.y + P.h - 4, bw = Math.max(1, wPx * 0.7);
          for (let i = 0; i < kids.count; i++) {
            const vh = (vol[i] / vMax) * VOL_H;
            if (vh < 0.5) continue;
            parts.push({ key: 'v' + i, tag: 'rect', group: 'pan', cls: 'lp-vol', attrs: { x: f1(xOf(i) - bw / 2), y: f1(vy - vh), width: f1(bw), height: f1(vh) } });
          }
        }
      }
      // min/max labels on the panel's right edge — the honest scale of the magnified view
      parts.push({ key: 'lhi', tag: 'text', group: 'pan', cls: 'user-loupe-label', attrs: { x: f1(P.x + P.w - 4), y: f1(P.y + 12), 'text-anchor': 'end' }, text: ctx.fmt(g.pHi) });
      parts.push({ key: 'llo', tag: 'text', group: 'pan', cls: 'user-loupe-label', attrs: { x: f1(P.x + P.w - 4), y: f1(P.y + P.h - (hasVol ? VOL_H + 8 : 6)), 'text-anchor': 'end' }, text: ctx.fmt(g.pLo) });
    }
    // the chip — state + rule, ALWAYS written out (loading / refusal included)
    parts.push({ key: 'chipbg', tag: 'rect', group: 'pan', cls: 'user-loupe-chip', attrs: { x: f1((g.chip as NonNullable<LoupeGeom['chip']>).x), y: f1((g.chip as NonNullable<LoupeGeom['chip']>).y), width: f1((g.chip as NonNullable<LoupeGeom['chip']>).w), height: f1((g.chip as NonNullable<LoupeGeom['chip']>).h), rx: 8 } });
    parts.push({ key: 'chiptx', tag: 'text', group: 'pan', cls: 'user-loupe-chip-text', attrs: { x: f1((g.chip as NonNullable<LoupeGeom['chip']>).x + CHIP_PAD), y: f1((g.chip as NonNullable<LoupeGeom['chip']>).y + 11.5) }, text: (g.chip as NonNullable<LoupeGeom['chip']>).text });
    if (ctx.hoverId === d.id || ctx.selectedId === d.id) {
      const my = (g.yTop + g.yBot) / 2;
      parts.push({ key: 'a1', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(g.xL), cy: f1(my), r: 5 } });
      parts.push({ key: 'a2', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: f1(g.xR), cy: f1(my), r: 5 } });
    }
    return parts;
  },
  // chip → 'chip' (the app cycles the timeframe); span edges → p1/p2 (resize — mapped to whichever
  // anchor holds that side); band/panel body → 'line' (move). Outside → null (interior of the PLOT
  // around the band stays click-through).
  hitTest(d: LoupeLine, px: number, py: number, ctx: LoupeCtx): string | null {
    const g = loupeGeom(d, ctx);
    const c = (g.chip as NonNullable<LoupeGeom['chip']>);   // loupeGeom always sets chip last
    if (px >= c.x - 2 && px <= c.x + c.w + 2 && py >= c.y - 2 && py <= c.y + c.h + 2) return 'chip';
    const inBandY = py >= g.yTop - 6 && py <= g.yBot + 6;
    const leftPart = d.p1.bar <= d.p2.bar ? 'p1' : 'p2';
    const rightPart = leftPart === 'p1' ? 'p2' : 'p1';
    if (inBandY && Math.abs(px - g.xL) <= 6) return leftPart;
    if (inBandY && Math.abs(px - g.xR) <= 6) return rightPart;
    if (g.panel) {
      const P = g.panel;
      if (px >= P.x && px <= P.x + P.w && py >= P.y && py <= P.y + P.h) return 'line';
    }
    if (px >= g.xL && px <= g.xR && py >= g.yTop && py <= g.yBot) return 'line';
    return null;
  },
};
