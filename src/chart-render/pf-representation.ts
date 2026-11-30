// src/chart-render/pf-representation.ts — the POINT & FIGURE walk (DP-3 T4-P1; DESIGN-price-representations
// §5, the flagship). P&F is Class B — a PRICE-EVENT re-binning into a tiny column BarStore (x = column
// ordinal, time non-linear/lossy). Unlike Renko (one brick = one column), a P&F COLUMN is a same-direction
// RUN of boxes: it keeps absorbing extensions until a ≥`reversal`-box counter-move commits it and opens the
// opposite column.
//
// LEVEL formulation (the load-bearing choice): the walk thinks in LATTICE LEVELS (box edges), never in
// floor'd cell intervals — the canonical P&F fill rule is level-based ("an X prints at level k when price
// rises to ≥ edgeOf(k)"; "an O prints at level k when price falls to ≤ edgeOf(k)"), and it maps exactly
// onto the T3 renko lesson (VALUE comparisons with a relative tolerance at BOTH directions' edges; floor'd
// cells are up-biased and off-by-one downward). A column occupying levels [B..T] stores l=edgeOf(B),
// h=edgeOf(T) — the level edges AS PRICES, so the same `makePriceToY(…, mode)` candles use maps them and
// percent boxes on a log axis are equal-height rows with ZERO renderer branch (§5 coordinates).
//
// ONE-STEP-BACK (≠ renko): a reversal's first box sits ONE level back from the prior extreme — X [B..T]
// reverses into O [m..T−1] iff m ≤ T−N (so the O run covers ≥ N levels), and level T−1 is ALSO occupied by
// the X column ⇒ adjacent columns SHARE the pivot row (the staircase). Mirror for O→X. Minimum committed
// column height = N boxes (except the FIRST column, grown from the seed, which can be any height ≥ 1).
//
// O(1) per bar — WHY THERE IS NO COARSENING GUARD (the renko count-guard suite does NOT transfer):
// the walk computes the new extreme by CLOSED FORM (`upLevel`/`downLevel` — a floor/ceil on the grid index,
// then a ±1 value-comparison nudge hard-capped at 4 iterations as the termination proof), never a per-level
// loop; and a bar can print into at most ONE column (extension XOR one reversal), so the store's column
// count is intrinsically ≤ walkable bars + 1. Renko needed the iterative dry-walk coarsening because ONE
// bar there emits one COLUMN PER CROSSED CELL (unbounded in the box size); P&F's per-column box count is
// unbounded instead — which is float arithmetic in the store (l/h prices + an f64 row count), a RENDER-side
// clip concern (§5 stress #1), never an allocation hazard here.
//
// Resolution floors (termination + f64 sanity): fixed/ATR boxes floor at |maxAbsClose|·1e-8 (the renko
// floor — below it edge arithmetic stagnates); percent floors the per-box ratio at PF_PERCENT_MIN_R = 1e-6
// (level-index magnitudes stay ≤ ~3e7 over any real price range). traditional's dyadic ladder (0.25/0.5/1/2)
// is FP-exact by construction; at absurd magnitudes (≫1e9) its level identity degrades gracefully (the
// nudge cap keeps termination; the stored edge prices stay ≈ price) — it is an equity-tier preset.
//
// det-math (the T4 arbitration, option b): the grid uses DISPLAY-GRADE Math.log/Math.pow — the shipped
// renko precedent. Routing through det-math's libm-WASM would embed its ~14KB sync-instantiated blob into
// every standalone chart-lib consumer (the getIndicators() seam exists precisely to keep that out), and
// CELL_EPS (1e-9 relative) absorbs cross-engine ULP differences (~1e-16) by seven orders of magnitude —
// the residual flip risk is the measure-zero class already accepted for renko. What the P5 count tools
// actually need is INTERNAL tool≡grid consistency (they read this same grid) plus integer-ordinal payloads
// — both independent of libm identity. The walk is pure: if a server-side replay ever needs bit-identity,
// Math.log/Math.pow → detLog/detPow is a two-line seam swap here.
//
// Encoding: X-up `o=l, c=h`; O-down `o=h, c=l` (the engine's `dir = c ≥ o` sign works everywhere). At
// reversal=1 an O column can be a SINGLE level (o == c reads as "up" in generic chrome) — the `__pf.dir`
// stamp is AUTHORITATIVE for glyph direction; the chrome read-out nit is accepted-by-design (N=3 default
// never produces 1-level columns).
//
// Time map: T[col] = the epoch of the LAST bar that PRINTED into the column (created or extended it) — a
// hovered column reads "when this thrust last moved". Monotone by construction (only the trailing column
// prints). Volume: a bar's volume goes ENTIRELY to the first column it prints into (+ the pending pot of
// quiet bars since the last print); the provisional column carries the residual pot — Σ column vol equals
// Σ walkable bar vol exactly.
//
// Tier: T0 (chart-render). Every function PURE + deterministic (no Date/random; pure fn of bars+params).

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { COLUMN_INSTANCE_FLOATS } from './columns-representation.ts';
import { priceToValue, valueToPrice, makePriceToY } from './price-scale.ts';

