// src/chart-render/kagi-representation.ts — the KAGI walk (DP-3 T4-P1 for Kagi; DESIGN-price-representations
// §1 Class B). Kagi (Japanese 鉤, "key") is the third Class-B type — and the ONLY one that is not a box grid:
// it is a CONTINUOUS variable-width polyline. The line runs vertically as price advances; a counter-move of
// ≥ `reversal` prints a short HORIZONTAL jog and turns the line the other way (one turn = one new column).
// The line's WEIGHT latches: it becomes YANG (陽, thick) once it rises above the prior SHOULDER (the last
// top), YIN (陰, thin) once it falls below the prior WAIST (the last bottom) — the change happens AT the
// crossing level, so a single vertical can be part-thin, part-thick.
//
// AUTHENTIC — NOT a lattice: unlike Renko/P&F (prices snapped to brick/box edges), a Kagi line plots the
// EXACT extreme prices; the reversal amount only decides WHEN to turn, never quantizes the value. So o/h/l/c
// carry real prices and there is no `edgeOf`/grid — the stamp carries only the thickness metadata.
//
// THE STORE (Class-B column shape, so the whole isBType() closure — crosshair/legend/persistence/magnet/
// live/era — is inherited FREE): one COLUMN per completed vertical (leg). x = column ordinal; o/c encode
// direction the engine way (up leg `o=lo,c=hi`; down leg `o=hi,c=lo` ⇒ `dir = c≥o`); l/h = the leg's price
// extent. The HORIZONTAL connectors are DERIVED by the renderer: the connector between column k and k+1 sits
// at the shared turning price (the tip of k = the base of k+1). Volume: the committing (reversal) bar's
// volume + the pending pot of quiet bars → the closing column (the renko/P&F first-print rule). Time map =
// the last-print epoch per column (the reversal bar; the provisional carries the newest bar).
//
// THE YIN/YANG LATCH (the novel core — pinned exhaustively in the test matrix): a single boolean `yang`
// updated continuously — set true when the line exceeds `shoulder`, false when it breaks `waist`; shoulder
// and waist update at reversals (a top → shoulder, a bottom → waist). Within ONE monotonic vertical the
// latch flips at most once (an up leg can only cross the shoulder; a down leg only the waist), so per column
// the stamp records `yangStart` (the weight at the base) + `flip` (the crossing price, NaN if none). The
// weight above/below the flip and the connector weight are pure derivations (tipWeight = flip ? !yangStart :
// yangStart), and the continuity invariant tipWeight[k] === yangStart[k+1] is a fuzz assertion.
//
// O(1) per bar, NO coarsening guard: the walk is close-driven (hl feeds two events/bar, favored-first), so a
// bar prints ≤1 (close) or ≤2 (hl) columns ⇒ column count ≤ 2·bars intrinsically — a single pass, no
// per-level loop (unlike renko, where one bar emits many bricks). A reversal RESOLUTION FLOOR keeps the
// threshold above the f64 magnitude resolution so a degenerate reversal can't stall the edge arithmetic.
//
// det-math: the percent ratio is PURE f64 ratio arithmetic (ext/(1+r), ext·(1+r)) — NO transcendental (unlike
// renko/P&F, whose log box calls Math.log): a Kagi reversal only decides WHEN to turn, so the boundary is a
// ratio COMPARE, not a level index. CELL_EPS absorbs cross-engine ULP; the walk is already bit-identical
// cross-engine on this path (no libm to seam-swap).
//
// Tier: T0 (chart-render). Every function PURE + deterministic (no Date/random; a pure fn of bars+params).

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { lineSegmentStream, LINE_SEGMENT_FLOATS } from './line-representation.ts';
import { priceToValue, makePriceToY } from './price-scale.ts';
import { pfAtrSnapshot } from './pf-representation.ts';   // the Wilder-ATR snapshot is generic (raw bars → scalar)

/** Grid params — the reversal knobs (they re-scope the drawings slot AND the display cache key). `method`
 *  IS grid-affecting (close vs high-low walks differ). */
export const KAGI_GRID_PARAM_KEYS = Object.freeze(['revMode', 'reversal', 'method', 'atrPeriod'] as const);
export const KAGI_DEFAULT_MODE = 'percent';    // classic Kagi scales across regimes — % reversal (Wyckoff-log spirit)
export const KAGI_DEFAULT_REVERSAL = 3;        // percent: 3%/reversal · fixed: 3 price units · atr: ×3 multiplier
export const KAGI_DEFAULT_METHOD = 'close';    // authentic Kagi = one close per period; 'hl' = TradingView's high-low
export const KAGI_DEFAULT_ATR_PERIOD = 14;

