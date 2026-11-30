// src/chart/candle-reflow.ts — the asset-switch "Candle Reflow" morph.
//
// When the user switches asset, instead of blanking and popping in the new series, the candles
// already on screen REFLOW: each body/wick glides from the outgoing asset's shape into the incoming
// asset's shape, at the same screen column, while the price axis dissolves.
// See docs/DESIGN-asset-transition-reflow.md for the full spec.
//
// ENGINE-SPACE MORPH (b8 SVG-demolition P5.3): the CANDLE visual is owned by the GPU. The controller
// no longer READS or MUTATES the 2D candle DOM — it renders the seeds (so the engine binds the target,
// `onSeedRendered` lets the GPU pack the incoming frame), picks a deck preset, hands its MOTION to the
// 3D mode (`onMorphPlan`), and ticks `onFrame(gt)` each rAF so the GPU candles ripple with the chosen
// stagger/easing (mode3d.renderMorph rebuilds the per-candle progress from morphProgress3D). The
// per-candle body/wick glide that used to mutate `.candles .cdl` attributes is GONE — WebGPU is
// mandatory (§b8), so a 2D candle DOM morph is redundant and would read nothing once emission is gated
// off (P5.4). The controller still crossfades the SVG CHROME (grid / time-axis / live-price) and glides
// the SVG INDICATORS (EMA/MACD/VOL) — those are SVG chrome the demolition hasn't reached yet.
//
// This module is split into PURE building blocks (deck, easings, correspondence, control points,
// colour — node-testable, and the fuel for the GPU morph) and a controller whose timing
// (raf/now/rng/reduced-motion) is injected so the rAF loop is deterministically testable.

import { createTransitionCore } from './transitions/transition-core.ts';

/** A vetted deck preset (one of the 63 generated motions). */
type DeckPreset = { name: string, pat: string, ease: string, spread: number, flip: string, wick: boolean };
/** The MOTION subset handed to the 3D mode (mode3d.setMorphPlan / morphProgress3D). */
type MorphPlan = { pat: string, ease: string, spread: number, wick: boolean };
/**
 * One rendered candle's screen geometry (the shape the attrScreenScale / xTravel reference helpers
 * consume). Base fields are the wick/body Y endpoints + direction; the attr/on-screen X fields are the
 * optional extension the X-travel reference (SeedReadX) requires.
 */
type SeedRead = {
  yh: number, yl: number, top: number, bot: number, dir: string,
  wick: SVGElement | null, body: SVGElement | null,
  xa?: number, bxa?: number, bwa?: number, scWc?: number, scBl?: number, scBw?: number
};
/** A seed read taken WITH the attr/on-screen X fields (the xTravel/attrScreenScale reference input). */
type SeedReadX = SeedRead & { xa: number, bxa: number, bwa: number, scWc: number, scBl: number, scBw: number };
/** A TRAVELLING-x line-morph point (x reflows on a mismatch): cmd + x0/dx + y0/dy. */
type TravellingLinePt = { cmd: string, x0: number, dx: number, y0: number, dy: number, pre?: undefined };
/**
 * One point of a line morph plan (planLineX): EITHER a FROZEN-x point (the baked `pre` string + lerped y),
 * OR a TRAVELLING-x point (cmd + x0/dx + y0/dy). The two are read via `pre` (present iff frozen).
 */
type LinePt = { pre: string, y0: number, dy: number, cmd?: undefined } | TravellingLinePt;
/** One histogram rect with its colour class (parseRects output + the `cls` readIndicators attaches). */
type HistRect = { l: number, y: number, w: number, h: number, cls: string };
/** One read indicator LINE path (polyline). */
type IndLine = { cls: string, subs: { x: number, y: number }[][], node: SVGPathElement | null };
/** One read indicator HISTOGRAM path group (a `group` = the colour-class stem, e.g. `vol`/`macd-hist`). */
type IndRectEntry = { cls: string, group: string, rects: HistRect[], node: SVGPathElement | null };
/** The indicator geometry readIndicators returns (lines + histogram rect groups). */
type IndReads = { lines: IndLine[], rects: IndRectEntry[] };

// ── Easings (the deck's palette). `io` is the engine baseline — the exact ease-in-out the
// pan/zoom/fit tween uses (chart-ui/widgets/pan-zoom.ts animateTo), so the reflow matches the app's feel. ──
export const EASINGS: Record<string, (t: number) => number> = {
  io: (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  out: (t) => 1 - Math.pow(1 - t, 3),
  back: (t) => { const c1 = 1.70158, c3 = c1 + 1; return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2); },
  expoOut: (t) => (t >= 1 ? 1 : 1 - Math.pow(2, -10 * t)),
  quintIO: (t) => (t < 0.5 ? 16 * Math.pow(t, 5) : 1 - Math.pow(-2 * t + 2, 5) / 2),
  sineIO: (t) => -(Math.cos(Math.PI * t) - 1) / 2,
  quartOut: (t) => 1 - Math.pow(1 - t, 4),
};

// ── ONE duration for EVERY transition (user 2026-06-12: a uniform feel). The staggered clock is a
// phase OFFSET, not a wall-time extension (candleProgress: every candle reaches 1 at globalT=1), so
// stagger never changes the wall-clock — all 63 presets settle in exactly this many ms. ──
export const MORPH_DURATION_MS = 620;

// ── The deck is GENERATED, not hand-typed: it is the COMPLETE cartesian product of the
// perceptually-strong motion dimensions MINUS the bad combos (the guard rules below ARE the filter
// — one source of truth). Weak dimensions are fixed, not multiplied, because varying them yields
// perceptual near-duplicates: colour-flip TIMING (fixed 'back-half', only flipping candles differ,
// subtly) and fine spread gradations (two coarse levels — tight / loose ripple). Result: 63 vetted
// presets. Each switch draws one (seeded, no immediate repeat); the SETTLED end-state is preset-
// independent (same final geometry) → goldens stay deterministic, only mid-flight frames vary.
const PATTERNS = Object.freeze(['center', 'l2r', 'r2l', 'organic']);  // directional waves; 'uniform' (no stagger) added below
const EASE_KEYS = Object.freeze(['io', 'out', 'back', 'expoOut', 'quintIO', 'sineIO', 'quartOut']);
const SPREADS = Object.freeze([0.20, 0.42]);                          // tight / loose ripple
const WICK_EASES = Object.freeze(['io', 'out', 'quintIO', 'sineIO', 'quartOut']);  // secondary motion reads well here
const HIGH_SPREAD_EASES = Object.freeze(['io', 'out', 'expoOut', 'quartOut']);     // trailing edge stays crisp at high stagger

// The GUARD RULES, as a predicate (reflow-deck.test.mjs also re-asserts them over the built deck):
//   - overshoot ('back') only with a tight stagger (≤0.28) and no wick-lead (else it reads jittery);
//   - high stagger (≥0.40) only with easings whose trailing edge stays crisp;
//   - wick-lead only with a moderate stagger (0.28–0.46) and an easing it suits.
/**
 * @param ease  easing key
 * @param spread  ripple stagger spread
 * @param wick  wick-lead opt-in
 */