/** Grid params (the grid-affecting knobs — they re-scope the drawings slot AND the display cache key).
 *  `method` IS grid-affecting: close vs high-low walks produce different column sequences. */
export const PF_GRID_PARAM_KEYS = Object.freeze(['boxModel', 'box', 'reversal', 'method', 'atrPeriod'] as const);
export const PF_DEFAULT_MODEL = 'percent';   // Wyckoff-log spirit — equal squares on a log axis (§5)
export const PF_DEFAULT_BOX = 1;             // percent: 1%/box · fixed: 1 price unit · atr: ×1 multiplier
export const PF_DEFAULT_REVERSAL = 3;        // the classic 3-box chart (1 = fine Wyckoff counts)
export const PF_DEFAULT_METHOD = 'close';    // classic Wyckoff; 'hl' = TradingView's default, exposed
export const PF_DEFAULT_ATR_PERIOD = 14;

/** FP tolerance for level touches (the renko CELL_EPS discipline): a price EXACTLY on a level edge PRINTS
 *  that level, in BOTH directions — symmetric value comparisons with a relative tolerance. */
const CELL_EPS = 1e-9;
/** Percent-grid per-box ratio floor: keeps level-index magnitudes ≤ ~3e7 over any real price range (f64
 *  headroom for the closed-form index + the row counts). Box params below 1e-4 % coarsen to this. */
export const PF_PERCENT_MIN_R = 1e-6;

/** The traditional-Wyckoff price-tier ladder (§5): [tier base price, box size] — dyadic sizes, FP-exact.
 *  Tier boundaries are lattice points of BOTH adjacent tiers (5/0.25=20, 20/0.5=40, 100/1=100), so the
 *  edge set is well-defined across crossings. Cumulative level counts at the bases: 5→20, 20→50, 100→130. */
export const PF_TRADITIONAL_TIERS: ReadonlyArray<readonly [number, number]> =
  Object.freeze([[0, 0.25], [5, 0.5], [20, 1], [100, 2]] as const);

export interface PfGrid {
  /** Price of lattice level k (box edges AS PRICES — what the store's h/l carry). */
  edgeOf(k: number): number;
  /** The CONTINUOUS grid index of a price (no eps, no nudge) — the render-side clip/threshold math
   *  (rows-in-band, per-column visible-row windows). Monotone; fractional between levels. */
  indexOf(p: number): number;
  /** Highest level k with `p ≥ edgeOf(k) − |edge|·eps` — the X fill rule (rose TO the level). */
  upLevel(p: number): number;
  /** Lowest level k with `p ≤ edgeOf(k) + |edge|·eps` — the O fill rule (fell TO the level). */
  downLevel(p: number): number;
  /** A price this grid can walk (finite; strictly positive on percent/traditional — log/ladder domain). */
  walkable(p: number): boolean;
}

const atOrAbove = (p: number, E: number): boolean => p >= E - Math.abs(E) * CELL_EPS;
const atOrBelow = (p: number, E: number): boolean => p <= E + Math.abs(E) * CELL_EPS;

/** Closed-form index + the ±-nudge pair, hard-capped (the termination proof — a cap hit only occurs at
 *  magnitudes where one box is below the f64 resolution of the price, where level identity is display-
 *  meaningless anyway; the walk still terminates and the stored edges stay ≈ price). */
function levelFromIndex(grid: PfGrid, p: number, x: number, up: boolean): number {
  let k = up ? Math.floor(x + CELL_EPS) : Math.ceil(x - CELL_EPS);
  if (up) {
    for (let i = 0; i < 4 && atOrAbove(p, grid.edgeOf(k + 1)); i++) k++;
    for (let i = 0; i < 4 && !atOrAbove(p, grid.edgeOf(k)); i++) k--;
  } else {
    for (let i = 0; i < 4 && atOrBelow(p, grid.edgeOf(k - 1)); i++) k--;
    for (let i = 0; i < 4 && !atOrBelow(p, grid.edgeOf(k)); i++) k++;
  }
  return k;
}

