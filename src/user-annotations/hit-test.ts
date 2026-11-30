/**
 * Pure geometry helpers for user-annotations hit testing. No DOM, no
 * module-level state — callers pass coord helpers explicitly so each
 * function is unit-testable in isolation.
 *
 * helpers shape: { barToX(c, bar) → x, priceToY(c, price) → y, fibLevels }
 * (fibLevels required only when called for line.kind === 'fib').
 */
import { textFontPx, textBox, REGISTRY as ENGINE, lineFamilyDraw } from '../chart-render/drawings/types.ts';
import type { Drawing, DrawCtx } from '../chart-render/drawings/types.ts';
import type { ChartCoords } from '../chart-render/chart-coords.ts';

/** One fib aux-level descriptor (the bridge reads `ratio`; the others ride along from the shared FIB_AUX_LEVELS). */
type FibLevel = { ratio: number, label?: string, cls?: string, key?: boolean };

/**
 * Coord helpers handed in by the event layer (events.ts `_hitHelpers`). Unlike the engine's DrawCtx the two
 * projections take the chartCoords `c` as their FIRST arg (`_main.barToX(c, bar)`), so the bridge can re-bind
 * them per chart. `fibLevels` is required only for line.kind==='fib' erase; `fmt` only shapes a readout box width.
 */
type Helpers = {
  barToX: (c: ChartCoords, bar: number) => number,
  priceToY: (c: ChartCoords, price: number) => number,
  fibLevels?: FibLevel[],
  fmt?: (v: number) => string,
};

/** endpointHit's result: the hit part (null = miss) plus the two RAW anchor coords (the unchanged contract). */
type EndpointHit = { part: string | null, x1: number, y1: number, x2: number, y2: number };

/**
 * The single capability engineHit needs off a REGISTRY entry. METHOD shorthand (bivariant param check) is
 * deliberate: some engine entries narrow `d`/`ctx` to their own line/ctx shape (e.g. loupe's LoupeLine/LoupeCtx),
 * which the uniform contract still drives with an opaque Drawing — exactly the scene.ts seam, where the registry
 * is received as Record<string, RegistryEntry> and `.hitTest(d,…)` is called with a Drawing.
 */
type HitTestable = { hitTest(d: Drawing, px: number, py: number, ctx: DrawCtx): string | null };

// Loupe + measure: the ENGINE hitTest is reused VERBATIM through a tiny ctx adapter (no duplicated
// geometry — loupeGeom/measureBox are the single sources for chip/edges/box, so the bridge can't drift
// from the render). xR/padX come from the chartCoords `c` (panel/box clamps must match the render's);
// fmt only shapes the readout text length (box width) — String matches the default closely enough and
// the box test pads ±0 anyway (the engine render runs with the real fmt).
function engineHit(type: HitTestable, c: ChartCoords, line: Drawing, lx: number, ly: number, helpers: Helpers): string | null {
  const ctx = {
    barToX: (bar: number) => helpers.barToX(c, bar),
    priceToY: (p: number) => helpers.priceToY(c, p),
    xR: (c.svg ? c.svg.clientWidth : 0) - (c.padR || 0),
    padX: c.padX || 0,
    padT: c.padT, chartH: c.chartH,   // #95/#12: clampBoxY (in qfibBox/measureBox) flips/clamps the readout card near a pane edge ONLY when these are finite — without them the hit-target sat at the unclamped y (a near-edge card click could miss)
    fmt: helpers.fmt || String,
    hoverId: -1, selectedId: -1,
  };
  // The adapter is a DELIBERATE subset of DrawCtx: these kinds' hitTests read only the projections + xR/padX/
  // padT/chartH/fmt (the readout-box clamp), never `slot` (LOD merge-cell only) or `view` (render-only). The
  // cast pins the engine contract while keeping the runtime object byte-identical to the legacy bridge.
  return type.hitTest(line, lx, ly, ctx as DrawCtx);
}

