// src/chart-3d/overlay-geometry.ts — PURE: turn overlay-source pixel geometry into GL vertex arrays.
// T7a: LINE → a world-space thin-quad RIBBON at z=0 (the established wick pattern — a thin world quad).
// The width is in CSS px (world units), so the line foreshortens as the price plane tilts (physically
// correct for a line lying ON the plane), and z=0 means u_depthFactor leaves it flat-identical at β=0.
// One quad per segment-pair (slight overlap at joints — fine for a ≤2px line; miter joins are a future
// polish). Triangle LIST, 3 floats/vertex (x,y,z=0). T7b adds tubeMesh() for BAND records. node-tested.

import { priceToY } from '../chart-render/price-scale.ts';   // DP-5 annotations: the constant/freeform bake maps prices through the frame band

export const DEFAULT_LINE_W = 1.0;   // CSS px — matches the 2D .ema stroke-width (chart.css; the "vague 4" 1.0px)

// ── W3-3 — the VP reference lines as GPU-DASHED level groups (the item-C arc kernel) ──────────────
// 2D↔3D PATTERN PARITY: chart.css draws all three VP reference lines DASHED —
//   .vp-poc-line  stroke-dasharray 4 4  ⇒ period 8px, duty 4/8 = 0.5   (chart.css:1537)
//   .vp-va-line   stroke-dasharray 2 3  ⇒ period 5px, duty 2/5 = 0.4   (chart.css:1538)
// The 3D flat LINE program could never dash, so these lines shipped SOLID in 3D — a pre-W3-3
// infidelity this table closes. Parity is of PATTERN (period/duty; the colours already track the CSS
// through resolveOverlayColor), not of PHASE: the shader's centred-mod window anchors dashes on period
// multiples while SVG anchors on the path start — a ≤period/2 offset, imperceptible at 5-8px periods.
// overlay-geometry.test.mjs PINS this table against chart.css (parse the dasharray, recompute
// period/duty) so a 2D restyle can never silently diverge from the 3D.
export interface DashSpec { periodPx: number; duty: number }
export const VP_LINE_DASHES: Record<string, DashSpec> = {
  'vp-poc-line': { periodPx: 8, duty: 0.5 },
  'vp-va-line': { periodPx: 5, duty: 0.4 },
};
/** An EXACT solid through the dash lane: the centred-mod on window covers any plot-scale arc, alpha 1
 *  everywhere (proven pixel-level by the oracle's *-solid twins). The fallback for an unmapped class. */
export const SOLID_DASH: DashSpec = { periodPx: 1e6, duty: 1 };

/** One dashed-level group: the shape drawMainRibbonArc consumes in ONE dispatch (draw-frame's
 *  DashLevelGroup, restated structurally so this pure module needs no GPU import). */
export interface DashLevelGroupShape {
  data: Float32Array<ArrayBuffer>; arc: Float32Array<ArrayBuffer>; count: number;
  color: number[]; alpha: number; dash: DashSpec;
}

/**
 * Group the overlay-source line records by CSS class into draw-ready dashed-level groups: one group =
 * one class = ONE arc-kernel dispatch (same colour/dash; a single dispatch also keeps the per-streamKey
 * VBO from being clobbered between draws). PURE and defensive:
 *  - degenerate/non-finite segments are DROPPED (never poison a vertex stream);
 *  - group order = first-appearance order (Map insertion ≡ the 2D DOM emit order VAH→VAL→POC, so the
 *    POC paints LAST = on top, exactly like the 2D stacking);
 *  - the colour is a defensive copy (the resolver's array is never aliased); alpha rides rgba[3];
 *  - the arc is the plain euclidean length (≡ |Δx| for the horizontal VP lines; general for reuse).
 */
export function buildDashLevelGroups(
  items: ReadonlyArray<{ cls: string; seg: ReadonlyArray<number> | null | undefined }>,
  colorOf: (cls: string) => number[],
  dashOf?: (cls: string) => DashSpec | undefined,   // DP-5 annotations: per-class dash override (VP classes keep their table)
): DashLevelGroupShape[] {
  const byCls = new Map<string, number[][]>();
  for (const it of items) {
    const s = it.seg;
    if (!s || s.length < 4 || !Number.isFinite(s[0]) || !Number.isFinite(s[1]) || !Number.isFinite(s[2]) || !Number.isFinite(s[3])) continue;
    let list = byCls.get(it.cls);
    if (!list) byCls.set(it.cls, list = []);
    list.push([s[0], s[1], s[2], s[3]]);
  }
  const out: DashLevelGroupShape[] = [];
  for (const [cls, segs] of byCls) {
    const data = new Float32Array(segs.length * 6), arc = new Float32Array(segs.length * 4);
    for (let i = 0; i < segs.length; i++) {
      const [x0, y0, x1, y1] = segs[i];
      data[i * 6] = x0; data[i * 6 + 1] = y0; data[i * 6 + 2] = x1; data[i * 6 + 3] = y1;   // ds0/ds1 stay 0 (flat)
      arc[i * 4 + 2] = Math.hypot(x1 - x0, y1 - y0);                                        // (cum0=0,0, cum1=len,0)
    }
    const rgba = colorOf(cls) || [1, 1, 1, 1];
    out.push({ data, arc, count: segs.length, color: rgba.slice(0, 3), alpha: rgba.length > 3 ? rgba[3] : 1, dash: (dashOf && dashOf(cls)) || VP_LINE_DASHES[cls] || SOLID_DASH });
  }
  return out;
}
// ── DP-5 §0 annotations: constant-line / freeform-line (the catalog's two annotation voices,
//    re-scoped out of the series types — they are DATA-ANCHORED lines, not stores). Baked to
//    px segs per full frame and drawn through the SAME dashed-level lane as the VP reference
//    lines (buildDashLevelGroups above). Pure: node-tested in annotation-lines.test.mjs. ──
export interface AnnotationLine {
  id: string;
  kind: 'constant' | 'freeform';
  /** constant: the horizontal level (price/value space). */
  price?: number;
  /** freeform: the polyline vertices (epoch-second × price). */
  points?: ReadonlyArray<{ t: number; price: number }>;
  /** rgba 0..1 (default: text at 0.6). */
  color?: number[];
  dash?: 'solid' | 'dash' | 'dot';
}
const ANNOT_DASHES: Record<string, DashSpec> = { solid: SOLID_DASH, dash: { periodPx: 8, duty: 0.5 }, dot: { periodPx: 4, duty: 0.3 } };
const ANNOT_DEFAULT_COLOR = [0.93, 0.93, 0.95, 0.6];