export function makeFixedPfGrid(box: number): PfGrid {
  const grid: PfGrid = {
    edgeOf: (k) => k * box,
    indexOf: (p) => p / box,
    upLevel: (p) => levelFromIndex(grid, p, p / box, true),
    downLevel: (p) => levelFromIndex(grid, p, p / box, false),
    walkable: (p) => Number.isFinite(p),
  };
  return grid;
}

export function makePercentPfGrid(r: number, pRef: number): PfGrid {
  const lgs = Math.log(1 + r);
  const grid: PfGrid = {
    edgeOf: (k) => pRef * Math.pow(1 + r, k),
    indexOf: (p) => Math.log(p / pRef) / lgs,
    upLevel: (p) => levelFromIndex(grid, p, Math.log(p / pRef) / lgs, true),
    downLevel: (p) => levelFromIndex(grid, p, Math.log(p / pRef) / lgs, false),
    walkable: (p) => Number.isFinite(p) && p > 0,
  };
  return grid;
}

export function makeTraditionalPfGrid(): PfGrid {
  // cumulative level count at each tier base: base[i] sits at level cum[i]
  const tiers = PF_TRADITIONAL_TIERS;
  const cum: number[] = [0];
  for (let i = 1; i < tiers.length; i++) cum.push(cum[i - 1] + (tiers[i][0] - tiers[i - 1][0]) / tiers[i - 1][1]);
  const edgeOf = (k: number): number => {
    let i = tiers.length - 1;
    while (i > 0 && k < cum[i]) i--;
    return tiers[i][0] + (k - cum[i]) * tiers[i][1];
  };
  const indexOf = (p: number): number => {
    let i = tiers.length - 1;
    while (i > 0 && p < tiers[i][0]) i--;
    return cum[i] + (p - tiers[i][0]) / tiers[i][1];
  };
  const grid: PfGrid = {
    edgeOf,
    indexOf,
    upLevel: (p) => levelFromIndex(grid, p, indexOf(p), true),
    downLevel: (p) => levelFromIndex(grid, p, indexOf(p), false),
    walkable: (p) => Number.isFinite(p) && p > 0,
  };
  return grid;
}

/** Wilder ATR over the RAW bars, snapshot to the FINAL value (§5: "k·ATR(period) on the source before
 *  re-binning, snapshot to a scalar at build"). Pure ± / max arithmetic — deterministic by IEEE-754, no
 *  transcendentals. Holes (any non-finite of h/l/c) are skipped wholly; TR needs the previous WALKABLE
 *  close. Degenerate outcomes (no TR computable, or a flat-zero ATR) fall back so the box stays > 0. */
export function pfAtrSnapshot(
  raw: { bars: BarStore; length: number }, period: number,
): number {
  const { h, l, c } = raw.bars;
  const n = raw.length | 0;
  const P = Math.max(1, period | 0);
  let prevClose = NaN, atr = 0, count = 0;
  for (let i = 0; i < n; i++) {
    const hi = h[i], lo = l[i], cl = c[i];
    if (!Number.isFinite(hi) || !Number.isFinite(lo) || !Number.isFinite(cl)) continue;
    if (Number.isFinite(prevClose)) {
      const tr = Math.max(hi - lo, Math.abs(hi - prevClose), Math.abs(lo - prevClose));
      count++;
      atr = count <= P ? atr + (tr - atr) / count            // running mean of the first P TRs
        : (atr * (P - 1) + tr) / P;                          // Wilder smoothing past the seed window
    }
    prevClose = cl;
  }
  if (!(atr > 0)) {
    // no TR (n<2 walkable) or a perfectly flat series: 1% of the last price magnitude, else unit
    const scale = Number.isFinite(prevClose) && prevClose !== 0 ? Math.abs(prevClose) * 0.01 : 1;
    return scale;
  }
  return atr;
}

export interface PfBuild {
  bars: BarStore;            // kind:'column' — o/h/l/c = level edges (PRICES); dir = c≥o (see __pf.dir)
  vol: Float64Array | null;  // per-column source-volume attribution (first-print rule + pending pot)
  times: Float64Array;       // per-column LAST-PRINT epoch (unix s) — the lossy Class-B time map
  count: number;
}

