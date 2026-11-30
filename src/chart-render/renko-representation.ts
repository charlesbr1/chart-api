// src/chart-render/renko-representation.ts — the RENKO RepresentationDescriptor (DP-3 T3-E: the Class-B
// pathfinder). Per DESIGN-price-representations §1/§5: Renko is B — a PRICE-EVENT re-binned COLUMN series
// (x = column ordinal, time non-linear/lossy), NOT one unit per time bar. The transform walks the closes
// through a price-quantized brick grid: a close a full brick beyond the last brick's far edge EXTENDS the
// run (one brick per crossed cell); a close two bricks against it REVERSES (the first opposite brick tops
// one cell back — classic 2-brick close-method Renko, no shared pivot cell). Direction is encoded the
// engine way (`dir = c ≥ o`): an up brick is `o=bottom edge, c=top edge`, a down brick the mirror; h/l are
// the brick edges (bricks have no wicks), all as PRICES — the same `makePriceToY(…, mode)` candles use maps
// them, so percent bricks on a log axis are equal-height rows with ZERO renderer branch (§5 coordinates).
//
// GPU: bricks lower onto the SHIPPED P2 column kernel — the pack is the columns recipe's two-stream 'quad'
// shape verbatim ([xCenter, yA, yB] per instance, up on `instance`, down on `vertex`), with yA/yB = the
// brick's l/h instead of baseline/value. Zero new GPU surface; the mode3d quad arm draws it as-is.
// LOD: a 'column' store never decimates (chart-frame pins lodK=1 at the source — T3-D structural), so the
// recipe emits 1:1 unconditionally; column COUNTS are bounded here by the brick-count guard (a degenerate
// brick size clamps to the raw bar count — the §3 transform guard).
//
// LIVE (v1, the honest contract): the displayed store REBUILDS per live generation through the Class-B
// display cache (chart/representation-b.ts — identity-keyed on the raw store, gen/length-keyed variants);
// a Renko walk over thousands of bars is trivial arithmetic, and the store stays ≪ raw. `updateLastUnit`
// therefore REFUSES (→ the engine full-renders the tiny series — the columns v1 precedent) and
// `liveReduce` declares 'extend' (the wrapper identity is the cache's concern). The O(1) extend-from-last-
// pivot reducer (representation-live) is the dense-feed seam, not needed at these sizes.
//
// Tier: T0 (chart-render). Every hook PURE. arcade:false (D5). persistenceScope 'own-slot' — a Class-B
// column's timeAt is LOSSY, so Renko drawings live in their OWN typed slot, re-scoped by the GRID params
// (gridParamKeys: brick mode/size — Break #2). indicatorSource 'displayed': indicators compute on the
// COLUMN closes (TradingView's Renko semantics — raw-fed values could not even align to ordinal x).

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { COLUMN_INSTANCE_FLOATS } from './columns-representation.ts';
import { priceToValue, makePriceToY } from './price-scale.ts';

/** The RENKO pack's representation key (kind:name — pickRepresentation routing space). */
export const RENKO_PIPELINE_KEY = 'quad:renko';

/** Grid params (the ONLY grid-affecting knobs — they re-scope the drawings slot, Break #2). */
export const RENKO_GRID_PARAM_KEYS = Object.freeze(['brickMode', 'brick'] as const);
/** Defaults: percent bricks self-scale across price regimes (the Wyckoff-log spirit — §5 box models). */
export const RENKO_DEFAULT_MODE = 'percent';
export const RENKO_DEFAULT_BRICK = 1;   // percent: 1% per brick; fixed: 1 price unit per brick

/** FP tolerance for grid-cell classification: a close EXACTLY on an edge belongs to that edge (touch
 *  commits) — `floor(x + EPS)` absorbs the pow/log round-trip error at exact edges. */
const CELL_EPS = 1e-9;

/** The COLUMN-COUNT GUARD (DESIGN §3 "a column-count guard clamps an absurd fixed box"): the walk emits one
 *  brick per crossed cell, so a degenerate brick (0.01 on a 1→70000 range) would emit millions — the grid
 *  SELF-COARSENS instead: when the projected cell count over the CLOSE ENVELOPE exceeds this cap, the
 *  EFFECTIVE brick is raised to the nearest sane grid (never a truncation, never an OOM; the requested
 *  params still key the cache/drawings slot — the coarsening is a display-safety clamp, deterministic). */
