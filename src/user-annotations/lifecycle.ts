// src/user-annotations/lifecycle.ts — S-LIFE: the shared LIFECYCLE STATE MACHINE (Wave 1 infra,
// FINDINGS §3.1/§4.1). One closed-bar evaluator + one state vocabulary, consumed by Sentinelle
// (#88) and ~8 later tools (HTF markers #90, provisional buffers #91, shelves §3.12, …).
//
// HONESTY (roadmap §5) — this is a RELECTURE (catch-up replay), NOT an alert / not real-time:
//   · verdicts come ONLY from CLOSED bars on a stated arbitration TF (intrabar is never judged);
//   · every transition is bar-stamped (the deciding close, `decidedBar` — a bar INDEX);
//   · the band tolerance is an explicit fraction of price, surfaced on the chip — never hidden;
//   · the word « alerte »/« temps réel » is banned upstream — the chip says « détecté à la relecture »;
//   · PROVISIONAL GRAMMAR (platform law, roadmap §6.0.2): a verdict whose deciding close IS the most
//     recent evaluated bar is NOT settled — the next bar can refute it (a spring/false-break reads
//     « cassé » on the spike bar, then reverts). `provisional===true` (decidedBar === evalBar) is the
//     primitive the caller maps to the hollow « cassé ? » styling; a settled verdict (a later bar has
//     confirmed it) renders solid. Exposed HERE so the ~8 consumers don't each re-derive it. NB: `retiré`
//     is provisional BY CONSTRUCTION (always stamped at evalBar) — a terminal abandonment is not really
//     « unsettled », so the consumer renders retiré as a plain dateless status, NOT with the hollow « ? ».
//
// CONTRACT (what the CALLER owns, not this pure index-based engine):
//   · CLOSED-bars-only: the caller MUST pass a series sliced to the last CLOSED bar — feed a forming
//     bar and you'd be judging intrabar (a lie). This engine cannot tell a closed bar from a forming one.
//   · EPOCH + arbitration TF: `decidedBar`/`evalBar` are bar INDICES into the passed series. The caller
//     converts them to epochs (series.timeAt) and attaches the arbitration TF token for the chip /
//     « données arrêtées au [ts] » digest header / lastEval persistence. The engine stays series-agnostic.
//   · `evalBar === null` = NO evaluable closed bar was read — INCLUDES the legit « armed in the future /
//     just now, no closed bar yet » case (fromBar ≥ length) as well as an empty/all-corrupt slice. The
//     caller shows « en attente de données », NOT a state chip (a null eval ≠ a real « armé »).
//   · `fromBar` = the first bar to EVALUATE. To exclude the placement bar itself (it sits on the origin
//     side by construction and would otherwise emit a spurious touch/break), the caller passes
//     armBar + 1. roleFor() is computed from the arm bar's close; if it lands EXACTLY on the level
//     (armClose === price) roleFor returns null and the caller re-arms on the next bar.
//   · `fromBar` is an INDEX but persistence is by EPOCH: the caller MUST re-resolve fromBar via
//     series.idxAt(armEpoch) on EVERY load — a persisted index is invalid after any history prepend
//     (back-scroll) or TF/asset switch, and a stale index silently evaluates from the wrong bar.
//   · `role` is FROZEN at arm time (persist it with the level), NOT recomputed at reload: re-deriving
//     it from a possibly-revised arm bar could flip support↔résistance and reinterpret the whole journal.
//   · DIGEST: the « depuis votre absence » count comes from `settledTransitions` (the MONOTONE total —
//     extending the series can only grow it), NOT `journal.length` (a trailing window of the last
//     JOURNAL_CAP=64, would under-report a >64-flip absence) and NOT raw `transitions`: `transitions`
//     counts the revocable `retiré` overlay, so it can DECREMENT by 1 when a retired level returns near
//     the band and un-retires. `settledTransitions = transitions − (state==='retiré' ? 1 : 0)` removes
//     that one provisional overlay → the digest delta `settledTransitions(now) − settled(lastSeen)` ≥ 0.
//
// The JOURNAL is a TRANSITION log (state changes), NOT a contact ledger: a level touched 3× then broken
// journals `touché@first → cassé@N` (re-touches at the same state are deduped). Mémoire de niveau (#3.2,
// « 9 contacts depuis 2017 ») needs its OWN full-history band sweep — do not count touches off this journal.
//
// LEVEL SHAPE: a HORIZONTAL level passes `price` (one CONSTANT value). An OBLIQUE level (trendline /
// rect-edge, FINDINGS §3.1) passes `priceAt(i)` instead — the watched value at each bar — and the band
// becomes priceAt(i)±tol(i); every transition rule below is unchanged, and a flat priceAt(i)=P is
// bit-identical to constant price:P (a property test pins this). The series-aware provider (linear
// projection from a trendline's anchors) lives in the consumer (user-annotations/sentinel.ts); the
// engine stays series-agnostic.
//
// A level is armed as SUPPORT (price sat ABOVE it at arm time) or RÉSISTANCE (price sat below).
// The machine then walks closed bars:
//
//   armé      — set, watching; no interaction yet.
//   touché    — a bar WICKED into the ±tol band but CLOSED short of a break — the level held. (Also
//               covers a bar that closes INSIDE the band: it didn't close THROUGH, so it held.)
//   cassé     — a bar CLOSED through (beyond the break threshold on the opposite side) — a real break.
//               Can fire DIRECTLY from « armé » (a gap / teleport that closes beyond, no prior wick).
//   retesté   — after a break, a later bar WICKED back to the band from the new side (a pullback).
//   inversé   — after a retest, a close CONFIRMED the broken level in its NEW role (rôle inversé:
//               broken support that then rejects price from below = resistance now).
//   retiré    — abandoned: AT the eval instant the last close is ≥ retireFrac from the level price,
//               AND no closed bar has touched the band for the last ≥ retireBars bars (the level
//               stopped mattering). A price that drifts far then returns NEAR by the last bar is
//               re-relevant → not retired (the « far » test is the eval instant, the « untouched »
//               test is the trailing window). ⚠ retiré is a terminal OVERLAY stamped at the EVAL
//               instant (`decidedBar === evalBar`), NOT the bar the level actually went silent — so
//               it carries NO meaningful « abandoned on [date] »: render it as a dateless terminal
//               status. (The true abandonment bar is a known MVP debt, alongside ATR/expiré.)
//
// A false break (a close back on the ORIGIN side after « cassé », before any confirm) reverts to
// « touché » — the break didn't hold, so the machine must not keep claiming « cassé ».
//
// HYSTERESIS (`breakFrac`): the touch band (`tolFrac`, a wick frôle) and the BREAK threshold
// (`breakFrac`, a close must clear SIGNIFICANTLY) are separable. `breakFrac` defaults to `tolFrac`
// (no hysteresis — back-compatible), but a consumer SHOULD raise it (≥ tolFrac, e.g. 1.5-2×) on a
// noisy level so a marginal poke past the band doesn't storm `cassé↔touché` transitions.
//
// KNOWN MVP DEBTS (tracked, not bugs — same comment-contract culture as the oblique hook):
//   · `retireFrac` is a FIXED % for every asset/TF. The platform doctrine for distance is ATR-relative
//     (FINDINGS §3.3, « Plancher de bruit »); 4% is noise on a weekly level and huge on 1m. v2 = accept
//     a caller-supplied `retireDist(i)` (same shape as the future oblique `priceAt(i)`).
//   · No « expiré » (time-stop) state. `retiré` is abandonment in SPACE (distance); « expiré » would be
//     abandonment in TIME (a validity window lapses). #3.6 « Plan armé » lists EXPIRÉ — out of scope for
//     the first consumer (Sentinelle hline has no time-stop), added when #3.6 is built.