/** The per-column glyph geometry stamp the renderer consumes (levels as f64 — exact integers ≤ 2^53, no
 *  Int32 overflow class): bottom level, row count (hi = lo + rows − 1), authoritative direction, and the
 *  grid's edgeOf for row-edge prices. Rides on the built store; never leaves the host (packs are plain
 *  floats — the worker/xfade surfaces only ever see emitted instance streams). */
export interface PfStamp {
  lo: Float64Array;
  rows: Float64Array;
  dir: Int8Array;            // +1 X · −1 O · 0 seed-neutral (single-level provisional before any move)
  edgeOf(k: number): number;
  /** The grid's continuous index (T4-P3): rows-in-band threshold + per-column visible-row clip. */
  levelOf(p: number): number;
  /** The grid's reversal (P5): the count tools' box multiplier — a GRID param, so it rides the stamp. */
  reversal: number;
  /** The RESOLVED grid's identity (P5, review pass-5 HIGH): the grid PARAMS alone do not pin `edgeOf` —
   *  the ATR model resolves its box from a Wilder ATR over ALL raw bars, so the very same params yield a
   *  DIFFERENT lattice on every live rebuild (and the fixed model's |maxClose|·1e-8 floor can move too).
   *  The count tools' memo keys on this, so a drifting lattice re-derives their prices; a stable one
   *  (percent/traditional/plain-fixed — the overwhelming default) never costs a re-stamp. */
  gridKey: string;
}
export type PfStampedStore = BarStore & { __pf?: PfStamp };

/**
 * The pure P&F walk. Returns the committed columns PLUS the running PROVISIONAL trailing column (always
 * present once seeded — the §5 "always a trailing unit" contract). Methods: 'close' (each bar contributes
 * its close) · 'hl' (each bar contributes BOTH extremes, FAVORED-DIRECTION-FIRST: the trend side is tested
 * for extension first and a bar that extends is consumed — it cannot also reverse; at the neutral seed the
 * HIGH is tested first, a pinned convention). One action per bar: extension XOR one reversal.
 */
