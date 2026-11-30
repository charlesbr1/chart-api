/**
 * chart-render/drawings/posladder.js — #112 « Échelle de sorties » (exit ladder). A position with N
 * take-profit RUNGS, each carrying a size %, over ONE entry + ONE stop. The readout shows the
 * size-weighted BLENDED R:R + per-rung R + planned size; the tool is LIFECYCLE-AWARE (S-LIFE): on
 * refresh each rung TOUCH-MARKS against closed bars (✓ atteint), a BE choreography surfaces (once the
 * nearest rung fills, the stop is conceptually at break-even), and it is GRADED AT REVEAL.
 *
 * Sibling of `position` (#13/#14): it reuses the SAME risk/sizing convention (qty sized so a full
 * stop-out loses `acct·risk%`) but is its OWN kind so the shipped position tool stays untouched. This
 * module is a LEAF (no import of types.js) → no cycle, mirroring loupe.js; the few tiny formatters are
 * local by the same convention.
 *
 * HONESTY (roadmap §5):
 *   · GRADED ON CLOSED BARS ONLY — the caller passes `lastBar` = the last CLOSED bar (lastClosedBar);
 *     intrabar is never judged. The grade reads the STORED series (frozen in-session like #88/#90/#91),
 *     so a level reached by the live tick reads « en attente » until refresh — DISCLOSED as freshness,
 *     never claimed live. No « alerte »/« temps réel »/« probabilité » anywhere.
 *   · SAME-BAR stop + rung = « indéterminé », NEVER silently resolved (intrabar order is unknowable) —
 *     grading STOPS at that bar and the rung is flagged, its R is NOT counted.
 *   · BE is a PLAN annotation (« stop ramené à l'entrée après P1 »), surfaced honestly — not a live order.
 *   · the sizing is a SIZING AID off the drawn levels + transparent default account/risk, never a claim
 *     about a real account.
 *
 * DATA MODEL (the drawing object):
 *   { kind:'posladder', side:'long'|'short', p1:{bar,price}=entry, p2:{bar,price} (p2.bar = end/right
 *     edge; p2.price mirrors entry — carried only for the generic clone/translate machinery, NOT a
 *     target), stop:number, tps:[{price,sizePct}] (the rungs), acct?,riskPct? (sizing, defaults below),
 *     _ladder?:LadderGrade (APP-STAMPED by makeDataHost, never persisted) }
 */

/**
 * Render/hit-test context handed to every drawing type (built by scene.js `ctxFor`; doc'd in types.js).
 * Coordinate mappers are at the render-time transform; the pan group translates from there.
 */
export interface LadderCtx {
  barToX: (bar: number) => number;     // continuous-bar coord → screen x
  priceToY: (price: number) => number; // price → screen y
  xR: number;                          // right edge x (pane inner-right)
  padX: number;                        // left pad x
  padT?: number;                       // top pad y (absent in headless tests → box clamp/flip skipped)
  chartH?: number;                     // plot height (paired with padT for the box bottom-clamp)
  hoverId: number;                     // currently hovered drawing id (-1 = none)
  selectedId: number;                  // currently selected drawing id (-1 = none)
}

const f1 = (v: number) => (Math.round(v * 10) / 10);        // 1-decimal, tidy DOM (loupe.js convention)
const dec1 = (v: number) => {                               // human 1-decimal with FR comma, trims « .0 »
  if (!Number.isFinite(v)) return '—';
  const r = Math.round(v * 10) / 10;
  return (Number.isInteger(r) ? String(r) : r.toFixed(1)).replace('.', ',');
};
/** Compact account figure: 10000 → « 10 k », 2.5e6 → « 2,5 M » (sizing readout). */
function fmtK(v: number) {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e9) return dec1(v / 1e9) + ' Md';
  if (a >= 1e6) return dec1(v / 1e6) + ' M';
  if (a >= 1e3) return dec1(v / 1e3) + ' k';
  return dec1(v);
}
/** Quantity readout — sub-1-aware (a $73k asset sized for a small risk budget is a FRACTION of a unit):
 *  ≥1000 → « 1,2 k », ≥1 → 1-decimal, 0<q<1 → 2 significant figures (« 0,0079 »), so it never shows « 0 ». */
