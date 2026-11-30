// src/chart-render/drawings/levelaudit.ts — #92 « Mémoire de niveau » (levelaudit): the SIXTH and LAST consumer of
// S-STATS (roadmap §6.0.2). The user draws a full-width PRICE BAND (two edges = the visible ±tolerance zone); the
// tool sweeps EVERY closed historical bar and builds a per-level CENSUS — a `Ledger` of every TOUCH (contact
// episode) of that band: when, from which side, did it react or break, how deep did it poke, how hard did it
// bounce, on what volume, was it a real pivot. A leaf engine (no cycle): pure, DOM-free, imported by makeDataHost
// (the commit-time stamp seam). Printed by the `levelaudit` kind (types.js). Reference patterns: qfib.js (#95, the
// event/anchored idiom + detectSwingPivots) + timeruler.js (#98, the bar-indexed sweep + the geom fingerprint).
// DESIGN: docs/DESIGN-s-stats.md §3 (TouchRecord / Ledger typedefs) / §4 (#92 row) / §9 (the 14 invariants).
//
// WHAT MAKES IT DIFFERENT (and why it is structurally net-new): the other five tools sample a LARGE population to
// INFER a forward distribution (so they carry a bootstrap CI + a refuse-floor of 30-50). #92 is a per-level
// CENSUS — « here are the N times THIS exact level was tested, and what happened each time ». There is no larger
// population to infer to (this IS the level's whole history), so there is NO bootstrap band and the floor is a low
// n=4. The honesty is descriptive: COUNTS (« 3 réactions · 1 cassure sur 4 contacts »), never a fabricated « 75 % »
// on n=4 (the #94 win-rate ban + the out-of-support rule, DESIGN §9 inv. 8/1); medians + spread of the numeric
// columns, never a forecast or a « tient à X % » verdict.
//
// THE ANTI-NUMEROLOGY CORE — a TOUCH is an EPISODE, not a per-bar count. A contiguous visit (price approaches,
// contacts the band, possibly for several bars, then LEAVES decisively) is ONE touch. A hysteresis RE-ARM (price
// must clear the band by REARM_ATR·ATR before a new touch can register) collapses a 20-bar consolidation into one
// touch (not 20) and double-taps within the buffer into one episode. The re-arm is ALSO what makes episodes
// statistically INDEPENDENT — so nEff = n below the IAT floor (the level-series IAT cannot estimate < 50 anyway;
// above it a clustered set of tests still deflates, matching qfibEffN/timerulerEffN). Bar-indexed throughout
// (invariant 14: gap-immune — a weekend/holiday cannot mis-assign a touch on the 8 gapped FX/metals symbols).
//
// CAUSAL (invariant 10): closed bars only; an episode becomes a TouchRecord ONLY once it has TERMINATED (re-armed)
// — an episode still in progress at lastClosedBar is NOT classified (no fabricated outcome on an unfinished test),
// it only flips the Ledger PROVISIONAL (« un test est en cours », invariant 6). A terminated episode whose recovery
// window (RECOVERY_BARS after the exit) runs past lastClosedBar has recoveryPct = null (censored — excluded from
// that column, never read past the last closed bar). vol===null (FX/metals) ⇒ effort « — » (invariant 13).

// Imports kept DOM-free + minimal (structure.js → lifecycle.js are pure — no window/document; import ONLY the named
// detectSwingPivots, like qfib). stats-core is pure.
import { detectSwingPivots } from '../../core/structure.ts';
import { wilderAtr, sortedClone, quantile, integratedAutocorrTime, dist1D, project, countBy } from '../../core/stats-core.ts';

// ── the typed contract (mirrors the typed S-STATS siblings volcone/timeruler/measure-rank) ───────────────────
/** one drawn band edge — the band is full-width, so ONLY the price is read (the bars are vestigial: the census
 *  sweeps ALL closed bars). order-independent (the user grabs either edge). */
interface LevelEdge { price: number; }
/** the drawn full-width price band (two edges). a structural read of `.p1.price`/`.p2.price` only (the live drawing
 *  carries bars too — ignored here; mirrors the sibling Anchor-bearing line types). */