// Screen-bbox hit for a text label, reusing the engine's shared sizing/bbox helpers (no duplicated
// math). Candle pitch (px/bar) = barToX(c,1)-barToX(c,0); the box scales with it exactly like render.
function textHit(c: ChartCoords, line: Drawing, lx: number, ly: number, helpers: Helpers): boolean {
  const { barToX, priceToY } = helpers;
  const fs = textFontPx(line, barToX(c, 1) - barToX(c, 0));
  const b = textBox(line, barToX(c, line.bar), priceToY(c, line.price), fs);
  return (lx >= b.x0 - 2 && lx <= b.x0 + b.w + 2 && ly >= b.top - 2 && ly <= b.top + b.h + 2);
}

export function distPointToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const A = px - x1, B = py - y1;
  const C = x2 - x1, D = y2 - y1;
  const lenSq = C * C + D * D;
  let t = lenSq > 0 ? (A * C + B * D) / lenSq : -1;
  t = Math.max(0, Math.min(1, t));
  const xx = x1 + t * C, yy = y1 + t * D;
  return Math.hypot(px - xx, py - yy);
}

// Line family (ray / extended line): hover/erase must test the DRAWN segment, which runs FAR px past the
// pane for a ray/xline. Reuse the engine's lineFamilyDraw VERBATIM (single source — no mirrored copy to
// drift) via a tiny ctx adapter; g.ax* are the raw anchors (handles + the fib level test + drag deltas read
// these), g.x* the extended draw endpoints (the segment hit). A line with no extend flags → anchors verbatim.
export function endpointHit(c: ChartCoords, line: Drawing, lx: number, ly: number, helpers: Helpers): EndpointHit {
  const { barToX, priceToY } = helpers;
  const g = lineFamilyDraw({ barToX: (bar: number) => barToX(c, bar), priceToY: (p: number) => priceToY(c, p) }, line);
  const out = { x1: g.ax1, y1: g.ay1, x2: g.ax2, y2: g.ay2 };   // returned coords are the ANCHORS (unchanged contract)
  if (Math.hypot(lx - g.ax1, ly - g.ay1) <= 9) return { part: 'p1', ...out };
  if (Math.hypot(lx - g.ax2, ly - g.ay2) <= 9) return { part: 'p2', ...out };
  if (distPointToSegment(lx, ly, g.x1, g.y1, g.x2, g.y2) <= 6) return { part: 'line', ...out };
  return { part: null, ...out };
}

// Rect / range box: corners (p1/p2, ≤9px) → resize; any of the 4 EDGES (≤6px) → move; interior → null
// (click-through). MUST mirror REGISTRY.rect.hitTest in chart-render/drawings/types.ts (this is the bridge
// hit-test the live event layer uses; the registry one is used by the standalone scene).
function rectHit(c: ChartCoords, line: Drawing, lx: number, ly: number, helpers: Helpers): string | null {
  const { barToX, priceToY } = helpers;
  const x1 = barToX(c, line.p1.bar), y1 = priceToY(c, line.p1.price);
  const x2 = barToX(c, line.p2.bar), y2 = priceToY(c, line.p2.price);
  if (Math.hypot(lx - x1, ly - y1) <= 9) return 'p1';
  if (Math.hypot(lx - x2, ly - y2) <= 9) return 'p2';
  const xl = Math.min(x1, x2), xr = Math.max(x1, x2), yt = Math.min(y1, y2), yb = Math.max(y1, y2);
  const inX = lx >= xl - 6 && lx <= xr + 6, inY = ly >= yt - 6 && ly <= yb + 6;
  if (inY && (Math.abs(lx - xl) <= 6 || Math.abs(lx - xr) <= 6)) return 'line';
  if (inX && (Math.abs(ly - yt) <= 6 || Math.abs(ly - yb) <= 6)) return 'line';
  return null;
}

