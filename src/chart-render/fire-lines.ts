/**
 * Fire-effect line resolution for the CHART (chart/index.js) — the pure, headless data half of the WebGL
 * flame (fire-effect.js). Given a burning drawing + a projection ctx, it returns the on-screen SEGMENT(S)
 * the flame runs along, in the svg's client-pixel space. fire-effect.js renders the flame; this decides
 * WHERE.
 *
 * It mirrors the games' inline resolveLines (training.js) for trendline/hline — identical paletteId + segment
 * for a non-extended line, so porting fire to the chart changes nothing for those — and ADDS three things the
 * chart needs that the games never hit:
 *   • the LINE FAMILY: a ray / extended line is kind:'trendline' with a 1e5px overshoot (lineFamilyDraw), so
 *     the raw endpoints would spread the flame over a giant invisible segment. Each segment is CLIPPED to the
 *     visible pane (Liang-Barsky) → the flame follows the on-screen part of the ray.
 *   • PEN / surligneur: a freehand stroke → a BOUNDED set of simplified segments (evenly index-sampled to
 *     <= FIRE_PEN_MAX_SEG) so one scribble can't exhaust the engine's MAX_LINES budget.
 *   • TEXT: the label's first-line BASELINE → a single segment (a burning underline).
 *
 * The games/training page and the chart both import buildFireItems / FIRE_KINDS directly from this
 * module — no window bridge, zero duplication.
 *
 * PURE: no DOM, no globals (the velocity tracker takes nowMs in). Tests: chart-render/fire-lines.test.mjs.
 *
 * ctx: { barToX(bar)->x, priceToY(price)->y, padX, xR, padT, chartH, pitch }  (all client px; pitch = px/bar)
 */
import { lineFamilyDraw, textFontPx, textBox } from './drawings/types.ts';

interface Pt { x: number; y: number; }
interface Seg { x1: number; y1: number; x2: number; y2: number; }

/** The projection ctx (see the module header) — all client px; pitch = px/bar. */
interface FireCtx {
  barToX: (bar: number) => number;
  priceToY: (price: number) => number;
  padX: number;
  xR: number;
  padT: number;
  chartH: number;
  pitch: number;
}

/** The burning-drawing fields this module reads/writes (a subset of the user-annotations drawing). */
interface FireLine {
  kind: string;
  burning?: boolean;
  price?: number;
  bar?: number;
  p1?: unknown;
  p2?: unknown;
  points?: Array<{ bar: number; price: number }>;
  fireColor?: string | null;
  fireIntensity?: number;
  _fireSeed?: number;
  _lastPaletteId?: number;
  // velocity-EMA state, mutated in place (fireVelocity)
  _fvLastT?: number; _fvLastCx?: number; _fvLastCy?: number;
  _fvFastX?: number; _fvFastY?: number; _fvSlowX?: number; _fvSlowY?: number;
}

/** The live chartCoords fields buildFireItems reads directly. A caller may thread a WIDER coords type
 *  (training's ChartCoords / the chart main-adapter's MainCoords) — buildFireItems is generic over it so
 *  the SAME object it passes back into main.barToX/priceToY keeps its full type. */
interface ChartCoords {
  padX: number; padR: number; padT: number; chartH: number;
  svg: { clientWidth: number };
}

/** The chart main-adapter projection (barToX/priceToY take the live coords `C` the caller threads through). */
interface MainAdapter<C extends ChartCoords> {
  barToX: (coords: C, bar: number) => number;
  priceToY: (coords: C, pr: number) => number;
}

// Kinds that can carry a flame. ray/xline/arrow are kind:'trendline'; surligneur is kind:'pen' → both covered.
export const FIRE_KINDS = new Set(['trendline', 'hline', 'pen', 'text']);
export const FIRE_PEN_MAX_SEG = 8;    // a burning stroke emits at most this many segments (MAX_LINES=16 budget guard)
export const FIRE_PEN_SEG_PX = 90;    // adaptive target: ~one fire segment per this many on-screen px of stroke