interface LevelLine { p1: LevelEdge; p2: LevelEdge; }
/** the validated band from the two edge prices (lo < hi when valid). */
interface Band { lo: number; hi: number; center: number; }
/** the approach side: 'above' = price came DOWN to test the band as SUPPORT; 'below' = came UP to test RESISTANCE. */
type ApproachDir = 'above' | 'below';
/** a terminated touch's outcome: a close crossed the far edge ('close-break') vs a held test ('reaction'). */
type TouchOutcome = 'close-break' | 'reaction';
/** a confirmed swing pivot the pivotGrade test scans (the SwingPivot fields actually read — structurally
 *  compatible with structure.ts's SwingPivot[] the host filters and passes in). */
interface ConfirmedPivot { bar: number; kind: 'H' | 'L'; }
/** the open episode accumulator (openEpisode → updateEpisode folds bars → finalizeEpisode closes it). */
interface Episode {
  startBar: number;
  dir: ApproachDir;
  epLow: number;   // running episode low + the bar it occurred on (the support-test extreme)
  loBar: number;
  epHigh: number;  // running episode high + its bar (the resistance-test extreme)
  hiBar: number;
  volSum: number;  // Σ contact-bar volume + the count (effort = mean / prior median)
  volN: number;
  broke: boolean;  // a close crossed the FAR edge during the episode
}
/** one TERMINATED contact episode → a row of the Ledger (DESIGN §3 TouchRecord). recoveryPct/effort are null when
 *  censored / unmeasurable (invariant 13: « — », never a fabricated 0). */
interface TouchRecord {
  barStamp: number;           // the EXTREME bar (the deepest test, the marker spot)
  dir: ApproachDir;
  outcome: TouchOutcome;
  penetrationAtr: number;     // how far past the near edge the extreme poked, in ATR
  reactionPct: number;        // the immediate rejection (extreme → exit close), in %
  recoveryPct: number | null; // the follow-through RECOVERY_BARS after the exit, vs the band centre (null = censored)
  effort: number | null;      // mean contact-bar volume / the prior median (null = no volume / no usable median)
  pivotGrade: boolean;        // a confirmed swing pivot of the matching kind sits within ±PIVOT_W of barStamp
}
/** the bar store the sweep reads (DOM-free, gap-immune via timeAt). vol present only on volume-bearing symbols. */
interface LevelSeries {
  bars: { h: ArrayLike<number>; l: ArrayLike<number>; c: ArrayLike<number> };
  vol?: ArrayLike<number> | null;
  timeAt: (idx: number) => number;
}
/** the per-stamp environment (id tuple + the last closed bar + the optional ATR period override). */
interface LevelEnv { asset?: string; tf?: string; lastBar: number; atrPeriod?: number; }
/** the per-touch census + whether a touch is still in progress at lastBar (→ provisional) + the earliest touched bar. */
interface TouchSweep { rows: TouchRecord[]; active: boolean; firstBar: number; }
/** a Dist1D leaf as dist1D() returns it (null when its column sample is empty). */
type Dist1DLeaf = ReturnType<typeof dist1D>;
/** a countBy() category→count map as the imported helper types it (a `{[category]: count}` map at runtime; its
 *  public stats-core contract widens to `Object`, so DERIVE the type from the import rather than re-asserting a
 *  narrower shape it does not promise — mirrors the siblings' import-derived types, no cast/any). */
type CountMap = ReturnType<typeof countBy>;
/** the full `Ledger` result for a drawn band (DESIGN §3): pre-projected Dist1D columns + countBy category maps +
 *  the headline n/nEff + the Meta + the self-explaining status. */
interface Ledger {
  rows: TouchRecord[];
  columns: Record<string, Dist1DLeaf>;   // one per NUMERIC_FIELDS (each its own n/nEff; null when empty)
  counts: Record<string, CountMap>;   // one per COUNT_FIELDS (data-keyed category→count maps)
  n: number;
  nEff: number;
  scope: string;
  stampEpoch: number;
  spanSec: number;
  version: string;
  status: 'below-floor' | 'ok';
  provisional: boolean;
  geom: string;
}

