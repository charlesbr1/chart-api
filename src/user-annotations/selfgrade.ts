// src/user-annotations/selfgrade.ts — #79 « Auto-évaluation des tracés » (Self-grading drawings).
// FUSION augment on trendline + hline (NO new engine kind), like _convict/_plan/_life. The host stamps a computed
// sidecar at commit-time, memoised + closed-bars-honest; render prints it. COUNTS only (« ~N » tilde), never a
// percent / « support » / proba. All fields recomputed from bars → EPHEMERAL (zero codec).
//
// REUSE, NEVER REIMPLEMENT (« fusionner, pas multiplier »):
//   - trendline RIDES = detectSwingPivots (core/structure.ts) + linePriceAt (sentinel.js, AXIS-AWARE — the same line
//     the renderer draws) + wilderAtr (stats-core.js). A pivot price IS the swing extreme detectSwingPivots already
//     validated vs ±w neighbours → rides are wick-safe for free; confirmed-only → no flicker.
//   - hline TOUCHES/BROKEN = buildTouchLedger (chart-render/drawings/levelaudit.ts) UNEDITED, fed a synthesized
//     ATR-scaled band → the reviewed re-arm hysteresis (a visit = ONE touch) + the CLOSE-through-only break
//     (outcome==='close-break') + the `active` provisional flag come byte-for-byte. A PARITY test (selfgrade.test.mjs)
//     pins our count/break to a direct buildTouchLedger call so the two can never drift.
//
// THE BAND IS ATR-SCALED, not a fixed fraction: one scale-invariant tolerance (TOL_ATR) for BOTH kinds, so a close
// beyond the hline band is a GENUINE close-through (a fixed ±0.08% band would tint « percée » on routine noise, since
// buildTouchLedger's break is a close beyond the band edge). TOL_ATR is pinned in VERSION (calibrated at build).

import { detectSwingPivots } from '../core/structure.ts';
import { linePriceAt } from './sentinel.ts';
import { wilderAtr } from '../core/stats-core.ts';
import { buildTouchLedger, N_MIN } from '../chart-render/drawings/levelaudit.ts';

// ── shared input/output shapes (loose by design — the per-kind guards narrow at runtime; mirrors the JS leaves) ──
/** one anchor of a line: a bar index + a price (both finite when valid; guarded at runtime). */
interface Anchor { bar: number; price: number; }
/** a graded drawing — only the fields these resolvers read (trendline anchors / hline price). Loose like the
 *  persisted Drawing (Record<string, any>): the host passes the full codec object; the kind guard dispatches. */
interface GradeLine { kind?: string; p1?: Anchor; p2?: Anchor; price?: number; }
/** the parallel OHLC bar columns the resolvers walk (SoA — high/low/close as array-likes). */
interface GradeBars { h: ArrayLike<number>; l: ArrayLike<number>; c: ArrayLike<number>; }
/** the host series read shape: length + the bar columns (+ optional volume for the hline census). */
interface GradeSeries { length: number; bars: GradeBars; vol?: ArrayLike<number> | null; }
/** ONE per-pass memo Map (env.cache): detectSwingPivots + wilderAtr are pass-invariant → computed once. Stores
 *  heterogeneous values (a Float64Array ATR, a SwingPivot[] census) keyed by a fingerprint string. */
type SelfgradeCache = Map<string, unknown>;
/** the per-stamp environment (PURE / DI). lastBar = last CLOSED bar (reveal-clamped); logScale folds the axis
 *  (linePriceAt is axis-dependent); atrPeriod overrides the default; cache is the shared per-pass memo. */