type LifeState = 'armé' | 'touché' | 'cassé' | 'retesté' | 'inversé' | 'retiré';
type LifeEvent = { state: LifeState, bar: number };
type LifeResult = { state: LifeState, role: string | null, journal: LifeEvent[], transitions: number,
                    settledTransitions: number, decidedBar: number | null, evalBar: number | null,
                    provisional: boolean };

export const LIFE_STATES = ['armé', 'touché', 'cassé', 'retesté', 'inversé', 'retiré'] as const;

// The journal is a TRAILING window of the last JOURNAL_CAP transitions (the « depuis votre absence »
// digest only needs recent flips; a noisy level oscillating around the band 100k× must not persist a
// 100k-entry array = ~4 MB per level × 18 symbols). `transitions` carries the UNCAPPED total so a
// consumer still knows « 412 transitions, voici les 64 dernières ».
export const JOURNAL_CAP = 64;

export const LIFE_DEFAULTS = Object.freeze({
  tolFrac: 0.0008,      // band half-width = 0.08% of the level price (a wick within this = a touch)
  retireFrac: 0.04,     // ≥ 4% away from the band …
  retireBars: 30,       // … for this many consecutive closed bars with no touch → retiré
});

// lastClosedBar moved to core/bar-time.ts (T0) — it's generic time-bucket math, not annotation-domain logic,
// and the pure tier needs it ≤ T0 (Violation-A relocation). Importers now pull it from '../core/bar-time.ts'.

/** Origin role of a level given the close that sat next to it at arm time.
 * @param price the level price (a constant value)
 * @param armClose the close that sat next to the level at arm time
 * @returns 'support' / 'résistance', or null when undecided (exactly on the level) */