// ── tuning + the displayed contract ──────────────────────────────────────────────────────────────────────
export const VERSION = 'levelaudit-1';     // bumped if the sweep / re-arm / column scheme changes (displayed)
export const DEFAULT_ATR_PERIOD = 14;      // Wilder ATR period (the platform convention) — normalises penetration + the re-arm clearance
export const N_MIN = 4;                     // per-level census floor (DESIGN §4): below 4 terminated touches → below-floor, no stats
export const REARM_ATR = 0.5;              // a touch ENDS (re-arms) once a bar sits fully beyond an edge by ≥ this many ATR — the hysteresis that makes a visit ONE touch (not one per bar) and keeps episodes independent
export const RECOVERY_BARS = 10;           // the follow-through window (bars after the exit) recoveryPct measures — « did the level's implication persist »; matches noise-floor's horizon scale
export const VOL_MED_WIN = 20;             // effort = mean touch-bar volume / the median bar volume over the VOL_MED_WIN bars BEFORE the touch (DESIGN §4 « vol / 20-bar-median »)
export const PIVOT_W = 3;                  // the w=3 fractal for the pivotGrade test (matches detectSwingPivots + qfib's DEFAULT_W)
const NUMERIC_FIELDS = ['penetrationAtr', 'reactionPct', 'recoveryPct', 'effort'];   // → Dist1D columns (each its own n/nEff; null when its sample is empty)
const COUNT_FIELDS = ['dir', 'outcome', 'pivotGrade'];                               // → countBy maps (data-keyed categories)

/** The level band from the two drawn edge prices (order-independent — the user grabs either edge). lo < hi when
 *  valid; degenerate (equal / non-positive / non-finite) → null. */
export function bandOf(line: LevelLine | null | undefined): Band | null {
  if (!line || !line.p1 || !line.p2) return null;
  const a = line.p1.price, b = line.p2.price;
  if (!(a > 0) || !(b > 0) || !Number.isFinite(a) || !Number.isFinite(b)) return null;   // both edges finite-positive (+Infinity passes « >0 » but would make center=Infinity → recoveryPct NaN; the leaf's totality contract — inv 11 — admits no NaN)
  const lo = Math.min(a, b), hi = Math.max(a, b);
  if (!(hi > lo)) return null;                                // a zero-height band is not a zone (no tolerance to sweep)
  return { lo, hi, center: (lo + hi) / 2 };
}

/** The rank-INDEPENDENT effective sample size of a column's entry-ordered series: floor(n/τ), τ = the integrated
 *  autocorrelation time (the same inversion-proof level-series IAT #95/#98 display). The episode re-arm makes the
 *  touches independent by construction, so below the IAT floor (n<50, which is almost every real per-level census)
 *  τ is unestimable and nEff = n — honest, NOT a deflation; above it a clustered run of tests still deflates.
 *  @returns ≥ 1 */
export function levelEffN(seq: Float64Array): number {
  const n = seq ? seq.length : 0;
  if (!n) return 1;
  const tau = integratedAutocorrTime(seq);
  return Math.max(1, tau >= 1 ? Math.floor(n / tau) : n);     // τ not estimable (n<50 / near-constant) → no deflation (nEff = n)
}

// ── (1) THE TOUCH SWEEP (the pure, bar-indexed census core) ──────────────────────────────────────────────

/**
 * Sweep closed bars [startBar, lastBar] and return the entry-ordered TouchRecord[] of every TERMINATED contact
 * episode of the band [lo, hi], plus whether a touch is still in progress at lastBar (→ provisional) and the
 * earliest touched bar (→ the disclosed span). Bar-indexed → gap-immune (inv 14). A NaN/≤0 OHLC bar is transparent
 * (never a fabricated contact). Pure; reads no bar beyond lastBar (causal, inv 10) except the RECOVERY_BARS forward
 * window, which is clamped to lastBar (a recovery needing a not-yet-closed bar → null, censored).
 *
 *   contact(i)  := the bar range intersects the band         H[i] ≥ lo AND L[i] ≤ hi
 *   cleared(i)  := the bar sits fully beyond an edge by the ATR clearance (the re-arm hysteresis)
 *                  L[i] > hi + m  (left upward)   OR   H[i] < lo − m   (left downward),  m = REARM_ATR·ATR[i]
 * An episode opens on the first contact while armed, accumulates its extreme / contact-volume / break flag while
 * active, and TERMINATES on the first cleared bar (that bar is the exit). A bar that is neither contact nor cleared
 * (lingering in the buffer) keeps the episode open. An episode still open at lastBar is NOT recorded (no fabricated
 * outcome) → `active:true`.
 *
 */