// Channel / canal: base anchors p1/p2 (≤9px) → re-aim; then the NEARER of the two edges within ≤6px →
// far edge → 'width', base edge → 'line' (translate); interior → null (click-through). Nearest-edge (not
// far-first) keeps the base edge grabbable for translate on a sub-6px-thin band. MUST mirror
// REGISTRY.channel.hitTest in chart-render/drawings/types.ts (this is the bridge the live event layer uses).
function channelHit(c: ChartCoords, line: Drawing, lx: number, ly: number, helpers: Helpers): string | null {
  const { barToX, priceToY } = helpers;
  const x1 = barToX(c, line.p1.bar), x2 = barToX(c, line.p2.bar);
  const yA1 = priceToY(c, line.p1.price), yA2 = priceToY(c, line.p2.price);
  if (Math.hypot(lx - x1, ly - yA1) <= 9) return 'p1';
  if (Math.hypot(lx - x2, ly - yA2) <= 9) return 'p2';
  const dBase = distPointToSegment(lx, ly, x1, yA1, x2, yA2);
  const dFar = distPointToSegment(lx, ly, x1, priceToY(c, line.p1.price + line.width), x2, priceToY(c, line.p2.price + line.width));
  if (!(Math.min(dBase, dFar) <= 6)) return null;   // NaN-safe (a non-finite coord → null, click-through — mirrors the engine)
  return dFar < dBase ? 'width' : 'line';
}

// Pen / freehand stroke: any segment within ≤6px → 'path' (whole-stroke part: translate on drag).
// 1-point stroke (decoded/corrupt edge case) → point proximity, so it stays hoverable/erasable.
// MUST mirror REGISTRY.pen.hitTest in chart-render/drawings/types.ts (this is the bridge the live
// event layer uses; the registry one is used by the standalone scene).
// PERF: the hover scan calls this per line per mousemove with NO spatial cull in the bridge, and a
// stroke can carry up to 4000 points → an O(1) screen-bbox quick-reject runs first. The DATA-space
// bbox is cached on the line, KEYED BY the points array ref: points are never mutated in place (the
// reducer's MOVE_DRAG_PATH swaps the whole array), so a ref match proves the cache valid — and a
// translated line (Object.assign copies the stale cache field) recomputes because its ref differs.
function penHit(c: ChartCoords, line: Drawing, lx: number, ly: number, helpers: Helpers): string | null {
  const { barToX, priceToY } = helpers;
  const pts = line.points;
  if (!Array.isArray(pts) || pts.length === 0) return null;
  let bb = line._penBbox;
  if (!bb || bb.pts !== pts) {
    let b0 = Infinity, b1 = -Infinity, p0 = Infinity, p1 = -Infinity;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.bar < b0) b0 = p.bar; if (p.bar > b1) b1 = p.bar;
      if (p.price < p0) p0 = p.price; if (p.price > p1) p1 = p.price;
    }
    bb = line._penBbox = { pts, b0, b1, p0, p1 };
  }
  const xA = barToX(c, bb.b0), xB = barToX(c, bb.b1);
  const yA = priceToY(c, bb.p0), yB = priceToY(c, bb.p1);
  if (lx < Math.min(xA, xB) - 6 || lx > Math.max(xA, xB) + 6
    || ly < Math.min(yA, yB) - 6 || ly > Math.max(yA, yB) + 6) return null;
  let x1 = barToX(c, pts[0].bar), y1 = priceToY(c, pts[0].price);
  if (pts.length === 1) return Math.hypot(lx - x1, ly - y1) <= 6 ? 'path' : null;
  for (let i = 1; i < pts.length; i++) {
    const x2 = barToX(c, pts[i].bar), y2 = priceToY(c, pts[i].price);
    if (distPointToSegment(lx, ly, x1, y1, x2, y2) <= 6) return 'path';
    x1 = x2; y1 = y2;
  }
  return null;
}