export function fmtQty(v: number) {   // exported: the position tool (#13/#14) reuses it so siblings agree (no « 0 u » for sub-1)
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v === 0) return '0';
  if (v >= 1e3) return dec1(v / 1e3) + ' k';
  if (v >= 1) return dec1(v);
  return Number(v.toPrecision(2)).toString().replace('.', ',');
}
const signedR = (r: number) => (Number.isFinite(r) ? (r >= 0 ? '+' : '−') + dec1(Math.abs(r)) + 'R' : '—');
const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
/** §5 freshness date — UTC, French short month (mirrors overlay-util.dateFull; leaf-local like the other
 *  formatters so this engine imports nothing). The grade reads the STORED series, so « données au [date] »
 *  discloses that a level reached by the live tick reads « en attente » until refresh. */
const dateFull = (sec: number) => { if (!Number.isFinite(sec)) return ''; const d = new Date(sec * 1000); return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear(); };

const POS_ACCT_DEFAULT = 10000, POS_RISK_DEFAULT = 1;       // initial values; editable per-drawing via the PositionSettings popup (host-injected into drawings-host, persisted in the codec)

type RungInput = { price: number, sizePct: number };   // one drawn take-profit rung (codec/app-supplied)
type RungStat = { index: number, price: number, sizePct: number, reward: number, R: number, qty: number };
type LadderStat = {
  side: 'long' | 'short', dir: number, entry: number, stop: number, risk: number, acct: number,
  riskPct: number, riskAmt: number, totalQty: number, rungs: RungStat[], totalSize: number,
  blendedR: number, degen: boolean
};
/**
 * Static (bars-free) math: per-rung R + size-weighted blended R:R + risk-% sizing. Pure; NaN-safe
 * (degenerate levels → NaN fields, never throws). `reward`/`R` are SIGNED in the profit direction
 * (a rung on the wrong side of entry is negative → flagged degenerate, excluded from the blend).
 */
export function ladderStats(d: any): LadderStat {
  const side = d.side === 'short' ? 'short' : 'long';
  const dir = side === 'short' ? -1 : 1;
  const entry = d.p1.price, stop = d.stop;
  const risk = Math.abs(entry - stop);
  const acct = (Number.isFinite(d.acct) && d.acct > 0) ? d.acct : POS_ACCT_DEFAULT;
  const riskPct = (Number.isFinite(d.riskPct) && d.riskPct > 0) ? d.riskPct : POS_RISK_DEFAULT;
  const riskAmt = acct * riskPct / 100;
  const totalQty = risk > 0 ? riskAmt / risk : NaN;
  const tps = (Array.isArray(d.tps) ? d.tps : []) as RungInput[];
  let totalSize = 0, weightedR = 0, weight = 0;
  const rungs = tps.map((tp, i) => {
    const price = tp.price;
    const sizePct = (Number.isFinite(tp.sizePct) && tp.sizePct > 0) ? tp.sizePct : 0;
    const reward = dir * (price - entry);                   // >0 ⇒ in the profit direction
    const R = risk > 0 ? reward / risk : NaN;
    const qty = Number.isFinite(totalQty) ? totalQty * sizePct / 100 : NaN;
    totalSize += sizePct;
    if (Number.isFinite(R) && reward > 0) { weightedR += sizePct * R; weight += sizePct; }   // blend over REAL rungs only
    return { index: i, price, sizePct, reward, R, qty };
  });
  const blendedR = weight > 0 ? weightedR / weight : NaN;   // size-weighted AVERAGE R across the (real) exits
  const stopDegen = Number.isFinite(entry) && Number.isFinite(stop) && dir * (stop - entry) >= 0;   // stop on the profit side / on entry
  const degen = !(risk > 0) || stopDegen || rungs.some((r) => r.sizePct > 0 && !(r.reward > 0));     // a sized rung on the loss side
  return { side, dir, entry, stop, risk, acct, riskPct, riskAmt, totalQty, rungs, totalSize, blendedR, degen };
}