export function roleFor(price: number, armClose: number): string | null {
  if (!(Number.isFinite(price) && price > 0) || !Number.isFinite(armClose)) return null;   // Infinity > 0 is true → guard it
  if (armClose > price) return 'support';        // price ABOVE the level → it's support below
  if (armClose < price) return 'résistance';     // price BELOW → resistance above
  return null;                                    // exactly on the level → undecided (caller re-arms next bar)
}

/**
 * Walk closed bars and derive the lifecycle state + a bar-stamped journal.
 *
 * @param level
 *        constant `price` OR an oblique `priceAt(i)` (trendline / rect-edge); see the LEVEL SHAPE note above
 * @param bars
 *        the ARBITRATION series, CLOSED bars only (caller slices off a still-forming last bar)
 * @param params
 * @returns LifeResult —
 *   decidedBar = the bar of the LAST state-advancing event (the chip's « deciding close »).
 *   evalBar    = the last bar actually examined (the catch-up cursor).
 */
export function evaluateLevelLifecycle(
  level: { price?: number, priceAt?: (i: number) => number, role: string, fromBar: number },
  bars: { h: ArrayLike<number>, l: ArrayLike<number>, c: ArrayLike<number>, length: number },
  params?: { tolFrac?: number, breakFrac?: number, retireFrac?: number, retireBars?: number }
): LifeResult {
  // narrow p to a definite number: a non-number price (oblique level has none) collapses to NaN, which the
  // line-159 finite>0 gate rejects exactly as `undefined` did — so this is the prior `level && level.price`
  // with the same downstream verdicts (every use of p below treats every non-finite value identically).
  const p = level && typeof level.price === 'number' ? level.price : NaN;
  const role = (level && level.role) || null;
  // OBLIQUE hook: when level.priceAt(i) is a function the watched value follows it (trendline / rect-edge),
  // and the band becomes priceAt(i)±tol(i) at EACH bar; every transition rule below is unchanged. A flat
  // priceAt(i)=P is bit-identical to constant price:P. Validity is then per-bar (a steep projection can go
  // ≤0 far out) instead of the single up-front finite-p>0 gate.
  // Capture the narrowed provider once (typeof-guarded → non-null function or null); `oblique` is its presence.
  const priceAt = level && typeof level.priceAt === 'function' ? level.priceAt : null;
  const oblique = priceAt != null;
  const out: LifeResult = { state: 'armé', role, journal: [], transitions: 0, settledTransitions: 0, decidedBar: null, evalBar: null, provisional: false };
  if ((!oblique && !(Number.isFinite(p) && p > 0)) || (role !== 'support' && role !== 'résistance') || !bars || !bars.length) return out;   // Infinity > 0 is true → guard it
  const cfg = params || {};
  // clamp the fractions to sane bounds (a foundation surfaced on a future tolerance slider must not
  // accept a negative band that inverts p±tol, nor tolFrac≥1 that floors p−tol below 0). Same
  // self-defence as the breakFrac/retireBars clamps.
  const tolFrac = Math.min(0.5, Math.max(0, cfg.tolFrac != null ? cfg.tolFrac : LIFE_DEFAULTS.tolFrac));
  // break threshold (hysteresis): a close must clear THIS to break/reclaim; defaults to the touch band
  // (no hysteresis). Never below tolFrac — a break band tighter than the touch band makes no sense.
  const breakFrac = Math.min(0.5, Math.max(tolFrac, cfg.breakFrac != null ? cfg.breakFrac : tolFrac));
  const retireFrac = Math.max(0, cfg.retireFrac != null ? cfg.retireFrac : LIFE_DEFAULTS.retireFrac);
  // ≥1: a level can never be « cassé@N → retiré@N » on the SAME bar — retiré means it sat away for
  // at least one closed bar after the break (a fresh break is actionable, not retired).
  const retireBars = Math.max(1, cfg.retireBars != null ? cfg.retireBars : LIFE_DEFAULTS.retireBars);
  const tolC = oblique ? 0 : p * tolFrac;          // constant touch band (wick frôle) — recomputed per-bar when oblique
  const brkC = oblique ? 0 : p * breakFrac;        // constant break threshold (close must clear) — ≥ tol
  const sup = role === 'support';                 // support: break = close BELOW; résistance: break = close ABOVE
  const ff = Math.floor(level.fromBar);
  const i0 = Number.isFinite(ff) ? Math.max(0, ff) : 0;
  // bound the walk by the ACTUAL close array, not a possibly-lying `length` (a malformed caller with
  // length ≫ the typed array would otherwise loop O(length) reading undefined — up to a multi-day hang).
  // bars.length is already truthy here (the !bars.length guard above rejected 0/NaN).
  const n = Math.min(bars.length, (bars.c && bars.c.length) || 0);

  let state: LifeState = 'armé';
  let decidedBar: number | null = null;
  let awayRun = 0;                                 // closed bars with no band touch SINCE the last transition (retire gauge)
  // reset awayRun on every transition: retiré means « sat away for retireBars bars AFTER it last moved »,
  // so a fresh break (esp. a gap that breaks far) is never retired on its own bar — it must then sit.
  /** @param s next state @param bar deciding bar index */
  const push = (s: LifeState, bar: number) => {
    state = s; decidedBar = bar; awayRun = 0; out.transitions++;
    out.journal.push({ state: s, bar });
    if (out.journal.length > JOURNAL_CAP) out.journal.shift();   // trailing window — `transitions` keeps the uncapped total
  };

  for (let i = i0; i < n; i++) {
    const hi = bars.h[i], lo = bars.l[i], cl = bars.c[i];
    if (!Number.isFinite(hi) || !Number.isFinite(lo) || !Number.isFinite(cl)) continue;
    let pi = p, tol = tolC, brk = brkC;
    if (priceAt) { pi = priceAt(i); if (!(Number.isFinite(pi) && pi > 0)) continue; tol = pi * tolFrac; brk = pi * breakFrac; }   // skip a bar where the projection is degenerate (≤0 / non-finite) — not evaluable
    out.evalBar = i;
    // wick reaches the TOUCH band (range overlaps [p-tol, p+tol])
    const wickTouch = lo <= pi + tol && hi >= pi - tol;
    // a CLOSE beyond the BREAK threshold on the breaking side (support breaks DOWN, résistance breaks UP)
    const closedThrough = sup ? cl < pi - brk : cl > pi + brk;
    // a CLOSE back on the ORIGIN side beyond the BREAK threshold (support origin = above, résistance = below)
    const closedOrigin = sup ? cl > pi + brk : cl < pi - brk;

    awayRun = wickTouch ? 0 : awayRun + 1;

    if (state === 'armé' || state === 'touché') {
      if (closedThrough) push('cassé', i);
      else if (wickTouch && (state as LifeState) !== 'touché') push('touché', i);   // state is closure-mutated via push() — TS CFA over-narrows the union, so re-widen (no-op at runtime)
    } else if (state === 'cassé') {
      if (closedOrigin) push('touché', i);          // false break — the level was reclaimed, it held
      else if (wickTouch) push('retesté', i);       // pullback to the broken level from the new side
    } else if (state === 'retesté') {
      if (closedThrough) push('inversé', i);        // the retest was rejected → rôle inversé confirmed
      else if (closedOrigin) push('touché', i);     // reclaimed back through → false break, held
    } else if (state === 'inversé') {
      if (closedOrigin) push('touché', i);          // role re-flipped (rare) — the level is back to holding
      else if (wickTouch) push('retesté', i);       // another pullback to the now-reversed level
    }
  }

  // retiré is a TERMINAL overlay, never an interaction state: ANY level (whatever its last label) that
  // has sat ≥ retireFrac from the price AND untouched for retireBars closed bars has stopped mattering.
  // It is eligible from EVERY state, not just cassé/inversé/armé: a level « touché » or « retesté » ONCE
  // and then abandoned far away for good is dead too — a dead level must not look alive forever (the very
  // noise Sentinelle exists to suppress). The far + awayRun gates already protect a level still holding
  // near the band (far=false when near; awayRun low when recently touched), so no live level retires.
  if (out.evalBar != null) {
    const last = bars.c[out.evalBar];
    const pe = priceAt ? priceAt(out.evalBar) : p;                               // the watched value AT the eval instant
    const far = Number.isFinite(last) && Number.isFinite(pe) && pe > 0 && Math.abs(last - pe) / pe >= retireFrac;   // distance from the level value, at the eval instant
    if (far && awayRun >= retireBars) push('retiré', out.evalBar);               // …and untouched for the trailing retireBars
  }

  out.state = state;
  out.decidedBar = decidedBar;
  // the digest-safe monotone count: raw `transitions` counts the revocable `retiré` overlay (which can
  // un-retire on a later eval → −1); strip it so extending the series can only grow this.
  out.settledTransitions = out.transitions - ((state as LifeState) === 'retiré' ? 1 : 0);   // state is closure-mutated via push() — TS CFA over-narrows the union, so re-widen (no-op at runtime)
  // provisional: the current verdict's deciding close IS the most recent evaluated bar → not yet
  // confirmed by a following bar (a spring/false-break would read « cassé » here, then revert next bar).
  // armé-never-moved (decidedBar null) has no verdict to qualify → not provisional. NB: a fresh `retiré`
  // is stamped at evalBar → always provisional on the bar it first appears (a re-touch next bar revokes
  // it) — the chip renders « retiré ? » hollow there.
  out.provisional = decidedBar != null && decidedBar === out.evalBar;
  return out;
}