// Equal-arc-length resample of a screen-space polyline to <= maxSeg segments → K+1 sample points. SCREEN space
// (bar/price units are incommensurable; px arc-length is the only uniform metric, and it is translation-
// equivariant so the flame ribbon stays ATTACHED to a dragged stroke). Adaptive K (~len/targetPx), capped.
// Allocation-light: a single output array of K+1 points, no O(N) scratch. Pure. (Replaces the old crude
// index-sampling, which ignored point density → uneven on-screen segments.)
export function resampleScreen(xy: Pt[], maxSeg = FIRE_PEN_MAX_SEG, targetPx = FIRE_PEN_SEG_PX): Pt[] {
  const n = xy.length;
  if (n < 2) return xy.slice();
  let total = 0;
  for (let i = 1; i < n; i++) total += Math.hypot(xy[i].x - xy[i - 1].x, xy[i].y - xy[i - 1].y);
  if (!(total > 1)) return [xy[0], xy[n - 1]];
  const cap = maxSeg >= 1 ? Math.floor(maxSeg) : FIRE_PEN_MAX_SEG;
  const tgt = targetPx > 0 ? targetPx : FIRE_PEN_SEG_PX;
  const K = Math.max(1, Math.min(cap, Math.max(1, Math.round(total / tgt)), n - 1));
  const out = [xy[0]];
  let j = 1, acc = 0, segLen = Math.hypot(xy[1].x - xy[0].x, xy[1].y - xy[0].y);
  for (let k = 1; k < K; k++) {
    const target = (total * k) / K;
    while (j < n - 1 && acc + segLen < target) { acc += segLen; j++; segLen = Math.hypot(xy[j].x - xy[j - 1].x, xy[j].y - xy[j - 1].y); }
    const f = segLen > 1e-9 ? (target - acc) / segLen : 0;
    out.push({ x: xy[j - 1].x + (xy[j].x - xy[j - 1].x) * f, y: xy[j - 1].y + (xy[j].y - xy[j - 1].y) * f });
  }
  out.push(xy[n - 1]);
  return out;
}

// Liang–Barsky: clip the segment (x1,y1)-(x2,y2) to the rect [xmin,ymin,xmax,ymax]. Returns the clipped
// endpoints, or null when the segment lies fully outside (so an off-pane ray/stroke part carries no flame).
export function clipSegmentToRect(x1: number, y1: number, x2: number, y2: number, xmin: number, ymin: number, xmax: number, ymax: number): Seg | null {
  if (!(Number.isFinite(x1) && Number.isFinite(y1) && Number.isFinite(x2) && Number.isFinite(y2))) return null;
  let t0 = 0, t1 = 1;
  const dx = x2 - x1, dy = y2 - y1;
  const p = [-dx, dx, -dy, dy];
  const q = [x1 - xmin, xmax - x1, y1 - ymin, ymax - y1];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) { if (q[i] < 0) return null; }          // parallel to this edge AND outside it
    else {
      const r = q[i] / p[i];
      if (p[i] < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
      else { if (r < t0) return null; if (r < t1) t1 = r; }
    }
  }
  return { x1: x1 + t0 * dx, y1: y1 + t0 * dy, x2: x1 + t1 * dx, y2: y1 + t1 * dy };
}

// paletteId (0 red … 0.52 neutral/orange … 1 green) from the screen slope — VERBATIM from the games'
// trendline branch so a chart trendline burns with the identical colour it does in training.
export function slopePaletteId(dx: number, dy: number): number {
  const slope = -dy / Math.max(Math.abs(dx), 1);
  return slope >= 0 ? 0.52 + 0.48 * Math.tanh(slope * 3.0) : 0.52 + 0.52 * Math.tanh(slope * 5.0);
}

const len2 = (s: Seg) => (s.x2 - s.x1) * (s.x2 - s.x1) + (s.y2 - s.y1) * (s.y2 - s.y1);