function goodCombo(ease: string, spread: number, wick: boolean): boolean {
  if (ease === 'back' && (spread > 0.28 || wick)) return false;
  if (spread >= 0.40 && !HIGH_SPREAD_EASES.includes(ease)) return false;
  if (wick && (spread < 0.28 || spread > 0.46 || !WICK_EASES.includes(ease))) return false;
  return true;
}

function buildDeck() {
  const out = [];
  for (const pat of PATTERNS)
    for (const ease of EASE_KEYS)
      for (const spread of SPREADS)
        for (const wick of [false, true])
          if (goodCombo(ease, spread, wick)) {
            out.push({ name: `${pat}·${ease}·s${Math.round(spread * 100)}${wick ? '·w' : ''}`, pat, ease, spread, flip: 'back', wick });
          }
  // uniform: the no-stagger lockstep — spread is moot (phase 0 for all), and wick-lead needs a
  // stagger so it stays off. One per easing.
  for (const ease of EASE_KEYS) out.push({ name: `uniform·${ease}`, pat: 'uniform', ease, spread: 0, flip: 'back', wick: false });
  return out;
}
export const DECK = Object.freeze(buildDeck());

// Wick-lead: when a preset opts in, the wick reaches its target slightly ahead of the body
// (secondary motion). A phase nudge on the per-candle clock (matches the design playground).
export const WICK_LEAD = 0.12;
// Chrome (indicators / time-axis / live-price) fades out over the first slice of the morph.
const CHROME_FADE_FRACTION = 0.30;
// Regime B (uncached target): how long to HOLD the old candles waiting for the fetch before giving
// up and falling back to the legacy blank+load. Past this, a slow network is "never worse than today".
export const HOLD_DEADLINE_MS = 700;

export const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

// Seeded PRNG (mulberry32) — house rule: no unseeded Math.random in the render path; a fixed
// session seed makes the deck order deterministic (same sequence each load, varies switch-to-switch).
/**
 * @param seed  32-bit session seed
 * @returns a deterministic [0,1) generator
 */
export function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Pick a deck index from r∈[0,1), never repeating lastIdx (uniform over the other n-1).
/**
 * @param r  random sample in [0,1)
 * @param lastIdx  the previous index (avoided), or <0 for none
 * @param n  deck size
 */
export function pickPresetIndex(r: number, lastIdx: number, n: number = DECK.length): number {
  if (n <= 1) return 0;
  if (lastIdx < 0 || lastIdx >= n) return Math.min(n - 1, Math.floor(r * n));
  let i = Math.floor(r * (n - 1));
  if (i >= lastIdx) i += 1;
  return i;
}

// Deterministic per-index "organic" phase ∈ [0,1) (a hash, no shared state).
const organicPhase = (i: number): number => { const s = Math.sin((i + 1) * 12.9898) * 43758.5453; return s - Math.floor(s); };

// Stagger phase ∈ [0,1] for candle index i of n (0 = arrives first under the center-out wave etc.).
/**
 * @param pattern  one of 'l2r'|'r2l'|'organic'|'uniform'|'center'
 * @param i  candle index
 * @param n  candle count
 */
export function phaseValue(pattern: string, i: number, n: number): number {
  if (n <= 1) return 0;
  const last = n - 1;
  switch (pattern) {
    case 'l2r': return i / last;
    case 'r2l': return (last - i) / last;
    case 'organic': return organicPhase(i);
    case 'uniform': return 0;
    case 'center':
    default: { const c = last / 2; return c > 0 ? Math.abs(i - c) / c : 0; }
  }
}

// Per-candle eased progress: a phase OFFSET on the global clock (not a wall-time extension) — at
// globalT=1 every candle reaches 1 regardless of phase (the design's "no candle finishes late").
/**
 * @param easeFn  the preset's easing
 * @param globalT  global morph clock 0→1 (raw)
 * @param phase  this candle's stagger phase 0→1
 * @param spread  ripple spread
 */
export function candleProgress(easeFn: (t: number) => number, globalT: number, phase: number, spread: number): number {
  if (spread <= 0) return easeFn(clamp01(globalT));
  return easeFn(clamp01((globalT - phase * spread) / (1 - spread)));
}

// Wick-lead secondary motion (the SINGLE source — the GPU morph's morphProgress3D calls this): the candle's
// own staggered clock nudged forward by WICK_LEAD before easing. Only used when the preset opts into
// wick-lead; otherwise the wick rides the body's candleProgress. globalT=1 → raw≥1 → eases to 1 (the wick
// still finishes on time). Node-tested so the wick-lead curve is pinned independent of the GPU renderer.
/**
 * @param easeFn  the preset's easing
 * @param globalT  global morph clock 0→1 (raw)
 * @param phase  this candle's stagger phase 0→1
 * @param spread  ripple spread
 */
export function wickProgress(easeFn: (t: number) => number, globalT: number, phase: number, spread: number): number {
  const raw = spread > 0 ? (globalT - phase * spread) / (1 - spread) : globalT;
  return easeFn(clamp01(raw + WICK_LEAD));
}

// Surplus enter/exit clocks (the SINGLE source): consumed by the GPU candle morph (morphProgress3D) AND the
// SVG indicator-histogram glide below (surplus oldest columns). On a K>1 ±1-bucket count mismatch a surplus
// OLDEST source column EXITS over the first 55% of the morph (collapse + fade-out) and a surplus oldest
// TARGET column ENTERS over the back 55% (grow + fade-in). Eased by the preset's easing so the surplus motion
// matches the rest of the morph; scalar (the whole group shares it).
export function exitClock(easeFn: (t: number) => number, globalT: number): number { return easeFn(clamp01(globalT / 0.55)); }
export function enterClock(easeFn: (t: number) => number, globalT: number): number { return easeFn(clamp01((globalT - 0.45) / 0.55)); }

// ── 3D reflow timing (T1): the staggered, eased per-candle progress that drives the GPU CANDLE morph
// (the sole candle glide since P5.3 — the 2D candle DOM morph was dropped). Computed for the 3D instance
// stream so the GPU candles ripple with the chosen deck preset instead of a single linear lockstep (the
// controller picks 1 of 63 presets per switch and hands the motion over via onMorphPlan; the GPU morph
// honours it). Returns {p, wp} indexed LEFT→RIGHT (m=0 = leftmost of the matched window) — the order
// chart-render/instance-buffer.morphInstances writes its output slots, so output slot m uses progress p[m].
// `p` drives the body / x / depth glide; `wp` the wick endpoints (the wick-lead secondary motion when
// the preset opts in, else == p). PURE (no DOM) and built on candleProgress/wickProgress/phaseValue — the
// same node-tested helpers, so the GPU candle motion is pinned by the reflow-deck suite. Endpoints are
// exact: every candle is 0 at gt=0 and 1 at gt=1 (candleProgress's "no candle finishes late"), so the GPU
// morph still lands on the source frame at t=0 and the settle frame at t=1 with no pop, for ANY pattern/spread.
/**
 * @param plan  the picked deck preset's motion
 * @param gt  the global morph clock 0→1 (raw — easing is applied per candle here)
 * @param n   the matched candle count (min of src/tgt 3D instance counts)
 * @param outP  reusable body-progress buffer (a fresh one if too small)
 * @param outWp  reusable wick-progress buffer (a fresh one if too small)
 */
