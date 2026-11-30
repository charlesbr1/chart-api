// src/core/structure.ts — #91 Tampons provisoires: the market-STRUCTURE engine. Computes swing pivots
// (a w=3 fractal) and the structure events they imply — HH/HL/LH/LL labels + BoS/ChoCh breaks +
// wick-only pokes — each in TWO honest states: CONFIRMÉ (the rule is fully satisfied by closed bars)
// or PROVISOIRE (the confirmation lag, made visible). The repaint LuxAlgo/SMC indicators hide is the
// product here: a stamp near the live edge is hollow « ? » until enough closed bars settle it.
//
// PURE / DI — no window, no clock (the caller passes nowSec). HONESTY (roadmap §5):
//   · everything is judged on CLOSED bars only (lastClosedBar drops a still-forming trailing bucket on
//     derived tfs; a non-finite nowSec → judge nothing) — a RELECTURE, never a live « alerte ».
//   · a swing pivot needs w closed bars on EACH side; with fewer than w bars to its right it is
//     PROVISOIRE (a higher high to its right would erase it). A break/poke decided on the LAST closed
//     bar is PROVISOIRE (the next bar can refute it) — the same `decidedBar === evalBar` primitive the
//     S-LIFE engine exposes (lifecycle.js), here applied to structure events.
//   · a WICK beyond a swing that does NOT close beyond is NEVER a BoS — it is a « mèche au-delà (non
//     clos) »: the level was tested and held (the §5 guardrail, non-negotiable).
//   · provisionals carry `state:'provisoire'` so the caller excludes them from every count/stat/grade.
//
// The w=3 fractal matches the convention the trendline grader + the editor's pivot-snap already use
// (level-format.js `detectPivots`, training-game-fib.js `getFibSnapPivots`) — the structure stamps land
// on the SAME swings a player's pen snaps to. This engine adds what those lack: a closed-bars cutoff,
// the confirmed/provisional split, both kinds in one ordered list, and the break/poke derivation.
//
// BoS vs ChoCh convention (stated on-chart in the legend): walk closed bars tracking the most-recent
// CONFIRMED swing high (the up-reference) and swing low (the down-reference) + a prevailing bias.
//   · BoS  (break of structure)      = a CLOSE beyond the active swing in the bias direction → continuation.
//   · ChoCh (change of character)    = the FIRST close beyond the swing AGAINST the bias → the trend may
//                                      be turning; the bias flips and later same-direction breaks are BoS.
//   · the very first break (no prior bias) is labelled BoS (it breaks the initial structure).
// A reference is consumed by its break (one break per level) and replaced by the next same-kind swing that
// confirms; the opposite-side reference persists (the protected swing rises/falls with the trend).

import { lastClosedBar } from './bar-time.ts';

const DEFAULT_W = 3;

interface SwingPivot { bar: number; price: number; kind: 'H' | 'L'; confirmed: boolean; }

interface StructureSeries {
  length: number;
  bars: { h: ArrayLike<number>; l: ArrayLike<number>; c: ArrayLike<number> };
  timeAt: (i: number) => number;
}
interface StructureEnv { stepSec: number; nowSec: number; w?: number; }

/**
 * w-fractal swing pivots over CLOSED bars [0, lastBar]. A bar is a pivot HIGH if no bar within ±w has a
 * STRICTLY greater high (ties allowed — matches the game's detectPivots), symmetric for pivot LOW. The
 * LEFT window (i-w..i-1) must fully exist (we never claim a pivot whose left side predates the data);
 * the RIGHT window may be incomplete near the edge → that pivot is `confirmed:false` (PROVISOIRE).
 * Emitted in bar order; a single bar can be BOTH a high and a low pivot (an outside bar at an extreme).
 * @param series
 * @param lastBar  last CLOSED bar index (the caller's lastClosedBar)
 * @param w        bars required on each side (default 3)
 */