export function buildTouchLedger(
  C: ArrayLike<number>, Hf: ArrayLike<number>, Lf: ArrayLike<number>, atr: ArrayLike<number>,
  vol: ArrayLike<number> | null, confirmedPivots: ConfirmedPivot[],
  startBar: number, lastBar: number, lo: number, hi: number,
): TouchSweep {
  const center = (lo + hi) / 2;
  const rows: TouchRecord[] = [];
  let firstBar = -1, active = false;
  let ep: Episode | null = null;   // the open episode accumulator

  // the approach side: the last close STRICTLY outside the band before the episode opens (walk back from b−1).
  // 'above' = price came down to test the band as SUPPORT (break = a close below lo); 'below' = came up to test
  // RESISTANCE (break = a close above hi). Fallbacks keep a dir defined at the history edge (rare, the floor
  // n≥4 means one ambiguous opener cannot dominate): the nearest prior close vs the centre, else the open bar's.
  const approachDir = (b: number): ApproachDir => {
    for (let k = b - 1; k >= 0; k--) { const c = C[k]; if (c > hi) return 'above'; if (c > 0 && c < lo) return 'below'; }
    const cp = b - 1 >= 0 ? C[b - 1] : C[b];
    return cp >= center ? 'above' : 'below';
  };

  for (let i = startBar; i <= lastBar; i++) {
    const h = Hf[i], l = Lf[i], a = atr[i];
    const okBar = Number.isFinite(h) && Number.isFinite(l) && l > 0 && a > 0;
    const contact = okBar && h >= lo && l <= hi;
    const m = okBar ? REARM_ATR * a : 0;
    const cleared = okBar && (l > hi + m || h < lo - m);       // fully beyond an edge by the ATR clearance → re-armed

    if (!ep) {                                                 // ARMED: waiting for the next contact
      if (contact) {                                           // open AND fold the opening bar (its extreme, volume, AND a same-bar break close)
        ep = openEpisode(i, approachDir(i)); if (firstBar < 0) firstBar = i;
        updateEpisode(ep, i, C[i], h, l, a, vol, true, lo, hi);
      }
      continue;                                                // a contact bar is never `cleared` (the two are mutually exclusive), so nothing to finalize yet
    }
    // an episode is OPEN — accumulate this bar (extreme over contact+lingering bars; contact-volume; break flag)
    updateEpisode(ep, i, C[i], h, l, a, vol, contact, lo, hi);
    if (cleared) { rows.push(finalizeEpisode(ep, i, C, center, lo, hi, atr, vol, confirmedPivots, lastBar)); ep = null; }
  }
  if (ep) active = true;                                       // a touch in progress at lastBar → provisional, NOT recorded (no fabricated outcome)
  return { rows, active, firstBar: firstBar < 0 ? lastBar : firstBar };
}

/** Open a fresh episode at bar `b` approaching from `dir`. The extreme/volume/break of the opening bar are folded
 *  by the immediately-following updateEpisode (so the opener's contact volume + a same-bar break close both count);
 *  the extremes seed to ±Inf so that first fold sets the real values. */
function openEpisode(b: number, dir: ApproachDir): Episode {
  return { startBar: b, dir, epLow: Infinity, loBar: b, epHigh: -Infinity, hiBar: b, volSum: 0, volN: 0, broke: false };
}

/** Fold bar `i` into the open episode. Far edge for a break = lo when approaching from above (support → close below),
 *  hi when approaching from below (resistance → close above). Volume accrues on CONTACT bars only (the volume spent
 *  AT the level). The extreme spans contact + lingering bars (price hovering near the level is still the same test). */
function updateEpisode(ep: Episode, i: number, c: number, h: number, l: number, a: number, vol: ArrayLike<number> | null, contact: boolean, lo: number, hi: number): void {
  if (Number.isFinite(l) && (l < ep.epLow)) { ep.epLow = l; ep.loBar = i; }
  if (Number.isFinite(h) && (h > ep.epHigh)) { ep.epHigh = h; ep.hiBar = i; }
  if (contact && vol && Number.isFinite(vol[i])) { ep.volSum += vol[i]; ep.volN++; }   // volume spent AT the level (contact bars only)
  const c0 = Number.isFinite(c) && c > 0;
  if (c0 && ep.dir === 'above' && c < lo) ep.broke = true;     // a close below the support band ⇒ broken
  if (c0 && ep.dir === 'below' && c > hi) ep.broke = true;     // a close above the resistance band ⇒ broken
}

