// src/user-annotations/sentinel.ts — #88 Sentinelle: the SERIES-AWARE layer between the pure S-LIFE engine
// (lifecycle.ts, series-agnostic) and the chart hosts. ONE closed-bars-only evaluator — used by BOTH the
// live stamper (index.js makeDataHost.stampLife) AND the cross-symbol catch-up scan — so the « judged
// intrabar » lie (roadmap §5) can never creep into a second, divergent code path.
//
// Plus the « depuis votre absence » digest primitives: a level's settled-transition count is the MONOTONE
// signal (lifecycle.ts §DIGEST) — extending the stored series can only grow it — so `settledTransitions −
// seenSettled` is never negative and never under-reports a >64-flip absence (which a naive seenState ===
// newState equality WOULD miss on a round-trip touché→cassé→touché).
//
// PURE / DI: no window, no clock. The caller passes `nowSec` (the closed-bar cutoff — the engine never reads
// the clock) and `stepSec` (the arbitration tf's candle duration, to drop a still-forming derived bucket).

import { evaluateLevelLifecycle, roleFor } from './lifecycle.ts';
import { lastClosedBar } from '../core/bar-time.ts';

/** A persisted drawing (app-stamped payload). Loose by design — the per-kind dispatch narrows it at
 *  runtime; the dynamic codec fields (armRole/seenState/_life…) are addressed by computed key. */
type Drawing = import('./codec.ts').Drawing;
/** The ARBITRATION series the closed-bars evaluator walks: parallel h/l/c bar arrays + index↔epoch maps.
 *  (The persisted `Series` in codec.ts is anchor-only; this is the read shape the sentinel needs.) */
type SentinelSeries = {
  length: number;
  bars: { h: ArrayLike<number>; l: ArrayLike<number>; c: ArrayLike<number> };
  timeAt: (i: number) => number;
  idxAt: (sec: number) => number;
  priceDecimals?: number;
};
/** One watched EDGE of a drawing: a CONSTANT `price` (hline / rect top·bottom) OR an oblique `priceAt(i)`
 *  (trendline / channel base·far). Exactly one is present per descriptor; both are optional so a consumer
 *  can `d.priceAt ? … : d.price`-dispatch (the runtime guard that picks the present field). */
type EdgeDesc = { key: string; price?: number; priceAt?: (i: number) => number };
/** The evaluation environment the caller passes (PURE / DI — no window, no clock here). `arbTf` is a
 *  free-form arbitration-tf token threaded straight into the life object (kept loose). */
type SentinelEnv = { arbTf?: unknown; logScale?: boolean; stepSec?: number; nowSec?: number };

/** The level VALUE the sentinel watches, as a function of bar index. A horizontal level is constant; a
 * trendline projects its anchor slope (extrapolated forward — arming watches the projected line). Returns
 * a `priceAt(i)` ONLY when oblique; null for a constant hline (the engine's fast constant-`price` path).
 *
 * AXIS-AWARE (load-bearing for honesty): a trendline is a STRAIGHT line in the axis it was drawn on. On a
 * LOG chart (the crypto default) that is a constant-% line, so the projection must interpolate in LOG space
 * — exactly what the pixel render does (priceToY is log → a straight pixel segment IS the log-line). Using
 * a linear projection on a log chart would judge a « cassé » against a line that is NOT the one drawn = a
 * misleading verdict (§5). On a linear axis it's a linear-price line. `logScale` comes from the live scale
 * mode (process-wide), re-read every stamp so a log↔linear toggle re-interprets the line. */