/**
 * Bake public annotation lines into dashed-level ITEMS + their class resolvers. `c` = the
 * frame coords (scale-space band; px pads); `series` supplies idxAt for freeform time anchors
 * (null ⇒ freeform lines are skipped — no time map, nothing to anchor to). Segments landing
 * NaN (log price ≤ 0) are dropped by buildDashLevelGroups' finite guard.
 */
export function annotationLineItems(
  lines: ReadonlyArray<AnnotationLine>,
  c: { padX: number; padR: number; cw: number; padT: number; chartH: number; priceMin: number; priceMax: number; slot: number; viewStart: number },
  mode: 'log' | 'linear' | 'percent',
  series: { idxAt: (sec: number) => number } | null,
): { items: Array<{ cls: string; seg: number[] }>; colorOf: (cls: string) => number[]; dashOf: (cls: string) => DashSpec | undefined } {
  const items: Array<{ cls: string; seg: number[] }> = [];
  const colors = new Map<string, number[]>();
  const dashes = new Map<string, DashSpec>();
  const py = (price: number) => priceToY(price, c.priceMin, c.priceMax, c.padT, c.chartH, mode);
  const px = (bar: number) => c.padX + (bar - c.viewStart + 0.5) * c.slot;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    // annotations p1 LOW: the INDEX rides the class unconditionally — `annot-${id||i}` merged
    // duplicate ids (and an id '0' with an id-less line 0) into ONE class where the last
    // style won and both polylines bled together; uniqueness by construction now
    const cls = `annot-${i}${l.id ? '-' + l.id : ''}`;
    // p5 LOW: `length >= 3` alone was FALSE SAFETY — a string colour ('red') satisfies it and
    // its chars coerce to NaN in the colour uniform (block[24]=c[0] at the renderer); a
    // data-derived [NaN,0,0] sailed through too. Malformed colour falls back to the default —
    // the seg-finite discipline on the colour axis (never-corrupt, like the short-array case).
    colors.set(cls, (Array.isArray(l.color) && l.color.length >= 3 && l.color.every(Number.isFinite)) ? l.color.slice(0, 4) : ANNOT_DEFAULT_COLOR);
    dashes.set(cls, ANNOT_DASHES[l.dash || 'dash'] || SOLID_DASH);
    if (l.kind === 'constant' && Number.isFinite(l.price)) {
      const y = py(l.price!);
      items.push({ cls, seg: [c.padX, y, c.cw - c.padR, y] });
    } else if (l.kind === 'freeform' && l.points && l.points.length >= 2 && series) {
      // annotations p1 MED (§9.6 pr.7): a non-finite time anchor is a HOLE, exactly like a
      // non-finite price — idxAt(NaN) silently clamped to bar 0 and drew a misplaced segment;
      // NaN x rides the same finite-seg gate that already drops NaN-price segments
      const bx = (t: number): number => Number.isFinite(t) ? px(series.idxAt(t)) : NaN;
      for (let p = 1; p < l.points.length; p++) {
        const a = l.points[p - 1], b = l.points[p];
        items.push({ cls, seg: [bx(a.t), py(a.price), bx(b.t), py(b.price)] });
      }
    }
  }
  return {
    items,
    colorOf: (cls: string) => colors.get(cls) || ANNOT_DEFAULT_COLOR,
    dashOf: (cls: string) => dashes.get(cls),
  };
}

// ── ② AXIS-BANDS — public under-data range shading (docs/HANDOFF-dp5-catalog.md §0 ②) ──
export interface AnnotationBand {
  id?: string;
  axis: 'y' | 'x';
  /** y-band: PRICES · x-band: TIMESTAMPS (epoch seconds — the freeform-line anchor). */
  from: number;
  to: number;
  /** rgb(a) 0..1 (default: the annotation text tone). */
  color?: number[];
  /** fill opacity (default 0.12 — under-data shading). */
  opacity?: number;
}
export const BAND_DEFAULT_ALPHA = 0.12;

/**
 * Bake public bands into quadAA instances (12 floats: 4 px corners + rgba — the §6.4
 * analytic-edge kernel; either winding). y-bands span the full plot width between two
 * PRICE rows; x-bands span the full plot height between two TIME anchors (sessions
 * shading; `series.idxAt` maps t→bar, null series ⇒ x-bands skip — the freeform-line
 * rule). Corners CLAMP to the plot rect (shade only the visible part; fully-off-view /
 * degenerate bands drop). Non-finite endpoints drop the band and a log price ≤ 0 drops
 * it too (the annotation finite discipline); malformed colours fall back like lines.
 */