/**
 * Close an episode at the exit bar `exitBar` (the first cleared bar; exitClose = C[exitBar]) into a TouchRecord:
 *   · barStamp       = the EXTREME bar (loBar for a support test, hiBar for resistance) — the deepest test, the marker spot
 *   · penetrationAtr = how far past the NEAR edge the extreme poked, in ATR (0 = grazed the edge; band-height = reached
 *                      the far edge; more = pierced through). atr at the extreme bar (always seeded — startBar ≥ atrPeriod)
 *   · outcome        = 'close-break' if a close crossed the far edge during the episode, else 'reaction'
 *   · reactionPct    = the immediate rejection: extreme → exitClose, in % (large = a sharp bounce; ~0 = a weak/broken test)
 *   · recoveryPct    = the follow-through RECOVERY_BARS after the exit: net displacement from the band centre in the
 *                      HELD direction (+ = the level held, − = it failed); null when the window runs past lastBar (censored)
 *   · effort         = mean contact-bar volume / the median bar volume over the VOL_MED_WIN bars before the touch;
 *                      null when there is no volume / no usable median (« — », never a fabricated 0 — inv 13)
 *   · pivotGrade     = a CONFIRMED swing pivot of the matching kind sits within ±PIVOT_W of barStamp (a real turning
 *                      point vs a passing graze)
 */
function finalizeEpisode(ep: Episode, exitBar: number, C: ArrayLike<number>, center: number, lo: number, hi: number, atr: ArrayLike<number>, vol: ArrayLike<number> | null, confirmedPivots: ConfirmedPivot[], lastBar: number): TouchRecord {
  const support = ep.dir === 'above';                          // approached from above → testing support
  const barStamp = support ? ep.loBar : ep.hiBar;
  const extreme = support ? ep.epLow : ep.epHigh;
  const aRef = atr[barStamp];
  const penetrationAtr = aRef > 0 ? Math.max(0, support ? (hi - extreme) : (extreme - lo)) / aRef : 0;
  const exitClose = C[exitBar];
  // immediate rejection from the extreme to the exit close (always finite — extreme > 0 by the okBar low>0 guard)
  const reactionPct = support ? ((exitClose - ep.epLow) / ep.epLow) * 100 : ((ep.epHigh - exitClose) / ep.epHigh) * 100;
  // follow-through RECOVERY_BARS after the exit, in the HELD direction, vs the band centre — censored (null) past lastBar
  const rb = exitBar + RECOVERY_BARS;
  let recoveryPct: number | null = null;
  if (rb <= lastBar) { const cr = C[rb]; if (cr > 0) recoveryPct = (support ? (cr - center) : (center - cr)) / center * 100; }
  // effort = mean contact-bar volume / the median bar volume of the VOL_MED_WIN bars before the touch (intensity,
  // length-independent). null (« — ») when there is no volume feed, no contact-volume, or no usable prior median.
  let effort: number | null = null;
  if (vol && ep.volN > 0) {
    const w: number[] = [];
    for (let k = Math.max(0, ep.startBar - VOL_MED_WIN); k < ep.startBar; k++) { const v = vol[k]; if (Number.isFinite(v) && v > 0) w.push(v); }
    if (w.length) { const med = quantile(sortedClone(w), 0.5); if (med > 0) effort = (ep.volSum / ep.volN) / med; }
  }
  // pivotGrade: a confirmed pivot of the matching kind (Low for a support test, High for resistance) near the extreme
  const wantKind = support ? 'L' : 'H';
  let pivotGrade = false;
  for (let k = 0; k < confirmedPivots.length; k++) { const p = confirmedPivots[k]; if (p.kind === wantKind && Math.abs(p.bar - barStamp) <= PIVOT_W) { pivotGrade = true; break; } }
  return { barStamp, dir: ep.dir, outcome: ep.broke ? 'close-break' : 'reaction', penetrationAtr, reactionPct, recoveryPct, effort, pivotGrade };
}

// ── (2) THE LEDGER (validate, sweep, project columns + counts, the Meta) ──────────────────────────────────