export function pfColumns(
  raw: { bars: BarStore; vol: Float64Array | null; length: number; timeAt(i: number): number },
  params: RepresentationParams | null | undefined,
): PfBuild {
  const modelP = params && params.boxModel;
  const model = modelP === 'fixed' || modelP === 'atr' || modelP === 'traditional' ? modelP : PF_DEFAULT_MODEL;
  let boxRaw = params && typeof params.box === 'number' && Number.isFinite(params.box) && (params.box as number) > 0 ? (params.box as number) : PF_DEFAULT_BOX;
  const N = Math.max(1, (params && typeof params.reversal === 'number' && Number.isFinite(params.reversal) ? Math.floor(params.reversal as number) : PF_DEFAULT_REVERSAL));
  const method = (params && params.method) === 'hl' ? 'hl' : PF_DEFAULT_METHOD;
  const atrPeriod = params && typeof params.atrPeriod === 'number' && Number.isFinite(params.atrPeriod) && (params.atrPeriod as number) >= 1 ? Math.floor(params.atrPeriod as number) : PF_DEFAULT_ATR_PERIOD;

  const n = raw.length | 0;
  const closes = raw.bars.c, highs = raw.bars.h, lows = raw.bars.l;
  const vols = raw.vol;

  // ── the grid ──────────────────────────────────────────────────────────────────────────────────
  // fixed/ATR floor at |maxAbsClose|·1e-8 (the renko resolution floor — edges must always advance);
  // percent floors the ratio (PF_PERCENT_MIN_R); traditional is param-free (the ladder IS the size).
  let absCap = 0;
  for (let i = 0; i < n; i++) { const p = closes[i]; if (Number.isFinite(p)) { const a = Math.abs(p); if (a > absCap) absCap = a; } }
  let grid: PfGrid;
  let gridKey: string;                                  // the RESOLVED lattice's identity (see PfStamp.gridKey)
  if (model === 'traditional') {
    grid = makeTraditionalPfGrid();
    gridKey = 't';                                      // the ladder is data-independent — one lattice, forever
  } else if (model === 'percent') {
    const r = Math.max(PF_PERCENT_MIN_R, boxRaw / 100);
    // pRef = the first walkable close (the renko percent anchor — equal squares from the series' own scale)
    let pRef = NaN;
    for (let i = 0; i < n; i++) { const p = closes[i]; if (Number.isFinite(p) && p > 0) { pRef = p; break; } }
    const anchor = Number.isFinite(pRef) ? pRef : 1;
    grid = makePercentPfGrid(r, anchor);
    gridKey = 'p:' + r + ':' + anchor;                  // stable across an append-only feed (pRef is the FIRST close)
  } else {
    let box = model === 'atr' ? boxRaw * pfAtrSnapshot(raw, atrPeriod) : boxRaw;
    if (absCap > 0 && box < absCap * 1e-8) box = absCap * 1e-8;
    if (!(box > 0)) box = 1;
    grid = makeFixedPfGrid(box);
    gridKey = 'f:' + box;                               // ATR resolves to a fixed box — one that MOVES per rebuild
  }

  // hl needs BOTH extremes walkable (a torn bar is a hole) — plus the close ONLY until the walk is
  // seeded (the seed level reads the close; past it hl never touches closes — review pass-3 LOW: the
  // stricter gate silently dropped a valid-H/L bar's prints AND its volume on a close-NaN tick).
  let seeded = false;
  const barWalkable = (i: number): boolean => (method === 'hl'
    ? grid.walkable(highs[i]) && grid.walkable(lows[i]) && (seeded || grid.walkable(closes[i]))
    : grid.walkable(closes[i]));

  // ── the walk state ────────────────────────────────────────────────────────────────────────────
  const o: number[] = [], h: number[] = [], l: number[] = [], c: number[] = [], t: number[] = [], v: number[] = [];
  const loA: number[] = [], rowsA: number[] = [], dirA: number[] = [];
  let dir = 0;               // the CURRENT (trailing) column's direction: 0 seed-neutral, ±1
  let cLo = 0, cHi = 0;      // the current column's occupied levels, inclusive
  let cT = 0;                // the current column's last-print epoch
  let cV = 0;                // the current column's attributed volume
  let pot = 0;               // pending volume of quiet bars since the last print

  const pushColumn = (bottom: number, top: number, d: number, epoch: number, vol: number) => {
    const lo = grid.edgeOf(bottom), hi = grid.edgeOf(top);
    o.push(d >= 0 ? lo : hi); c.push(d >= 0 ? hi : lo); l.push(lo); h.push(hi);
    t.push(epoch); v.push(vol); loA.push(bottom); rowsA.push(top - bottom + 1); dirA.push(d >= 0 ? (d === 0 ? 0 : 1) : -1);
  };
  const commitCurrent = () => pushColumn(cLo, cHi, dir, cT, cV);

  for (let i = 0; i < n; i++) {
    if (!barWalkable(i)) continue;                             // a hole: no walk step, no volume (renko discipline)
    const barVol = vols ? (Number.isFinite(vols[i]) ? vols[i] : 0) : 0;
    const epoch = raw.timeAt(i);
    if (!seeded) {
      seeded = true;
      cLo = cHi = grid.upLevel(closes[i]);       // seed level = rightmost lattice ≤ the first close (both methods)
      dir = 0; cT = epoch; cV = barVol;
      continue;
    }
    // the values this bar contributes, favored-direction-first ('close' = the close both ways)
    const upPx = method === 'hl' ? highs[i] : closes[i];
    const downPx = method === 'hl' ? lows[i] : closes[i];
    let printed = false;
    if (dir >= 0) {
      // trend side first: extend the X (or X-ify the neutral seed) with the up value
      const u = grid.upLevel(upPx);
      if (u > cHi) { cHi = u; if (dir === 0) dir = 1; cT = epoch; cV += pot + barVol; pot = 0; printed = true; }
      if (!printed && dir === 0) {
        // neutral seed, down side: O-ify (the seed column grows downward — not a reversal)
        const dLv = grid.downLevel(downPx);
        if (dLv < cLo) { cLo = dLv; dir = -1; cT = epoch; cV += pot + barVol; pot = 0; printed = true; }
      }
      if (!printed && dir === 1) {
        // the reversal side: an O run from ONE level back (cHi−1) must cover ≥ N levels
        const dLv = grid.downLevel(downPx);
        if (dLv <= cHi - N) {
          commitCurrent();
          const top = cHi - 1;                                  // one-step-back: share the pivot row
          dir = -1; cLo = dLv; cHi = top; cT = epoch; cV = pot + barVol; pot = 0; printed = true;
        }
      }
    } else {
      const dLv = grid.downLevel(downPx);
      if (dLv < cLo) { cLo = dLv; cT = epoch; cV += pot + barVol; pot = 0; printed = true; }
      if (!printed) {
        const u = grid.upLevel(upPx);
        if (u >= cLo + N) {
          commitCurrent();
          const bottom = cLo + 1;
          dir = 1; cLo = bottom; cHi = u; cT = epoch; cV = pot + barVol; pot = 0; printed = true;
        }
      }
    }
    if (!printed) pot += barVol;                               // quiet bar: its volume waits in the pot
  }

  // the PROVISIONAL trailing column — always present once seeded; the residual pot rides on it
  if (seeded) pushColumn(cLo, cHi, dir, cT, cV + pot);

  const count = o.length;
  const bars: PfStampedStore = {
    o: Float64Array.from(o), h: Float64Array.from(h), l: Float64Array.from(l), c: Float64Array.from(c),
    vol: null, length: count, __barStore: true, kind: 'column',
  } as PfStampedStore;
  bars.__pf = {
    lo: Float64Array.from(loA), rows: Float64Array.from(rowsA), dir: Int8Array.from(dirA),
    edgeOf: grid.edgeOf, levelOf: grid.indexOf, reversal: N, gridKey,
  };
  return { bars, vol: count ? Float64Array.from(v) : null, times: Float64Array.from(t), count };
}