export function annotationBandQuads(
  bands: ReadonlyArray<AnnotationBand>,
  c: { padX: number; padR: number; cw: number; padT: number; chartH: number; priceMin: number; priceMax: number; slot: number; viewStart: number },
  mode: 'log' | 'linear' | 'percent',
  series: { idxAt: (sec: number) => number; timeAt?: (i: number) => number; length?: number } | null,
): { data: Float32Array; count: number } {
  const out: number[] = [];
  const py = (price: number) => priceToY(price, c.priceMin, c.priceMax, c.padT, c.chartH, mode);
  const px = (bar: number) => c.padX + (bar - c.viewStart + 0.5) * c.slot;
  const plotL = c.padX, plotR = c.cw - c.padR, plotT = c.padT, plotB = c.padT + c.chartH;
  for (const b of bands) {
    if (!b || (b.axis !== 'y' && b.axis !== 'x') || !Number.isFinite(b.from) || !Number.isFinite(b.to)) continue;
    const col = (Array.isArray(b.color) && b.color.length >= 3 && b.color.every(Number.isFinite)) ? b.color : ANNOT_DEFAULT_COLOR;
    const a = Number.isFinite(b.opacity) ? Math.max(0, Math.min(1, b.opacity as number)) : BAND_DEFAULT_ALPHA;
    let x0: number, x1: number, y0: number, y1: number;
    if (b.axis === 'y') {
      const ya = py(b.from), yb = py(b.to);
      if (!Number.isFinite(ya) || !Number.isFinite(yb)) continue;   // log price ≤ 0
      y0 = Math.max(plotT, Math.min(ya, yb)); y1 = Math.min(plotB, Math.max(ya, yb));
      x0 = plotL; x1 = plotR;
    } else {
      if (!series) continue;
      // ② seal F2 — the OFF-DATA guard: idxAt CLAMPS out-of-range timestamps to bar 0/n−1,
      // so a session entirely outside the data would collapse onto a boundary bar and the
      // cell-edge widening below would spuriously paint that cell. Both endpoints on the
      // same side of [tFirst, tLast] ⇒ drop (the fully-off-data invariant).
      if (typeof series.timeAt === 'function' && typeof series.length === 'number' && series.length > 0) {
        const tFirst = series.timeAt(0), tLast = series.timeAt(series.length - 1);
        if (Math.max(b.from, b.to) < tFirst || Math.min(b.from, b.to) > tLast) continue;
      }
      // ② seal F2 — CELL-EDGE semantics (the trading-sessions convention): the band spans
      // the from-bar's LEFT edge to the to-bar's RIGHT edge (px(bar) is the bar CENTRE, so
      // ±slot/2). A genuine single-bar session paints one full cell instead of dropping.
      const ia = series.idxAt(b.from), ib = series.idxAt(b.to);
      const xa = px(Math.min(ia, ib)) - c.slot / 2, xb = px(Math.max(ia, ib)) + c.slot / 2;
      if (!Number.isFinite(xa) || !Number.isFinite(xb)) continue;
      x0 = Math.max(plotL, xa); x1 = Math.min(plotR, xb);
      y0 = plotT; y1 = plotB;
    }
    if (!(x1 > x0 && y1 > y0)) continue;   // fully clipped / degenerate
    out.push(x0, y0, x1, y0, x1, y1, x0, y1, col[0], col[1], col[2], a);
  }
  return { data: Float32Array.from(out), count: out.length / 12 };
}

export const AREA_FILL_ALPHA = 0.18;   // P4.3 AREA v1 flat band alpha (D8: no gradient in v1 — a P5 pixel-parity knob). SHARED with the gpu-oracle scene + probe windows (the DEFAULT_LINE_W precedent: a change re-goldens, never silently diverges)

/** A BAND record's per-bar cross-section (null = warm-up / log price≤0 → breaks the run). */
interface BandBar { x: number; yU: number; yMid: number; yL: number; }

/**
 * Build a triangle-list ribbon for ONE polyline segment.
 *   seg = flat [x0,y0,x1,y1,…] in CSS-px world space (≥2 points); halfW = half the line width in px
 *   (default DEFAULT_LINE_W/2). Returns positions (x,y,z=0), 6 verts (2 tris) per segment-pair; empty if <2 points.
 */
export function lineRibbon(seg: number[], halfW?: number): Float32Array {
  const hw = halfW != null ? halfW : DEFAULT_LINE_W / 2;
  const nPts = seg.length >> 1;                       // floor(len/2)
  if (nPts < 2) return new Float32Array(0);
  const pairs = nPts - 1;
  const out = new Float32Array(pairs * 6 * 3);        // 6 verts × 3 floats per pair
  let o = 0;
  for (let p = 0; p < pairs; p++) {
    const ax = seg[p * 2], ay = seg[p * 2 + 1];
    const bx = seg[p * 2 + 2], by = seg[p * 2 + 3];
    let dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy) || 1;
    dx /= len; dy /= len;
    const px = -dy * hw, py = dx * hw;                // left-perpendicular × halfWidth
    const a0x = ax + px, a0y = ay + py, a1x = ax - px, a1y = ay - py;
    const b0x = bx + px, b0y = by + py, b1x = bx - px, b1y = by - py;
    // tri 1: a0, a1, b0 ; tri 2: b0, a1, b1
    o = push(out, o, a0x, a0y); o = push(out, o, a1x, a1y); o = push(out, o, b0x, b0y);
    o = push(out, o, b0x, b0y); o = push(out, o, a1x, a1y); o = push(out, o, b1x, b1y);
  }
  return out;
}

function push(out: Float32Array, o: number, x: number, y: number): number { out[o] = x; out[o + 1] = y; out[o + 2] = 0; return o + 3; }

/**
 * Extract the 3 edge polylines (upper / mid / lower) of a BAND record as NaN-broken segment-sets, so
 * T7a draws a band as three tilted lines (T7b wraps upper/lower in the glass tube, keeps mid as basis).
 * A null bar (warm-up / log price≤0) breaks the run. Each segment = flat [x0,y0,x1,y1,…].
 */