/**
 * Build the full `Ledger` for a drawn band, or null ONLY for an invalid draw (bad series / line / lastBar / a
 * degenerate band). `env = { asset, tf, lastBar, atrPeriod? }`. A VALID band with too few (or zero) touches is NOT
 * null — it is a 'below-floor' Ledger that EXPLAINS itself (« N contacts < 4 » / « aucun contact »), never a silent
 * bare band (the qfib lesson: a valid draw always gets a card). Synchronous + cheap (one O(bars) sweep + one
 * detectSwingPivots) — no Worker, no _boot, no point/finalize split (DESIGN §4: #92 is the only cacheable-but-
 * synchronous tool; the host line-memoises it, recompute-on-demand is cheap).
 */
export function computeLevelAudit(series: LevelSeries | null | undefined, line: LevelLine | null | undefined, env: LevelEnv | null | undefined): Ledger | null {
  if (!series || !series.bars || !series.bars.h || !series.bars.l || !series.bars.c || typeof series.timeAt !== 'function') return null;
  const band = bandOf(line);
  if (!band) return null;                                      // invalid / degenerate band → bare edges (no card)
  if (!env || !(env.lastBar >= 1)) return null;                // lastBar must be a present number ≥ 1 → its presence proves env is too (the timeruler/measure-rank guard)
  let lastBar = Math.min((series.bars.c.length | 0) - 1, env.lastBar | 0);   // defensive: never read past the series end
  if (lastBar < 1) return null;
  const atrPeriod = Math.max(1, Math.floor((env && env.atrPeriod) || DEFAULT_ATR_PERIOD));
  const C = series.bars.c, Hf = series.bars.h, Lf = series.bars.l, vol = series.vol || null;
  const atr = wilderAtr(Hf, Lf, C, atrPeriod, lastBar + 1);
  const startBar = atrPeriod;                                  // need a seeded ATR for the penetration + the re-arm clearance
  if (startBar > lastBar) {                                    // not enough history to seed the ATR → an explained refusal
    return ledgerResult([], false, lastBar, lastBar, band, series, VERSION);
  }
  const confirmedPivots = detectSwingPivots(series, lastBar, PIVOT_W).filter((p) => p.confirmed === true);
  const sweep = buildTouchLedger(C, Hf, Lf, atr, vol, confirmedPivots, startBar, lastBar, band.lo, band.hi);
  return ledgerResult(sweep.rows, sweep.active, sweep.firstBar, lastBar, band, series, VERSION);
}

/** Assemble the rows into a `Ledger` result: the Dist1D columns (each its own n/nEff, null when empty), the countBy
 *  category maps, the top-level n/nEff (the headline, on the always-full penetration series), the Meta + status. */
function ledgerResult(rows: TouchRecord[], active: boolean, firstBar: number, lastBar: number, band: Band, series: LevelSeries, version: string): Ledger {
  const columns: Record<string, Dist1DLeaf> = {};
  for (const f of NUMERIC_FIELDS) { const seq = project(rows, f); columns[f] = dist1D(sortedClone(seq), { nEff: levelEffN(seq) }); }   // method defaults to 'fixed' (the sibling convention; the displayed effective-N is levelEffN, the label is unread)
  const counts: Record<string, CountMap> = {};
  for (const f of COUNT_FIELDS) counts[f] = countBy(rows, f);
  const penSeq = project(rows, 'penetrationAtr');              // the headline series (one value per touch — always full n)
  const n = rows.length;
  const spanSec = Math.max(0, series.timeAt(lastBar) - series.timeAt(firstBar));
  return {
    rows, columns, counts, n, nEff: n > 0 ? levelEffN(penSeq) : 0,
    scope: 'sampled-period', stampEpoch: series.timeAt(lastBar), spanSec, version,
    status: n < N_MIN ? 'below-floor' : 'ok', provisional: active, geom: levelauditGeom({ p1: { price: band.lo }, p2: { price: band.hi } }),
  };
}

/** The geometry fingerprint render-side validation compares against (invariant 12 safety net). The band is defined
 *  by its two edge PRICES only (full-width — the bars are vestigial; the census sweeps ALL closed bars), so the
 *  fingerprint is order-independent: a move in time never re-stamps, only a change to an edge price does. */
export function levelauditGeom(line: LevelLine | null | undefined): string {
  const a = line && line.p1 ? line.p1.price : NaN, b = line && line.p2 ? line.p2.price : NaN;
  return Math.min(a, b) + ',' + Math.max(a, b);
}