// ── the render surface (T4-P3): X/O GLYPH instancing above the row-height threshold, the P2 quad
// COLUMN SILHOUETTE below it. The pack's KIND is the decision — the producer computes px-per-row from
// the frame's price band + plot height and emits EITHER a 'pfglyph' pack (one instance per VISIBLE cell,
// clipped to the band — §5 stress #1: box-row count is unbounded independent of column count) OR the
// degrade 'quad' pack. Cell geometry is the STOCKCHARTS reading — a mark is CENTRED on its level: cell k
// spans the mid-edges in VALUE space ((y(e(k−1))+y(e(k)))/2 .. (y(e(k))+y(e(k+1)))/2), so axis labels at
// lattice prices land dead-centre on the marks, adjacent cells tile exactly, and a log axis over a
// percent grid gives equal-height squares (true Wyckoff scaling) for FREE — the mid is taken AFTER
// priceToValue. The degrade silhouette spans the SAME cell extent (±½ cell beyond l/h), so the
// glyph↔silhouette threshold crossing never pops. ─────────────────────────────────────────────────────

/** The P&F silhouette pack key (the degrade path — the P2 quad kernel). */
export const PF_PIPELINE_KEY = 'quad:pf';
/** The P&F glyph pack key (the pfglyph SDF kernel). */
export const PF_GLYPH_PIPELINE_KEY = 'pfglyph:pf';
/** Below this per-row pixel height the glyphs are unreadable — emit the column silhouette instead. */
export const PF_GLYPH_MIN_ROW_PX = 3;
/** Hard ceiling on emitted glyph instances per pack (belt over the band clip — a pathological
 *  band/box combination degrades to the silhouette instead of allocating unboundedly). */
export const PF_GLYPH_EMIT_CAP = 65536;

/** Build the up/down column-silhouette streams — the columns recipe's exact instance layout
 *  ([xCenter, yA, yB]), split by the AUTHORITATIVE `__pf.dir` stamp (c ≥ o misreads single-level O
 *  columns at reversal=1); the c≥o fallback only covers a stamp-less store (never produced by
 *  pfColumns — defensive parity with renko). With the stamp, each column spans its full CELL extent
 *  (mid-edges ±½ cell beyond l/h — the glyph tiling, so the degrade never pops at the threshold);
 *  stamp-less falls back to [l..h]. Emits 1:1 (a 'column' store never decimates — the T3-D pin). */
export function pfInstanceStreams(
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
  const pf = (bars as PfStampedStore).__pf || null;
  const up: number[] = [], down: number[] = [];
  const s = Math.max(0, frame.renderStart), e = Math.min(seriesLen - 1, frame.renderEnd);
  for (let i = s; i <= e; i++) {
    const lo = l[i], hi = h[i];
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) continue;
    const isUp = pf ? pf.dir[i] >= 0 : c[i] >= o[i];
    let yA: number, yB: number;
    if (pf) {
      const B = pf.lo[i], T = B + pf.rows[i] - 1;
      yA = 0.5 * (yOf(pf.edgeOf(B - 1)) + yOf(pf.edgeOf(B)));
      yB = 0.5 * (yOf(pf.edgeOf(T)) + yOf(pf.edgeOf(T + 1)));
      if (!Number.isFinite(yA)) yA = yOf(lo);   // e(B−1) can leave a log axis' domain (traditional near 0)
      if (!Number.isFinite(yB)) yB = yOf(hi);
    } else { yA = yOf(lo); yB = yOf(hi); }
    (isUp ? up : down).push(xOf(i), yA, yB);
  }
  return { up: { data: Float32Array.from(up), count: up.length / COLUMN_INSTANCE_FLOATS }, down: { data: Float32Array.from(down), count: down.length / COLUMN_INSTANCE_FLOATS } };
}