interface GradeEnv { lastBar?: number; logScale?: boolean; atrPeriod?: number; cache?: SelfgradeCache | null; }
/** one ridden pivot: a marker on the line at the PROJECTED price (NOT the wick). */
interface Ride { bar: number; price: number; }
/** the trendline self-grade sidecar (rides census). gradable=false → render the bare line (never dim). */
interface TrendlineGrade {
  version: string;
  kind: 'rides';
  touchCount: number;
  rides: Ride[];
  spanBars: number;
  gradable: boolean;
  warmupPivots: number;
  evaluablePivots: number;
  young: boolean;
}
/** the hline self-grade sidecar (touch census + current-state broken). */
interface HlineGrade {
  version: string;
  kind: 'touches';
  touches: number;
  broken: boolean;
  spanBars: number;
  provisional: boolean;
  belowFloor: boolean;
}

export const VERSION = 'selfgrade-1';   // bumped if TOL_ATR / BREAK_ATR / the ride test / the band synthesis changes (re-grades all)
export const TOL_ATR = 0.35;            // ride/touch zone half-width in ATR — the CONTACT tolerance for a ride (trendline) + a touch (hline). Scale-invariant; sized below levelaudit's REARM_ATR=0.5 so a ride/touch is a genuine contact.
export const BREAK_ATR = 1.0;           // hline « percée » = the LAST close sits a FULL ATR beyond the level (current state, far side of the tested approach) — DECISIVELY broken, not a marginal/recovered poke (lifecycle.js doctrine: a break must clear SIGNIFICANTLY, > the touch tolerance). Calibrated by .scratch_review/_probe-selfgrade.mjs.
export const ATR_PERIOD = 14;           // Wilder ATR period — the platform/levelaudit convention
export const PIVOT_W = 3;               // w=3 swing fractal — detectSwingPivots + levelaudit + qfib parity
export const SELFGRADE_N_MIN = N_MIN;   // below-floor threshold for the hline census — reuse levelaudit's floor (4)
export const YOUNG_BARS = PIVOT_W;      // a line whose right anchor is within this many bars of lastBar is « young »: its right-side pivots have not confirmed yet → suppress a transient 0-ride dim

// Per-PASS memo (the host passes ONE Map via env.cache for the whole ensure() pass): detectSwingPivots + wilderAtr are
// PASS-INVARIANT (same series/lastBar/period for every graded line), so this computes them ONCE, not once per line.
// A fresh Map per pass = no cross-pass staleness. Falls back to direct compute when no cache is supplied (tests).
function memo<T>(cache: SelfgradeCache | null | undefined, key: string, fn: () => T): T {
  if (!cache) return fn();
  if (cache.has(key)) return cache.get(key) as T;
  const v = fn(); cache.set(key, v); return v;
}

/**
 * Grade a TRENDLINE: the confirmed w=3 swing pivots it RIDES (within TOL_ATR·ATR of the line's projected price), from
 * the line's drawn span forward. touchCount===0 (&& gradable && !young) → the render dims the line.
 * @param line
 * @param series
 * @param env  lastBar = last CLOSED bar (reveal-clamped)
 */