/** FP tolerance for reversal/crossing edges (the renko CELL_EPS discipline): a move EXACTLY at the threshold
 *  turns; a crossing EXACTLY at the shoulder/waist flips — symmetric value comparisons, relative tolerance. */
const CELL_EPS = 1e-9;
/** Percent reversal ratio floor (keeps the log arithmetic well-conditioned over any price magnitude). */
export const KAGI_PERCENT_MIN_R = 1e-6;

/** The reversal model — has price reversed by ≥ the threshold against the running extreme `ext`? Value
 *  comparisons only (never floor'd cells — the renko lesson). `kind` is the RESOLVED identity (a moving ATR
 *  box re-resolves per rebuild), for parity with the P&F gridKey discipline should count-style tools ever
 *  want Kagi anchors. */
export interface KagiReversal {
  revDown(ext: number, p: number): boolean;   // an up leg reverses: price fell ≥ threshold below ext
  revUp(ext: number, p: number): boolean;     // a down leg reverses: price rose ≥ threshold above ext
  walkable(p: number): boolean;               // finite; strictly positive on the percent (log) model
  kind: string;
}

export function makeKagiReversal(mode: string, reversal: number, atrScalar: number, absCap: number): KagiReversal {
  if (mode === 'fixed' || mode === 'atr') {
    let R = mode === 'atr' ? reversal * atrScalar : reversal;
    if (absCap > 0 && R < absCap * 1e-8) R = absCap * 1e-8;   // resolution floor (the renko edge-advance guarantee)
    if (!(R > 0)) R = 1;
    return {
      revDown: (ext, p) => (ext - p) >= R * (1 - CELL_EPS),
      revUp: (ext, p) => (p - ext) >= R * (1 - CELL_EPS),
      walkable: (p) => Number.isFinite(p),
      kind: 'f:' + R,
    };
  }
  const r = Math.max(KAGI_PERCENT_MIN_R, reversal / 100);
  return {
    // an up leg reverses when price has dropped by the ratio r from ext (p ≤ ext/(1+r)); mirror for a down leg
    revDown: (ext, p) => p <= (ext / (1 + r)) * (1 + CELL_EPS),
    revUp: (ext, p) => p >= (ext * (1 + r)) * (1 - CELL_EPS),
    walkable: (p) => Number.isFinite(p) && p > 0,
    kind: 'p:' + r,
  };
}

/** The per-column thickness stamp (the renderer reads it to split verticals + weight the connectors). Rides
 *  on the built store; never leaves the host (the emitted slab streams are plain floats). */
export interface KagiStamp {
  /** The crossing price where the weight flips WITHIN column k's vertical (NaN = one uniform weight). */
  flip: Float64Array;
  /** The weight at the BASE of column k's vertical (the end it connects from): 1 yang/thick · 0 yin/thin. */
  yangStart: Int8Array;
  /** The resolved reversal identity (for cache/tool parity — see KagiReversal.kind). */
  revKind: string;
}
export type KagiStampedStore = BarStore & { __kagi?: KagiStamp };

export interface KagiBuild {
  bars: BarStore;            // kind:'column' — o/h/l/c = the leg's real prices; dir = c≥o
  vol: Float64Array | null;  // per-column source-volume attribution (committing-bar rule + pot)
  times: Float64Array;       // per-column last-print epoch (unix s) — the lossy Class-B time map
  count: number;
}

/**
 * The pure Kagi walk. Returns the committed legs PLUS the running PROVISIONAL trailing column (always present
 * once a direction is set — the §5 "always a trailing unit" contract). Methods: 'close' (each bar contributes
 * its close — authentic Kagi) · 'hl' (each bar contributes BOTH extremes, favored-direction-first: the trend
 * side is tested before the reversal side). Non-walkable bars (NaN, or ≤0 on the percent model) are skipped
 * wholly — no walk step, no volume (the renko discipline).
 */
