// src/user-annotations/plan.ts — #89 « Plan armé »: the armed-POSITION resolver. FUSION (« fusionner, pas multiplier »):
// NO new kind — a `position` (#13/#14, entry/stop/target) with the existing `sentinel` flag auto-resolves against
// CLOSED bars, exactly as #88 Sentinelle arms a LEVEL (sentinel.js) — this is the same augment extended from a 1-level
// line to a 3-level position. Pure / DI (no clock, no DOM, no window): the caller injects the series + the closed-bar
// cutoff, so it is deterministic and closed-bars-honest (invariant: never reads a forming bar). Stamped at commit-time
// by makeDataHost (index.js `stampPlan`), like `_life`; the chip renders from `_plan` in scene-types.js.
//
// THE RESOLUTION (a si/alors scenario, état AMBIGU first-class):
//   armé        — armed, no bar has reached the ENTRY yet.
//   déclenché   — a bar's range reached entry (a resting order fills intrabar) → in-trade, not yet resolved.
//   cible       — target reached first (win)  · realizedR = |target−entry| / |entry−stop|.
//   stop        — stop reached first (loss)   · realizedR = −1.
//   ambigu      — a single bar's range spans BOTH stop AND target → intrabar order is UNKNOWABLE (the #94 honesty):
//                 first-class, never a fabricated verdict; the realized R defaults to the WORST case (stop, −1), and
//                 `ambiguous:true` is surfaced so the chip says so.
// Intrabar touches use the bar wick [low,high] (a stop/limit fills intrabar — UNLIKE a level « cassé » which needs a
// CLOSE-through; sentinel.js stays close-based, this is order-based — the two are deliberately different, documented).

type PlanState = 'armé' | 'déclenché' | 'cible' | 'stop' | 'ambigu';
export const PLAN_STATES = ['armé', 'déclenché', 'cible', 'stop', 'ambigu'] as const;

// ── DI'd input shapes (structural; only the members this resolver reads — accepts the real position
// `line` record AND the headless test mocks, no over-claiming, mirrors loupe-data.ts) ───────────────
/** The armed position: entry=p1.price, target=p2.price, stop. */
interface PlanPos { p1: { price: number }; p2: { price: number }; stop: number; }
/** The chart series — the OHLC wick columns (SoA) + the bar↔epoch boundary. */
interface PlanSeries { bars: { h: ArrayLike<number>; l: ArrayLike<number>; c: ArrayLike<number> }; timeAt: (i: number) => number; }
/** The DI'd cutoff: lastBar = last CLOSED bar (reveal-clamped); armBar = idxAt(armEpoch). */
interface PlanEnv { lastBar: number; armBar?: number; }
/** The stamped resolution (the line._plan contract; consumed by scene-types.ts planChipParts). */
interface PlanResult {
  version: string; stampEpoch: number; filledBar: number; decidedBar: number | null;
  decidedEpoch: number | null; realizedR: number | null; ambiguous: boolean;
  state: PlanState; degenerate?: boolean;
}

/**
 * Resolve an armed position against closed bars [armBar+1, lastBar]. Side is inferred from the geometry (long =
 * target>entry>stop ; short = target<entry<stop); an upside-down setup (target & stop the same side of entry) is
 * `degenerate` and never resolved (the position render already flags it). Returns null only for an invalid input
 * (corrupt series / non-finite levels / bad lastBar). `pos` is the richer position line (only p1/p2/stop are read);
 * `env.lastBar` = last CLOSED bar (reveal-clamped), `env.armBar` = idxAt(armEpoch).
 */
export function resolvePlan(pos: PlanPos, series: PlanSeries, env: PlanEnv): PlanResult | null {
  if (!series || !series.bars || !series.bars.h || !series.bars.l || !series.bars.c || typeof series.timeAt !== 'function') return null;
  if (!pos || !pos.p1 || !pos.p2) return null;
  let lastBar = env && env.lastBar;
  if (!(lastBar >= 1)) return null;
  lastBar = Math.min((series.bars.c.length | 0) - 1, lastBar | 0);            // defensive: never read past the series end
  if (lastBar < 1) return null;
  const entry = pos.p1.price, target = pos.p2.price, stop = pos.stop;
  if (!(entry > 0) || !(target > 0) || !(stop > 0)) return null;             // 3 finite-positive levels (mirror the position render guard)
  const H = series.bars.h, L = series.bars.l;
  const stampEpoch = series.timeAt(lastBar);
  const long = target > entry && stop < entry, short = target < entry && stop > entry;
  const base = { version: VERSION, stampEpoch, filledBar: -1, decidedBar: null, decidedEpoch: null, realizedR: null, ambiguous: false };
  // an upside-down setup (target & stop on the same side of entry, or a flat level) has no honest race → flag, never resolve
  if (!long && !short) return { ...base, state: 'armé', degenerate: true };
  const dir = long ? 1 : -1;                                                  // +1 long / −1 short
  const rrR = Math.abs(target - entry) / Math.abs(entry - stop);             // reward in R if the target fills first
  const from = Math.max(0, (env && Number.isFinite(env.armBar)) ? ((env.armBar as number) | 0) : 0);   // Number.isFinite already proved armBar is a finite number (it just isn't a TS type-guard) → type-only cast, value unchanged

  // PHASE 1 — the FILL: the first closed bar after arming whose range straddles the entry (a resting order fills intrabar).
  let filledBar = -1;
  for (let i = from + 1; i <= lastBar; i++) {
    const hi = H[i], lo = L[i];
    if (Number.isFinite(hi) && Number.isFinite(lo) && lo <= entry && entry <= hi) { filledBar = i; break; }
  }
  if (filledBar < 0) return { ...base, state: 'armé' };                       // never reached entry within the closed history

  // PHASE 2 — the RACE from the fill bar: stop vs target, intrabar (wick). A bar spanning BOTH = AMBIGU (order unknowable).
  for (let i = filledBar; i <= lastBar; i++) {
    const hi = H[i], lo = L[i];
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) continue;              // a corrupt bar is transparent (no false touch)
    const tgtHit = dir > 0 ? hi >= target : lo <= target;
    const stpHit = dir > 0 ? lo <= stop : hi >= stop;
    if (tgtHit && stpHit) return { ...base, state: 'ambigu', filledBar, decidedBar: i, decidedEpoch: series.timeAt(i), realizedR: -1, ambiguous: true };   // worst-case R, ambiguity surfaced
    if (tgtHit) return { ...base, state: 'cible', filledBar, decidedBar: i, decidedEpoch: series.timeAt(i), realizedR: rrR };
    if (stpHit) return { ...base, state: 'stop', filledBar, decidedBar: i, decidedEpoch: series.timeAt(i), realizedR: -1 };
  }
  return { ...base, state: 'déclenché', filledBar };                          // filled, still open at lastBar (no verdict — never fabricated)
}

export const VERSION = 'plan-1';                                              // bumped if the resolution scheme changes (displayed on the chip)

/** A malformed position the fingerprint must survive (p1/p2/stop all optional — the body is null-safe by design). */
interface PlanGeomLine { p1?: { price?: number }; p2?: { price?: number }; stop?: number; }

/** The geometry fingerprint render-side validation compares against (the 3 levels fix the resolution). The arm epoch
 *  is part of the key separately (a re-arm restarts the scenario). */
export function planGeom(line: PlanGeomLine): string {
  return (line.p1 && line.p1.price) + ',' + (line.p2 && line.p2.price) + ',' + line.stop;   // null-safe: matches resolvePlan's guard (a malformed position yields a stable key, never throws in the un-try/caught stamping loop)
}