export function hitTestLine(c: ChartCoords, line: Drawing, lx: number, ly: number, helpers: Helpers): string | null {
  if (line.hidden) return null;   // #122: a hidden drawing is non-interactive (no hover/select/move)
  if (line.kind === 'trendline' || line.kind === 'fib') {
    const h = endpointHit(c, line, lx, ly, helpers);
    if (h.part) return h.part;
    if (line.kind === 'fib') {
      const xL = Math.min(h.x1, h.x2);
      if (lx >= xL - 4 && (Math.abs(ly - h.y1) <= 5 || Math.abs(ly - h.y2) <= 5)) return 'line';
    }
    return null;
  }
  if (line.kind === 'hline') {
    if (Math.abs(ly - helpers.priceToY(c, line.price)) <= 5) return 'line';
  }
  if (line.kind === 'vline') {   // vertical band test, any y (mirror of hline on X)
    if (Math.abs(lx - helpers.barToX(c, line.bar)) <= 5) return 'line';
  }
  if (line.kind === 'text') {
    if (textHit(c, line, lx, ly, helpers)) return 'line';   // 'line' part → MOVE_DRAG moves the anchor
  }
  if (line.kind === 'rect') return rectHit(c, line, lx, ly, helpers);
  if (line.kind === 'channel') return channelHit(c, line, lx, ly, helpers);
  if (line.kind === 'pen') return penHit(c, line, lx, ly, helpers);
  if (line.kind === 'poly') return engineHit(ENGINE.poly, c, line, lx, ly, helpers);   // #formes: vertex handles ('v<i>') + edges ('line') — engine hitTest verbatim
  if (line.kind === 'marker') return engineHit(ENGINE.marker, c, line, lx, ly, helpers);   // #annotations: the glyph bbox → 'line' (whole-marker drag)
  if (line.kind === 'loupe') return engineHit(ENGINE.loupe, c, line, lx, ly, helpers);
  if (line.kind === 'measure') return engineHit(ENGINE.measure, c, line, lx, ly, helpers);
  if (line.kind === 'range3') return engineHit(ENGINE.range3, c, line, lx, ly, helpers);   // #49: p1/p2 handles (resize) + band/card → 'line' (translate) — registry hitTest verbatim
  if (line.kind === 'position') return engineHit(ENGINE.position, c, line, lx, ly, helpers);   // entry/target/stop anchors + body translate — registry hitTest verbatim
  if (line.kind === 'posladder') return engineHit(ENGINE.posladder, c, line, lx, ly, helpers);   // entry/stop + per-rung (tp<i>) price handles + body translate
  if (line.kind === 'qfib') return engineHit(ENGINE.qfib, c, line, lx, ly, helpers);   // #95: impulse anchors (resize) + level rays + population card + impulse guide (translate) — registry hitTest verbatim
  if (line.kind === 'nullodds') return engineHit(ENGINE.nullodds, c, line, lx, ly, helpers);   // #94: entry/target/stop anchors + Race card + level lines (translate) — registry hitTest verbatim
  if (line.kind === 'volcone') return engineHit(ENGINE.volcone, c, line, lx, ly, helpers);   // #97: anchor + reference anchors + cone card + anchor guide (translate) — registry hitTest verbatim
  if (line.kind === 'timeruler') return engineHit(ENGINE.timeruler, c, line, lx, ly, helpers);   // #98: anchor + target anchors + KM card + ruler guide (translate) — registry hitTest verbatim
  if (line.kind === 'pfcount') return engineHit(ENGINE.pfcount, c, line, lx, ly, helpers);   // DP-3 P5: p1/p2 handles + count line — registry hitTest verbatim
  if (line.kind === 'pftrend') return engineHit(ENGINE.pftrend, c, line, lx, ly, helpers);   // DP-3 P5: anchors + the 45° diagonal
  if (line.kind === 'levelaudit') return engineHit(ENGINE.levelaudit, c, line, lx, ly, helpers);   // #92: band edges (resize → p1/p2) + interior/card (translate → 'line') — registry hitTest verbatim
  if (line.kind === 'callout') return engineHit(ENGINE.callout, c, line, lx, ly, helpers);   // #annotations: p1/p2 handles + bubble/leader → 'line' (translate both) — registry hitTest verbatim
  return null;
}

