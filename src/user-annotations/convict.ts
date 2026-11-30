// src/user-annotations/convict.ts — #102 « Tampon de conviction + registre de calibration ».
// FUSION (« fusionner, pas multiplier »): a `convict` augment on a VLINE (a moment marker) — NO new engine kind. The
// user stamps a directional CALL (haussier/baissier/range) + a CONFIDENCE (faible/moyen/fort) AT a bar; the tool grades
// the call at commit-time against the strict multi-horizon bias (UNANIMOUS 30/60/90-bar @ ±6%), and a calibration
// register confronts the stated confidence with the realised hit-rate.
//
// Pure / DI (no clock, no DOM, no window): the caller injects the close column + the closed-bar cutoff, so it is
// deterministic + closed-bars-honest by construction. COUNTS, never fabricated probabilities.
//
// THE GRADER IS PORTED, NOT RE-DERIVED. `strictBiasMulti` is a byte-faithful port of level-format.js
// computeBias/computeBiasStrictMulti (the SINGLE SOURCE used by the Wyckoff grader): mean-of-5 closes, ±6% threshold,
// UNANIMOUS over 30/60/90. chart.html does NOT load level-format.js (it's a game/editor module, and the chart is a
// standalone instance lib), so the logic is ported here; a PARITY test (convict.test.mjs) locks this against
// window.LevelFormat.computeBiasStrictMulti so the two can never drift.
//
// FOUR first-class states (ASCII internally; the render maps to FR):
//   hit       — the call matched the strict verdict (juste ✓).
//   miss      — graded and WRONG (manqué ✗).
//   undecided — enough closed forward bars, but the market was NOT unanimous across 30/60/90 (verdict null → « indécis »):
//               a real outcome, NEVER forced into hit/miss.
//   pending   — not all of the 30/60/90 horizon is CLOSED yet (bar+90 > lastBar → « en cours »): the call is recorded
//               but never scored on a partial horizon (the causal-honesty gate).

export const CONVICT_CALLS = ['haussier', 'baissier', 'range'];              // plain string[] (used with .includes — the TOOL_TYPES convention)
export const CONVICT_CONFIDENCES = ['faible', 'moyen', 'fort'];
export const CONVICT_STATES = ['hit', 'miss', 'undecided', 'pending'];
export const STRICT_HORIZONS = [30, 60, 90] as const;                        // bars forward — the grader's outcome windows
export const BIAS_THRESHOLD = 0.06;                                          // |Δ| below this = « range » (the grader's band)
export const VERSION = 'convict-1';                                          // bumped if the grading scheme changes (shown on the chip)

type Bars = { c: ArrayLike<number>; length: number };                        // SoA close column + length — the only series shape this module reads
type ConvictCall = 'haussier' | 'baissier' | 'range';                       // the directional verdict vocabulary
type ConvictState = 'hit' | 'miss' | 'undecided' | 'pending';
type ConvictBucket = { n: number; hit: number; miss: number; undecided: number; pending: number };   // per-confidence COUNTS
type CalibrationRegister = {
  total: number; resolved: number; hit: number; miss: number; undecided: number; pending: number;
  byConfidence: Record<string, ConvictBucket>;
};

// mean of closes over [s,e] inclusive; null if out of range — mirrors LevelFormat.meanClose (bars.c = SoA close column).
function meanCloseC(bars: Bars, s: number, e: number): number | null {
  if (s < 0 || e >= bars.length || s > e) return null;
  let sum = 0; const C = bars.c;
  for (let i = s; i <= e; i++) sum += C[i];
  return sum / (e - s + 1);
}
// directional bias `horizon` bars after `end` vs its 5-bar mean — mirrors LevelFormat.computeBias(range,horizon,0.06,bars).
function biasAt(bars: Bars, end: number, horizon: number): ConvictCall | null {
  if (!Number.isFinite(end) || end + horizon >= bars.length) return null;
  const before = meanCloseC(bars, end - 5, end);
  const after = meanCloseC(bars, end + horizon - 5, end + horizon);
  if (before == null || after == null) return null;
  const change = (after - before) / before;
  if (Math.abs(change) < BIAS_THRESHOLD) return 'range';
  return change > 0 ? 'haussier' : 'baissier';
}
/** The strict multi-horizon verdict at `bar`: UNANIMOUS computeBias across 30/60/90 @ ±6%, else null. Byte-faithful
 *  port of LevelFormat.computeBiasStrictMulti (parity-locked). */