export function linePriceAt(line: { kind?: string; price?: number; p1?: { bar: number; price: number }; p2?: { bar: number; price: number } }, logScale?: boolean): ((i: number) => number) | null {
  if (!line || line.kind !== 'trendline') return null;          // hline (+ rect-edge, a constant edge) = constant price
  const p1 = line.p1, p2 = line.p2;
  if (!p1 || !p2 || !Number.isFinite(p1.bar) || !Number.isFinite(p2.bar) || !Number.isFinite(p1.price) || !Number.isFinite(p2.price)) return null;
  const db = p2.bar - p1.bar;
  if (db === 0) return null;                                     // vertical (degenerate) → no slope; treat as un-armable oblique
  if (logScale) {                                               // log-axis line = constant-% (matches the pixel render)
    if (!(p1.price > 0 && p2.price > 0)) return null;           // ≤0 price is un-DRAWABLE on a log axis (priceToY=NaN) → un-evaluable, never judge a different-space line (§5)
    const l1 = Math.log(p1.price), lslope = (Math.log(p2.price) - l1) / db;
    return (i: number) => Math.exp(l1 + lslope * (i - p1.bar));
  }
  const slope = (p2.price - p1.price) / db;
  return (i: number) => p1.price + slope * (i - p1.bar);                // linear-price line, extrapolated beyond [p1,p2]
}

// ── per-edge model ────────────────────────────────────────────────────────────────────────────────
// A sentinel-able drawing watches 1 EDGE (hline/trendline) or 2 (rect = top résistance + bottom support;
// channel = base + far parallel obliques — a range/band breaks on EITHER side). Each edge has its own
// frozen role + « depuis votre absence » baseline, stored in parallel fields by edge index:
export const EDGE_ROLE = ['armRole', 'armRoleB'];          // frozen role per edge
export const EDGE_SEEN_STATE = ['seenState', 'seenStateB'];
export const EDGE_SEEN_SETTLED = ['seenSettled', 'seenSettledB'];
export const EDGE_LIFE = ['_life', '_lifeB'];              // stamped (non-persisted) per edge

/** The watched EDGES of a drawing — each a constant `price` OR an oblique `priceAt(i)` (axis-aware). 1 for
 * hline/trendline, 2 for rect (top/bottom, constant) and channel (base/far, parallel obliques). The channel
 * far edge is the base offset by the width PRICE, projected per-axis (matches the channel's pixel render). */
export function sentinelEdgeDescs(line: Drawing, logScale?: boolean): EdgeDesc[] {
  if (!line) return [];
  const k = line.kind;
  if (k === 'hline') return [{ key: 'line', price: line.price }];
  if (k === 'trendline') { const pAt = linePriceAt(line, logScale); return pAt ? [{ key: 'line', priceAt: pAt }] : []; }
  if (k === 'rect' && line.p1 && line.p2 && Number.isFinite(line.p1.price) && Number.isFinite(line.p2.price)) {
    const hi = Math.max(line.p1.price, line.p2.price), lo = Math.min(line.p1.price, line.p2.price);
    if (hi === lo) return [{ key: 'top', price: hi }];   // zero-height range = ONE horizontal level (no duplicate edge / inflated « N niveaux »)
    return [{ key: 'top', price: hi }, { key: 'bottom', price: lo }];   // top = résistance-ish, bottom = support-ish (roleFor decides from the arm close)
  }
  if (k === 'channel' && line.p1 && line.p2) {
    const w = Number.isFinite(line.width) ? line.width : 0;
    const base = linePriceAt({ kind: 'trendline', p1: line.p1, p2: line.p2 }, logScale);
    if (!base) return [];
    if (w === 0) return [{ key: 'base', priceAt: base }];   // zero-width band = ONE oblique line (far === base → no duplicate edge)
    const far = linePriceAt({ kind: 'trendline', p1: { bar: line.p1.bar, price: line.p1.price + w }, p2: { bar: line.p2.bar, price: line.p2.price + w } }, logScale);
    return far ? [{ key: 'base', priceAt: base }, { key: 'far', priceAt: far }] : [];
  }
  return [];   // un-armable kind (vline/fib/text/pen/loupe/measure) or a degenerate oblique
}

/**
 * Evaluate ALL of a drawing's armed edges against a Series, CLOSED bars only. Returns one
 * `{ key, life, role }` per edge (the shared lastClosed/armBar are computed once). The per-edge frozen role
 * is read from line[EDGE_ROLE[idx]] (re-frozen by the caller when absent). This is the ONE closed-bars path
 * (live stamp + cross-symbol scan) — no divergent intrabar code.
 */