export function eraseHitTest(c: ChartCoords, line: Drawing, lx: number, ly: number, helpers: Helpers): boolean {
  if (line.hidden) return false;   // #122: a hidden drawing can't be erased by clicking where it was
  if (line.kind === 'trendline') return endpointHit(c, line, lx, ly, helpers).part !== null;
  if (line.kind === 'hline') return Math.abs(ly - helpers.priceToY(c, line.price)) <= 5;
  if (line.kind === 'vline') return Math.abs(lx - helpers.barToX(c, line.bar)) <= 5;
  if (line.kind === 'fib') {
    const h = endpointHit(c, line, lx, ly, helpers);
    if (h.part) return true;
    if (!helpers.fibLevels) return false;
    const a1 = line.p1.price, a2 = line.p2.price;
    const xLeft = Math.min(h.x1, h.x2) - 8;
    if (lx < xLeft) return false;
    for (const lvl of helpers.fibLevels) {
      const py = helpers.priceToY(c, a2 + lvl.ratio * (a1 - a2));
      if (Math.abs(ly - py) <= 5) return true;
    }
  }
  if (line.kind === 'text') return textHit(c, line, lx, ly, helpers);
  if (line.kind === 'rect') return rectHit(c, line, lx, ly, helpers) !== null;
  if (line.kind === 'channel') return channelHit(c, line, lx, ly, helpers) !== null;
  if (line.kind === 'pen') return penHit(c, line, lx, ly, helpers) !== null;
  if (line.kind === 'poly') return engineHit(ENGINE.poly, c, line, lx, ly, helpers) !== null;   // #formes
  if (line.kind === 'marker') return engineHit(ENGINE.marker, c, line, lx, ly, helpers) !== null;   // #annotations
  if (line.kind === 'loupe') return engineHit(ENGINE.loupe, c, line, lx, ly, helpers) !== null;
  if (line.kind === 'measure') return engineHit(ENGINE.measure, c, line, lx, ly, helpers) !== null;
  if (line.kind === 'range3') return engineHit(ENGINE.range3, c, line, lx, ly, helpers) !== null;   // #49
  if (line.kind === 'position') return engineHit(ENGINE.position, c, line, lx, ly, helpers) !== null;
  if (line.kind === 'posladder') return engineHit(ENGINE.posladder, c, line, lx, ly, helpers) !== null;
  if (line.kind === 'qfib') return engineHit(ENGINE.qfib, c, line, lx, ly, helpers) !== null;   // #95
  if (line.kind === 'nullodds') return engineHit(ENGINE.nullodds, c, line, lx, ly, helpers) !== null;   // #94
  if (line.kind === 'volcone') return engineHit(ENGINE.volcone, c, line, lx, ly, helpers) !== null;   // #97
  if (line.kind === 'timeruler') return engineHit(ENGINE.timeruler, c, line, lx, ly, helpers) !== null;   // #98
  if (line.kind === 'pfcount') return engineHit(ENGINE.pfcount, c, line, lx, ly, helpers) !== null;   // DP-3 P5
  if (line.kind === 'pftrend') return engineHit(ENGINE.pftrend, c, line, lx, ly, helpers) !== null;   // DP-3 P5
  if (line.kind === 'levelaudit') return engineHit(ENGINE.levelaudit, c, line, lx, ly, helpers) !== null;   // #92
  if (line.kind === 'callout') return engineHit(ENGINE.callout, c, line, lx, ly, helpers) !== null;   // #annotations
  return false;
}