export const RENKO_MAX_COLUMNS = 4096;

export interface RenkoBuild {
  bars: BarStore;            // kind:'column' — o/h/l/c = brick edges (PRICES), dir = c≥o
  vol: Float64Array | null;  // per-column source-volume attribution (committing-bar rule)
  times: Float64Array;       // per-column commit epoch (unix s) — the lossy Class-B time map
  count: number;
}

/**
 * The pure Renko walk (close method, 2-brick reversal, touch-commits). Returns the committed bricks PLUS
 * one PROVISIONAL trailing column (the running partial brick — the transform ALWAYS seeds a trailing unit,
 * §5 Live), so the store is never empty while data exists. Volume: each source bar's volume goes ENTIRELY
 * to the FIRST column that bar commits (deterministic — the §3 Class-B volume rule); bars that commit
 * nothing accumulate onto the pending pot carried by the next commit (the provisional column holds the
 * uncommitted remainder). NaN-holed bars — and non-positive closes on the PERCENT grid (log-undefined) —
 * are skipped wholly (no walk step, no volume). A degenerate brick SELF-COARSENS via the column-count
 * guard (RENKO_MAX_COLUMNS over the close envelope), so the emission is hard-bounded — never an OOM, and
 * chart-frame's lodK=1 pin stays a non-hazard by construction.
 */