/** On-screen flame segments for a burning drawing (empty when off-pane / unsupported / degenerate). */
export function fireSegmentsFor(line: FireLine, ctx: FireCtx) {
  const { barToX, priceToY, padX, xR, padT, chartH } = ctx;
  const yTop = padT, yBot = padT + chartH;
  if (line.kind === 'hline') {
    const y = priceToY(line.price ?? NaN);                  // absent price → NaN → caught by the finite-guard below (no flame)
    if (!Number.isFinite(y)) return [];
    const seg = clipSegmentToRect(padX, y, xR, y, padX, yTop, xR, yBot);
    return seg ? [{ x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2, paletteId: 0.52, fadeStart: 1, fadeEnd: 1, sOffset: 0 }] : [];
  }
  if (line.kind === 'trendline') {
    if (!line.p1 || !line.p2) return [];
    const g = lineFamilyDraw(ctx, line);                    // drawn endpoints (extended for a ray/xline)
    const seg = clipSegmentToRect(g.x1, g.y1, g.x2, g.y2, padX, yTop, xR, yBot);
    if (!seg || len2(seg) < 4) return [];
    return [{ x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2, paletteId: slopePaletteId(g.ax2 - g.ax1, g.ay2 - g.ay1), fadeStart: 1, fadeEnd: 1, sOffset: 0 }];
  }
  if (line.kind === 'pen') {
    const pts = Array.isArray(line.points) ? line.points : [];
    if (pts.length < 2) return [];
    const xy = [];
    for (const p of pts) { const x = barToX(p.bar), y = priceToY(p.price); if (Number.isFinite(x) && Number.isFinite(y)) xy.push({ x, y }); }   // drop non-finite projections
    if (xy.length < 2) return [];
    const s = resampleScreen(xy), K = s.length - 1;          // equal-arc-length, capped (vs the old crude index-sample)
    const out = [];
    let arc = 0;                                             // cumulative SCREEN arc-length to the current segment's start
    for (let i = 0; i < K; i++) {
      const a = s[i], b = s[i + 1];
      const sOffset = arc;
      arc += Math.hypot(b.x - a.x, b.y - a.y);
      const seg = clipSegmentToRect(a.x, a.y, b.x, b.y, padX, yTop, xR, yBot);
      if (!seg || len2(seg) < 1) continue;
      // per-segment slope palette (the colour flows along the curve). fadeStart/fadeEnd is a boolean {0,1}:
      // a stroke's TRUE ends (1) fade smoothly + bleed 50px; INTERNAL joints (0) do NEITHER, so the abutting
      // segments hand off without overlap — col (additive) isn't double-counted (no over-bright band) and
      // alpha (a per-segment MAX, not a sum) doesn't dip (no dark notch). The hand-off is seamless because
      // sOffset = arc-length to the segment start keeps the shader noise field CONTINUOUS across joints (and
      // the palette + h-profile match), so both sides of a joint render alike. One per-stroke seed → no tiling.
      out.push({ x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2, paletteId: slopePaletteId(b.x - a.x, b.y - a.y), fadeStart: i === 0 ? 1 : 0, fadeEnd: i === K - 1 ? 1 : 0, sOffset });
    }
    return out;
  }
  if (line.kind === 'text') {
    const pitch = ctx.pitch > 0 ? ctx.pitch : (barToX(1) - barToX(0));
    const xr = barToX(line.bar ?? NaN), yr = priceToY(line.price ?? NaN);   // absent anchor → NaN → caught by the finite-guard below
    if (!Number.isFinite(xr) || !Number.isFinite(yr)) return [];
    const box = textBox(line, xr, yr, textFontPx(line, pitch));   // first-line baseline sits at yr
    const seg = clipSegmentToRect(box.x0, yr, box.x0 + box.w, yr, padX, yTop, xR, yBot);
    return seg && len2(seg) >= 1 ? [{ x1: seg.x1, y1: seg.y1, x2: seg.x2, y2: seg.y2, paletteId: 0.52, fadeStart: 1, fadeEnd: 1, sOffset: 0 }] : [];
  }
  return [];
}

// Flame inertia: an EMA of the line-centre velocity (fast + slow), so the flame leans when the drawing is
// dragged/panned and settles when it stops. Mirrors the games' updateLineVel but takes nowMs in (pure +
// testable) and keys its state under _fv* (distinct from the games' _vel* — a line lives on one surface).
export function fireVelocity(line: FireLine, cx: number, cy: number, nowMs: number) {
  const dt = line._fvLastT ? Math.min((nowMs - line._fvLastT) / 1000, 0.1) : 0;
  if (dt > 0.001 && line._fvLastCx != null) {
    // invariant: _fvLastCx/_fvLastCy/_fvLastT are written as a unit (below) — a prior _fvLastCx ⟹ a prior _fvLastCy.
    const ivx = (cx - line._fvLastCx) / dt, ivy = (cy - line._fvLastCy!) / dt;
    line._fvFastX = (line._fvFastX || 0) * 0.70 + ivx * 0.30;
    line._fvFastY = (line._fvFastY || 0) * 0.70 + ivy * 0.30;
    line._fvSlowX = (line._fvSlowX || 0) * 0.90 + ivx * 0.10;
    line._fvSlowY = (line._fvSlowY || 0) * 0.90 + ivy * 0.10;
  }
  line._fvLastCx = cx; line._fvLastCy = cy; line._fvLastT = nowMs;
  return { fx: line._fvFastX || 0, fy: line._fvFastY || 0, sx: line._fvSlowX || 0, sy: line._fvSlowY || 0 };
}