export function detectSwingPivots(series: { bars: { h: ArrayLike<number>; l: ArrayLike<number> } }, lastBar: number, w = DEFAULT_W): SwingPivot[] {
  const out: SwingPivot[] = [];
  if (!series || !series.bars || !series.bars.h || !series.bars.l) return out;
  if (!(w >= 1) || !Number.isInteger(w) || !(lastBar >= w)) return out;   // positive INTEGER window; need at least a full LEFT side (i ≥ w), the right may be partial → provisoire
  const H = series.bars.h, L = series.bars.l;
  for (let i = w; i <= lastBar; i++) {
    const hi = H[i], lo = L[i];
    const rightFull = i + w <= lastBar;
    const rEnd = Math.min(i + w, lastBar);
    if (Number.isFinite(hi)) {
      let isHigh = true;
      for (let j = i - w; j <= rEnd; j++) { if (j !== i && H[j] > hi) { isHigh = false; break; } }
      if (isHigh) out.push({ bar: i, price: hi, kind: 'H', confirmed: rightFull });
    }
    if (Number.isFinite(lo)) {
      let isLow = true;
      for (let j = i - w; j <= rEnd; j++) { if (j !== i && L[j] < lo) { isLow = false; break; } }
      if (isLow) out.push({ bar: i, price: lo, kind: 'L', confirmed: rightFull });
    }
  }
  return out;
}

/**
 * A structure stamp for the overlay. Consumer INVARIANTS:
 *   · `price` is the Y value to plot: swing → the pivot price; wick → the wick tip; break → the broken
 *     swing LEVEL (NOT the breaking close), so `price === level` on a break.
 *   · `side` encodes direction uniformly — 'high' = an upward event (a high pivot / an up-break / a wick
 *     above), 'low' = a downward event. (No separate `dir`: it would only duplicate `side`.)
 *   · `level`/`refBar` are present only on break & wick (the swept swing + its bar, for a connector);
 *     absent on swing.
 *   · `state` mirrors the S-LIFE vocabulary (lifecycle.js): a 'provisoire' stamp is refutable by the next
 *     bar → the caller renders it hollow « ? » and EXCLUDES it from every count / stat / grade.
 */
interface StructureStamp {
  type: 'swing' | 'break' | 'wick';
  label: 'HH' | 'HL' | 'LH' | 'LL' | 'EQH' | 'EQL' | 'BoS' | 'ChoCh' | 'mèche';
  bar: number;
  price: number;
  side: 'high' | 'low';
  state: 'confirmé' | 'provisoire';
  level?: number;
  refBar?: number;
  stampEpoch: number;
}

/**
 * The #91 stamps for the whole CLOSED history. Reads the STORED series (frozen in-session — the live
 * forming bar is display-only); the caller DISCLOSES the freshness (`stampEpoch`) in the legend and does
 * NOT timer-recompute (that would risk judging a still-partial derived bucket). EPHEMERAL output —
 * recomputed on every data change, never persisted (so the accented French state tokens are display-side
 * only, not a serialized contract). `stampEpoch` is denormalised onto each stamp (mirrors htf-levels.js;
 * the overlay reads `stamps[0].stampEpoch` and only when there ARE stamps).
 * @param series
 * @param env
 * @returns  NOT globally bar-sorted: the full swing block (bar-ascending) precedes the break/wick block
 *   (bar-ascending). Filter by `type` (the overlay does); never assume one global order.
 */