export function morphProgress3D(plan: MorphPlan, gt: number, n: number, outP?: Float32Array, outWp?: Float32Array): { p: Float32Array, wp: Float32Array, exit: number, enter: number } {
  const easeFn = EASINGS[plan.ease] || EASINGS.io;
  const p = outP && outP.length >= n ? outP : new Float32Array(n);
  const wp = outWp && outWp.length >= n ? outWp : new Float32Array(n);
  const lead = !!plan.wick, spread = plan.spread;
  for (let m = 0; m < n; m++) {
    const phase = phaseValue(plan.pat, m, n);
    const pm = candleProgress(easeFn, gt, phase, spread);
    p[m] = pm;
    wp[m] = lead ? wickProgress(easeFn, gt, phase, spread) : pm;   // wick-lead via the shared node-tested helper
  }
  // exit/enter = the SCALAR surplus clocks for THIS frame (the GPU renderer fades/collapses the surplus oldest
  // candle with them on a K>1 ±1-bucket mismatch). Shared helpers (the SVG indicator histogram reuses them too).
  return { p, wp, exit: exitClock(easeFn, gt), enter: enterClock(easeFn, gt) };
}

// The four screen-Y control points of a bar (wick top/bottom + body top/bottom) under `py`. Mirrors
// the engine's barGeom (top = min(yOpen,yClose), bot = max). The controller reads endpoints from the
// rendered DOM (K-agnostic); this remains the reference projection the tests use to simulate a seed.
/**
 * @param bars  an OHLC bar store
 * @param bar  the bar index
 * @param py  the price→screen-Y projection
 */
export function ctrlPoints(bars: { o: ArrayLike<number>, c: ArrayLike<number>, h: ArrayLike<number>, l: ArrayLike<number> }, bar: number, py: (price: number) => number): { yh: number, yl: number, top: number, bot: number, dir: string } {
  const yo = py(bars.o[bar]), yc = py(bars.c[bar]);
  return {
    yh: py(bars.h[bar]), yl: py(bars.l[bar]),
    top: Math.min(yo, yc), bot: Math.max(yo, yc),
    dir: bars.c[bar] >= bars.o[bar] ? 'up' : 'down',
  };
}

/**
 * Decide the transition: the target view reuses the SOURCE's bar count, right-aligned ("the latest N
 * bars reshape into the new asset's latest N"). When the target has FEWER bars than the source view
 * (e.g. switching to a shorter-history asset while dezoomed — common in forex), the view clamps to the
 * target's whole length and the morph RIGHT-ALIGNS what it has: the matched rightmost columns glide and
 * the surplus oldest source columns EXIT (collapse+fade). The morph is LOD-agnostic (the controller
 * reads the rendered columns — raw bars at K=1, LOD buckets at K>1 — and handles any column mismatch),
 * so `canMorph` only needs a NON-EMPTY target view; an empty (nT===0) target settles degenerately.
 * `equalCount` is kept as an informational flag (the headline K-matched-zoom case).
 */
export function planTransition({ srcView, targetLen }: { srcView: { start: number, end: number }, targetLen: number }): { viewStart: number, viewEnd: number, nS: number, nT: number, equalCount: boolean, canMorph: boolean } {
  const nS = srcView.end - srcView.start + 1;
  const viewEnd = targetLen - 1;
  const viewStart = Math.max(0, targetLen - nS);
  const nT = viewEnd - viewStart + 1;
  const equalCount = nT === nS && nT > 0;
  return { viewStart, viewEnd, nS, nT, equalCount, canMorph: nT > 0 };
}

// True iff the [start,end] window of `series` spans a POSITIVE, finite high-low range. A zero-width
// price band (a perfectly flat window) auto-scans to priceMax===priceMin ⇒ the price→y map is NaN and
// the reflow would land nowhere. The controller reads this over the DATA (not the rendered candle DOM —
// engine-space, so it survives the P5.4 emission gate) to settle a flat source/target view instantly
// instead of arming a degenerate morph. Unreadable bars (a series with no indexable SoA store) → true:
// never BLOCK a morph on a shape we can't inspect — the degenerate case is the rare safety valve, the
// common case must animate. Reads `bars.h`/`bars.l` exactly as mode3d's own morph capture does.
function viewHasRange(series: any, start: number, end: number): boolean {
  const bars = series && series.bars, h = bars && bars.h, l = bars && bars.l;
  if (!h || !l || !(end >= start)) return true;
  let lo = Infinity, hi = -Infinity;
  for (let i = start; i <= end; i++) { const li = +l[i], hh = +h[i]; if (li < lo) lo = li; if (hh > hi) hi = hh; }
  return Number.isFinite(lo) && Number.isFinite(hi) && hi > lo;
}

// ── X-aware morph helpers (the K>1 ±1 bucket-count mismatch) ──
// NOTE (P5.3): these two are PURE + node-tested (reflow-deck) but no longer have a PRODUCTION caller — the
// 2D candle X-travel they fed was dropped when the candle morph moved to engine-space (the GPU owns column
// X-travel now). Retained as the pinned reference for the attr→screen affine; a later demolition plank may
// prune them once nothing else in the family needs the reference.
// The attr→screen scale of the SOURCE render (client px per emitted-X unit) — the affine factor that
// maps a candle's mutated X attribute to where it paints, FROZEN for the whole morph (the pan
// transform doesn't move while the gate is up). Body WIDTH is purely scaled (no translate), so it is
// just screen-width / attr-width, averaged over the matched columns to wash out per-candle device
// snapping. NaN when no column has a positive on-screen width (a headless DOM with no layout) → the
// caller skips the X morph and keeps the pure-Y path. Each entry: {bwa (attr width), scBw (screen width)}.
/**
 * @param matchedSrc  the matched source seed reads (read with screen X)
 * @returns the attr→screen scale, or NaN when no column has a positive on-screen width
 */
export function attrScreenScale(matchedSrc: (SeedReadX | null)[]): number {
  let sum = 0, k = 0;
  for (const s of matchedSrc) {
    if (s && s.bwa > 0 && Number.isFinite(s.scBw) && s.scBw > 0) { sum += s.scBw / s.bwa; k++; }
  }
  return k ? sum / k : NaN;
}

// Per matched column: the attr-space lerp endpoints that travel each element (wick centre, body left,
// body width) from its SOURCE attr position to the attr that renders it at the TARGET on-screen
// position (Δattr = Δscreen / A). p=0 → source attrs (the t=0 no-op); p=1 → the target's on-screen X,
// which (same target view) is exactly the settle render's X → no boundary pop. `s`/`t` carry the
// attr (xa/bxa/bwa) + on-screen (scWc/scBl/scBw) reads (the SeedReadX shape).
/**
 * @param s  the source column's attr + on-screen X reads
 * @param t  the target column's attr + on-screen X reads
 * @param A  the attr→screen scale (attrScreenScale)
 */
export function xTravel(s: SeedReadX, t: SeedReadX, A: number): { x0: number, dx: number, bx0: number, dbx: number, w0: number, dw: number } {
  return {
    x0: s.xa, dx: (t.scWc - s.scWc) / A,        // wick centre
    bx0: s.bxa, dbx: (t.scBl - s.scBl) / A,      // body left edge
    w0: s.bwa, dw: t.scBw / A - s.bwa,           // body width
  };
}