export function resolveTrendlineGrade(line: GradeLine | null | undefined, series: GradeSeries | null | undefined, env: GradeEnv | null | undefined): TrendlineGrade | null {
  if (!line || line.kind !== 'trendline' || !series || !series.bars || !series.bars.h || !series.bars.l || !series.bars.c) return null;   // .c guard: wilderAtr reads the close column → total (null, never a throw), like the hline leaf
  if (!line.p1 || !line.p2 || !Number.isFinite(line.p1.bar) || !Number.isFinite(line.p2.bar)) return null;
  let lastBar = env && env.lastBar;
  if (lastBar == null || !Number.isFinite(lastBar)) return null;
  lastBar = Math.min((series.length | 0) - 1, lastBar | 0);   // defensive: never scan past the series end
  if (lastBar < PIVOT_W) return null;                          // not enough history for any confirmed pivot
  const proj = linePriceAt(line, !!(env && env.logScale));
  // un-gradable (vertical / db===0, or a ≤0 anchor on a log axis): render the BARE line — never dim a line we could not evaluate
  if (!proj) return { version: VERSION, kind: 'rides', touchCount: 0, rides: [], spanBars: 0, gradable: false, warmupPivots: 0, evaluablePivots: 0, young: false };
  const H = series.bars.h, L = series.bars.l, C = series.bars.c, cache = env && env.cache;
  const atr = memo(cache, 'atr:' + ATR_PERIOD + ':' + lastBar, () => wilderAtr(H, L, C, ATR_PERIOD, lastBar + 1));
  // DRAWN-SPAN-ONLY (line family): scan from the line's drawn left anchor forward. A line-family ray/xline with extendLeft
  // is DRAWN through pivots left of this anchor, but the grade deliberately ignores them — the extend flags never reach this
  // resolver (the grade is anchor-only, byte-identical for a plain trendline / ray / xline / arrow). No ancient-pivot graze.
  const startBar = Math.max(PIVOT_W, Math.min(line.p1.bar | 0, line.p2.bar | 0));
  const rightBar = Math.max(line.p1.bar | 0, line.p2.bar | 0);
  const pivots = memo(cache, 'piv:' + lastBar, () => detectSwingPivots(series, lastBar, PIVOT_W));
  const rides: Array<{ bar: number; price: number; _d?: number }> = []; const idxByBar = new Map<number, number>(); let warmupPivots = 0, evaluablePivots = 0;
  for (const p of pivots) {
    if (!p.confirmed) continue;                       // provisoires can evaporate next bar → would flicker the count
    if (p.bar < startBar) continue;                   // bound to the line's span forward
    const a = atr[p.bar];
    if (!(a > 0)) { warmupPivots++; continue; }       // ATR warmup → disclose, never count (and never an EVALUABLE pivot)
    const projected = proj(p.bar);
    if (!Number.isFinite(projected)) continue;
    const extreme = p.kind === 'H' ? H[p.bar] : L[p.bar];
    if (!Number.isFinite(extreme)) continue;
    evaluablePivots++;                                // a confirmed, in-span, ATR-seeded pivot we could actually test
    const dist = Math.abs(extreme - projected);
    if (dist > TOL_ATR * a) continue;
    const prev = idxByBar.get(p.bar);                 // dedupe an outside bar (emits BOTH H+L) → keep the closer match
    if (prev === undefined) { idxByBar.set(p.bar, rides.length); rides.push({ bar: p.bar, price: projected, _d: dist }); }
    else if (dist < rides[prev]._d!) rides[prev] = { bar: p.bar, price: projected, _d: dist };   // _d! : always set on push (above), stripped only after the loop (delete below); optional solely to make that delete legal → un-narrowable invariant here
  }
  for (const r of rides) delete r._d;
  // « young » only for a recent right anchor WITHIN the data [lastBar-YOUNG_BARS, lastBar] (its edge pivots cannot
  // confirm yet → suppress a transient dim). A forward-PROJECTED anchor (rightBar > lastBar) is NOT young — it must
  // still dim if its closed-bar span rides nothing.
  const young = rightBar > lastBar - YOUNG_BARS && rightBar <= lastBar;
  return { version: VERSION, kind: 'rides', touchCount: rides.length, rides, spanBars: Math.max(0, lastBar - startBar), gradable: true, warmupPivots, evaluablePivots, young };
}

/**
 * Grade an HLINE: the touch census on an ATR-scaled band at the level, via the shipped buildTouchLedger (unedited).
 * touches = terminated episodes (a visit = ONE touch); broken = the level is CURRENTLY broken (tested + the last close
 * decisively beyond, no whipsaw); provisional = an open episode at lastBar. The amber « percée » tint reads `broken`.
 * @param line
 * @param series
 * @param env
 */