export function computeStructure(series: StructureSeries, env: StructureEnv): StructureStamp[] {
  const out: StructureStamp[] = [];
  if (!series || !series.length || !series.bars || !series.bars.h || !series.bars.l || !series.bars.c) return out;
  const stepSec = (env && env.stepSec) || 0;
  const nowSec = env && env.nowSec;
  const w = Math.max(1, Math.floor((env && env.w) || DEFAULT_W));   // a positive integer (a fractional w would silently break the exact `bar + w === b` activation match)
  if (!(stepSec > 0)) return out;                                // no usable bar duration → can't drop a forming bucket
  if (!Number.isFinite(nowSec)) return out;                      // §5: no usable clock → judge nothing
  const lastBar = lastClosedBar((i: number) => series.timeAt(i), series.length, stepSec, nowSec);
  if (lastBar < 2 * w) return out;                               // too little closed history for even one full fractal
  const stampEpoch = series.timeAt(lastBar);                     // « données arrêtées au [last closed] »

  const pivots = detectSwingPivots(series, lastBar, w);

  // ── swing labels: compare each pivot to the previous pivot of the SAME kind. Higher/lower → HH/LH
  //    (highs), LL/HL (lows); an EXACT-equal extreme → EQH/EQL — a double top / double bottom, which is
  //    NOT a lower high (the strict-tie-break would mislabel it). The first pivot of each kind has no
  //    predecessor → no label (a bare seed). A provisional pivot still gets its label, marked provisoire
  //    (« HH ? »). NB: confirmed pivots ALL precede provisional ones in bar order (confirmed ⇒ bar ≤
  //    lastBar−w < every provisional bar), so a confirmed swing's baseline is always a prior CONFIRMED
  //    pivot — consistent with the break engine's confirmed-only lineage (no provisional contamination).
  let prevH = null, prevL = null;
  for (const p of pivots) {
    if (p.kind === 'H') {
      if (prevH !== null) {
        out.push({ type: 'swing', label: p.price > prevH ? 'HH' : (p.price < prevH ? 'LH' : 'EQH'), bar: p.bar, price: p.price,
          side: 'high', state: p.confirmed ? 'confirmé' : 'provisoire', stampEpoch });
      }
      prevH = p.price;
    } else {
      if (prevL !== null) {
        out.push({ type: 'swing', label: p.price < prevL ? 'LL' : (p.price > prevL ? 'HL' : 'EQL'), bar: p.bar, price: p.price,
          side: 'low', state: p.confirmed ? 'confirmé' : 'provisoire', stampEpoch });
      }
      prevL = p.price;
    }
  }

  // ── BoS / ChoCh / wick: walk closed bars, activating CONFIRMED pivots at their confirmation bar
  //    (formed at p.bar, knowable at p.bar + w) and detecting closing breaks / wick-only pokes of the
  //    active references. Provisional pivots are NOT yet structure references (you can't break a swing
  //    that isn't confirmed). A break can never fire inside a pivot's own confirmation window — the w
  //    confirming bars are lower-high/higher-low by construction, so their closes can't clear it.
  const conf = pivots.filter((p) => p.confirmed);                // bar-ordered ⇒ confirm-bar-ordered (bar + w monotone)
  const H = series.bars.h, L = series.bars.l, C = series.bars.c;
  let lastSH: { bar: number; price: number } | null = null;
  let lastSL: { bar: number; price: number } | null = null;
  let shWicked = false, slWicked = false;                        // one « mèche » mark per reference (the first poke)
  let bias: 'up' | 'down' | null = null;
  let pi = 0;
  for (let b = w; b <= lastBar; b++) {
    const close = C[b], hi = H[b], lo = L[b];
    const prov = b === lastBar;                                  // decided on the last closed bar → refutable
    const finC = Number.isFinite(close);
    // ── close-break: AT MOST ONE per bar. A sane close can't clear both refs (swing-high price >
    //    swing-low price); the if/else-if also fences off the degenerate inverted-refs case so two
    //    contradictory breaks can never be emitted on one bar. The break consumes its reference
    //    (one break per level); the next same-kind swing that confirms replaces it.
    if (lastSH && finC && close > lastSH.price) {
      out.push({ type: 'break', label: bias === 'down' ? 'ChoCh' : 'BoS',   // up-break: ChoCh only when reversing a down-bias; else (up / first-ever) BoS
        bar: b, price: lastSH.price, level: lastSH.price, refBar: lastSH.bar, side: 'high',
        state: prov ? 'provisoire' : 'confirmé', stampEpoch });
      bias = 'up'; lastSH = null; shWicked = false;
    } else if (lastSL && finC && close < lastSL.price) {
      out.push({ type: 'break', label: bias === 'up' ? 'ChoCh' : 'BoS',     // down-break: ChoCh only when reversing an up-bias; else (down / first-ever) BoS
        bar: b, price: lastSL.price, level: lastSL.price, refBar: lastSL.bar, side: 'low',
        state: prov ? 'provisoire' : 'confirmé', stampEpoch });
      bias = 'down'; lastSL = null; slWicked = false;
    } else {
      // ── no close-break → a wick that pokes a reference but doesn't close beyond it: « mèche au-delà
      //    (non clos) », NEVER a BoS (§5). Requires a KNOWN close (finC) — a NaN close means we can't
      //    assert it DIDN'T close beyond, so judge nothing. Independent per side (an outside bar can poke
      //    both), once per reference (the first poke — the teaching moment that the level held). A bar
      //    that close-breaks one side does not also stamp an opposite-side wick (the break IS the event).
      if (lastSH && finC && Number.isFinite(hi) && hi > lastSH.price && !shWicked) {
        out.push({ type: 'wick', label: 'mèche', bar: b, price: hi, level: lastSH.price, refBar: lastSH.bar,
          side: 'high', state: prov ? 'provisoire' : 'confirmé', stampEpoch });
        shWicked = true;
      }
      if (lastSL && finC && Number.isFinite(lo) && lo < lastSL.price && !slWicked) {
        out.push({ type: 'wick', label: 'mèche', bar: b, price: lo, level: lastSL.price, refBar: lastSL.bar,
          side: 'low', state: prov ? 'provisoire' : 'confirmé', stampEpoch });
        slWicked = true;
      }
    }
    // activate every pivot whose confirmation bar (bar + w) is exactly b — they become the new references.
    // ORDER IS LOAD-BEARING: this runs AFTER the break/wick block, so a pivot becomes a reference only on
    // the bar AFTER its confirmation — it can never break itself on its own confirmation bar.
    while (pi < conf.length && conf[pi].bar + w === b) {
      const p = conf[pi++];
      if (p.kind === 'H') { lastSH = { bar: p.bar, price: p.price }; shWicked = false; }
      else { lastSL = { bar: p.bar, price: p.price }; slWicked = false; }
    }
  }

  return out;
}