/** Build the X/O per-CELL glyph streams ([xCenter, yLo, yHi] per visible cell), clipped to the frame's
 *  price band per column (§5 stress #1) with a rolling edge-Y memo (each lattice edge is transformed
 *  ONCE per column). Returns null when the emission would exceed PF_GLYPH_EMIT_CAP (the caller
 *  degrades) or the store carries no stamp. Two passes: exact count, then fill (subarray-trimmed for
 *  the rare NaN-edge skip — a traditional grid's e(−1) under a log axis). */
export function pfGlyphStreams(
  frame: CandleRenderFrame, bars: BarStore, seriesLen: number,
): { x: { data: Float32Array; count: number }; o: { data: Float32Array; count: number } } | null {
  const pf = (bars as PfStampedStore).__pf;
  if (!pf) return null;
  const po = frame.packOrigin, vo = frame.vOrigin;
  const dataSpace = po != null && vo != null;
  const yOf = dataSpace
    ? (p: number) => priceToValue(p, frame.scaleMode) - (vo as number)
    : makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);
  const xOf = dataSpace
    ? (i: number) => i - (po as number)
    : (i: number) => frame.padX + (i - frame.renderStart + 0.5) * frame.slot;
  const s = Math.max(0, frame.renderStart), e = Math.min(seriesLen - 1, frame.renderEnd);
  // the band's level window (continuous indices — a cell is visible iff it intersects the band).
  // frame.priceMin/priceMax are SCALE-SPACE (ln(price) under the log axis — the makePriceToY contract);
  // levelOf indexes PRICES, so convert back first (identity in linear — byte-identical there).
  // Review T4 pass-1 HIGH: feeding ln(price) straight in clipped every cell away on the default log axis.
  const bA = pf.levelOf(valueToPrice(frame.priceMin, frame.scaleMode)), bB = pf.levelOf(valueToPrice(frame.priceMax, frame.scaleMode));
  const bandLo = Math.min(bA, bB), bandHi = Math.max(bA, bB);
  const kMin = Math.ceil(bandLo) - 1, kMax = Math.floor(bandHi) + 1;
  // pass 1 — exact instance counts per token
  let nx = 0, no = 0;
  for (let i = s; i <= e; i++) {
    const B = pf.lo[i], T = B + pf.rows[i] - 1;
    const kF = Math.max(B, kMin), kT = Math.min(T, kMax);
    if (kT < kF) continue;
    const n = kT - kF + 1;
    if (pf.dir[i] >= 0) nx += n; else no += n;
    if (nx + no > PF_GLYPH_EMIT_CAP) return null;   // belt: degrade instead of unbounded allocation
  }
  // pass 2 — fill with a rolling edge memo (yPrev = y(e(k−1)), yCur = y(e(k)); one transform per edge)
  const xArr = new Float32Array(nx * 3), oArr = new Float32Array(no * 3);
  let wx = 0, wo = 0;
  for (let i = s; i <= e; i++) {
    const B = pf.lo[i], T = B + pf.rows[i] - 1;
    const kF = Math.max(B, kMin), kT = Math.min(T, kMax);
    if (kT < kF) continue;
    const cx = xOf(i);
    const isUp = pf.dir[i] >= 0;
    let yPrev = yOf(pf.edgeOf(kF - 1));
    let yCur = yOf(pf.edgeOf(kF));
    for (let k = kF; k <= kT; k++) {
      const yNext = yOf(pf.edgeOf(k + 1));
      const yLo = 0.5 * (yPrev + yCur), yHi = 0.5 * (yCur + yNext);
      if (Number.isFinite(yLo) && Number.isFinite(yHi)) {
        if (isUp) { xArr[wx] = cx; xArr[wx + 1] = yLo; xArr[wx + 2] = yHi; wx += 3; }
        else { oArr[wo] = cx; oArr[wo + 1] = yLo; oArr[wo + 2] = yHi; wo += 3; }
      }
      yPrev = yCur; yCur = yNext;
    }
  }
  return {
    x: { data: wx === xArr.length ? xArr : xArr.subarray(0, wx) as Float32Array, count: wx / 3 },
    o: { data: wo === oArr.length ? oArr : oArr.subarray(0, wo) as Float32Array, count: wo / 3 },
  };
}