type RungGrade = {
  index: number, price: number, sizePct: number, R: number,
  state: 'enattente' | 'atteint' | 'indetermine', decidedBar: (number | null)
};
type LadderGrade = {
  side: 'long' | 'short', rungs: RungGrade[], stopHit: boolean, stopBar: (number | null),
  beActive: boolean, beFromBar: (number | null), beStopHit: boolean, beStopBar: (number | null),
  indeterminate: boolean, realizedR: number, filledPct: number, reachedCount: number,
  openRemainder: boolean, lastEvalBar: (number | null), evalEpoch?: number
};
// FORWARD-API (returned, pinned by tests, not yet rendered — a future « décidé le [date] » tooltip/marker
// converts these event-bar INDICES via series.timeAt, mirroring the Sentinelle chip): the grade's
// `stopBar`/`beFromBar`/`beStopBar` + each `rungs[].decidedBar`, and `ladderStats` per-rung `qty`
// (= totalQty·sizePct/100, for a future per-rung sizing line). Kept test-pinned so they can't silently rot.
/**
 * Lifecycle GRADE over CLOSED bars [fromBar..lastBar]. Touch-marks each rung, runs the BE choreography
 * (nearest rung fills → stop conceptually to entry for SUBSEQUENT bars), and flags « indéterminé » when a
 * bar straddles BOTH a pending rung AND the active stop (intrabar order unknowable → never resolved).
 * Pure + index-based; the CALLER owns closed-bars (lastBar) + epoch conversion (evalEpoch) + fromBar
 * resolution (entryBar+1, re-resolved by epoch on every load). Returns null when nothing is evaluable.
 */
export function gradeLadder(d: any, series: { length: number, bars: { h: ArrayLike<number>, l: ArrayLike<number> } }, fromBar: number, lastBar: number): LadderGrade | null {
  const s = ladderStats(d);
  if (!series || !series.bars || !series.bars.h || !series.bars.l) return null;
  const H = series.bars.h, L = series.bars.l, n = series.length | 0;
  const lo = Math.max(0, fromBar | 0), hi = Math.min(n - 1, lastBar | 0);
  if (!(hi >= lo) || !Number.isFinite(s.entry) || !Number.isFinite(s.stop) || !(s.risk > 0)) return null;
  const dir = s.dir;
  const rg = s.rungs.map((r) => ({ index: r.index, price: r.price, sizePct: r.sizePct, R: r.R, state: ('enattente') as 'enattente' | 'atteint' | 'indetermine', decidedBar: (null) as number | null }));
  // gradeable rungs (real direction, finite, sized), nearest-first — the NEAREST is the BE trigger
  const order = rg.filter((r) => Number.isFinite(r.R) && s.rungs[r.index].reward > 0 && r.sizePct > 0)
    .map((r) => r.index).sort((a, b) => Math.abs(rg[a].price - s.entry) - Math.abs(rg[b].price - s.entry));
  if (!order.length) return null;                            // no gradeable (real, sized) rung → nothing to evaluate (contract: null)
  const pending = new Set(order);
  const nearestIdx = order[0];                               // the BE trigger (nearest real rung); order is non-empty here
  let activeStop = s.stop, beActive = false, beFromBar: number | null = null;
  let stopHit = false, stopBar: number | null = null, beStopHit = false, beStopBar: number | null = null;
  let indeterminate = false, realizedR = 0, filledPct = 0, lastEvalBar: number | null = null, openRemainder = true;
  for (let i = lo; i <= hi; i++) {
    const h = H[i], l = L[i];
    if (!Number.isFinite(h) || !Number.isFinite(l)) continue;   // skip a corrupt bar, don't poison the grade
    lastEvalBar = i;
    const fav = dir > 0 ? h : l;                                 // profit-direction extreme
    const adv = dir > 0 ? l : h;                                 // adverse extreme
    const reached = [...pending].filter((idx) => dir * (fav - rg[idx].price) >= 0);
    const stopNow = dir * (adv - activeStop) <= 0;
    if (stopNow && reached.length) {                            // SAME-BAR stop + rung → indéterminé (§5)
      indeterminate = true;
      for (const idx of reached) { rg[idx].state = 'indetermine'; rg[idx].decidedBar = i; pending.delete(idx); }
      stopHit = true; stopBar = i; if (beActive) { beStopHit = true; beStopBar = i; }
      openRemainder = pending.size > 0;
      break;                                                    // cannot honestly grade past an ambiguous bar
    }
    if (reached.length) {
      for (const idx of reached) { rg[idx].state = 'atteint'; rg[idx].decidedBar = i; pending.delete(idx); realizedR += (rg[idx].sizePct / 100) * rg[idx].R; filledPct += rg[idx].sizePct; }
      if (!beActive && rg[nearestIdx].state === 'atteint') { beActive = true; beFromBar = i; activeStop = s.entry; }   // BE arms for SUBSEQUENT bars (activeStop is read at the top of the NEXT iter)
      if (!pending.size) { openRemainder = false; break; }     // fully scaled out
      continue;
    }
    if (stopNow) {
      stopHit = true; stopBar = i; openRemainder = false;
      const remainPct = [...pending].reduce((acc, idx) => acc + rg[idx].sizePct, 0);
      if (beActive) beStopHit = true, beStopBar = i;            // remainder closes at entry → +0R
      else realizedR += (remainPct / 100) * -1;                 // remainder stopped at the ORIGINAL stop → −1R
      break;
    }
  }
  const reachedCount = rg.filter((r) => r.state === 'atteint').length;
  return { side: s.side, rungs: rg, stopHit, stopBar, beActive, beFromBar, beStopHit, beStopBar,
    indeterminate, realizedR, filledPct, reachedCount, openRemainder, lastEvalBar };
}