interface GhostStamp {
  type: 'ghost';
  label: 'HH' | 'HL' | 'LH' | 'LL' | 'EQH' | 'EQL';
  bar: number;
  price: number;
  side: 'high' | 'low';
  state: 'annulé';
  stampEpoch: number;
}

/**
 * The repaint, made explicit (§3.5): which PROVISOIRE swing labels EVAPORATED when new closed bars
 * arrived. A provisional pivot is « HH ? »; once later closed bars settle it, it either solidifies (it's
 * now a confirmed swing in `next` — the recompute renders it solid, no ghost) or VANISHES (a higher high
 * to its right erased the pivot, or a lower low erased a HL) → a ghost « [label] annulé », so the
 * disappearance is SHOWN, not silently dropped (LuxAlgo/SMC hide exactly this). Scoped to SWINGS: a
 * close-beyond is permanent so a break never evaporates, and a wick that becomes a break is RESOLVED (not
 * annulled) — the recompute simply replaces it. Matched by (bar, side): WITHIN a session the committed
 * history length is fixed and the live feed only APPENDS, so a bar index is stable → an absent (bar,
 * side) swing in `next` means that exact pivot is gone. PURE; the caller accumulates ghosts across
 * bar-closes and RESETS them on a data change (an asset/tf switch invalidates the indices).
 * @param prevProvSwings  the PROVISOIRE swing stamps from the previous compute (the caller filters:
 *   type==='swing' & state provisoire)
 * @param next  the current stamps (post bar-close recompute)
 * @param stampEpoch  freshness epoch to carry on the ghosts
 */
export function findGhosts(prevProvSwings: Array<{ type: string; bar: number; side: string; label: string; price: number }>, next: Array<{ type: string; bar: number; side: string }>, stampEpoch: number): GhostStamp[] {
  const ghosts: GhostStamp[] = [];
  if (!Array.isArray(prevProvSwings) || !prevProvSwings.length || !Array.isArray(next)) return ghosts;
  const swingKeys = new Set<string>();
  for (const s of next) if (s && s.type === 'swing') swingKeys.add(s.bar + ':' + s.side);
  for (const p of prevProvSwings) {
    if (!p || p.type !== 'swing') continue;
    if (!swingKeys.has(p.bar + ':' + p.side)) {
      ghosts.push({ type: 'ghost', label: p.label as GhostStamp['label'], bar: p.bar,
        price: p.price, side: p.side as 'high' | 'low', state: 'annulé', stampEpoch });
    }
  }
  return ghosts;
}