export function bandEdgeSegments(band: { bars: (BandBar | null)[] }): { upper: number[][]; mid: number[][]; lower: number[][] } {
  const pick = (sel: (b: BandBar) => number) => {
    const segs: number[][] = []; let seg: number[] | null = null;
    for (const b of band.bars) {
      if (b) { if (!seg) { seg = []; segs.push(seg); } seg.push(b.x, sel(b)); }
      else seg = null;                                  // null bar → break the run
    }
    return segs;
  };
  return { upper: pick((b) => b.yU), mid: pick((b) => b.yMid), lower: pick((b) => b.yL) };
}

export const TUBE_RING_N = 14;     // vertices around the ellipse cross-section (smooth enough, cheap)
export const TUBE_FLOATS = 6;      // per vertex: cx, cy, cosθ, sinθ, ry, rzFull

/**
 * Build the glass-TUBE mesh for a BAND record (T7b): a swept ellipse along time. Each non-null bar is a
 * cross-section ring centred at (x, (yU+yL)/2) with y-radius (yL−yU)/2 and z-radius ry·depthMul; adjacent
 * non-null bars are joined by quads (a null bar breaks the tube). Each vertex carries (cx,cy,cosθ,sinθ,ry,
 * rzFull) — the shader builds the world point (z = rzFull·sinθ·u_depthFactor, so the tube flattens to the
 * band fill at β=0) and the EXACT ellipse normal for the Fresnel rim. Triangle LIST (drawArrays), authored
 * with a consistent winding for the two-pass translucent draw. T7b replaces the band's upper/lower edge
 * lines; the basis stays a line (overlay-geometry.bandEdgeSegments(band).mid).
 *   depthMul = rzFull/ry knob (default 1 = circular). TUBE_FLOATS per vertex.
 */
export function tubeMesh(band: { bars: (BandBar | null)[] }, depthMul?: number, ringN?: number): Float32Array {
  const N = ringN || TUBE_RING_N;
  const depth = depthMul != null ? depthMul : 1;
  const COS: number[] = new Array(N + 1), SIN: number[] = new Array(N + 1);
  for (let k = 0; k <= N; k++) { const t = ((k % N) / N) * 2 * Math.PI; COS[k] = Math.cos(t); SIN[k] = Math.sin(t); }
  const rings = band.bars.map((b) => {
    if (!b) return null;
    const ry = Math.abs(b.yL - b.yU) / 2;
    return { x: b.x, yC: (b.yU + b.yL) / 2, ry, rz: ry * depth };
  });
  let pairs = 0;
  for (let i = 0; i + 1 < rings.length; i++) if (rings[i] && rings[i + 1]) pairs++;
  const out = new Float32Array(pairs * N * 6 * TUBE_FLOATS);   // N quads/segment × 6 verts × 6 floats
  let o = 0;
  const put = (r: { x: number; yC: number; ry: number; rz: number }, k: number) => { out[o++] = r.x; out[o++] = r.yC; out[o++] = COS[k]; out[o++] = SIN[k]; out[o++] = r.ry; out[o++] = r.rz; };
  for (let i = 0; i + 1 < rings.length; i++) {
    const A = rings[i], B = rings[i + 1];
    if (!A || !B) continue;
    for (let k = 0; k < N; k++) {                              // quad A[k]–B[k]–B[k+1]–A[k+1] → 2 tris
      put(A, k); put(B, k); put(A, k + 1);
      put(A, k + 1); put(B, k); put(B, k + 1);
    }
  }
  return out;
}

export const SLAB_FLOATS = 4;        // per vertex: x, y, z (the per-point depth SCALE: 0 at the plane, ds at the top), faceFlag (0=line cap / 1=depth wall)
export const DEFAULT_SLAB_HALF_W = 1.6;   // CSS px — the line stays thin (NOT widened); the depth is the relief

/**
 * Build a constant-or-data-DEPTH SLAB for ONE polyline segment-set: lift the line toward the viewer by a
 * per-point depth SCALE `ds` baked into the vertex z (the shader multiplies it by u_slabDepth·u_depthFactor,
 * so the slab COLLAPSES to the flat 2D line at β=0 — pixel-seamless, and the slider stays live-tunable). `ds`
 * is 1 in constant mode, or the Z-source's normalized value per point in source mode (relief like the candles).
 * Emits a thin box-beam following the curve: a LINE cap (faceFlag 0, at z=ds — opaque, the thin border, like
 * 2D) + the two long DEPTH walls (faceFlag 1 — translucent, "la profondeur Z"). Input seg = 3 floats/point
 * [x, y, ds]. 4 floats/vertex (x, y, z, faceFlag). The base (z=0) + end caps are omitted (under the candles).
 * One independent beam per segment-pair (no miter join — like lineRibbon), so the translucent depth walls
 * overlap on the INNER side of a sharp bend → a slightly denser "knuckle" that is only ~1px wide LATERALLY but
 * up to u_slabDepth TALL (the depth, ~24-60px) when tilted. Subtle on the 60% skirt; a future miter would fix it.
 *   seg = flat [x0,y0,ds0,…] px.
 */