export function resolveHlineGrade(line: GradeLine | null | undefined, series: GradeSeries | null | undefined, env: GradeEnv | null | undefined): HlineGrade | null {
  if (!line || line.kind !== 'hline' || line.price == null || !Number.isFinite(line.price) || !(line.price > 0)) return null;
  if (!series || !series.bars || !series.bars.h || !series.bars.l || !series.bars.c) return null;
  let lastBar = env && env.lastBar;
  if (lastBar == null || !Number.isFinite(lastBar)) return null;
  lastBar = Math.min((series.bars.c.length | 0) - 1, lastBar | 0);   // defensive: never read past the series end
  const atrPeriod = Math.max(1, Math.floor((env && env.atrPeriod) || ATR_PERIOD));
  if (atrPeriod > lastBar) return null;                              // not enough history to seed the ATR
  const C = series.bars.c, H = series.bars.h, L = series.bars.l, vol = series.vol || null, cache = env && env.cache;
  const atr = memo(cache, 'atr:' + atrPeriod + ':' + lastBar, () => wilderAtr(H, L, C, atrPeriod, lastBar + 1));
  const aRef = atr[lastBar];                                         // band half-width at the recent scale (the level's relevance is judged at current vol)
  const empty: HlineGrade = { version: VERSION, kind: 'touches', touches: 0, broken: false, spanBars: 0, provisional: false, belowFloor: true };
  if (!(aRef > 0)) return empty;                                     // un-seeded ATR → an honest empty census, never a fabricated band
  const confirmedPivots = memo(cache, 'piv:' + lastBar, () => detectSwingPivots(series, lastBar, PIVOT_W)).filter((p) => p.confirmed);
  // TOUCH census: the NARROW contact band (a wick within TOL_ATR of the level = a genuine test). touches + provisional
  // + the observation span + the APPROACH side per touch (dir) come from here.
  const half = TOL_ATR * aRef;
  const touchSweep = buildTouchLedger(C, H, L, atr, vol, confirmedPivots, atrPeriod, lastBar, line.price - half, line.price + half);
  const touches = touchSweep.rows.length;
  // « percée » = the level is CURRENTLY broken: it was tested AND the LAST close sits DECISIVELY (≥ BREAK_ATR·ATR) on the
  // FAR side of the level's LATEST role. STATE, not history — a close that pierced then RECOVERED reads « intacte » (no
  // whipsaw; re-graded each bar). The break DIRECTION comes from the MOST RECENT terminated touch's approach side, NOT a
  // majority vote: a vote ties on a flip level (support+resistance → falls through, never broken) and a majority gates
  // out a break in the other direction (a support-dominant level broken UPWARD). 'above' = last role support → broken by
  // a close BELOW; 'below' = last role resistance → broken by a close ABOVE.
  const rows = touchSweep.rows, lastRow = rows.length ? rows[rows.length - 1] : null;
  const last = C[lastBar], bbreak = BREAK_ATR * aRef;
  let broken = false;
  if (lastRow && Number.isFinite(last) && last > 0) {
    broken = lastRow.dir === 'above' ? (last < line.price - bbreak) : (last > line.price + bbreak);
  }
  return { version: VERSION, kind: 'touches', touches, broken, spanBars: Math.max(0, lastBar - touchSweep.firstBar), provisional: !!touchSweep.active, belowFloor: touches < SELFGRADE_N_MIN };
}

/** Memo fingerprint for the trendline grade. MUST fold logScale — linePriceAt is axis-dependent (the same anchors
 *  give different projected prices, hence different rides, after a log↔linear toggle). Mirrors convictGeom + the
 *  oblique scale-token rule. */
export function selfgradeTrendlineGeom(line: GradeLine | null | undefined, logScale: boolean): string {
  const p1 = line && line.p1, p2 = line && line.p2;
  return (p1 && p1.bar) + ',' + (p1 && p1.price) + ',' + (p2 && p2.bar) + ',' + (p2 && p2.price) + (logScale ? ':L' : ':l');
}

/** Memo fingerprint for the hline grade. NO scale token — an hline verdict is axis-independent (the band is price-only;
 *  the close-through compares prices, not pixels). */
export function selfgradeHlineGeom(line: GradeLine | null | undefined): string {
  return String(line && line.price);
}