export function renkoColumns(
  raw: { bars: BarStore; vol: Float64Array | null; length: number; timeAt(i: number): number },
  params: RepresentationParams | null | undefined,
): RenkoBuild {
  const mode = (params && params.brickMode) === 'fixed' ? 'fixed' : RENKO_DEFAULT_MODE;
  let brickRaw = params && typeof params.brick === 'number' && Number.isFinite(params.brick) && (params.brick as number) > 0 ? (params.brick as number) : RENKO_DEFAULT_BRICK;
  const n = raw.length | 0;
  const closes = raw.bars.c;
  const vols = raw.vol;
  const o: number[] = [], h: number[] = [], l: number[] = [], c: number[] = [], t: number[] = [], v: number[] = [];

  // FIXED-grid resolution floor (review pass-3 LOW): a brick below the double-precision resolution of the
  // price magnitude stagnates the edge arithmetic (edge+1 === edge numerically past 2^53) — the count guard
  // then can't converge and the walk's inner whiles never advance. Floor the effective brick at ×10 the
  // touch tolerance scale (|price|·1e-8 ≫ the |E|·1e-9 tolerance), so edges ALWAYS advance and the guard's
  // convergence argument holds. Percent mode is structurally safe (log(1+r)→0 short-circuits emission).
  // (Applied after the envelope scan below — it needs the price magnitude.)

  // A close is WALKABLE iff finite — and, on the PERCENT grid, strictly positive (a log grid is undefined
  // at ≤ 0: a non-positive pRef would invert every edge comparison into an infinite emission loop). Such
  // bars are holes: no walk step, no volume — exactly the NaN discipline.
  const walkable = (p: number): boolean => Number.isFinite(p) && (mode !== 'percent' || p > 0);

  // ── the COLUMN-COUNT GUARD (§3), COUNT-BASED: the emitted column count scales with the price PATH
  // LENGTH (Σ per-bar cell traversals), not the envelope — a ranging series crosses the same cells
  // thousands of times (review T3 pass-2). So the guard COUNTS a dry walk (no allocations — the same
  // loop skeleton with a counter) and SELF-COARSENS the effective brick iteratively until the projected
  // count fits RENKO_MAX_COLUMNS: count(brick) is monotone non-increasing in brick, and each step
  // multiplies the brick by the overshoot ratio (×1.1 headroom; the dry count runs FULLY — an early return
  // at the cap would destroy the ratio — with a ×64 ceiling keeping a pathological pass in milliseconds), converging for
  // ANY input shape — ranging, adversarial alternation, or a flat series whose sub-tolerance brick would
  // otherwise manufacture spurious traversals. Deterministic (pure function of closes+params); the
  // REQUESTED params still key the cache/drawings slot (display-safety clamp, not a semantic change).
  {
    let absCap = 0;
    for (let i = 0; i < n; i++) { const p = closes[i]; if (Number.isFinite(p)) { const a = Math.abs(p); if (a > absCap) absCap = a; } }
    if (mode === 'fixed' && absCap > 0 && brickRaw < absCap * 1e-8) brickRaw = absCap * 1e-8;   // the resolution floor (see above)
  }
  const countWalk = (bw: number): number => {
    const rr = mode === 'percent' ? bw / 100 : 0;
    const lgs = mode === 'percent' ? Math.log(1 + rr) : 1;
    const eOf = (k: number): number => (mode === 'percent' ? pRefG * Math.pow(1 + rr, k) : k * bw);
    let cnt = 0, d = 0, e = 0, seed = false, pRefG = NaN;
    for (let i = 0; i < n; i++) {
      const p = closes[i];
      if (!walkable(p)) continue;
      if (!seed) { pRefG = p; e = Math.floor((mode === 'percent' ? Math.log(p / pRefG) / lgs : p / bw) + CELL_EPS); seed = true; continue; }
      let com = false;
      if (d >= 0) {
        while (p >= eOf(e + 1) - Math.abs(eOf(e + 1)) * CELL_EPS) { cnt++; com = true; e++; d = 1; if (cnt > RENKO_MAX_COLUMNS * 64) return cnt; }
        if (!com && d === 0) { while (p <= eOf(e - 1) + Math.abs(eOf(e - 1)) * CELL_EPS) { cnt++; com = true; e--; d = -1; if (cnt > RENKO_MAX_COLUMNS * 64) return cnt; } }
        if (!com && d === 1 && p <= eOf(e - 2) + Math.abs(eOf(e - 2)) * CELL_EPS) { cnt++; e = e - 2; d = -1; while (p <= eOf(e - 1) + Math.abs(eOf(e - 1)) * CELL_EPS) { cnt++; e--; if (cnt > RENKO_MAX_COLUMNS * 64) return cnt; } }
      } else {
        while (p <= eOf(e - 1) + Math.abs(eOf(e - 1)) * CELL_EPS) { cnt++; com = true; e--; if (cnt > RENKO_MAX_COLUMNS * 64) return cnt; }
        if (!com && p >= eOf(e + 2) - Math.abs(eOf(e + 2)) * CELL_EPS) { cnt++; e = e + 2; d = 1; while (p >= eOf(e + 1) - Math.abs(eOf(e + 1)) * CELL_EPS) { cnt++; e++; if (cnt > RENKO_MAX_COLUMNS * 64) return cnt; } }
      }
    }
    return cnt;
  };
  for (let iter = 0; iter < 8; iter++) {
    const projected = countWalk(brickRaw);
    if (projected <= RENKO_MAX_COLUMNS) break;
    brickRaw = brickRaw * (projected / RENKO_MAX_COLUMNS) * 1.1;   // monotone shrink of the count; ×1.1 headroom converges fast
  }

  // the grid: cell index of a price + the price of an edge index — percent is FIXED CELLS IN LOG SPACE
  // anchored at the first WALKABLE close (equal squares on a log axis); fixed is absolute price units.
  let pRef = NaN;
  let logStep = 0;
  const r = mode === 'percent' ? brickRaw / 100 : 0;
  const cellOf = (p: number): number => (mode === 'percent'
    ? Math.floor(Math.log(p / pRef) / logStep + CELL_EPS)
    : Math.floor(p / brickRaw + CELL_EPS));
  const edgeOf = (k: number): number => (mode === 'percent'
    ? pRef * Math.pow(1 + r, k)
    : k * brickRaw);

  let dir = 0;              // 0 = seeded, no committed brick yet; ±1 = the last committed run's direction
  let edge = 0;             // the FAR edge index of the last committed brick (top for +1, bottom for -1); the seed cell's floor pre-commit
  let pending = 0;          // uncommitted source volume (rides onto the next commit / the provisional)
  let lastT = 0;            // the newest processed bar's epoch (the provisional column's timestamp)
  let lastC = NaN;          // the newest processed close (the provisional column's running value)
  let seeded = false;

  // TOUCH-COMMIT edge tests on VALUES, never on floor'd cells: `floor(x+eps)` is up-biased — correct for
  // "close REACHED the next top edge" (≥) but off by one for "close reached the next BOTTOM edge" (≤): a
  // close of 61 sits in cell 6 yet has NOT reached E(6)=60. Symmetric value comparisons with a relative
  // tolerance make touches commit in both directions and kill the off-by-one class outright.
  const atOrAbove = (p: number, E: number): boolean => p >= E - Math.abs(E) * CELL_EPS;
  const atOrBelow = (p: number, E: number): boolean => p <= E + Math.abs(E) * CELL_EPS;

  const commit = (bottomEdgeK: number, topEdgeK: number, up: boolean, epoch: number, first: boolean, barVol: number) => {
    const lo = edgeOf(bottomEdgeK), hi = edgeOf(topEdgeK);
    o.push(up ? lo : hi); c.push(up ? hi : lo); l.push(lo); h.push(hi); t.push(epoch);
    v.push(first ? pending + barVol : 0);   // the committing bar's volume (+ the pending pot) on the FIRST brick it commits
    if (first) pending = 0;
  };

  for (let i = 0; i < n; i++) {
    if (o.length >= RENKO_MAX_COLUMNS * 2) break;              // estimator-drift BELT (unreachable when countWalk is faithful — regression-tested): never OOM, whatever the input shape
    const close = closes[i];
    if (!walkable(close)) continue;                            // a hole (NaN, or ≤0 on the percent grid): no walk step, no volume
    const barVol = vols ? (Number.isFinite(vols[i]) ? vols[i] : 0) : 0;
    const epoch = raw.timeAt(i);
    lastT = epoch; lastC = close;
    if (!seeded) { pRef = close; logStep = mode === 'percent' ? Math.log(1 + r) : 1; edge = cellOf(close); seeded = true; pending += barVol; continue; }
    let committedThisBar = false;
    if (dir >= 0) {
      while (atOrAbove(close, edgeOf(edge + 1))) { commit(edge, edge + 1, true, epoch, !committedThisBar, barVol); committedThisBar = true; edge++; dir = 1; }
      if (!committedThisBar && dir === 0) {
        // SEEDED state: no committed run yet — the first full-brick move sets the direction EITHER way
        // (the dir≥0 branch alone would make a chart that opens with a decline commit nothing until a rally).
        while (atOrBelow(close, edgeOf(edge - 1))) { commit(edge - 1, edge, false, epoch, !committedThisBar, barVol); committedThisBar = true; edge--; dir = -1; }
      }
      if (!committedThisBar && dir === 1 && atOrBelow(close, edgeOf(edge - 2))) {
        // 2-brick reversal (touch commits): the first down brick tops ONE cell below the up run's top
        commit(edge - 2, edge - 1, false, epoch, true, barVol); committedThisBar = true; edge = edge - 2; dir = -1;
        while (atOrBelow(close, edgeOf(edge - 1))) { commit(edge - 1, edge, false, epoch, false, 0); edge--; }
      }
    } else {
      while (atOrBelow(close, edgeOf(edge - 1))) { commit(edge - 1, edge, false, epoch, !committedThisBar, barVol); committedThisBar = true; edge--; }
      if (!committedThisBar && atOrAbove(close, edgeOf(edge + 2))) {
        commit(edge + 1, edge + 2, true, epoch, true, barVol); committedThisBar = true; edge = edge + 2; dir = 1;
        while (atOrAbove(close, edgeOf(edge + 1))) { commit(edge, edge + 1, true, epoch, false, 0); edge++; }
      }
    }
    if (!committedThisBar) pending += barVol;                  // nothing committed: the bar's volume waits in the pot
  }

  // the PROVISIONAL trailing column — always present once seeded (the §5 "always a trailing unit" contract):
  // spans the last committed far edge → the running close (zero-height at an exact edge is fine; the quad
  // kernel draws a hairline). Direction = the partial move's sign; the pending pot rides on it.
  if (seeded) {
    const anchor = edgeOf(edge);                               // the far edge is the provisional's origin in both directions
    o.push(anchor); c.push(lastC); l.push(Math.min(anchor, lastC)); h.push(Math.max(anchor, lastC)); t.push(lastT); v.push(pending);
  }

  const count = o.length;
  const bars: BarStore = {
    o: Float64Array.from(o), h: Float64Array.from(h), l: Float64Array.from(l), c: Float64Array.from(c),
    vol: null, length: count, __barStore: true, kind: 'column',
  } as BarStore;
  return { bars, vol: count ? Float64Array.from(v) : null, times: Float64Array.from(t), count };
}