export function slabRibbon(seg: number[], halfW?: number): Float32Array {
  const hw = halfW != null ? halfW : DEFAULT_SLAB_HALF_W;
  const nPts = Math.floor(seg.length / 3);
  if (nPts < 2) return new Float32Array(0);
  const pairs = nPts - 1;
  const out = new Float32Array(pairs * 6 * 3 * SLAB_FLOATS);   // cap(2 tris) + 2 walls(2 tris each) = 6 tris × 3 verts
  let o = 0;
  const v = (x: number, y: number, z: number, face: number) => { out[o++] = x; out[o++] = y; out[o++] = z; out[o++] = face; };
  for (let p = 0; p < pairs; p++) {
    const ax = seg[p * 3], ay = seg[p * 3 + 1], dsa = seg[p * 3 + 2];
    const bx = seg[p * 3 + 3], by = seg[p * 3 + 4], dsb = seg[p * 3 + 5];
    let dx = bx - ax, dy = by - ay;
    const len = Math.hypot(dx, dy) || 1; dx /= len; dy /= len;
    const px = -dy * hw, py = dx * hw;                          // left-perpendicular × halfWidth
    const a0x = ax + px, a0y = ay + py, a1x = ax - px, a1y = ay - py;
    const b0x = bx + px, b0y = by + py, b1x = bx - px, b1y = by - py;
    // LINE cap at z=ds (per point), faceFlag 0 — opaque border
    v(a0x, a0y, dsa, 0); v(a1x, a1y, dsa, 0); v(b0x, b0y, dsb, 0);
    v(b0x, b0y, dsb, 0); v(a1x, a1y, dsa, 0); v(b1x, b1y, dsb, 0);
    // LEFT depth wall (the a0–b0 edge from plane z=0 up to z=ds), faceFlag 1 — translucent
    v(a0x, a0y, 0, 1); v(a0x, a0y, dsa, 1); v(b0x, b0y, 0, 1);
    v(b0x, b0y, 0, 1); v(a0x, a0y, dsa, 1); v(b0x, b0y, dsb, 1);
    // RIGHT depth wall (the a1–b1 edge), faceFlag 1 — translucent
    v(a1x, a1y, 0, 1); v(a1x, a1y, dsa, 1); v(b1x, b1y, 0, 1);
    v(b1x, b1y, 0, 1); v(a1x, a1y, dsa, 1); v(b1x, b1y, dsb, 1);
  }
  return out;
}

/** Concatenate slab beams for ALL segments of one LINE record into a single buffer (SLAB_FLOATS/vertex). */
export function slabVertices(line: { segments: number[][] }, halfW?: number): Float32Array {
  const parts: Float32Array[] = [];
  let total = 0;
  for (const seg of line.segments) { const r = slabRibbon(seg, halfW); if (r.length) { parts.push(r); total += r.length; } }
  if (parts.length === 1) return parts[0];
  const out = new Float32Array(total);
  let off = 0;
  for (const r of parts) { out.set(r, off); off += r.length; }
  return out;
}

export const SLAB_INSTANCE_FLOATS = 6;   // per segment-pair INSTANCE: p0.x, p0.y, p1.x, p1.y, ds0, ds1
/**
 * Per-segment-pair INSTANCE data for the GPU-EXPANDED slab (the line-expand program builds the cap + the two depth
 * walls IN THE SHADER from these endpoints, so the cap width is a SCREEN-perpendicular fixed px at ANY zoom — the
 * data-space, zoom-invariant successor to slabRibbon's pack-time baked perpendicular). Each segment's consecutive
 * points (x, y, ds) become one instance (p0, p1, ds0, ds1); ds is the per-point depth SCALE the shader lifts by
 * u_slabDepth·u_depthFactor (so β=0 collapses to the flat line). Endpoints are px (legacy) OR DATA-space (after the
 * viewport flip) — the shader's vp maps them before the screen-space expansion. Flat Float32Array, 6 floats/instance.
 *   line.segments[k] = flat [x0,y0,ds0, x1,y1,ds1, …] (≥2 points → ≥1 instance; <2 points contributes none).
 */
export function slabInstances(line: { segments: number[][] }): Float32Array {
  let pairs = 0;
  for (const seg of line.segments) { const n = Math.floor(seg.length / 3); if (n >= 2) pairs += n - 1; }
  const out = new Float32Array(pairs * SLAB_INSTANCE_FLOATS);
  let o = 0;
  for (const seg of line.segments) {
    const n = Math.floor(seg.length / 3);
    for (let p = 0; p + 1 < n; p++) {
      out[o] = seg[p * 3]; out[o + 1] = seg[p * 3 + 1];               // p0.xy
      out[o + 2] = seg[(p + 1) * 3]; out[o + 3] = seg[(p + 1) * 3 + 1]; // p1.xy
      out[o + 4] = seg[p * 3 + 2]; out[o + 5] = seg[(p + 1) * 3 + 2];   // ds0, ds1
      o += SLAB_INSTANCE_FLOATS;
    }
  }
  return out;
}

// The static 18-vertex EXPANSION TEMPLATE for the GPU line-expand program — one CAP quad (faceFlag 0, at z=ds) + two
// DEPTH WALL quads (faceFlag 1, plane→cap), each vertex = (along∈{0,1}, side∈{−1,+1}, zFrac∈{0,1}, faceFlag∈{0,1}).
// The shader expands every (p0,p1,ds0,ds1) instance through these: `along` picks p0/p1, `side` the ±screen-
// perpendicular cap edge, `zFrac` the plane(0)/cap(1) depth level. faceFlag is CONSTANT within every triangle (cap
// tris all 0, wall tris all 1) so the FS's @interpolate(flat) `face<0.5` selector is well-defined — pinned in
// shaders.test.mjs. Bound as the line-expand pipeline's static vertex buffer (slot 0). 18 verts × 4 floats.
export const LINE_EXPAND_CORNERS = new Float32Array([
  // CAP (faceFlag 0, zFrac 1) — 2 tris over (along, side)
  0, -1, 1, 0, 0, 1, 1, 0, 1, -1, 1, 0, 1, -1, 1, 0, 0, 1, 1, 0, 1, 1, 1, 0,
  // LEFT depth wall (side +1, faceFlag 1) — 2 tris over (along, zFrac)
  0, 1, 0, 1, 0, 1, 1, 1, 1, 1, 0, 1, 1, 1, 0, 1, 0, 1, 1, 1, 1, 1, 1, 1,
  // RIGHT depth wall (side −1, faceFlag 1)
  0, -1, 0, 1, 0, -1, 1, 1, 1, -1, 0, 1, 1, -1, 0, 1, 0, -1, 1, 1, 1, -1, 1, 1,
]);