/** Geometry signature of a ladder — the memo key the host uses to know WHEN to re-grade (side + every level +
 *  every rung price×size). Pure; extracted so the « re-stamp on any geometry change » contract is unit-testable.
 *  @param line the ladder drawing object */
export function ladderGeom(line: any): string {
  return line.side + ',' + line.p1.bar + ',' + line.p1.price + ',' + line.stop + ',' + (Array.isArray(line.tps) ? (line.tps as RungInput[]).map((t) => t.price + 'x' + t.sizePct).join('|') : '');
}
/** Clamp a base (closed-bar) lastBar to the last REVEALED bar for a graded puzzle: `maxEpoch` is the EXCLUSIVE
 *  reveal boundary (a bar's close-time), so `idxAt(maxEpoch)` is the first UNrevealed bar → step back one when
 *  it lands AT/AFTER the boundary (handles idxAt's end-clamp, i.e. the viewEnd==len-1 terminal case). §5: never
 *  grade an unrevealed bar. `maxEpoch` null/absent (the live chart) → no clamp. Pure; directly unit-testable.
 *  @param maxEpoch (null/absent at call → the early null/finite-guard returns) */
export function revealedLastBar(ser: { idxAt?: (epoch: number) => number, timeAt?: (bar: number) => number } | null | undefined, baseLastBar: number, maxEpoch: number | null): number {
  if (maxEpoch == null || !Number.isFinite(maxEpoch) || !ser || typeof ser.idxAt !== 'function' || typeof ser.timeAt !== 'function') return baseLastBar;
  let mb = ser.idxAt(maxEpoch);
  if (ser.timeAt(mb) >= maxEpoch) mb -= 1;
  return Math.min(baseLastBar, mb);
}

const POS_LINE_H = 13, POS_CHAR_PX = 6.2, POS_PAD = 6;
/** Readout lines — shared by render + the hit-test box (the box IS a grab target). Grade-aware.
 *  @param d the ladder drawing object */