export function strictBiasMulti(bars: Bars, bar: number): ConvictCall | null {
  if (!bars || !bars.c || !Number.isFinite(bar)) return null;
  const all = STRICT_HORIZONS.map((h) => biasAt(bars, bar, h)).filter(Boolean);
  if (!all.length) return null;
  if (all.every((b) => b === 'haussier')) return 'haussier';
  if (all.every((b) => b === 'baissier')) return 'baissier';
  if (all.every((b) => b === 'range')) return 'range';
  return null;
}

/**
 * Grade ONE conviction call against the strict verdict. The verdict is 'haussier'|'baissier'|'range' (resolved), `null`
 * (enough closed bars but NOT unanimous → undecided), or `undefined` (horizon not fully closed → pending). A call
 * outside CONVICT_CALLS is treated as not-yet-set (pending) — never scored.
 */
export function gradeConvict(
  call: string | undefined,
  verdict: ConvictCall | null | undefined,
): { state: ConvictState; call: string | null; verdict: string | null } {
  const c = (typeof call === 'string' && CONVICT_CALLS.includes(call)) ? call : null;   // typeof-guard narrows the optional call before the membership test (a non-string/absent call → not a member → null, exactly as includes() yielded)
  if (verdict === undefined) return { state: 'pending', call: c, verdict: null };
  if (verdict === null) return { state: 'undecided', call: c, verdict: null };
  if (!c) return { state: 'pending', call: c, verdict };
  return { state: c === verdict ? 'hit' : 'miss', call: c, verdict };
}

/**
 * Resolve a conviction stamp against CLOSED bars. CAUSAL: the full 90-bar horizon must be CLOSED (bar+90 ≤ lastBar)
 * before grading — otherwise « en cours », never graded on a partial horizon. Returns null only for an invalid input.
 * @param bars  close column + length
 * @param env  lastBar = last CLOSED bar (reveal-clamped)
 */
export function resolveConvict(
  line: { bar: number; call?: string; confidence?: string },
  bars: Bars,
  env: { lastBar: number },
): {
  version: string; bar: number; confidence: string | null; horizon: number;
  state: ConvictState; call: string | null; verdict: string | null;
} | null {
  if (!line || !Number.isFinite(line.bar) || !bars || !bars.c) return null;
  const lastBar = env && env.lastBar;
  if (!Number.isFinite(lastBar) || lastBar < 1) return null;
  const maxH = STRICT_HORIZONS[STRICT_HORIZONS.length - 1];
  const horizonClosed = ((line.bar | 0) + maxH) <= lastBar;                  // ALL of 30/60/90 closed? (else pending — never a partial-horizon grade)
  const verdict = horizonClosed ? strictBiasMulti(bars, line.bar | 0) : undefined;
  const g = gradeConvict(line.call, verdict);
  const confidence = (typeof line.confidence === 'string' && CONVICT_CONFIDENCES.includes(line.confidence)) ? line.confidence : null;   // typeof-guard narrows the optional confidence before membership (absent/non-member → null, as includes() yielded)
  return { version: VERSION, bar: line.bar | 0, confidence, horizon: maxH, ...g };
}

/**
 * The CALIBRATION REGISTER: COUNTS across stamps, per confidence bucket (the calibration axis) + overall. Only RESOLVED
 * stamps (hit/miss) feed `resolved` (and a bucket's hit-rate = hit/(hit+miss)); undecided/pending are surfaced
 * separately, never folded into the score. A well-calibrated trader's hit-rate RISES with confidence (fort > moyen >
 * faible) — this returns the COUNTS to judge that, never a fabricated probability. An unknown/absent confidence is
 * still counted in the overall totals but lands in no bucket (it can't inform calibration).
 */
export function calibrationRegister(
  stamps: Array<{ confidence?: string; state: string }>,
): CalibrationRegister {
  const blank = (): ConvictBucket => ({ n: 0, hit: 0, miss: 0, undecided: 0, pending: 0 });
  const out: CalibrationRegister = { total: 0, resolved: 0, hit: 0, miss: 0, undecided: 0, pending: 0, byConfidence: {} };
  for (const cf of CONVICT_CONFIDENCES) out.byConfidence[cf] = blank();
  for (const s of (stamps || [])) {
    if (!s) continue;
    out.total++;
    const cf = (typeof s.confidence === 'string' && CONVICT_CONFIDENCES.includes(s.confidence)) ? s.confidence : null;   // typeof-guard narrows the optional confidence before membership (absent/non-member → null = no bucket, as includes() yielded)
    const b = cf ? out.byConfidence[cf] : null;
    if (b) b.n++;
    const st = (CONVICT_STATES.includes(s.state) ? s.state : 'pending') as ConvictState;   // single-source the state vocabulary; an unknown/absent state degrades to pending
    out[st]++;
    if (b) b[st]++;
    if (st === 'hit' || st === 'miss') out.resolved++;
  }
  return out;
}