/** Lift the X/O cell streams off a 'pfglyph' pack (the columnStreamsOf twin — that reader's kind guard
 *  is strict to 'quad', its kernel contract; this one is strict to 'pfglyph'). Same buffer geometry:
 *  instance = the X (up-token) stream, vertex = the O (down-token) stream, counts in the uniforms. */
export function pfGlyphCellsOf(pack: PrimitivePack): { x: { data: Float32Array; count: number }; o: { data: Float32Array; count: number } } {
  if (pack.kind !== 'pfglyph') throw new Error(`pf glyph pack: kind 'pfglyph' is the kernel contract (got '${pack.kind}')`);
  const inst = pack.buffers.instance, vert = pack.buffers.vertex;
  if (!inst || !(inst.shadow instanceof Float32Array)) throw new Error('pf glyph pack: a Float32Array X stream is the kernel contract');
  const x = { data: inst.shadow, count: pack.uniforms.upCount ?? 0 };
  const o = (vert && vert.shadow instanceof Float32Array) ? { data: vert.shadow, count: pack.uniforms.downCount ?? 0 } : { data: new Float32Array(0), count: 0 };
  return { x, o };
}

export function pfRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const po = frame.packOrigin, vo = frame.vOrigin;
  const pf = (scope.bars as PfStampedStore).__pf;
  if (pf) {
    // the glyph↔silhouette threshold: rows in the frame's price band vs the plot height. The band bounds
    // are SCALE-SPACE (the makePriceToY contract) — convert to prices before indexing the grid (identity
    // in linear; review T4 pass-1 HIGH: the raw ln(price) feed mis-sized the band on the log axis).
    const rowsInBand = Math.abs(pf.levelOf(valueToPrice(frame.priceMax, frame.scaleMode)) - pf.levelOf(valueToPrice(frame.priceMin, frame.scaleMode)));
    const pxPerRow = frame.chartH / Math.max(1, rowsInBand);
    if (pxPerRow >= PF_GLYPH_MIN_ROW_PX) {
      const g = pfGlyphStreams(frame, scope.bars, scope.seriesLen);
      if (g) {
        return {
          kind: 'pfglyph',
          pipelineKey: PF_GLYPH_PIPELINE_KEY,
          instances: g.x.count + g.o.count,
          buffers: {
            instance: { gpu: null, shadow: g.x.data },   // X cells — the up token
            vertex: { gpu: null, shadow: g.o.data },     // O cells — the down token
          },
          dirty: 'all',
          uniforms: {
            vOrigin: vo != null ? vo : 0,
            packOrigin: po != null ? po : 0,
            upCount: g.x.count,                          // columnStreamsOf reads these names verbatim
            downCount: g.o.count,
          },
        };
      }
    }
  }
  const { up, down } = pfInstanceStreams(frame, scope.bars, scope.seriesLen);
  return {
    kind: 'quad',
    pipelineKey: PF_PIPELINE_KEY,
    instances: up.count + down.count,
    buffers: {
      instance: { gpu: null, shadow: up.data },     // X columns — the up token
      vertex: { gpu: null, shadow: down.data },     // O columns — the down token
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

export interface PfPackUnit { data: Float32Array; count: number }
export interface PfLiveState { readonly bars: BarStore }

/**
 * The P&F descriptor — Class B (the renko contract shape verbatim). `transform` is identity-shaped for
 * the interface only (the app layer routes B types through the Class-B display cache, which calls
 * `pfColumns` and OWNS the wrapper/time-map). renderPrimitive = the two-stream P2 quad silhouette (P3
 * swaps in glyph instancing and demotes this to the degrade); updateLastUnit REFUSES (full-render the
 * tiny series — the Class-B live contract); liveReduce declares extend (the cache rebuilds per gen).
 */
export const PF_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, PfPackUnit, PfLiveState, PfLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'pf',
  klass: 'B',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return rawSeries;   // the Class-B display cache owns the real build (wrapper-level length/timeAt/idxAt)
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: pfRenderPrimitive,
  updateLastUnit(_unit: PfPackUnit, _ctx: PfLiveState): boolean { return false; },
  liveReduce(state: PfLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: {
    seriesKind: 'column', arcade: false, persistenceScope: 'own-slot',
    gridParamKeys: PF_GRID_PARAM_KEYS, indicatorSource: 'displayed',
  },
};