// ── indicator-morph helpers (EMA/MACD lines + VOL/MACD histograms glide in lockstep) ──
// The chart renders overlay/pane LINES as relative-encoded polylines (path-encode.ts) and HISTOGRAMS
// as merged absolute rect-runs (`M l y h w v h h -w z` per bar). To morph them like the candles we
// parse both seeds' rendered geometry, lerp per column, and rebuild — no engine change needed.

// Relative/absolute polyline `d` → array of subpaths (each [{x,y}…] absolute). Accumulates exactly
// like the SVG renderer (M = absolute move/new subpath, l/m = relative, L = absolute line).
/**
 * @param d  an SVG path `d` (relative/absolute polyline)
 * @returns subpaths, each an array of absolute points
 */
export function parsePolyline(d: string): { x: number, y: number }[][] {
  const subs = ([] as { x: number, y: number }[][]); let cur = (null as { x: number, y: number }[] | null), x = 0, y = 0;
  const re = /([MmLl])\s*(-?[\d.]+)[ ,]\s*(-?[\d.]+)/g; let m;
  while ((m = re.exec(d))) {
    const c = m[1], a = +m[2], b = +m[3];
    if (c === 'M' || c === 'm') { x = c === 'M' ? a : x + a; y = c === 'M' ? b : y + b; cur = [{ x, y }]; subs.push(cur); }
    else { x = c === 'L' ? a : x + a; y = c === 'L' ? b : y + b; if (cur) cur.push({ x, y }); }
  }
  return subs;
}

// Merged rect-run `d` (the histogram idiom) → rects [{l,y,w,h}…].
/**
 * @param d  a merged rect-run path `d` (the histogram idiom)
 * @returns the parsed rects
 */
export function parseRects(d: string): { l: number, y: number, w: number, h: number }[] {
  const out = ([] as { l: number, y: number, w: number, h: number }[]); const re = /M(-?[\d.]+) (-?[\d.]+)h(-?[\d.]+)v(-?[\d.]+)h/g; let m;
  while ((m = re.exec(d))) out.push({ l: +m[1], y: +m[2], w: +m[3], h: +m[4] });
  return out;
}

// Pre-plan a line morph, RIGHT-ALIGNED so it glides on BOTH the equal-count and the ±1 bucket-mismatch
// paths. Both seeds mount the IDENTICAL `.chart-pan`/`.chart-zoom` transform (overscan 0 ⇒ panOuterTx
// = padX, scale 0.1 — see chart-frame.js), so the source/target path `d` coords live in the SAME frame:
// lerping them directly lands each point at its true on-screen position at p=0 (source) and p=1 (the
// settle render). No affine, no screen-scale needed. Per matched point we store EITHER {pre, y0, dy}
// (x FROZEN — srcX===tgtX, so the constant `pre`="M120.0 "/"L121.0 " bakes x once and writeFrame only
// formats the lerped y — the original fast path; this is the K=1 equal-count case, byte-identical to
// before) OR {cmd, x0, dx, y0, dy} (x TRAVELS — the mismatch ~0.8% slot reflow, or a K>1 equal-count
// where bucket centres don't coincide). `allX0` flags an all-frozen plan
// so writeFrame can pick the no-x-format loop. Returns null only on a subpath-COUNT mismatch or a
// <2-point subpath (a MARKER — SAR dots/fractals parse as bare `M` moves → keep fading). A within-
// subpath length difference of ANY size is handled by right-alignment: the matched rightmost points
// glide and the surplus OLDEST points (the warm-up / dezoomed-bucket-count delta — can be several when
// switching between different-history assets, esp. forex) collapse/grow coincident, pop-free.
/**
 * @param srcSubs  the source polyline subpaths
 * @param tgtSubs  the target polyline subpaths
 * @returns the per-point morph plan, or null on a structure mismatch
 */
export function planLineX(srcSubs: { x: number, y: number }[][], tgtSubs: { x: number, y: number }[][]): { pts: LinePt[], allX0: boolean } | null {
  if (!srcSubs || !tgtSubs || srcSubs.length !== tgtSubs.length) return null;
  const pts = ([] as LinePt[]);
  const push = (cmd: string, sp: { x: number, y: number }, tp: { x: number, y: number }) => {
    const dx = tp.x - sp.x, y0 = sp.y, dy = tp.y - sp.y;
    if (dx === 0) pts.push({ pre: cmd + sp.x.toFixed(1) + ' ', y0, dy });   // FROZEN x (equal count) — bake the constant
    else pts.push({ cmd, x0: sp.x, dx, y0, dy });                           // TRAVELLING x (mismatch)
  };
  for (let s = 0; s < srcSubs.length; s++) {
    const a = srcSubs[s], b = tgtSubs[s];
    if (a.length < 2 || b.length < 2) return null;
    const n = Math.min(a.length, b.length), ao = a.length - n, bo = b.length - n;   // one of ao/bo is 0
    let first = true;
    // surplus oldest SOURCE points (a longer): collapse onto the first matched TARGET point → at p=1
    // zero-length leading segments (invisible, == the shorter target path); at p=0 the real source path.
    for (let k = 0; k < ao; k++) { push(first ? 'M' : 'L', a[k], b[0]); first = false; }
    // surplus oldest TARGET points (b longer): grow OUT of the first matched SOURCE point → at p=0
    // zero-length leading segments (invisible, == the shorter source path); at p=1 the real target path.
    for (let k = 0; k < bo; k++) { push(first ? 'M' : 'L', a[0], b[k]); first = false; }
    for (let i = 0; i < n; i++) { push(first ? 'M' : 'L', a[ao + i], b[bo + i]); first = false; }
  }
  let allX0 = true;
  for (const p of pts) if (p.pre === undefined) { allX0 = false; break; }
  return { pts, allX0 };
}

// Build the per-column morph data for ONE histogram group (e.g. all `vol …` paths, or all `macd-hist …`
// paths). `srcRects`/`tgtRects` are {l,y,w,h,cls} in left→right slot order. RIGHT-ALIGNED by reconstructed
// column index (offset from the rightmost/newest column), so a mismatch glides and an interior h≤0 skip
// (histPath drops zero-height bars) never shears the alignment — the column spacing is derived from the
// rects themselves (median consecutive-centre delta), which is K-agnostic (bucketed views have wider
// slots). Matched columns lerp left-edge/width (frozen at equal count) + y/height directly (same frame).
// A column with no counterpart is a surplus oldest column → EXIT (collapse height to 0) or ENTER (grow
// from 0), the time-symmetric pair the candle morph uses. Returns { cols, exits, enters }.
/**
 * @param srcRects  the source histogram rects, left→right slot order
 * @param tgtRects  the target histogram rects, left→right slot order
 */