export function kagiColumns(
  raw: { bars: BarStore; vol: Float64Array | null; length: number; timeAt(i: number): number },
  params: RepresentationParams | null | undefined,
): KagiBuild {
  const modeP = params && params.revMode;
  const mode = modeP === 'fixed' || modeP === 'atr' ? modeP : KAGI_DEFAULT_MODE;
  const reversal = params && typeof params.reversal === 'number' && Number.isFinite(params.reversal) && (params.reversal as number) > 0 ? (params.reversal as number) : KAGI_DEFAULT_REVERSAL;
  const method = (params && params.method) === 'hl' ? 'hl' : KAGI_DEFAULT_METHOD;
  const atrPeriod = params && typeof params.atrPeriod === 'number' && Number.isFinite(params.atrPeriod) && (params.atrPeriod as number) >= 1 ? Math.floor(params.atrPeriod as number) : KAGI_DEFAULT_ATR_PERIOD;

  const n = raw.length | 0;
  const closes = raw.bars.c, highs = raw.bars.h, lows = raw.bars.l;
  const vols = raw.vol;

  let absCap = 0;
  for (let i = 0; i < n; i++) { const p = closes[i]; if (Number.isFinite(p)) { const a = Math.abs(p); if (a > absCap) absCap = a; } }
  const atrScalar = mode === 'atr' ? pfAtrSnapshot(raw, atrPeriod) : 1;
  const rev = makeKagiReversal(mode, reversal, atrScalar, absCap);

  const barWalkable = (i: number): boolean => (method === 'hl'
    ? rev.walkable(highs[i]) && rev.walkable(lows[i]) && rev.walkable(closes[i])
    : rev.walkable(closes[i]));

  // ── outputs ──
  const o: number[] = [], h: number[] = [], l: number[] = [], c: number[] = [], t: number[] = [], v: number[] = [];
  const flipA: number[] = [], yangStartA: number[] = [];

  // ── walk state ──
  let seeded = false;
  let dir = 0;                 // 0 = seeded, no direction yet · +1 up leg · −1 down leg
  let base = NaN;             // the leg's starting price (the shared turn — base of this leg = tip of the previous)
  let ext = NaN;             // the leg's running extreme (the tip)
  let yang = false;          // the weight latch (false = yin/thin · true = yang/thick)
  let legYangStart = false;  // the latch value captured at the leg's base
  let legFlip = NaN;         // the price where the latch flipped within this leg (NaN = none)
  let shoulder = NaN;        // the last top (an up leg breaks above it → yang)
  let waist = NaN;           // the last bottom (a down leg breaks below it → yin)
  let legVol = 0;            // volume accumulated into the running leg
  let pot = 0;               // pending volume of quiet (non-printing) bars
  let lastEpoch = 0;         // the newest processed bar's epoch (the provisional's time)

  const emit = (bottom: number, top: number, up: boolean, epoch: number, colVol: number, yangS: boolean, flip: number) => {
    o.push(up ? bottom : top); c.push(up ? top : bottom); l.push(bottom); h.push(top);
    t.push(epoch); v.push(colVol); yangStartA.push(yangS ? 1 : 0); flipA.push(flip);
  };

  // Grow the current leg's tip to `p`, applying the ONE latch crossing this monotonic move can produce (an up
  // leg crosses the shoulder yin→yang; a down leg crosses the waist yang→yin). Shared by an EXTEND and by a
  // leg's OPENING jump (the reversal move itself can cross a level — a bug the first draft missed).
  const growTo = (p: number): void => {
    if (dir === 1) {
      if (!yang && Number.isFinite(shoulder) && p >= shoulder - Math.abs(shoulder) * CELL_EPS && ext < shoulder) { yang = true; legFlip = shoulder; }
    } else if (dir === -1) {
      if (yang && Number.isFinite(waist) && p <= waist + Math.abs(waist) * CELL_EPS && ext > waist) { yang = false; legFlip = waist; }
    }
    ext = p;
  };
  // Open a leg in direction `d` from base `b`, capturing the latch at the base, then grow it to `p` (which may
  // already cross a level). legVol is reset to 0 — the OPENING bar's volume is added by the caller.
  const openLeg = (d: number, b: number, p: number): void => {
    dir = d; base = b; legYangStart = yang; legFlip = NaN; legVol = 0; ext = b; growTo(p);
  };

  // ONE bar step — FAVORED-DIRECTION-FIRST, so a bar takes at most ONE action (it cannot both extend a leg
  // and reverse it). `hi`/`lo` are the bar's extremes; the CLOSE method feeds hi=lo=close, so this single
  // path serves both methods. In the current direction the trend extreme (high for up, low for down) is
  // tested first: if it extends, the bar is consumed; only otherwise does the counter-extreme test a
  // reversal. The whole bar's volume goes to the ONE column it prints into (+ the pending pot); a dead-zone
  // bar pots. The seed accumulates onto `pot` (NOT a leg yet — openLeg would reset legVol and lose it).
  const stepBar = (hi: number, lo: number, epoch: number, barVol: number, seedRef: number): void => {
    if (!seeded) { seeded = true; base = seedRef; ext = seedRef; pot += barVol; return; }   // seed at the first bar's CLOSE — the NEUTRAL anchor (matches the close method + the P&F sibling); hl must NOT seed off the high, or the first leg's base + open epoch skew
    if (dir === 0) {
      // no direction yet — the first move of ≥ the reversal amount opens leg 1; on a tie the LARGER breakout wins
      const up = rev.revUp(ext, hi), down = rev.revDown(ext, lo);
      if (up && (!down || (hi - ext) >= (ext - lo))) { openLeg(1, base, hi); legVol += pot + barVol; pot = 0; }
      else if (down) { openLeg(-1, base, lo); legVol += pot + barVol; pot = 0; }
      else { pot += barVol; }
      return;
    }
    if (dir === 1) {
      if (hi > ext) { growTo(hi); legVol += pot + barVol; pot = 0; }             // FAVORED EXTEND up (consume the bar)
      else if (rev.revDown(ext, lo)) {                                          // REVERSE down — close the up leg
        emit(base, ext, true, epoch, legVol + pot + barVol, legYangStart, legFlip); pot = 0;
        shoulder = ext;                                                         // the top we just left becomes the shoulder
        openLeg(-1, ext, lo);                                                   // the closing bar's vol already went to the closing column
      } else { pot += barVol; }                                                 // dead zone
    } else {
      if (lo < ext) { growTo(lo); legVol += pot + barVol; pot = 0; }            // FAVORED EXTEND down (consume the bar)
      else if (rev.revUp(ext, hi)) {                                            // REVERSE up — close the down leg
        emit(ext, base, false, epoch, legVol + pot + barVol, legYangStart, legFlip); pot = 0;
        waist = ext;                                                            // the bottom we just left becomes the waist
        openLeg(1, ext, hi);
      } else { pot += barVol; }
    }
  };

  for (let i = 0; i < n; i++) {
    if (!barWalkable(i)) continue;                       // a hole: no walk step, no volume
    const barVol = vols ? (Number.isFinite(vols[i]) ? vols[i] : 0) : 0;
    const epoch = raw.timeAt(i);
    lastEpoch = epoch;
    if (method === 'hl') stepBar(highs[i], lows[i], epoch, barVol, closes[i]);   // hl walks the extremes but SEEDS on the close
    else { const cl = closes[i]; stepBar(cl, cl, epoch, barVol, cl); }   // close method: one price, favored-first collapses to it
  }

  // the PROVISIONAL trailing column — the running leg (base → ext), always present once a direction is set
  if (dir !== 0) {
    const up = dir === 1;
    emit(up ? base : ext, up ? ext : base, up, lastEpoch, legVol + pot, legYangStart, legFlip);
  } else if (seeded) {
    // seeded but never moved a full reversal: a degenerate single point — a zero-height provisional (a hairline)
    emit(base, base, true, lastEpoch, legVol + pot, yang, NaN);
  }

  const count = o.length;
  const bars: KagiStampedStore = {
    o: Float64Array.from(o), h: Float64Array.from(h), l: Float64Array.from(l), c: Float64Array.from(c),
    vol: null, length: count, __barStore: true, kind: 'column',
  } as KagiStampedStore;
  bars.__kagi = { flip: Float64Array.from(flipA), yangStart: Int8Array.from(yangStartA), revKind: rev.kind };
  return { bars, vol: count ? Float64Array.from(v) : null, times: Float64Array.from(t), count };
}