export function ladderLines(d: any): string[] {
  const s = ladderStats(d);
  const g = (d._ladder) as LadderGrade | undefined;
  const nReal = s.rungs.filter((r) => r.sizePct > 0 && r.reward > 0).length;
  // §5: a degenerate setup (stop on the profit side / a sized rung on the loss side / no risk) SUPPRESSES the
  // misleading blended R:R and says so in text, not just via the .warn box (mirrors position's « stop du mauvais côté »).
  const lines = [(s.side === 'short' ? 'Vente' : 'Achat') + ' · R:R pondéré ' + (s.degen ? '— · setup incohérent' : (Number.isFinite(s.blendedR) ? dec1(s.blendedR) : '—'))];
  const sizeNote = s.totalSize < 99.5 ? ' (reste porté)' : (s.totalSize > 100.5 ? ' (>100 %)' : '');
  lines.push(nReal + ' palier' + (nReal > 1 ? 's' : '') + ' · ' + dec1(s.totalSize) + ' % planifié' + sizeNote);
  if (Number.isFinite(s.totalQty)) lines.push(dec1(s.riskPct) + ' % de ' + fmtK(s.acct) + ' → ' + fmtQty(s.totalQty) + ' u');
  if (g) {
    // §5: a same-bar stop+rung is NEVER resolved. Claim a floor ONLY when BE is already armed (⟺ a rung had
    // filled ⟺ the remainder is protected at entry ≥0R): then « acquis » = the locked gains is a true floor.
    // Pre-first-fill, the outcome spans −1R..+ → claim NO number (the old « réalisé ≥ +0R » was a false floor).
    if (g.indeterminate) lines.push('indéterminé (stop+palier même barre)' + (g.beActive ? ' · acquis ' + signedR(g.realizedR) : ''));
    else if (g.beStopHit) lines.push('BE touché · ' + signedR(g.realizedR) + ' (reste à 0)');
    else if (g.stopHit) lines.push('stop touché · ' + signedR(g.realizedR));
    else if (g.reachedCount > 0) lines.push(dec1(g.filledPct) + ' % sorti · ' + signedR(g.realizedR) + (g.openRemainder ? ' (en cours)' : ''));
    if (g.beActive && g.openRemainder && !g.indeterminate) lines.push('BE actif · stop → entrée après P1');   // only while BE is genuinely protecting an OPEN, non-ambiguous remainder (not post-close / not when the outcome is indéterminé)
    const ep = g.evalEpoch;   // narrow off the optional field; typeof-guard is runtime-redundant with Number.isFinite (finite ⟹ number)
    if (typeof ep === 'number' && Number.isFinite(ep)) lines.push('données au ' + dateFull(ep));   // §5: judged on CLOSED bars up to here, not live
  }
  return lines;
}

function priceToYf(ctx: LadderCtx, price: number) { return f1(ctx.priceToY(price)); }
function barToXf(ctx: LadderCtx, bar: number) { return f1(ctx.barToX(bar)); }
/** Readout-box top y, SHARED by position + ladder (types.js imports this): above the topmost level; if that
 *  would clip the pane top, FLIP below the lowest level (tooltip-style); then clamp into [padT+4, padT+chartH−h−4].
 *  padT absent (headless tests) → no clamp/flip (the box floats above, unchanged behaviour). */
export function clampBoxY(topY: number, botY: number, h: number, ctx: LadderCtx): number {
  let by = topY - h - 6;
  const padT = ctx.padT, chartH = ctx.chartH;   // narrow once; `typeof===number` is runtime-redundant with Number.isFinite (finite ⟹ number) but lets TS see padT/chartH as present
  if (typeof padT === 'number' && Number.isFinite(padT)) {
    if (by < padT + 4) by = botY + 6;   // no room above the pane top → flip below the lowest level
    const hi = (typeof chartH === 'number' && Number.isFinite(chartH)) ? padT + chartH - h - 4 : Infinity;
    by = Math.max(padT + 4, Math.min(hi, by));
  }
  return by;
}
function ladderBox(d: any, ctx: LadderCtx, lines: string[]) {
  const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
  let maxLen = 0; for (const l of lines) if (l.length > maxLen) maxLen = l.length;
  const w = maxLen * POS_CHAR_PX + POS_PAD * 2, h = lines.length * POS_LINE_H + 7;
  let bx = Math.min(x1, x2); bx = Math.max(ctx.padX + 4, Math.min(ctx.xR - 4 - w, bx));
  const ys = [ctx.priceToY(d.p1.price), ctx.priceToY(d.stop)];
  for (const tp of (Array.isArray(d.tps) ? d.tps : [])) if (Number.isFinite(tp.price)) ys.push(ctx.priceToY(tp.price));
  const by = clampBoxY(Math.min(...ys), Math.max(...ys), h, ctx);   // above the ladder, flipped below + clamped if it'd clip the pane top
  return { x1, x2, bx, by, w, h };
}