export const CONFIDENCE_RANK: Record<string, number> = { faible: 0, moyen: 1, fort: 2 };   // the calibration axis (weakest → strongest)
export const MIN_RESOLVED_PER_BUCKET = 3;   // a bucket needs this many RESOLVED calls before it can speak to calibration (small-sample guard — never a claim from 1-2 calls)

/**
 * The CALIBRATION VERDICT: does stated confidence PREDICT accuracy? A pure, sample-guarded read of the
 * register's resolved counts — COUNTS-honest, NEVER a fabricated probability. Among the confidence buckets
 * that clear the sample floor (resolved ≥ minResolved), it tests whether the hit-rate is STRICTLY monotone
 * along the calibration axis (faible → moyen → fort):
 *   calibrated   — the rate strictly RISES with confidence (« fort > moyen > faible ✓ »).
 *   inverted     — the rate strictly FALLS with confidence (confidence anti-predicts — a real finding).
 *   mixed        — non-monotone (zig-zag) OR flat (ties): no demonstrated link.
 *   insufficient — fewer than 2 buckets clear the floor: we CANNOT claim a relationship (honesty over eagerness).
 * `ranking` = the qualifying buckets sorted by hit-rate DESCENDING, so a render reads « X > Y > Z » (X most accurate).
 * @param opts  minResolved = min RESOLVED calls for a bucket to qualify; the effective
 *   floor is max(1, minResolved) — an empty bucket never speaks to calibration (default MIN_RESOLVED_PER_BUCKET).
 */
export function calibrationVerdict(
  reg: CalibrationRegister,
  opts?: { minResolved?: number },
): {
  status: 'calibrated' | 'inverted' | 'mixed' | 'insufficient';
  ranking: Array<{ confidence: string; resolved: number; hit: number; rate: number }>;
  minResolved: number;
} {
  const minResolved = (opts && Number.isFinite(opts.minResolved)) ? (opts.minResolved as number) : MIN_RESOLVED_PER_BUCKET;   // Number.isFinite already guaranteed it's a finite number (it just isn't a TS type-guard) → type-only cast, value unchanged
  const qualifying: Array<{ confidence: string; resolved: number; hit: number; rate: number }> = [];
  for (const cf of CONVICT_CONFIDENCES) {
    const b = reg && reg.byConfidence && reg.byConfidence[cf];
    if (!b) continue;
    const resolved = (b.hit | 0) + (b.miss | 0);
    // resolved>0 is a HARD floor (independent of minResolved): an EMPTY bucket can never qualify, so its rate is
    // never 0/0 = NaN — which would slip past the strict-monotonicity test (NaN comparisons are all false) and
    // fabricate a 'mixed' verdict from ZERO graded data. Guards the doctrine even if a caller passes minResolved<=0.
    if (resolved > 0 && resolved >= minResolved) qualifying.push({ confidence: cf, resolved, hit: b.hit | 0, rate: (b.hit | 0) / resolved });
  }
  // hit-rate descending (tie → stronger confidence first, for a stable read) → « X > Y > Z », X most accurate
  const ranking = qualifying.slice().sort((a, b) => (b.rate - a.rate) || (CONFIDENCE_RANK[b.confidence] - CONFIDENCE_RANK[a.confidence]));
  if (qualifying.length < 2) return { status: 'insufficient', ranking, minResolved };
  // monotonicity test along the confidence axis (ascending): STRICT, so the « > » chain is literally true
  const byConf = qualifying.slice().sort((a, b) => CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence]);
  let strictlyUp = true, strictlyDown = true;
  for (let i = 1; i < byConf.length; i++) {
    if (!(byConf[i].rate > byConf[i - 1].rate + 1e-9)) strictlyUp = false;     // each step must strictly rise faible→fort
    if (!(byConf[i].rate < byConf[i - 1].rate - 1e-9)) strictlyDown = false;   // …or strictly fall faible→fort
  }
  const status = strictlyUp ? 'calibrated' : strictlyDown ? 'inverted' : 'mixed';   // flat/zig-zag → mixed (no claim)
  return { status, ranking, minResolved };
}

/** Inputs fingerprint for memoisation: the bar + call + confidence fix the grade. The host adds the closed-bar cutoff
 *  (lastBar) to the memo key separately, since the verdict resolves as the chart grows. */
export function convictGeom(line: { bar?: number; call?: string; confidence?: string }): string {
  return (line.bar) + ',' + (line.call || '') + ',' + (line.confidence || '');
}