// ── the render surface (the masterpiece — ZERO new WGSL): Kagi lowers onto the SHIPPED line-expand SLAB
// kernel as TWO segment streams (thin/yin + thick/yang), the exact two-stream idiom columns use (up/down).
// Each vertical is split at its `flip` into ≤2 sub-segments assigned by weight; each horizontal connector
// (derived: the tip of column k = the base of k+1) carries the tip weight. The kernel expands each segment
// to a quad at a per-DRAW half-width, so thin/thick is two draws — a per-draw width, never a per-instance
// shader. ─────────────────────────────────────────────────────────────────────────────────────────────

/** The Kagi pack key (kind:name — the slab kernel, two-stream). */
export const KAGI_PIPELINE_KEY = 'kagi:kagi';

const tipYangOf = (pf: KagiStamp, i: number): number => (Number.isFinite(pf.flip[i]) ? 1 - pf.yangStart[i] : pf.yangStart[i]);

/** The per-weight ARC prefix-sum stream (item C, the dashed arc-length draw-on): 4 floats per slab
 *  instance = (cumX0, cumY0, cumX1, cumY1) — the PEN-ORDER cumulative |Δx| / |Δy| along the WHOLE
 *  polyline at the segment's start/end, DECOMPOSED per axis in data-space. Kagi segments are axis-
 *  aligned, so the true screen arc-length at any zoom is EXACTLY |sxX|·cumX + |syY|·cumY (the frame's
 *  viewport affine) — the attributes stay transform-stable while the combine happens per draw. */