export function buildHistColsX(srcRects: HistRect[], tgtRects: HistRect[]): {
  cols: { l0: number, dl: number, w0: number, dw: number, y0: number, dy: number, h0: number, dh: number, srcCls: string, tgtCls: string, frozen: boolean }[],
  exits: { l: number, w: number, y: number, h: number, cls: string }[],
  enters: { l: number, w: number, y: number, hT: number, cls: string }[]
} {
  const relMap = (rects: HistRect[]): Map<number, HistRect> => {
    const m = (new Map() as Map<number, HistRect>);
    if (!rects.length) return m;
    // byGroup concatenates a group's paths by COLOUR (all `up` rects then all `down`, or MACD's 4 shade
    // paths) → the input is NOT in slot order. Sort by left edge FIRST, else the pitch (consecutive-delta
    // median), the rightmost (maxCx) and the slot keys are all wrong and colliding rel keys drop columns.
    const rs = [...rects].sort((a, b) => a.l - b.l);
    const cx = rs.map((r) => r.l + r.w / 2);
    const deltas = [];
    for (let i = 1; i < cx.length; i++) { const d = cx[i] - cx[i - 1]; if (d > 0) deltas.push(d); }
    deltas.sort((p, q) => p - q);
    const sp = deltas.length ? deltas[deltas.length >> 1] : 1;     // median slot pitch (robust to skips)
    const maxCx = cx[cx.length - 1];                               // rightmost = newest = rel 0
    for (let i = 0; i < rs.length; i++) m.set(Math.round((maxCx - cx[i]) / sp), rs[i]);
    return m;
  };
  const sBy = relMap(srcRects), tBy = relMap(tgtRects);
  const cols = [], exits = [], enters = [];
  let maxRel = -1;
  for (const r of sBy.keys()) if (r > maxRel) maxRel = r;
  for (const r of tBy.keys()) if (r > maxRel) maxRel = r;
  for (let r = 0; r <= maxRel; r++) {
    const s = sBy.get(r), t = tBy.get(r);
    if (s && t) {
      const dl = t.l - s.l, dw = t.w - s.w;
      cols.push({ l0: s.l, dl, w0: s.w, dw, y0: s.y, dy: t.y - s.y, h0: s.h, dh: t.h - s.h,
        srcCls: s.cls, tgtCls: t.cls, frozen: dl === 0 && dw === 0 });
    } else if (s) {
      exits.push({ l: s.l, w: s.w, y: s.y, h: s.h, cls: s.cls });
    } else if (t) {
      enters.push({ l: t.l, w: t.w, y: t.y, hT: t.h, cls: t.cls });
    }
  }
  return { cols, exits, enters };
}

// ── colour ──
/**
 * @param str  a CSS colour string (rgb()/rgba()/#hex) — dynamic (a computed-style value)
 * @param fallback  the [r,g,b] to clone when `str` can't be parsed
 * @returns the parsed [r,g,b], the cloned fallback, or null
 */
export function parseRgb(str: any, fallback?: number[] | null): number[] | null {
  if (typeof str === 'string') {
    let m = str.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
    if (m) return [+m[1], +m[2], +m[3]];
    m = str.match(/^#([0-9a-f]{6})$/i);
    if (m) { const h = parseInt(m[1], 16); return [(h >> 16) & 255, (h >> 8) & 255, h & 255]; }
    m = str.match(/^#([0-9a-f]{3})$/i);
    if (m) { const h = m[1]; return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)]; }
  }
  return fallback ? fallback.slice() : null;
}
export const mixRgb = (a: number[], b: number[], t: number): number[] => [Math.round(lerp(a[0], b[0], t)), Math.round(lerp(a[1], b[1], t)), Math.round(lerp(a[2], b[2], t))];
export const rgbStr = (c: number[]): string => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;

/** The transition geometry planTransition returns. */
type TransitionPlan = { viewStart: number, viewEnd: number, nS: number, nT: number, equalCount: boolean, canMorph: boolean };
/** The read-only frame snapshot the controller consumes (chart/render.js getFrameSnapshot). */
type FrameSnapshot = { snapYUnit?: number };
/**
 * Regime-A morph args (sync cache hit). `srcSeries`/`targetSeries` are the dynamic provider series.
 */
type MorphCoreArgs = {
  srcSnap: FrameSnapshot, srcSeries: any, srcView: { start: number, end: number },
  targetSeries: any, plan: TransitionPlan,
  onCommit?: () => any, onSettle?: () => any
};
/**
 * Regime-B (uncached) args: hold the old candles, fetch, then morph (or fall back).
 */
type RunDeferredArgs = {
  srcSnap: FrameSnapshot, srcSeries: any, srcView: { start: number, end: number },
  fetchTarget: () => (PromiseLike<any> | any), planFor: (series: any) => (TransitionPlan | null),
  onCommit?: () => any, onSettle?: () => any, onFallback?: () => any
};
/**
 * Create the reflow controller for one chart svg.
 */