/** Gapped binary search over the column commit epochs (the asset-series idxAt discipline): the RIGHTMOST
 *  column whose epoch ≤ sec, clamped to [0, count−1]; before-first → 0. Pure; the wrapper binds it. */
export function renkoIdxAt(times: Float64Array, sec: number): number {
  const n = times.length;
  if (!n || !Number.isFinite(sec)) return 0;
  if (sec <= times[0]) return 0;
  if (sec >= times[n - 1]) return n - 1;
  let lo = 0, hi = n - 1;
  while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (times[mid] <= sec) lo = mid; else hi = mid; }
  return lo;
}

/** Build the up/down brick streams — the columns recipe's exact instance layout ([xCenter, yA, yB]), with
 *  yA/yB = the brick's l/h and the split by `dir = c ≥ o`. Emits 1:1 (columns never decimate — T3-D). */
export function renkoInstanceStreams(
  frame: CandleRenderFrame, bars: BarStore, seriesLen: number,
): { up: { data: Float32Array; count: number }; down: { data: Float32Array; count: number } } {
  const po = frame.packOrigin, vo = frame.vOrigin;
  const dataSpace = po != null && vo != null;
  const yOf = dataSpace
    ? (p: number) => priceToValue(p, frame.scaleMode) - (vo as number)
    : makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);
  const xOf = dataSpace
    ? (i: number) => i - (po as number)
    : (i: number) => frame.padX + (i - frame.renderStart + 0.5) * frame.slot;
  const { o, h, l, c } = bars;
  const up: number[] = [], down: number[] = [];
  const s = Math.max(0, frame.renderStart), e = Math.min(seriesLen - 1, frame.renderEnd);
  for (let i = s; i <= e; i++) {
    const lo = l[i], hi = h[i];
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    (c[i] >= o[i] ? up : down).push(xOf(i), yOf(lo), yOf(hi));
  }
  return { up: { data: Float32Array.from(up), count: up.length / COLUMN_INSTANCE_FLOATS }, down: { data: Float32Array.from(down), count: down.length / COLUMN_INSTANCE_FLOATS } };
}