export const KAGI_ARC_FLOATS = 4;

/** Build the thin (yin) + thick (yang) SLAB segment streams for the visible window. Pure; the frame's
 *  affine (data-space viewport, or the pixel fallback) maps prices→Y and ordinals→X exactly as every other
 *  Class-B stream builder (the pfInstanceStreams contract). Verticals split at `flip`; horizontal connectors
 *  derived between consecutive drawn columns. `ds = 0` (flat marks — no depth walls). `arc` carries the
 *  per-weight KAGI_ARC_FLOATS prefix sums + the whole-polyline totals (the crossfade draw-on's reveal scale). */
export function kagiSlabStreams(
  frame: CandleRenderFrame, bars: BarStore, seriesLen: number,
): { thin: { data: Float32Array; count: number }; thick: { data: Float32Array; count: number };
     arc: { thin: Float32Array; thick: Float32Array; totalX: number; totalY: number } } {
  const pf = (bars as KagiStampedStore).__kagi;
  const po = frame.packOrigin, vo = frame.vOrigin;
  const dataSpace = po != null && vo != null;
  const yOf = dataSpace
    ? (p: number) => priceToValue(p, frame.scaleMode) - (vo as number)
    : makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);
  const xOf = dataSpace
    ? (i: number) => i - (po as number)
    : (i: number) => frame.padX + (i - frame.renderStart + 0.5) * frame.slot;
  const { o, h, l, c } = bars;
  const thin: number[][] = [], thick: number[][] = [];
  const thinArc: number[] = [], thickArc: number[] = [];
  let cumX = 0, cumY = 0;   // pen-order arc accumulators (f64; the emitted floats round once at Float32Array.from)
  const push = (yang: number, x0: number, y0: number, x1: number, y1: number) => {
    (yang ? thick : thin).push([x0, y0, 0, x1, y1, 0]);   // a 2-point [x,y,ds] segment → one slab pair-instance
    const a = yang ? thickArc : thinArc;
    a.push(cumX, cumY);                                    // arc at the segment START (the pen's position before it)
    cumX += Math.abs(x1 - x0); cumY += Math.abs(y1 - y0);
    a.push(cumX, cumY);                                    // arc at the segment END
  };
  const s = Math.max(0, frame.renderStart), e = Math.min(seriesLen - 1, frame.renderEnd);
  for (let i = s; i <= e; i++) {
    const lo = l[i], hi = h[i];
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    const up = c[i] >= o[i];
    const x = xOf(i);
    const yLo = yOf(lo), yHi = yOf(hi);
    // the vertical — split at flip (in price) if present, weighting each part
    const flip = pf ? pf.flip[i] : NaN;
    const yangStart = pf ? pf.yangStart[i] : 0;
    if (pf && Number.isFinite(flip) && flip > lo && flip < hi) {
      const yF = yOf(flip);
      // base→flip = yangStart; flip→tip = the other weight. base = lo (up) or hi (down).
      if (up) { push(yangStart, x, yLo, x, yF); push(1 - yangStart, x, yF, x, yHi); }
      else { push(yangStart, x, yHi, x, yF); push(1 - yangStart, x, yF, x, yLo); }
    } else if (up) {
      push(yangStart, x, yLo, x, yHi);
    } else {
      // PEN ORDER (item C): a down vertical is traced tip-down — emit (hi → lo) so every segment's
      // endpoint order IS the pen path (the arc prefix sums interpolate along the true draw direction).
      // The slab cap is endpoint-symmetric, so the steady render is unchanged (the oracle goldens pin it).
      push(yangStart, x, yHi, x, yLo);
    }
    // the horizontal connector to the next drawn column (shared turning price = this column's tip)
    if (i < e && i + 1 <= seriesLen - 1) {
      const tipY = yOf(up ? hi : lo);
      const w = pf ? tipYangOf(pf, i) : 0;
      push(w, x, tipY, xOf(i + 1), tipY);
    }
  }
  return {
    thin: lineSegmentStream(thin),
    thick: lineSegmentStream(thick),
    arc: { thin: Float32Array.from(thinArc), thick: Float32Array.from(thickArc), totalX: cumX, totalY: cumY },
  };
}