/**
 * Concatenate ribbons for ALL segments of one LINE record into a single positions buffer.
 */
export function lineVertices(line: { segments: number[][] }, halfW?: number): Float32Array {
  const parts: Float32Array[] = [];
  let total = 0;
  for (const seg of line.segments) { const r = lineRibbon(seg, halfW); if (r.length) { parts.push(r); total += r.length; } }
  if (parts.length === 1) return parts[0];
  const out = new Float32Array(total);
  let off = 0;
  for (const r of parts) { out.set(r, off); off += r.length; }
  return out;
}

export const DEFAULT_DOT_RADIUS = 2.0;   // CSS px — a small filled marker; ≈ the 2D SAR dot (markersPath rx 1.7), a touch larger for 3D legibility
export const DOT_FLOATS = 4;             // per vertex: cx, cy (centre, world px) + cornerX, cornerY (unit quad ∈ {−1,+1})
/**
 * Build a camera-facing BILLBOARD quad (2 tris, 6 verts) per SAR-dot MARKER point. Each vertex carries the dot
 * CENTRE (cx,cy in CSS-px world space) + a unit-quad corner ∈ {−1,+1}²; the renderer's DOTS program projects
 * the centre and offsets the corner by u_radiusPx in CLIP space (·clip.w), so the dot keeps a FIXED PIXEL SIZE
 * and faces the viewer at ANY tilt (no foreshorten/shrink — the bug the old flat-on-plane quad had). The radius
 * is a UNIFORM (DEFAULT_DOT_RADIUS), NOT baked here, so a tilt-only redraw reuses this buffer. At β=0 the centre
 * is at z=0 and clip.w=1, so the ±radius corners land on the EXACT pixels the old flat dot produced. Drawn via
 * renderer.drawDots. 4 floats/vertex (DOT_FLOATS). (Triangle fractal markers stay flat-on-plane → triVertices.)
 *   points = marker centres in CSS-px world space.
 */
export function dotVertices(points: Array<{ x: number; y: number }>): Float32Array {
  const out = new Float32Array(points.length * 6 * DOT_FLOATS);
  let o = 0;
  const v = (cx: number, cy: number, ix: number, iy: number) => { out[o++] = cx; out[o++] = cy; out[o++] = ix; out[o++] = iy; };
  for (const p of points) {
    // two tris over the unit quad — same centre, billboard corners: (−,−),(−,+),(+,−) + (+,−),(−,+),(+,+)
    v(p.x, p.y, -1, -1); v(p.x, p.y, -1, 1); v(p.x, p.y, 1, -1);
    v(p.x, p.y, 1, -1); v(p.x, p.y, -1, 1); v(p.x, p.y, 1, 1);
  }
  return out;
}

// Williams-Fractal triangle-marker dims — MIRROR the 2D markersPath (chart/indicators-host.ts:336):
// écart au prix (gap), largeur (width), hauteur (height). In the 3D world there is NO .chart-zoom split
// scale (the 2D `xk` X-compensation), so the half-width is the raw TRI_W/2 (the xk=1 case → byte-identical
// to the un-split 2D triangle). Kept here so triVertices + its unit test stay in sync with the 2D source.
export const TRI_GAP = 3, TRI_W = 7, TRI_H = 6;

// ── A2a-2 §2.8: the planar-shadow constants — ONE home (the TRI_* precedent above): interpolated into the
//    candle/column WGSL templates, read by the oracle's probe math + shaders.test's pinned guard forms. The
//    FIXED light is L = (SHADOW_SHEAR_X, SHADOW_SHEAR_Y, −1) — a caster point at height z lands at
//    (x + z·SHEAR_X, y + z·SHEAR_Y) on the price plane (world px of plane offset per world px of height; the
//    upper-left light). Behind-plane geometry (z<0, NORM_SIGNED) is light-occluded by the plane — the shader
//    shears by max(z,0). SHADOW_ALPHA = the umbra's uniform alpha at df=1 (×depthFactor at draw time; the
//    shadowMax union blend keeps overlaps at EXACTLY this value). Changing the light/alpha later = edit here
//    + a DELIBERATE tilt-golden re-record (DESIGN-a2a §3). ──
export const SHADOW_SHEAR_X = 0.45;
export const SHADOW_SHEAR_Y = 0.35;
export const SHADOW_ALPHA = 0.18;
export const TRI_FLOATS = 4;   // per vertex: cx, cy (the DATA-space marker CENTRE, mapped by the viewport) + ox, oy
                               // (the fixed px ±gap/width/height offset, added AFTER the vp → a marker keeps its shape at any zoom)