export function renkoRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const { up, down } = renkoInstanceStreams(frame, scope.bars, scope.seriesLen);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'quad',
    pipelineKey: RENKO_PIPELINE_KEY,
    instances: up.count + down.count,
    buffers: {
      instance: { gpu: null, shadow: up.data },     // up bricks — the up token
      vertex: { gpu: null, shadow: down.data },     // down bricks — the down token
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      upCount: up.count,
      downCount: down.count,
    },
  };
}

export interface RenkoPackUnit { data: Float32Array; count: number }
export interface RenkoLiveState { readonly bars: BarStore }

/**
 * The RENKO descriptor — Class B. `transform` is IDENTITY-SHAPED here only for the interface (the app layer
 * routes B types through the Class-B display cache — chart/representation-b.ts — which calls `renkoColumns`
 * and OWNS the wrapper/time-map; the descriptor's transform is never the B build path because a B store
 * needs its own length/timeAt/idxAt, which SeriesCore models per-wrapper, not per-store). renderPrimitive =
 * the two-stream P2 quad pack; updateLastUnit REFUSES (v1: full-render the tiny series — the columns
 * precedent); liveReduce declares extend (the cache rebuilds per generation).
 */
export const RENKO_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, RenkoPackUnit, RenkoLiveState, RenkoLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'renko',
  klass: 'B',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return rawSeries;   // the Class-B display cache owns the real build (wrapper-level length/timeAt/idxAt)
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: renkoRenderPrimitive,
  updateLastUnit(_unit: RenkoPackUnit, _ctx: RenkoLiveState): boolean { return false; },
  liveReduce(state: RenkoLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: {
    seriesKind: 'column', arcade: false, persistenceScope: 'own-slot',
    gridParamKeys: RENKO_GRID_PARAM_KEYS, indicatorSource: 'displayed',
  },
};