export function evaluateSentinelEdges(line: Drawing, series: SentinelSeries, env?: SentinelEnv): Array<{ key: string; life: object; role: (string | null) }> {
  const arbTf = env && env.arbTf;
  const logScale = !!(env && env.logScale);
  // `extra` is optional: bail() calls armé() with no arg → undefined, and Object.assign(target, undefined)
  // is a valid no-op merge (the defaults stand). Type it nullable so that genuine-undefined path checks.
  const armé = (extra: Record<string, unknown> | undefined) => Object.assign({ state: 'armé', role: null, provisional: false, arbTf, evalNull: true, settledTransitions: 0, decidedEpoch: null, stampEpoch: null }, extra);
  const descs = sentinelEdgeDescs(line, logScale);
  if (!descs.length) return [];
  const bail = (extra?: Record<string, unknown>) => descs.map((d) => ({ key: d.key, life: armé(extra), role: (null as string | null) }));
  if (!series || !series.length || !series.bars || !series.bars.c) return bail();
  const step = (env && env.stepSec) || 0;
  const nowSec = env && env.nowSec;
  // §5: a non-finite nowSec would make the closed-bar drop a no-op (timeAt(i)+step > NaN is false) → it
  // would judge the still-forming bar. Guard the clock contract here (the ONE evaluator): no clock → en attente.
  if (!Number.isFinite(nowSec)) return bail();
  const lastClosed = lastClosedBar((i) => series.timeAt(i), series.length, step, (nowSec as number));
  if (lastClosed < 0) return bail();                                // no closed bar yet (every bucket still forming)
  const armBar = Number.isFinite(line.armEpoch) ? series.idxAt(line.armEpoch) : 0;
  const ai = Math.max(0, Math.min(lastClosed, armBar));
  const stampEpochRaw = series.timeAt(lastClosed);
  const stampEpoch = Number.isFinite(stampEpochRaw) ? stampEpochRaw : null;   // a corrupt timeAt → null (every consumer Number.isFinite-gates anyway; keep the life shape clean at the source)
  const closed = { h: series.bars.h, l: series.bars.l, c: series.bars.c, length: lastClosed + 1 };   // engine walks min(length, c.length) → closed bars only
  const armClose = series.bars.c[ai];
  return descs.map((d, idx) => {
    // a constant edge's price can be absent (an hline persisted without one) — feed roleFor NaN there, which
    // it already rejects exactly like undefined (un-roleable → caller bails to armé). `??` not `||`: a real 0
    // must pass through (roleFor rejects it too, but on its own price>0 gate, not via this fallback).
    const valAt = d.priceAt ? d.priceAt : () => d.price ?? NaN;
    // role FROZEN per edge (persisted) — recompute only when absent (a drag cleared it / a legacy level)
    const fz = (line[EDGE_ROLE[idx]] === 'support' || line[EDGE_ROLE[idx]] === 'résistance') ? line[EDGE_ROLE[idx]] : null;
    const role = fz || roleFor(valAt(ai), armClose);
    if (!role) return { key: d.key, life: armé({ stampEpoch }), role: (null as string | null) };
    const level = d.priceAt ? { priceAt: d.priceAt, role, fromBar: armBar + 1 } : { price: d.price, role, fromBar: armBar + 1 };   // +1 excludes the arm bar
    const res = evaluateLevelLifecycle(level, closed);
    return {
      key: d.key, role,
      life: {
        state: res.state, role, provisional: res.provisional, arbTf, edge: d.key,
        levelPrice: (!d.priceAt && Number.isFinite(d.price)) ? d.price : null,   // a constant edge (hline / rect top·bottom) has a displayable price; an oblique (trendline/channel) doesn't
        decidedEpoch: res.decidedBar != null && Number.isFinite(series.timeAt(res.decidedBar)) ? series.timeAt(res.decidedBar) : null,
        stampEpoch, settledTransitions: res.settledTransitions, evalNull: res.evalBar == null,
      },
    };
  });
}