// The CLIP-INDEPENDENT velocity anchor for a line — drives the flame lean (fireVelocity). It must be STABLE
// frame-to-frame: segs[0]'s midpoint jitters when a leading segment is clipped at the pane edge during a pan,
// which would jolt the flame. So read the line's own data anchors (pre-clip), not the resolved segments. Pure.
export function fireCenter(line: FireLine, ctx: FireCtx) {
  const { barToX, priceToY, padX, xR } = ctx;
  const fin = (x: number, y: number) => (Number.isFinite(x) && Number.isFinite(y));
  if (line.kind === 'hline') { const y = priceToY(line.price ?? NaN); return Number.isFinite(y) ? { x: (padX + xR) / 2, y } : null; }
  if (line.kind === 'trendline') { if (!line.p1 || !line.p2) return null; const g = lineFamilyDraw(ctx, line); return fin(g.ax1, g.ay1) && fin(g.ax2, g.ay2) ? { x: (g.ax1 + g.ax2) / 2, y: (g.ay1 + g.ay2) / 2 } : null; }
  if (line.kind === 'pen') { const p = Array.isArray(line.points) ? line.points : []; if (p.length < 2) return null; const x0 = barToX(p[0].bar), y0 = priceToY(p[0].price), x1 = barToX(p[p.length - 1].bar), y1 = priceToY(p[p.length - 1].price); return (fin(x0, y0) && fin(x1, y1)) ? { x: (x0 + x1) / 2, y: (y0 + y1) / 2 } : null; }
  if (line.kind === 'text') { const x = barToX(line.bar ?? NaN), y = priceToY(line.price ?? NaN); return fin(x, y) ? { x, y } : null; }
  return null;
}

// Build the FireEffect resolveLines items for every burning line on a chart. `coords` is the live chartCoords;
// `main` is the chart's main-adapter (barToX/priceToY); `lines` is the UA line set; `nowMs` from the caller.
// One velocity per line (from its STABLE data-anchor centre); a multi-segment pen shares it across its segments.
export function buildFireItems<C extends ChartCoords>(lines: FireLine[], coords: C, main: MainAdapter<C>, nowMs: number) {
  if (!coords || !Array.isArray(lines)) return [];
  const ctx = {
    barToX: (bar: number) => main.barToX(coords, bar),
    priceToY: (pr: number) => main.priceToY(coords, pr),
    padX: coords.padX, xR: coords.svg.clientWidth - coords.padR, padT: coords.padT, chartH: coords.chartH,
    pitch: main.barToX(coords, 1) - main.barToX(coords, 0),
  };
  const items = [];
  for (const line of lines) {
    if (!line || !line.burning) continue;
    const segs = fireSegmentsFor(line, ctx);
    const vc = fireCenter(line, ctx);                                    // stable, clip-independent velocity anchor
    if (!segs.length) {
      // burning but OFF-SCREEN (panned out / hline off the price band) → emit a non-drawing sentinel so the
      // fire-effect render still advances the lifecycle + keeps the rAF alive (so the flame reappears on pan-
      // back, and an extinguish completes on time). Keep the velocity EMA current so re-entry doesn't jolt.
      if (vc) fireVelocity(line, vc.x, vc.y, nowMs);
      items.push({ line, offscreen: true });
      continue;
    }
    const fireColor = line.fireColor || null;
    const fiv = line.fireIntensity;
    const fireIntensity = fiv != null ? (fiv <= 0.5 ? 0.4 + 1.2 * fiv : 1.0 + 2.0 * (fiv - 0.5)) : 1.0;
    const m = segs[0];
    const v = fireVelocity(line, vc ? vc.x : (m.x1 + m.x2) / 2, vc ? vc.y : (m.y1 + m.y2) / 2, nowMs);
    line._lastPaletteId = m.paletteId;   // read by LineSettings' auto fire-colour preview
    // ONE per-STROKE seed (NOT per-segment): the shader noise is made continuous across joints via sOffset, so a
    // shared seed gives a seamless, non-tiling ribbon. Single-segment kinds: sOffset 0 + seed → byte-identical.
    const seed = line._fireSeed || 0;
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      items.push({ line, x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, paletteId: s.paletteId, fireColor, fireIntensity, vx: v.fx, vy: v.fy, vxSlow: v.sx, vySlow: v.sy, seed, sOffset: s.sOffset || 0, fadeStart: s.fadeStart, fadeEnd: s.fadeEnd });
    }
  }
  return items;
}