/**
 * Build a filled TRIANGLE (1 tri, 3 verts) per Williams-Fractal MARKER point, FLAT on the price plane (z=0,
 * tilting WITH the plane, β=0 pixel-identical to the 2D markersPath). Each vertex carries the marker CENTRE
 * (cx,cy — the on-bar fractal PRICE high/low → y, the SAME centre a 'dot' record carries) + the fixed px OFFSET
 * (ox,oy) of that corner. THIS layer applies the ±TRI_GAP/TRI_H offset + orientation (it is NOT baked into the
 * source), keeping collectMarkers shape-agnostic; the tri shader maps the centre data→px via the viewport then
 * ADDS the px offset (so the centre tracks the bar/price at any zoom while the triangle keeps its on-screen
 * size). EXACT inverse-Y mirror of the 2D markersPath branches (indicators-host.js:353-360):
 *   'triangle-down' = fractale HAUTE (above the high): apex at y−TRI_GAP (points DOWN toward the bar), the
 *                     two base verts at y−TRI_GAP−TRI_H, x ∈ [cx−TRI_W/2, cx+TRI_W/2].
 *   'triangle-up'   = fractale BASSE (below the low):  apex at y+TRI_GAP (points UP toward the bar), the
 *                     base at y+TRI_GAP+TRI_H.
 * Drawn via renderer.drawTri (the dedicated tri pipeline — flat colour, double-sided, no cull). With an IDENTITY
 * viewport, cx+ox reproduces the old baked vertex byte-for-byte. (SAR dots are a separate camera-facing billboard
 * via dotVertices → drawDots; only the directional fractal triangles stay flat-on-plane.)
 *   points = marker centres (the on-bar fractal price → y) in CSS-px world space (DATA space after the viewport flip).
 */
export function triVertices(points: Array<{ x: number; y: number }>, shape: 'triangle-up' | 'triangle-down'): Float32Array {
  const hw = TRI_W / 2;
  const down = shape === 'triangle-down';                     // fractale HAUTE: apex below its base, points down toward the bar
  const apexOff = down ? -TRI_GAP : TRI_GAP;                  // apex offset y — just off the price, toward the bar
  const baseOff = down ? apexOff - TRI_H : apexOff + TRI_H;   // base offset y — TRI_H further AWAY from the bar
  const out = new Float32Array(points.length * 3 * TRI_FLOATS);
  let o = 0;
  const v = (cx: number, cy: number, ox: number, oy: number) => { out[o++] = cx; out[o++] = cy; out[o++] = ox; out[o++] = oy; };
  for (const p of points) {
    v(p.x, p.y, 0, apexOff);                                  // apex (centre + on-axis gap)
    v(p.x, p.y, -hw, baseOff);                                // base-left
    v(p.x, p.y, hw, baseOff);                                 // base-right
  }
  return out;
}

// ── P2 COLUMN / BOX primitive (the canonical GPU rect-to-baseline / box kernel — DESIGN-display.md §5) ────────────
// The candle-body construction GENERALIZED into a uniform-driven box: a FRONT cap that rasterizes FLAT at β=0 (the
// only rect proven to render flat headed AND headless — cull:'none' + a full-XY front quad, unlike the binbox whose
// cull:'front' + per-vertex z-collapse kills the flattened cap) and EXTRUDES into a 3D column at β>0 (z = sz·depth·
// depthFactor). Replaces the line-expand SLAB workaround for the sub-pane histogram/ribbon (étape 5 S4); the shared
// primitive the price-type plan lowers columns/histogram/Renko/P&F onto (DESIGN-price-representations.md §9).
export const COLUMN_INSTANCE_FLOATS = 3;   // per COLUMN instance: xCenter (data), yA (baseline/box-bottom, data), yB (value/box-top, data)
export const COLUMN_VERT_COUNT = 30;       // 5 VISIBLE faces (FRONT cap + TOP/BOTTOM/LEFT/RIGHT walls; the BACK z=0 face is OMITTED so the β=0 z-collapse folds the 5 faces onto ONE front rect = SINGLE coverage, translucent-correct) × 2 tris × 3

// The static 30-vertex EXPANSION TEMPLATE for the P2 column program — a 5-face back-omitted box topology as a
// SELECTOR template (à la LINE_EXPAND_CORNERS). Each vertex = (sx∈{0,1}, sy∈{0,1}, sz∈{0,1}, faceFlag∈
// {0 cap,1 wall}); the shader expands every (xCenter, yA, yB) instance: sx picks the ±halfW column edge, sy picks
// yA/yB, sz the plane(0)/cap(depth) depth level. faceFlag is CONSTANT within each triangle so the FS's @interpolate(
// flat) cap/wall alpha + AA selector is well-defined (pinned in shaders.test.mjs). Bound slot 0. 30 verts × 4 floats.
export const COLUMN_CORNERS = (() => {
  const out = new Float32Array(COLUMN_VERT_COUNT * 4);
  let o = 0;
  const v = (sx: number, sy: number, sz: number, f: number) => { out[o++] = sx; out[o++] = sy; out[o++] = sz; out[o++] = f; };
  // a quad from 4 (sx,sy,sz) corners → two tris (0,1,2)+(0,2,3); wound with OUTWARD normals (right-hand rule).
  // ⚠️ DO NOT REORDER these corners: the β>0 `columnExtrude`/`boxExtrude` pipelines are `cull:'back'` (single coverage
  // of the convex box) and DEPEND on this outward winding — a "cleanup" that flips it would silently cull the extruded
  // cap (caught only --headed). The flat `column`/`box` pipelines are `cull:'none'` (winding moot); the shaders
  // canonicalise the axis order (min/max) so the box winding never flips with the input yA≷yB / x0≷x1 order. (NB the
  // old binbox used cull:'front' on the SAME winding — it culled its OWN cap, rendering far-walls-only at β>0, and
  // never drew a flat cap at β=0; the column/box keep their cap via none/back — that is WHY binbox was replaced.)
  const quad = (c0: number[], c1: number[], c2: number[], c3: number[], f: number) => {
    v(c0[0], c0[1], c0[2], f); v(c1[0], c1[1], c1[2], f); v(c2[0], c2[1], c2[2], f);
    v(c0[0], c0[1], c0[2], f); v(c2[0], c2[1], c2[2], f); v(c3[0], c3[1], c3[2], f);
  };
  quad([0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1], 0);   // FRONT cap (sz=1) — faceFlag 0 (the flat β=0 rect)
  quad([0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1], 1);   // TOP wall (sy=0)
  quad([0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0], 1);   // BOTTOM wall (sy=1)
  quad([1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1], 1);   // RIGHT side (sx=1)
  quad([0, 0, 0], [0, 0, 1], [0, 1, 1], [0, 1, 0], 1);   // LEFT side (sx=0)
  return out;
})();