/** Has this level's settled-transition count grown since the user last saw it? MONOTONE, so the delta is
 * never negative; a missing baseline (just armed, never reviewed) is NOT a change. NB (by-design contract):
 * a pure …→retiré transition does NOT grow `settledTransitions` (the revocable retiré overlay is stripped,
 * lifecycle.ts §DIGEST) → the digest won't brief a level that merely went silent. That's deliberate — retiré
 * un-retires on a re-touch, and briefing it would flicker. The CHIP still shows RETIRÉ; the digest reports
 * only confirmed lifecycle progress. (The header counts levels-that-evolved, never claims completeness.) */
export function sentinelChanged(line: Drawing, edge = 0): boolean {
  const life = line && line[EDGE_LIFE[edge]];
  if (!life || life.evalNull) return false;
  const seen = line[EDGE_SEEN_SETTLED[edge]];
  return Number.isFinite(seen) && Number.isFinite(life.settledTransitions) && life.settledTransitions > seen;
}

/** How many settled transitions fired while away (0 when unchanged / no baseline). */
export function sentinelDelta(line: Drawing, edge = 0): number {
  if (!sentinelChanged(line, edge)) return 0;
  return line[EDGE_LIFE[edge]].settledTransitions - line[EDGE_SEEN_SETTLED[edge]];
}

/** One « depuis votre absence » row for a CHANGED edge. Pure data (the panel formats it). `idx` = the
 * drawing index within its symbol's set (click-to-focus); `edge` selects which edge of a 2-edge drawing.
 * `was`/`now` are the seen→current states; `count` = settled transitions fired while away (monotone). */
export function sentinelEntry(line: Drawing, idx: number, asset: string, tf: string, edge = 0) {
  const life = (line && line[EDGE_LIFE[edge]]) || {};
  return {
    asset, tf, idx, kind: line.kind, edge: life.edge || null, role: life.role || null,
    price: Number.isFinite(life.levelPrice) ? life.levelPrice : (Number.isFinite(line.price) ? line.price : null),
    was: line[EDGE_SEEN_STATE[edge]] || null, now: life.state || null,
    arbTf: life.arbTf || tf, count: sentinelDelta(line, edge),
    decidedEpoch: Number.isFinite(life.decidedEpoch) ? life.decidedEpoch : null,
    stampEpoch: Number.isFinite(life.stampEpoch) ? life.stampEpoch : null,
    provisional: !!life.provisional,
  };
}

/** Collect one symbol's changed-since-seen sentinel EDGES into a digest (a rect/channel can contribute up
 * to 2 rows). `stoppedAt` = the freshest « données arrêtées au » epoch across all armed edges. Lines must
 * already carry stamped `_life`/`_lifeB` (caller ran the evaluator). */
export function collectSentinelDigest(lines: Drawing[], asset: string, tf: string) {
  const entries = [];
  let stoppedAt = null;
  for (let i = 0; i < (lines ? lines.length : 0); i++) {
    const l = lines[i];
    if (!l || !l.sentinel) continue;
    for (let e = 0; e < EDGE_LIFE.length; e++) {
      const life = l[EDGE_LIFE[e]];
      if (!life) continue;
      if (Number.isFinite(life.stampEpoch) && (stoppedAt == null || life.stampEpoch > stoppedAt)) stoppedAt = life.stampEpoch;
      if (sentinelChanged(l, e)) entries.push(sentinelEntry(l, i, asset, tf, e));
    }
  }
  return { asset, tf, stoppedAt, entries };
}

/** Advance the persisted baseline of one EDGE to its currently-stamped state — call AFTER the user has seen
 * it (viewing a chart = acknowledging its levels). Mutates the line's per-edge seen-state / seen-settled
 * codec fields. Seeds at first sight too (arm / legacy level): records « seen at the current state ». */
export function markSentinelSeen(line: Drawing, edge = 0): void {
  const life = line && line[EDGE_LIFE[edge]];
  if (!life) return;
  line[EDGE_SEEN_STATE[edge]] = life.state;
  line[EDGE_SEEN_SETTLED[edge]] = Number.isFinite(life.settledTransitions) ? life.settledTransitions : 0;
}