export function createCandleReflow(cfg: {
  svg: SVGSVGElement,
  renderSeed: (series: any, viewStart: number, viewEnd: number) => void,  // renderInto morphSeed
  beginTransition: () => void, endTransition: () => void,
  onStart?: () => void, onEnd?: () => void,
  onSeedRendered?: (kind: string, series: any) => void,
  onMorphPlan?: (plan: any) => void,
  onFrame?: (gt: number) => void,
  raf?: (cb: FrameRequestCallback) => number, caf?: (id: number) => void, now?: () => number,
  setTimer?: (fn: () => void, ms: number) => number, clearTimer?: (id: number) => void, rng?: () => number,
}) {
  const svg = cfg.svg;
  const now = cfg.now || (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const rng = cfg.rng || makeRng(0x9e3779b9);

  let lastPresetIdx = -1;
  // The gen/gate/watchdog/settle machinery lives in the SHARED transition core (DP-3 T3 extraction —
  // transitions/transition-core.ts, byte-identical call order): begin = supersede (gen bump + settle the
  // previous promise false + stop timers) → activate → the gate side effects below; teardown = stop timers
  // → deactivate → gate release → onEnd once per active span (even on abort — chrome always restored).
  const core = createTransitionCore({
    onGateBegin() {
      cfg.beginTransition();
      svg.classList.add('reflow-morphing');
      if (cfg.onStart) cfg.onStart();
    },
    onGateEnd() {
      svg.classList.remove('reflow-morphing');
      svg.classList.remove('reflow-holding');   // also clear the Regime-B hold dim (abort during the hold)
      cfg.endTransition();
    },
    onEnd: cfg.onEnd,
    raf: cfg.raf, caf: cfg.caf, setTimer: cfg.setTimer, clearTimer: cfg.clearTimer,   // injectables pass through (the watchdog test injects timers)
  });

  /**
   * Regime A — the morph itself, with the target series already in hand (sync cache hit). `onCommit`
   * binds the target series/view/live/drawings (its render is gated → no-op); `onSettle` does the
   * final full render of the committed target + re-arms crosshair/legend/live.
   * @param args
   * @returns true on a clean settle, false if superseded/degenerate.
   */
  function run(args: MorphCoreArgs): Promise<boolean> {
    const myGen = core.begin();
    try {
      return morphCore(args, myGen);
    } catch (e) {
      // A synchronous throw in morphCore's SETUP (a seed render, a DOM read, an enter-node create) lands
      // BEFORE the rAF + watchdog are armed and before any settle — and Regime A, unlike runDeferred,
      // has no deadline timer — so nothing else would release the gate: the surface would freeze for
      // good. Release it (teardown clears the gate + .reflow-morphing + fires onEnd) and resolve false,
      // symmetric to runDeferred's sync-throw → bail. (Not reachable with valid cached data, but the
      // gate-strand cost of being wrong is total, so it's guarded.)
      if (core.isCurrent(myGen)) core.teardown();
      console.error('[chart] reflow morph threw during setup; surface released', e);
      return Promise.resolve(false);
    }
  }

  /**
   * Regime B — the target series is NOT cached. Hold the OLD candles on screen (NO blank), dimmed so
   * it reads as "loading", while `fetchTarget()` resolves; then morph. A hard deadline (or an empty/
   * failed fetch) hands back to `onFallback` (the legacy blank+load) so a slow network is never worse
   * than today. `planFor(series)` builds the plan once the target arrives.
   * @param args
   * @returns the morph result, or whatever onFallback returns.
   */
  function runDeferred({ srcSnap, srcSeries, srcView, fetchTarget, planFor, onCommit, onSettle, onFallback }: RunDeferredArgs): Promise<any> {
    const myGen = core.begin();
    // Hold: the source seed stays on screen (the gate already suppresses live ticks + state renders,
    // so the candles are naturally still); .reflow-holding dims them.
    cfg.renderSeed(srcSeries, srcView.start, srcView.end);
    svg.classList.add('reflow-holding');
    return new Promise((resolve) => {
      core.installResolver(resolve);
      let done = false;
      const bail = () => {
        if (done || !core.isCurrent(myGen)) return;   // superseded handled by the core resolver
        done = true;
        core.clearWatchdog();
        svg.classList.remove('reflow-holding');
        core.teardown();                                  // releases the gate BEFORE onFallback re-renders
        resolve(onFallback ? onFallback() : false);
      };
      core.armWatchdog(bail, HOLD_DEADLINE_MS);      // never strand on a slow / never-arriving fetch
      ((Promise.resolve().then(fetchTarget)) as Promise<any>).then((targetSeries) => {
        if (done || !core.isCurrent(myGen)) return;
        if (!targetSeries || !targetSeries.length) { bail(); return; }
        const plan = planFor(targetSeries);
        if (!plan || !plan.canMorph) { bail(); return; }
        done = true;
        core.clearWatchdog();
        svg.classList.remove('reflow-holding');
        core.clearResolver();                        // morphCore installs its own resolver
        // A SYNCHRONOUS throw in morphCore (e.g. the target-seed render chokes on malformed incoming
        // data) must NOT strand the gate: re-open the guard (done=false) and route through bail() so
        // teardown + onFallback fire and the promise settles. (A bare .catch can't help — bail()'s own
        // `done` guard would swallow it.)
        let mres;
        try { mres = morphCore({ srcSnap, srcSeries, srcView, targetSeries, plan, onCommit, onSettle }, myGen); }
        catch (e) { done = false; bail(); return; }
        resolve(mres);
      }).catch(bail);
    });
  }

  /**
   * @param args
   * @param myGen  the generation token of this run (a superseded tick bails)
   */
  function morphCore({ srcSnap, srcSeries, srcView, targetSeries, plan, onCommit, onSettle }: MorphCoreArgs, myGen: number): Promise<boolean> {
    // 1. Render BOTH seeds so the ENGINE binds each asset in turn (the GPU packs the target frame at
    //    onSeedRendered; the source seed stays on screen). Render order is load-bearing: the TARGET
    //    seed FIRST (engine bound → the 3D mode captures the incoming frame + Z), the SOURCE seed
    //    LAST (it stays on screen as the t=0 frame). Both renders are synchronous → only the source
    //    paints, no flash of the target. The controller no longer READS the candle DOM — the GPU
    //    owns the candle morph (onFrame → mode3d.renderMorph, driven by morphProgress3D); here we
    //    only read the SVG INDICATOR paths (they still glide) + clone the axis CHROME (it crossfades).
    // Read the indicator SHAPE paths (EMA/MACD overlay + pane lines, VOL/MACD histograms) from the
    // .reflow-ind groups INSIDE .chart-pan (the labels .reflow-ind sits outside the pan → left to fade).
    // A merged rect-run (`M l y h…`) parses as histogram bars; anything else as a polyline (decoded
    // from the relative encoding). withNodes keeps the path node so writeFrame can rewrite its `d`.
    /**
     * @param withNodes  keep the path node so writeFrame can rewrite its `d`
     */
    const readIndicators = (withNodes?: boolean): IndReads => {
      const out = ({ lines: [], rects: [] } as IndReads);
      const groups = svg.querySelectorAll('.chart-pan .reflow-ind');
      for (const g of groups) {
        for (const path of g.querySelectorAll('path')) {
          const cls = path.getAttribute('class') || '', d = path.getAttribute('d') || '';
          if (!d) continue;
          const rects = parseRects(d);
          if (rects.length) {
            for (const r of (rects as HistRect[])) r.cls = cls;
            out.rects.push({ cls, group: cls.split(/\s+/)[0], rects: (rects as HistRect[]), node: withNodes ? path : null });
          } else {
            out.lines.push({ cls, subs: parsePolyline(d), node: withNodes ? path : null });
          }
        }
      }
      return out;
    };
    cfg.renderSeed(targetSeries, plan.viewStart, plan.viewEnd);   // target seed (engine bound → the 3D mode packs it; its indicators are read for the glide, then wiped by the source render)
    if (cfg.onSeedRendered) cfg.onSeedRendered('target', targetSeries);   // engine bound to target here → the 3D mode packs the target frame (T1)
    const tgtInd = readIndicators();                             // target indicator geometry (before the source render wipes it)
    // CROSSFADE chrome: the axis labels (Y prices, X dates) can't positionally morph — their values are
    // unrelated (90,000 → 1.08). Clone the TARGET's .grid + .time-axis NOW (the source render wipes the
    // seed) so they can fade IN as the source's fade OUT, simultaneously. (Indicators do NOT crossfade —
    // they GLIDE on both paths, see indPlan below.)
    const xfClones = ({ grid: null, axis: null } as { grid: Node | null, axis: Node | null });
    { const g = svg.querySelector('.grid'); if (g) xfClones.grid = g.cloneNode(true);
      const a = svg.querySelector('.time-axis'); if (a) xfClones.axis = a.cloneNode(true); }
    cfg.renderSeed(srcSeries, srcView.start, srcView.end);        // source seed (with indicators) — stays on screen as the t=0 frame
    const srcInd = readIndicators(true);                          // source indicator geometry + node refs (the glide rewrites their `d` per frame)

    // Commit the target data binding concurrently (gated → no visible render).
    const commitP = Promise.resolve().then(() => (onCommit ? onCommit() : undefined));
    const settleNow = () => commitP.then(() => {
      if (!core.isCurrent(myGen)) return false;
      core.teardown();
      if (onSettle) onSettle();
      return true;
    });

    // DEGENERATE-SETTLE guard (engine-space). The morph runs only when there is a matched column to
    // reshape AND both view bands are non-degenerate. `n` = the matched column count, derived from the
    // PLAN (min of the source/target view bar counts) — NOT the candle DOM, so this survives the P5.4
    // emission gate (once the SVG candles stop emitting there is nothing to read). A zero-width price
    // band (a perfectly flat window) projects prices to NaN — the reflow would land nowhere — so a flat
    // source or target view settles instantly (no blank; the commit + settle full render still fire).
    // The GPU owns the per-candle glide (onFrame → mode3d.renderMorph) and is never driven on a
    // degenerate band: this early return skips onMorphPlan/onFrame, matching the pre-demolition
    // behaviour where a non-finite candle read short-circuited before the rAF was armed.
    const n = Math.min(plan.nS, plan.nT);
    const ok = n > 0
      && viewHasRange(srcSeries, srcView.start, srcView.end)
      && viewHasRange(targetSeries, plan.viewStart, plan.viewEnd);
    if (!ok) return settleNow();

    // 3. Pick a deck preset (seeded, no immediate repeat).
    const pIdx = pickPresetIndex(rng(), lastPresetIdx, DECK.length);
    lastPresetIdx = pIdx;
    const preset = DECK[pIdx];
    const easeFn = EASINGS[preset.ease] || EASINGS.io;
    // Uniform duration for every preset. `__REFLOW_DUR_MS` is a TEST seam (the __CHART3D_FORCE_WORKER
    // precedent): the reflow e2e suite pins a LONG morph so its frame-sampling assertions see enough
    // drawn frames even on a contention-starved page (a 620 ms morph can render 2-3 frames total under
    // --workers=2 batch load — machine speed, not product behavior). Absent in production → 620 ms.
    const dur = (typeof window !== 'undefined' && (window as any).__REFLOW_DUR_MS) || MORPH_DURATION_MS;
    // T1 — hand the chosen preset's MOTION to the 3D mode (no-op when 3D is off). The GPU owns the candle
    // glide, so without this the 3D morph would lerp every candle on one linear clock — the same transition
    // every switch, regardless of which of the 63 presets the controller drew. mode3d.renderMorph rebuilds
    // the staggered/eased per-candle progress (morphProgress3D) from this. Fired ONCE here, in morphCore's
    // setup (both Regime A + B), strictly BEFORE the first onFrame (the rAF loop below).
    if (cfg.onMorphPlan) cfg.onMorphPlan({ pat: preset.pat, ease: preset.ease, spread: preset.spread, wick: preset.wick });

    // ── indicator positional morph (BOTH paths — equal-count K=1 AND the ±1 bucket mismatch). The
    // EMA/MACD lines + VOL/MACD bars GLIDE from the source shape to the target shape on the SAME clock
    // as the candles, instead of fading out + popping in at settle. Because both seeds mount the
    // IDENTICAL pan/zoom transform (overscan 0), the source/target `d` coords lerp DIRECTLY (no affine):
    // X is frozen at equal count (srcX===tgtX) and travels ~0.8% on mismatch; Y is pure pixel space
    // (the pan only scales X) so it lerps exactly on both. `indPlan` = matched line paths (planLineX) +
    // histogram groups (buildHistColsX: matched columns + surplus EXIT/ENTER). Built once here.
    let indPlan = null;
    if (srcInd && tgtInd && (srcInd.lines.length || srcInd.rects.length)) {
      const lines = [];
      const tgtLineByCls = new Map();
      for (const l of tgtInd.lines) if (!tgtLineByCls.has(l.cls)) tgtLineByCls.set(l.cls, l);
      for (const sl of srcInd.lines) {                          // match by class; skip structure-mismatched lines (they fade)
        const node = sl.node, tl = tgtLineByCls.get(sl.cls);
        if (node && tl) {                                       // node guarded here ⇒ the pushed node is non-null
          const plan = planLineX(sl.subs, tl.subs);
          if (plan) lines.push({ node, pts: plan.pts, allX0: plan.allX0 });
        }
      }
      const groups = [], NS = 'http://www.w3.org/2000/svg', doc = svg.ownerDocument;
      const byGroup = (ind: IndReads): Map<string, { rects: HistRect[], paths: IndRectEntry[] }> => { const m = (new Map() as Map<string, { rects: HistRect[], paths: IndRectEntry[] }>); for (const r of ind.rects) { if (!m.has(r.group)) m.set(r.group, { rects: [], paths: [] }); const e = (m.get(r.group) as { rects: HistRect[], paths: IndRectEntry[] }); for (const rr of r.rects) e.rects.push(rr); e.paths.push(r); } return m; };
      const srcG = byGroup(srcInd), tgtG = byGroup(tgtInd);
      for (const [key, sg] of srcG) {
        const tg = tgtG.get(key); if (!tg) continue;             // a group on only one side → fades (no morph)
        const built = buildHistColsX(sg.rects, tg.rects);
        // FROZEN columns (l/w unchanged — equal count) pre-bake the constant string parts so writeFrame
        // only formats the lerped y/h; TRAVELLING columns (mismatch) keep {l0,dl,w0,dw} and format per frame.
        const cols = built.cols.map((c) => c.frozen
          ? { frozen: true, pre: `M${c.l0.toFixed(1)} `, mid: `h${c.w0.toFixed(1)}v`, suf: `h${(-c.w0).toFixed(1)}z`, y0: c.y0, dy: c.dy, h0: c.h0, dh: c.dh, srcCls: c.srcCls, tgtCls: c.tgtCls }
          : c);
        const nodes = new Map();
        for (const p of sg.paths) if (p.node) nodes.set(p.cls, p.node);
        const container = sg.paths[0] && sg.paths[0].node ? sg.paths[0].node.parentNode : null;
        const ensure = (cls: string) => { if (cls && !nodes.has(cls) && container) { const p = doc.createElementNS(NS, 'path'); p.setAttribute('class', cls); container.appendChild(p); nodes.set(cls, p); } };
        for (const c of cols) { ensure(c.srcCls); ensure(c.tgtCls); }   // a target-only colour class needs a node to draw into
        for (const e of built.exits) ensure(e.cls);
        for (const en of built.enters) ensure(en.cls);
        if (nodes.size && (cols.length || built.exits.length || built.enters.length)) groups.push({ cols, exits: built.exits, enters: built.enters, nodes });
      }
      if (lines.length || groups.length) {
        // UNMATCHED shape paths (clouds/bands/markers/structure-mismatched lines that didn't morph)
        // must still FADE — not freeze static at opacity 1 inside a held group. Collect every shape
        // path that isn't a morphed line/histogram node; writeFrame fades these on the chrome clock.
        const shapeGroups = svg.querySelectorAll('.chart-pan .reflow-ind');
        const matched = new Set();
        for (const ln of lines) matched.add(ln.node);
        for (const grp of groups) for (const node of grp.nodes.values()) matched.add(node);
        const fade = [];
        for (const g of shapeGroups) for (const p of g.querySelectorAll('path')) if (!matched.has(p)) fade.push(p);
        indPlan = { lines, groups, fade, shapeGroups: new Set(shapeGroups) };
      }
    }

    // CROSSFADE pairs (old fades OUT while the target clone fades IN, simultaneously): ONLY the axis
    // labels (Y prices + X dates — unmorphable values, 90,000 → 1.08). Indicators are NOT here — they
    // GLIDE (indPlan). The clone is inserted next to its source (same z); both wiped at settle.
    const xfades = ([] as any[]);
    /** @param srcEl  the source chrome element @param clone  its cloned counterpart (style-bearing DOM glue) */
    const addXf = (srcEl: any, clone: any) => { if (!srcEl || !clone) return; clone.style.opacity = '0'; srcEl.parentNode.insertBefore(clone, srcEl); xfades.push({ src: srcEl, tgt: clone }); };
    addXf(svg.querySelector('.grid'), xfClones.grid);
    addXf(svg.querySelector('.time-axis'), xfClones.axis);
    const xfNodes = new Set();   // BOTH sides — so the indGroups fade-loop below never clobbers a crossfading clone
    for (const x of xfades) { xfNodes.add(x.src); xfNodes.add(x.tgt); }

    // Pre-cache the chrome groups the morph fades. The indicator SHAPE groups GLIDE (indPlan set whenever
    // there's indicator geometry) so they're held at opacity 1; their LABEL group (outside .chart-pan)
    // fades with the chrome; grid + time-axis are CROSSFADED above (skipped here).
    const indGroups = (svg.querySelectorAll('.reflow-ind') as any);
    const indShape = indPlan ? indPlan.shapeGroups : null;
    const livePrice = svg.querySelector('.live-price');

    return new Promise((resolve) => {
      core.installResolver(resolve);
      let finished = false;            // settle exactly once (the tick OR the watchdog, never both)
      const t0 = now();
      /** Per rAF frame: the GPU owns the CANDLE glide (onFrame → mode3d.renderMorph, driven by the deck
       *  preset via morphProgress3D). The controller only advances the SVG chrome — the indicator paths
       *  GLIDE and the axis grid/time-axis CROSSFADE — which the b8 demolition hasn't reached yet.
       *  @param gt  the global morph clock 0→1 */
      const writeFrame = (gt: number) => {
        // ── indicators GLIDE (BOTH paths): rewrite each line/histogram `d` from the lerped source→target
        // geometry on a uniform global ease (the whole indicator set moves coherently while the candles
        // ripple). Equal count = frozen-x fast loop (byte-identical to before); mismatch = format the
        // travelling x/w too, and grow/collapse a surplus oldest column on the candle ENTER/EXIT clocks.
        const ip = easeFn(gt);   // uniform global ease — drives the indicator glide AND the chrome crossfade
        if (indPlan) {
          for (const ln of indPlan.lines) {
            let d = '';
            if (ln.allX0) {
              for (const pt of ln.pts) d += pt.pre + (pt.y0 + pt.dy * ip).toFixed(1);   // pre = "M120.0 "/"L121.0 "; frozen x, lerped y
            } else {
              for (const pt of ln.pts) {
                if (pt.pre !== undefined) d += pt.pre + (pt.y0 + pt.dy * ip).toFixed(1);                      // a frozen point inside a mixed plan
                else d += pt.cmd + ((pt as TravellingLinePt).x0 + (pt as TravellingLinePt).dx * ip).toFixed(1) + ' ' + (pt.y0 + pt.dy * ip).toFixed(1);   // travelling x AND y (else ⇒ pre===undefined ⇒ travelling variant)
              }
            }
            ln.node.setAttribute('d', d);
          }
          const epExit = exitClock(easeFn, gt);                 // shared surplus EXIT clock (surplus oldest source col — same clock the GPU candle morph uses)
          const epEnter = enterClock(easeFn, gt);               // shared surplus ENTER clock (surplus oldest target col)
          for (const grp of indPlan.groups) {
            const dByCls = new Map();
            for (const col of (grp.cols as any[])) {
              const h = col.h0 + col.dh * ip;
              if (h <= 0) continue;
              const cls = ip < 0.5 ? col.srcCls : col.tgtCls;       // colour snaps at the midpoint (merged paths can't blend)
              let frag;
              if (col.frozen) frag = col.pre + (col.y0 + col.dy * ip).toFixed(1) + col.mid + h.toFixed(1) + col.suf;   // baked l/w
              else { const l = col.l0 + col.dl * ip, w = col.w0 + col.dw * ip;
                frag = `M${l.toFixed(1)} ${(col.y0 + col.dy * ip).toFixed(1)}h${w.toFixed(1)}v${h.toFixed(1)}h${(-w).toFixed(1)}z`; }
              dByCls.set(cls, (dByCls.get(cls) || '') + frag);
            }
            if (grp.exits) for (const e of grp.exits) { const h = e.h * (1 - epExit); if (h <= 0) continue;   // collapse height to 0, in place
              dByCls.set(e.cls, (dByCls.get(e.cls) || '') + `M${e.l.toFixed(1)} ${e.y.toFixed(1)}h${e.w.toFixed(1)}v${h.toFixed(1)}h${(-e.w).toFixed(1)}z`); }
            if (grp.enters) for (const en of grp.enters) { const h = en.hT * epEnter; if (h <= 0) continue;  // grow height 0→hT at the target X
              dByCls.set(en.cls, (dByCls.get(en.cls) || '') + `M${en.l.toFixed(1)} ${en.y.toFixed(1)}h${en.w.toFixed(1)}v${h.toFixed(1)}h${(-en.w).toFixed(1)}z`); }
            for (const [cls, node] of grp.nodes) node.setAttribute('d', dByCls.get(cls) || '');
          }
        }
        // Chrome. CROSSFADE the axis labels (Y prices, X dates) old→new SIMULTANEOUSLY. Everything else
        // (live-price, the indicator LABELS group + unmatched shape paths) rides the chrome clock; the
        // indicator SHAPE groups are held at opacity 1 (they GLIDE — §1 "a faint lift").
        const chromeOp = (1 - clamp01(gt / CHROME_FADE_FRACTION)).toFixed(3);
        const xo = (1 - ip).toFixed(3), xi = ip.toFixed(3);
        for (let x = 0; x < xfades.length; x++) { xfades[x].src.style.opacity = xo; xfades[x].tgt.style.opacity = xi; }
        for (let g = 0; g < indGroups.length; g++) { if (xfNodes.has(indGroups[g])) continue; indGroups[g].style.opacity = (indShape && indShape.has(indGroups[g])) ? '1' : chromeOp; }
        if (indPlan) for (let f = 0; f < indPlan.fade.length; f++) indPlan.fade[f].style.opacity = chromeOp;
        if (livePrice) ((livePrice as any)).style.opacity = chromeOp;
        if (cfg.onFrame) cfg.onFrame(gt);   // per-frame hook — the 3D mode reflows its candles in lockstep (T1)
      };

      const finish = () => { if (finished) return; finished = true; core.clearResolver(); resolve(settleNow()); };
      const tick = () => {
        if (!core.isCurrent(myGen)) { resolve(false); return; }   // superseded (already resolved via the core resolver)
        const gt = clamp01((now() - t0) / dur);
        writeFrame(gt);
        if (gt < 1) { core.schedule(tick); return; }
        core.rafDone();
        finish();
      };
      // Watchdog: if rAF ever stalls (tab blur, etc.) force the final frame + settle so the gate
      // can never strand the surface (design §7.6). The `finished` guard keeps settle single even
      // if a slow commit lets the watchdog fire after the tick already finished.
      core.armWatchdog(() => {
        if (!core.isCurrent(myGen)) return;
        core.stopTimers();
        writeFrame(1);
        finish();
      }, dur + 600);
      core.schedule(tick);
    });
  }

  return { run, runDeferred, abort: core.abort, isActive: core.isActive };
}