/**
 * Per-COLUMN INSTANCE data for the GPU P2 column/box program (the shader builds the cap + 4 depth walls from these).
 * Each column = (xCenter, yA, yB): the DATA-space centre (mapped by the pane/candle viewport) + the two y-values the
 * box spans (baseline & value for a histogram; box-bottom & box-top for a Renko/P&F box) — ORDER-FREE at ALL β: the
 * flat cap is winding-agnostic (cull:'none') AND the shader canonicalises yTop=min/yBot=max so the β>0 extrude winding
 * never flips with the yA≷yB order (an upward bar has yA_px>yB_px under the y-inverting pane vp). Half-width/depth/colour are per-DRAW uniforms
 * (one pack per width/shade, like the slab's halfW), NOT per-instance. Flat Float32Array, 3 floats/instance. PURE.
 *   columns[k] = [xCenter, yA, yB]; xCenter/yA/yB are DATA-space (≡ px under an identity viewport).
 */
export function columnInstances(columns: number[][]): Float32Array {
  const out = new Float32Array(columns.length * COLUMN_INSTANCE_FLOATS);
  let o = 0;
  for (const c of columns) { out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; o += COLUMN_INSTANCE_FLOATS; }
  return out;
}

export const BOX_INSTANCE_FLOATS = 5;   // per BOX instance: x0, x1 (data x-range), yT, yB (data y-range), z (per-instance depth ∝ volume)
/**
 * Per-BOX INSTANCE data for the GPU P2 BOX program — the ARBITRARY-RECT sibling of {@link columnInstances}. Where the
 * column is symmetric (xCenter ± a per-DRAW halfW, a per-DRAW depth), the box carries a per-instance x-RANGE + a per-
 * instance depth: (x0, x1, yT, yB, z). The x-range spans an arbitrary rect (a VP bin's volume-proportional width, DIFFERENT
 * per bin) and z is the per-instance extrude (∝ the bin's volume) — neither expressible as the column's shared uniforms.
 * ORDER-FREE at ALL β: the box.wgsl shader canonicalises xLeft=min/xRight=max AND yTop=min/yBot=max, so the β>0 extrude
 * winding never flips with the input order (a VPVR bar is LEFT- or RIGHT-anchored → x0≷x1). Built on the SAME COLUMN_CORNERS
 * 30-vert box template + the candle-recipe front cap (cull:'none' flat β=0 — the proven-flat rect — → cull:'back' single-
 * coverage extrude β>0), so it rasterizes flat headless like the column (unlike the binbox it replaces). Consumers: the
 * VPVR bin; + P&F/Renko boxes when DP-3/T4 builds them (DESIGN-display §5). Flat Float32Array, 5 floats/instance. PURE.
 *   boxes[k] = {x0, x1, yT, yB, z}; all DATA-space (≡ px under an identity viewport). z omitted/0 ⇒ a flat box (β>0 too).
 */
export function boxInstances(boxes: Array<{ x0: number; x1: number; yT: number; yB: number; z?: number }>): Float32Array {
  const out = new Float32Array(boxes.length * BOX_INSTANCE_FLOATS);
  let o = 0;
  for (const b of boxes) { out[o] = b.x0; out[o + 1] = b.x1; out[o + 2] = b.yT; out[o + 3] = b.yB; out[o + 4] = b.z || 0; o += BOX_INSTANCE_FLOATS; }
  return out;
}

/**
 * Build the Ichimoku Kumo FOOTPRINT — a flat translucent strip on the price plane (z=0) under the floating
 * glass tube, so the cloud reads as ELEVATED when the chart tilts. One quad per adjacent NON-null bar PAIR,
 * spanning [yU..yL] at z=0, x from bar.x to next bar.x (6 verts × 3 floats per pair). A null bar BREAKS the
 * strip; a pinch bar (yU===yL, the Senkou A=B twist) yields a zero-height edge so the strip narrows to nothing
 * there — mirroring tubeMesh's ring radius ry→0. Same [x,y,z=0] layout as lineRibbon → drawn via the
 * LINE program (renderer.drawFootprint, which fades the alpha to 0 at β=0 + uses depthFunc LESS so it's occluded
 * by the coplanar collapsed candle → ZERO footprint at flat). <2 bars (or no adjacent pair) → empty.
 *   6 verts × 3 floats per adjacent non-null bar pair.
 */
export function footprintStrip(band: { bars: (null | { x: number; yU: number; yL: number })[] }): Float32Array {
  const bars = band.bars;
  let pairs = 0;
  for (let i = 0; i + 1 < bars.length; i++) if (bars[i] && bars[i + 1]) pairs++;
  const out = new Float32Array(pairs * 6 * 3);
  let o = 0;
  const v = (x: number, y: number) => { out[o] = x; out[o + 1] = y; out[o + 2] = 0; o += 3; };   // z=0: the shader leaves it flat on the plane
  for (let i = 0; i + 1 < bars.length; i++) {
    const A = bars[i], B = bars[i + 1];
    if (!A || !B) continue;
    // quad (A.x,A.yU)-(A.x,A.yL)-(B.x,B.yU) + (B.x,B.yU)-(A.x,A.yL)-(B.x,B.yL); a pinch (yU===yL) collapses its height
    v(A.x, A.yU); v(A.x, A.yL); v(B.x, B.yU);
    v(B.x, B.yU); v(A.x, A.yL); v(B.x, B.yL);
  }
  return out;
}