export function kagiRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const { thin, thick, arc } = kagiSlabStreams(frame, scope.bars, scope.seriesLen);
  const po = frame.packOrigin, vo = frame.vOrigin;
  // the ARC prefix sums ride the pack's third buffer slot: thin's KAGI_ARC_FLOATS run, then thick's
  // (kagiStreamsOf subarray-splits it back) — the crossfade draw-on consumes them; the steady draw ignores them.
  const arcCat = new Float32Array(arc.thin.length + arc.thick.length);
  arcCat.set(arc.thin, 0); arcCat.set(arc.thick, arc.thin.length);
  return {
    kind: 'kagi',
    pipelineKey: KAGI_PIPELINE_KEY,
    instances: thin.count + thick.count,
    buffers: {
      instance: { gpu: null, shadow: thin.data },     // yin segments — the thin token
      vertex: { gpu: null, shadow: thick.data },      // yang segments — the thick token
      index: { gpu: null, shadow: arcCat },           // pen-order arc prefix sums (thin run ‖ thick run)
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      thinCount: thin.count,
      thickCount: thick.count,
      arcTotalX: arc.totalX,
      arcTotalY: arc.totalY,
    },
  };
}

/** Lift the thin/thick slab streams off a 'kagi' pack (the columnStreamsOf twin, kind-guarded). `arc` is
 *  the pen-order prefix-sum pair (subarray views over the pack's third buffer) + the polyline totals —
 *  absent only on a pack that never carried it (belt-and-suspenders; kagiRenderPrimitive always emits it). */
export function kagiStreamsOf(pack: PrimitivePack): { thin: { data: Float32Array; count: number }; thick: { data: Float32Array; count: number };
    arc?: { thin: Float32Array; thick: Float32Array; totalX: number; totalY: number } } {
  if (pack.kind !== 'kagi') throw new Error(`kagi pack: kind 'kagi' is the kernel contract (got '${pack.kind}')`);
  const inst = pack.buffers.instance, vert = pack.buffers.vertex;
  if (!inst || !(inst.shadow instanceof Float32Array)) throw new Error('kagi pack: a Float32Array thin stream is the kernel contract');
  const thin = { data: inst.shadow, count: pack.uniforms.thinCount ?? 0 };
  const thick = (vert && vert.shadow instanceof Float32Array) ? { data: vert.shadow, count: pack.uniforms.thickCount ?? 0 } : { data: new Float32Array(0), count: 0 };
  const idx = pack.buffers.index;
  let arc;
  if (idx && idx.shadow instanceof Float32Array && idx.shadow.length === (thin.count + thick.count) * KAGI_ARC_FLOATS) {
    arc = {
      thin: idx.shadow.subarray(0, thin.count * KAGI_ARC_FLOATS),
      thick: idx.shadow.subarray(thin.count * KAGI_ARC_FLOATS),
      totalX: pack.uniforms.arcTotalX ?? 0,
      totalY: pack.uniforms.arcTotalY ?? 0,
    };
  }
  return { thin, thick, arc };
}

export interface KagiPackUnit { data: Float32Array; count: number }
export interface KagiLiveState { readonly bars: BarStore }

/**
 * The KAGI descriptor — Class B (the renko/P&F contract shape). `transform` is identity-shaped for the
 * interface only (the app routes B types through the Class-B display cache, which calls `kagiColumns` and
 * OWNS the wrapper/time-map). renderPrimitive = the two-stream slab pack; updateLastUnit REFUSES (full-render
 * the tiny series — the Class-B live contract); liveReduce declares extend (the cache rebuilds per gen).
 */
export const KAGI_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, KagiPackUnit, KagiLiveState, KagiLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'kagi',
  klass: 'B',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return rawSeries;   // the Class-B display cache owns the real build (wrapper-level length/timeAt/idxAt)
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: kagiRenderPrimitive,
  updateLastUnit(_unit: KagiPackUnit, _ctx: KagiLiveState): boolean { return false; },
  liveReduce(state: KagiLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: {
    seriesKind: 'column', arcade: false, persistenceScope: 'own-slot',
    gridParamKeys: KAGI_GRID_PARAM_KEYS, indicatorSource: 'displayed',
  },
};