const stateCls = (d: any, ctx: LadderCtx, base: string) => base + (ctx.selectedId === d.id ? ' selected' : (ctx.hoverId === d.id ? ' hover' : ''));
/** Glyph per graded rung state — PARTIAL by design: « en attente » has none (→ undefined, coalesced to ''). */
const STATE_GLYPH: Partial<Record<RungGrade['state'], string>> = { atteint: ' ✓', indetermine: ' ⚠' };

/** Rungs sorted by index but rendered at their price; the GRADE (if stamped) drives the touch glyph. */
export const posladder = {
  infinite: true,                                            // never-culled (position/measure parity): the readout floats above the band; ladders are few
  barExtent: (d: any) => ({ b0: Math.min(d.p1.bar, d.p2.bar), b1: Math.max(d.p1.bar, d.p2.bar) }),
  priceExtent: () => ({ p0: -1e15, p1: 1e15 }),             // finite cull-exempt sentinel (the floating readout)
  screenSize: (d: any, ctx: LadderCtx) => Math.hypot(ctx.barToX(d.p2.bar) - ctx.barToX(d.p1.bar), ctx.priceToY(d.p1.price) - ctx.priceToY(d.stop)),
  /** @returns the SVG part specs (heterogeneous per tag) */
  render(d: any, ctx: LadderCtx): any[] {
    const tps = (Array.isArray(d.tps) ? d.tps : []) as RungInput[];
    if (!(Number.isFinite(d.p1.price) && Number.isFinite(d.stop)) || !tps.every((t) => Number.isFinite(t.price))) return [];   // corrupt level → render nothing, never NaN attrs
    const x1 = barToXf(ctx, d.p1.bar), x2 = barToXf(ctx, d.p2.bar);
    const xl = f1(Math.min(x1, x2)), w = f1(Math.abs(x2 - x1));
    const eY = priceToYf(ctx, d.p1.price), sY = priceToYf(ctx, d.stop);
    const sel = ctx.selectedId === d.id || ctx.hoverId === d.id;
    const s = ladderStats(d);
    const g = (d._ladder) as LadderGrade | undefined;
    // furthest target in the profit direction (for the reward zone) — only real rungs count
    let farY = eY;
    for (const r of s.rungs) if (r.reward > 0) { const y = priceToYf(ctx, r.price); if (Math.abs(y - eY) > Math.abs(farY - eY)) farY = y; }
    const parts: any[] = [
      { key: 'rew', tag: 'rect', group: 'pan', cls: 'user-pos-reward', attrs: { x: xl, y: f1(Math.min(eY, farY)), width: w, height: f1(Math.abs(farY - eY)) } },
      { key: 'rsk', tag: 'rect', group: 'pan', cls: 'user-pos-risk', attrs: { x: xl, y: f1(Math.min(eY, sY)), width: w, height: f1(Math.abs(sY - eY)) } },
      { key: 'entry', tag: 'line', group: 'pan', cls: stateCls(d, ctx, 'user-pos-entry'), attrs: { x1, y1: eY, x2, y2: eY } },
      { key: 'stop', tag: 'line', group: 'pan', cls: 'user-pos-stop', attrs: { x1, y1: sY, x2, y2: sY } },
    ];
    if (g && g.beActive && g.openRemainder && !g.indeterminate) {   // show the BE overlay only while it's actively protecting an open, non-ambiguous remainder
      // BE = stop conceptually at entry (plan annotation). The line sits ON the entry line BY DESIGN, so the
      // wiring CSS MUST render `user-lad-be` as a DISTINCT mint DASHED stroke (a readable overlay, never an
      // opaque cover that hides entry) + we add a « BE » label so it can't be mistaken for the entry line.
      parts.push({ key: 'be', tag: 'line', group: 'pan', cls: 'user-lad-be', attrs: { x1, y1: eY, x2, y2: eY } });
      parts.push({ key: 'belab', tag: 'text', group: 'pan', cls: 'user-lad-tplab', attrs: { x: f1(Math.max(xl + 4, Math.max(x1, x2) - 18)), y: f1(eY - 3) }, text: 'BE' });
    }
    // rungs (each at its price) — solid mint dashed, with a left label R + size% + grade glyph
    for (let i = 0; i < tps.length; i++) {
      const tY = priceToYf(ctx, tps[i].price);
      const rs = s.rungs[i];
      const gr = g && g.rungs[i];
      const glyph = (gr && STATE_GLYPH[gr.state]) || '';
      const cls = 'user-lad-tp' + (gr && gr.state === 'atteint' ? ' hit' : '') + (gr && gr.state === 'indetermine' ? ' indet' : '');
      parts.push({ key: 'tp' + i, tag: 'line', group: 'pan', cls, attrs: { x1, y1: tY, x2, y2: tY } });
      const lab = 'P' + (i + 1) + ' ' + signedR(rs.R) + ' · ' + dec1(rs.sizePct) + ' %' + glyph;
      parts.push({ key: 'tl' + i, tag: 'text', group: 'pan', cls: 'user-lad-tplab' + (gr && gr.state === 'atteint' ? ' hit' : ''), attrs: { x: f1(xl + 4), y: f1(tY - 3) }, text: lab });
    }
    const lines = ladderLines(d), b = ladderBox(d, ctx, lines);
    parts.push({ key: 'box', tag: 'rect', group: 'pan', cls: 'user-pos-box' + (sel ? ' sel' : '') + (s.degen ? ' warn' : ''), attrs: { x: f1(b.bx), y: f1(b.by), width: f1(b.w), height: f1(b.h), rx: 4 } });
    for (let i = 0; i < lines.length; i++) parts.push({ key: 'tx' + i, tag: 'text', group: 'pan', cls: 'user-pos-text', attrs: { x: f1(b.bx + POS_PAD), y: f1(b.by + 14 + i * POS_LINE_H) }, text: lines[i] });
    if (sel) {
      parts.push({ key: 'aE', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x1, cy: eY, r: 5 } });   // entry = LEFT corner (bar+price together)
      parts.push({ key: 'aS', tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x2, cy: sY, r: 5 } });   // stop = right price handle
      for (let i = 0; i < tps.length; i++) parts.push({ key: 'aT' + i, tag: 'circle', group: 'pan', cls: 'user-anchor', attrs: { cx: x2, cy: priceToYf(ctx, tps[i].price), r: 5 } });   // each rung = right price handle
    }
    return parts;
  },
  // entry (left corner) → 'p1' · stop / each rung (right) → 'stop' / 'tp'<i> (price handles) · body → 'line'
  /** @returns the hit key (handle/'line') or null */
  hitTest(d: any, px: number, py: number, ctx: LadderCtx): string | null {
    const tps = Array.isArray(d.tps) ? d.tps : [];
    const x1 = ctx.barToX(d.p1.bar), x2 = ctx.barToX(d.p2.bar);
    const eY = ctx.priceToY(d.p1.price), sY = ctx.priceToY(d.stop);
    // right-edge price handles (rungs + stop): nearest wins on overlap
    let best: string | null = null, bestD = 9;
    for (let i = 0; i < tps.length; i++) { const dd = Math.hypot(px - x2, py - ctx.priceToY(tps[i].price)); if (dd <= bestD) { bestD = dd; best = 'tp' + i; } }
    { const dd = Math.hypot(px - x2, py - sY); if (dd <= bestD) { bestD = dd; best = 'stop'; } }
    if (best) return best;
    if (Math.hypot(px - x1, py - eY) <= 9) return 'p1';       // entry corner (LEFT)
    const b = ladderBox(d, ctx, ladderLines(d));
    if (px >= b.bx && px <= b.bx + b.w && py >= b.by && py <= b.by + b.h) return 'line';
    const xl = Math.min(x1, x2) - 4, xr = Math.max(x1, x2) + 4;
    if (px >= xl && px <= xr) {
      if (Math.abs(py - eY) <= 5 || Math.abs(py - sY) <= 5) return 'line';
      for (const tp of tps) if (Math.abs(py - ctx.priceToY(tp.price)) <= 5) return 'line';
    }
    return null;
  },
};
