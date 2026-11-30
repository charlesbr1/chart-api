// src/chart/indicators-mtf.ts — the per-instance MULTI-TIMEFRAME indicator lock compute (docs/DESIGN-mtf-indicator-lock.md).
//
// An instance whose cfg carries `lockTf` (a TF token ≠ the chart's displayed TF) is computed on the LOCKED timeframe:
//  • HIGHER lock (lockTf > displayTf): HELD (stepped) across the displayed bars of each locked bucket, jumping at
//    each locked CLOSE — a displayed bar shows the last locked bucket that has fully CLOSED as of its OPEN time.
//  • LOWER lock (lockTf < displayTf, #1): a finer indicator SAMPLED at each displayed bar's CLOSE.
// NON-REPAINT ONLY (honesty = law): a CLOSED displayed bar's value never changes; the forming locked bucket is never
// revealed (higher), and a lower sample never reads a lower bar that closes after the displayed bar.
//
// Two pure pieces + a tiny stateful host:
//  • effectiveLockTf(cfg, def, displayTf, stepSec) — the SINGLE lock predicate (host split AND legend badge read it,
//    no drift): a mtfLockable indicator with a lockTf ≠ the displayed TF (higher held / lower sampled); else null (Auto).
//  • remapLockedColumn(lockedArr, displayedSeries, lockedSeries, winA, winB) — the non-repaint remap, an INCREMENTAL
//    MONOTONIC POINTER over the LOCKED series' own timeAt grid (O(window)). DELIBERATELY NOT idxAt(): every idxAt in
//    the repo is round-to-NEAREST, so idxAt(t)-1 would land on the forming bucket mid-bucket = look-ahead/repaint
//    (the Phase-0 review blocker). The pointer finds the locked bucket CONTAINING t (floor) and reads bucket-1.
//  • createMtfHost() — fillColumns() resolves each locked instance's locked Series (AssetSeries.resolve, sync; else
//    ensure()+reRender), computes the FULL locked indicator array ONCE via the EXISTING compute path (byte-identical
//    to the engine's batch fallback) and CACHES it, then remaps onto the displayed window and merges into the host's
//    ECOLS under instSeriesKey — so the entire render loop reads a locked instance exactly like an Auto one.

import { getAssetSeries } from '../chart-ui/data-layer-registry.ts';   // the tier-safe data-layer seam (was window.AssetSeries)
import { INDICATOR_REGISTRY } from '../indicators/registry.ts';
import { instSeriesKey } from '../indicators/instances.ts';
import { buildCols } from '../indicators/precompute.ts';
import { clampCfg } from '../indicators/param-bounds.ts';

/**
 * The lock predicate — returns the EFFECTIVE locked TF token, or null when the instance is Auto. A lock is active
 * for a `mtfLockable` indicator whose `lockTf` is a DIFFERENT TF from the displayed one (higher OR lower):
 *  • HIGHER (lockTf > displayTf): the indicator is computed on the locked TF and HELD across the displayed bars,
 *    stepping at each locked close (remapLockedColumn).
 *  • LOWER (lockTf < displayTf): a finer indicator SAMPLED onto the chart — each displayed bar shows the lower-TF
 *    value at its CLOSE (sampleLowerColumn). Non-repaint (a closed displayed bar's sample is fixed).
 *  • EQUAL → Auto (a same-TF lock would be a no-op / spurious lag).
 * `stepSec` is injected (from the AssetSeries seam) so this stays pure + jsdom-testable.
 */
export function effectiveLockTf(cfg: any, def: any, displayTf: string, stepSec: (tf: string) => number): string | null {
  const lockTf = cfg && cfg.lockTf;
  if (!lockTf || !def || def.mtfLockable === false || typeof stepSec !== 'function') return null;
  const ls = stepSec(lockTf), ds = stepSec(displayTf);
  return (ls > 0 && ds > 0 && ls !== ds) ? lockTf : null;   // higher OR lower (≠ display); equal = Auto
}

/**
 * HIGHER-TF locked→displayed remap. For each displayed bar i in [winA, winB] at time t = displayedSeries.timeAt(i)
 * (its OPEN), two shapes by `mode`:
 *  • 'line' (DEFAULT, continuous indicators e.g. EMA/MACD-line/Bollinger): an INTERPOLATED line that follows the
 *    locked indicator's real shape. Each CLOSED locked value E_j is a polyline point at its CLOSE time — (lt(j+1),E_j),
 *    the ONLY non-look-ahead x-position (E_j is first knowable when bucket j closes at lt(j+1)). A displayed bar in a
 *    CLOSED bucket k (one that has a successor bucket k+1) gets the linear value along E_{k-1}→E_k; the FORMING last
 *    bucket (no successor) holds FLAT at the last closed value E_{k-1}. So history is a clean line and the ONLY motion
 *    is the just-closed bucket's slope FILLING IN at its close (closed buckets are then frozen) — the user-chosen
 *    "live edge fills in, history frozen" behaviour, NOT a staircase.
 *  • 'step' (histograms e.g. MACD hist / awesome): HOLD the last closed bucket flat across the bar (a staircase) —
 *    strict non-repaint, the correct shape for a DISCRETE histogram (a ramped histogram bar would be meaningless).
 * NaN before the first closed locked bucket. O(window): a single monotonic pointer over the locked timeAt grid
 * (containing-bucket index non-decreasing in i), seeded near winA then advanced. Reads the LOCKED series' real bucket
 * starts → uniform / gapped / Monday-weekly / non-divisor all handled; never a reconstructed epoch grid.
 *  lockedArr — the FULL locked indicator series (index = locked bucket; length === lockedSeries.length)
 *  winA / winB — inclusive displayed-bar window (origin winA in the output); mode — 'line' = interpolated
 *  (default), 'step' = held/staircase (histograms). Returns a Float32Array of length winB−winA+1.
 */
export function remapLockedColumn(
  lockedArr: ArrayLike<number>,
  displayedSeries: { timeAt: (i: number) => number },
  lockedSeries: { length: number, timeAt: (i: number) => number, idxAt: (s: number) => number },
  winA: number,
  winB: number,
  mode?: 'line' | 'step',
): Float32Array {
  const n = (winB - winA + 1) | 0;
  const out = new Float32Array(n > 0 ? n : 0);
  const llen = lockedSeries ? (lockedSeries.length | 0) : 0;
  if (n <= 0) return out;
  if (llen <= 0 || !lockedArr) { out.fill(NaN); return out; }
  const step = mode === 'step';
  const lt = lockedSeries.timeAt, dt = displayedSeries.timeAt;
  const t0lock = lt(0);
  // seed the containing-bucket pointer near the first displayed bar (idxAt is a NEAREST guess; converge down to the
  // bucket whose start ≤ t — the forward advance in the loop converges up if the seed undershoots).
  let k = lockedSeries.idxAt(dt(winA));
  if (!Number.isFinite(k)) k = 0; else { k = k | 0; if (k < 0) k = 0; else if (k >= llen) k = llen - 1; }
  const t0 = dt(winA);
  while (k > 0 && lt(k) > t0) k--;                  // converge a seed overshoot down to the containing bucket
  for (let j = 0; j < n; j++) {
    const t = dt(winA + j);
    while (k + 1 < llen && lt(k + 1) <= t) k++;      // k = locked bucket CONTAINING t (T_k ≤ t < T_{k+1}); monotonic in j
    if (k < 1 || t < t0lock) { out[j] = NaN; continue; }   // before the first CLOSED bucket → NaN
    const eLeft = lockedArr[k - 1];                 // E_{k-1} = the value at the polyline point (lt(k), E_{k-1})
    // 'line' + bucket k CLOSED (has a successor k+1, so E_k is known at lt(k+1)) → interpolate the closed slope E_{k-1}→E_k.
    if (!step && k + 1 <= llen - 1) {
      const eRight = lockedArr[k], xa = lt(k), xb = lt(k + 1);
      out[j] = (eLeft === eLeft && eRight === eRight && xb > xa)   // both finite (NaN≠NaN) + a positive time span
        ? eLeft + (eRight - eLeft) * ((t - xa) / (xb - xa))
        : eLeft;                                    // a NaN endpoint / degenerate span → hold the left value
    } else {
      out[j] = eLeft;                               // 'step' (histogram) OR the forming last bucket (no successor) → flat at E_{k-1}
    }
  }
  return out;
}

/**
 * NON-REPAINT lower→displayed SAMPLE (#1, lock to a TF BELOW the chart). The lower series is FINER than the display,
 * so each displayed bar is shown the lower-TF indicator value at its CLOSE — the LAST lower bar whose CLOSE
 * (`lt(k) + lowerStep`, lowerStep = lowerSeries.st) is ≤ the displayed bar's close `dt(i)+dispStep`. Gating on the
 * lower bar's CLOSE (not its START) is load-bearing for NON-DIVISOR pairs (e.g. 45m/30m, 1h/45m, 1w/3d): a finer bar
 * whose START precedes the displayed close can still CLOSE after it (straddle the boundary) — sampling it would bake a
 * look-ahead into a CLOSED displayed bar. With the close-gate, the sampled bar is fully closed by the displayed close
 * → no look-ahead in ANY pair; for a CLOSED displayed bar the sample is fixed (non-repaint). NaN at the head (no finer
 * bar has closed yet). O(window + lower-bars-in-window): a single monotonic pointer over the lower series' timeAt grid.
 *  lowerArr — the FULL lower indicator series (index = lower bar; length === lowerSeries.length).
 */
export function sampleLowerColumn(
  lowerArr: ArrayLike<number>,
  displayedSeries: { timeAt: (i: number) => number, st: number },
  lowerSeries: { length: number, timeAt: (i: number) => number, idxAt: (s: number) => number, st: number },
  winA: number,
  winB: number,
): Float32Array {
  const n = (winB - winA + 1) | 0;
  const out = new Float32Array(n > 0 ? n : 0);
  const llen = lowerSeries ? (lowerSeries.length | 0) : 0;
  if (n <= 0) return out;
  if (llen <= 0 || !lowerArr) { out.fill(NaN); return out; }
  const lt = lowerSeries.timeAt, dt = displayedSeries.timeAt, dispStep = displayedSeries.st, lowerStep = lowerSeries.st;
  let k = lowerSeries.idxAt(dt(winA));
  if (!Number.isFinite(k)) k = 0; else { k = k | 0; if (k < 0) k = 0; else if (k >= llen) k = llen - 1; }
  const firstClose = dt(winA) + dispStep;
  while (k > 0 && lt(k) + lowerStep > firstClose) k--;          // converge a seed overshoot down to a bar CLOSED by the first close
  for (let j = 0; j < n; j++) {
    const close = dt(winA + j) + dispStep;                      // the displayed bar's CLOSE time
    while (k + 1 < llen && lt(k + 1) + lowerStep <= close) k++;  // advance to the LAST lower bar whose CLOSE ≤ the displayed close
    out[j] = (lt(k) + lowerStep <= close) ? lowerArr[k] : NaN;   // no lower bar CLOSED by this bar's close (head / non-divisor straddle) → NaN
  }
  return out;
}

/**
 * #14b-lock (user GO) — the COLOR-channel index map. A locked instance's per-bar colour is computed on the
 * LOCKED TF (the same data as its geometry) then REMAPPED displayed-bar → source index; colours cannot
 * interpolate, so both directions map to the source whose colour the bar may honestly wear (non-repaint law):
 *  • HIGHER lock: the LAST CLOSED locked bucket as of the bar's OPEN — the remapLockedColumn 'step' SOURCE
 *    (k−1 of the containing bucket k). For 'line'-remapped values this lags the ramp target by ≤1 bucket — the
 *    named v1 choice: never colour from a bucket that had not closed at the bar's open.
 *  • LOWER lock: the LAST finer bar CLOSED by the displayed bar's CLOSE — sampleLowerColumn's exact gate
 *    (close-gated, non-divisor-safe).
 * −1 where no source has closed yet (consumers emit transparent → the base class colour). O(window), the two
 * pointer walks mirror the value remaps verbatim. PURE, node-tested.
 */
export function lockedColorIndexMap(
  displayedSeries: { timeAt: (i: number) => number, st: number },
  lockedSeries: { length: number, timeAt: (i: number) => number, idxAt: (s: number) => number, st: number },
  winA: number, winB: number, lower: boolean,
): Int32Array {
  const n = (winB - winA + 1) | 0;
  const out = new Int32Array(n > 0 ? n : 0);
  const llen = lockedSeries ? (lockedSeries.length | 0) : 0;
  if (n <= 0) return out;
  if (llen <= 0) { out.fill(-1); return out; }
  const lt = lockedSeries.timeAt, dt = displayedSeries.timeAt;
  let k = lockedSeries.idxAt(dt(winA));
  if (!Number.isFinite(k)) k = 0; else { k = k | 0; if (k < 0) k = 0; else if (k >= llen) k = llen - 1; }
  if (lower) {
    const dispStep = displayedSeries.st, lowerStep = lockedSeries.st;
    const firstClose = dt(winA) + dispStep;
    while (k > 0 && lt(k) + lowerStep > firstClose) k--;          // sampleLowerColumn's seed convergence
    for (let j = 0; j < n; j++) {
      const close = dt(winA + j) + dispStep;
      while (k + 1 < llen && lt(k + 1) + lowerStep <= close) k++;
      out[j] = (lt(k) + lowerStep <= close) ? k : -1;             // no finer bar closed by this close → transparent
    }
    return out;
  }
  const t0 = dt(winA);
  while (k > 0 && lt(k) > t0) k--;                                // remapLockedColumn's seed convergence
  for (let j = 0; j < n; j++) {
    const t = dt(winA + j);
    while (k + 1 < llen && lt(k + 1) <= t) k++;                    // k = containing bucket
    out[j] = k - 1;                                               // the last CLOSED bucket at the bar's open; −1 before the first close
  }
  return out;
}

/**
 * LIVE-EDGE gate (P3). When the chart is LIVE (the displayed series is live-extended — liveLayer stamped a committed
 * frontier strictly inside it) AND the display TF NESTS into the lock TF (lockStep % dispStep === 0, so aggregating
 * displayed→lock is EXACT — associativity), the locked series can be derived by aggregating the (live-extended)
 * displayed series up to lockTf, so the live CLOSED locked buckets appear and the locked line steps at each locked
 * close. Returns the forming locked-bucket start (a cheap O(1) cache tag that changes ONLY when the live edge crosses
 * a locked boundary), or null → the caller uses the FROZEN derive (stale-but-honest live edge; never look-ahead).
 * Non-repaint is preserved by remapLockedColumn (it never shows the forming last bucket). Pure (DI `AS`).
 */
export function liveLockedEdge(
  displayedSeries: { tf: string, length: number, bars: any, timeAt: (i: number) => number },
  lockTf: string,
  AS: { stepSec: (tf: string) => number, bucketStartSec: (sec: number, step: number) => number },
): number | null {
  const bars = displayedSeries && displayedSeries.bars;
  const n = displayedSeries ? (displayedSeries.length | 0) : 0;
  if (!AS || !bars || bars.__committedN == null || !(bars.__committedN < n) || n <= 0) return null;
  const lockStep = AS.stepSec(lockTf), dispStep = AS.stepSec(displayedSeries.tf);
  if (!(lockStep > 0) || !(dispStep > 0) || lockStep % dispStep !== 0) return null;   // non-nesting → liveExtended5m path
  return AS.bucketStartSec(displayedSeries.timeAt(n - 1), lockStep);
}

/**
 * #2 — a live-extended 5m series = the stored 5m base + the live 5m FEED tail appended (the feed bars strictly after
 * the base's last time). 5m is the finest stored base, so it NESTS into every lock TF — aggregating this to any lockTf
 * yields the correct live-extended locked series even for NON-nesting display/lock pairs (e.g. 45m / 2h), and (because
 * the stored 1h/1d are themselves 5m-aggregated at ingest — update-core.mjs) the history stays byte-identical to the
 * frozen derive. Pure (no window): `base5m` = AssetSeries.resolve(asset,'5m'); `tail` = the raw feed bars [{t,o,h,l,c}].
 */
export function liveExtended5m(
  base5m: { asset?: string, length: number, bars: any, timeAt: (i: number) => number, idxAt: (s: number) => number, st: number, sc?: number, t0?: number, priceDecimals?: number } | null,
  tail: Array<{ t: number, o: number, h: number, l: number, c: number }> | null,
): any | null {
  if (!base5m || !base5m.length) return null;
  if (!tail || !tail.length) return base5m;
  const baseN = base5m.length | 0, baseLastT = base5m.timeAt(baseN - 1);
  // collect the VALID new feed bars: strictly after the base, positive OHLC, time-monotonic — the SAME validation
  // live.js's snapshot path applies (a malformed incremental bar must not land in even a forming locked bucket).
  const ext = [];
  let prevT = baseLastT;
  for (let i = 0; i < tail.length; i++) { const bar = tail[i]; if (bar && bar.t > prevT && bar.o > 0 && bar.h > 0 && bar.l > 0 && bar.c > 0) { ext.push(bar); prevT = bar.t; } }
  const add = ext.length;
  if (add <= 0) return base5m;                       // no valid new bar past the base → the base is current
  const b = base5m.bars, want = baseN + add;
  const o = new Float64Array(want), h = new Float64Array(want), l = new Float64Array(want), c = new Float64Array(want);
  o.set(b.o); h.set(b.h); l.set(b.l); c.set(b.c);
  let vol = null; if (b.vol) { vol = new Float64Array(want); vol.set(b.vol); }   // live buckets carry no volume (≡ live.js)
  const extT = new Float64Array(add);
  for (let i = 0; i < add; i++) { const bar = ext[i], k = baseN + i; o[k] = bar.o; h[k] = bar.h; l[k] = bar.l; c[k] = bar.c; extT[i] = bar.t; }
  const bars = { o, h, l, c, vol, length: want, __barStore: true };
  return {
    asset: base5m.asset, tf: '5m', sc: base5m.sc, t0: base5m.t0, st: base5m.st, length: want, bars, vol,
    timeAt: (i: number) => (i < baseN ? base5m.timeAt(i) : extT[i - baseN]),
    idxAt: (sec: number) => { if (sec <= baseLastT) return base5m.idxAt(sec); let k = baseN; while (k < want && extT[k - baseN] < sec) k++; return k >= want ? want - 1 : k; },
    priceDecimals: base5m.priceDecimals,
  };
}

/**
 * The MTF compute host: per-lockTf locked-series resolution + a compute-once cache of the FULL locked indicator
 * arrays, and fillColumns() that remaps them onto the displayed window and merges into ECOLS.
 * `getLiveTail` (optional) returns the live 5m FEED tail [{t,o,h,l,c}] — used to live-extend a NON-nesting higher
 * lock (#2); absent / non-live → those fall back to the frozen derive.
 */
export function createMtfHost(opts: { reRender?: () => void, getLiveTail?: () => (Array<{ t: number, o: number, h: number, l: number, c: number }> | null) } = {}) {
  const reRender = opts.reRender;
  const getLiveTail = opts.getLiveTail;
  // cache: 'asset|lockTf|type|cfgKey[|tag]' -> { [seriesName]: Float32Array(lockedN) }. For a FROZEN (historical)
  // locked series the value is reproducible from (asset, lockTf, type, cfg) — the key omits the series identity (a
  // FIFO re-derive yields byte-identical data; keying on identity would strand the entry → leak). For a LIVE-extended
  // locked series the key carries a `tag` = the forming locked-bucket start (P3), so it recomputes on each locked
  // CLOSE and reuses between closes. FIFO-bounded so it can't outgrow the AssetSeries derived cache.
  const cache = new Map<string, Record<string, Float32Array>>();
  const fifo: string[] = [];
  const CACHE_CAP = 32;
  const pendingEnsure = new Set();   // 'asset:lockTf' ensures in flight (dedupe the async derive kick)
  // P3 live cache: 'asset|lockTf|edge' -> the live-extended locked Series (re-aggregated only when `edge` changes,
  // i.e. once per locked CLOSE; reused per-frame between closes so the pan/live path stays O(window) not O(displayN)).
  const liveCache = new Map<string, any>();
  const liveFifo: string[] = [];

  // the FULL locked indicator arrays for one instance over its locked series (cached). cfg is clamped EXACTLY as the
  // engine/precompute does, and buildCols extracts the f32 close the engine uses → byte-identical to the engine's
  // batch fallback (and to an Auto instance on a same-TF chart, modulo the remap). `tag` = '' for a frozen series, or
  // the live-edge bucket for a live-extended one (so the key recomputes on a locked close). Returns null on a throw.
  // inst — the locked instance (reads .type/.cfg; .key used by the caller); lockedSeries — the resolved locked
  // Series; tag — '' for a frozen series, else the live-edge bucket (recompute key segment).
  function lockedArraysFor(
    asset: string,
    lockTf: string,
    inst: { key: string, type: string, cfg: any },
    lockedSeries: { length: number, bars: any, timeAt: (i: number) => number },
    tag: string,
  ): Record<string, Float32Array> | null {
    const def = INDICATOR_REGISTRY[inst.type];
    if (!def) return null;
    const cfg = clampCfg(def, inst.cfg);
    // a LOCKED instance's cfg carries a DEFINED lockTf, so cfgKey serializes it — harmless (compute ignores the
    // unknown key, and the |lockTf| segment below already disambiguates). The COMPUTE byte-identity is unaffected
    // (def.compute reads only declared params). clampCfg returns the original cfg when nothing clamps (cheap).
    const cfgKey = inst.type + ':' + JSON.stringify(cfg);
    // include the locked series LENGTH (#3): if the series is ever re-derived LONGER mid-session (a stored base
    // re-fetched with more history), the old (shorter) cached array would be remapped past its end (NaN tail, never
    // look-ahead — but stale); a length component recomputes instead. `tag` carries the live edge (frozen → '').
    const key = asset + '|' + lockTf + '|' + inst.type + '|' + cfgKey + '|' + lockedSeries.length + (tag ? '|' + tag : '');
    const cached = cache.get(key);
    if (cached) return cached;
    // separate the (nullable) cache lookup from the fresh compute result, which precompute's def.compute always
    // returns as a populated { [seriesName]: Float32Array } object (never undefined) — narrowed, not asserted.
    let entry: Record<string, Float32Array>;
    try {
      const cols = buildCols(lockedSeries.bars, lockedSeries.timeAt);
      entry = def.compute(cols, cfg);                       // { [seriesName]: Float32Array(lockedN) } = precompute's compute
    } catch (_e) { return null; }
    cache.set(key, entry); fifo.push(key);
    while (fifo.length > CACHE_CAP) { const old = fifo.shift(); if (old && old !== key) cache.delete(old); }
    return entry;
  }

  // resolve the locked Series for `lockTf` at the CURRENT live state, else the FROZEN historical derive. The live
  // SOURCE the lock series is built from :
  //  • HIGHER + NESTING (display divides lock) → the live-extended DISPLAYED series (cheap, reuses live.js's combine);
  //  • HIGHER non-nesting (#2) OR LOWER (the finer lock, deferral fix) → a live-extended 5m series (the 5m feed nests
  //    into ANY lock TF) aggregated up to lockTf.
  // The `edge` (the forming locked/finer bucket start) is computed CHEAPLY (no series build) so the EXPENSIVE source
  // build + aggregate runs ONLY on a cache MISS — i.e. once per locked/finer CLOSE, not per frame. `srcTf` keys the
  // cache (review nit #8). Returns { series, tag } where tag feeds lockedArraysFor's recompute key.
  function lockedSeriesFor(
    asset: string,
    lockTf: string,
    displayedSeries: { tf: string, length: number, bars: any, st: number, timeAt: (i: number) => number },
  ): { series: any, tag: string } {
    const AS = getAssetSeries();
    let srcKind = null, srcTf = '', edge = null;     // srcKind: 'disp' (nesting) | '5m' (non-nesting / lower) | null (frozen)
    const nestEdge = liveLockedEdge(displayedSeries, lockTf, AS);
    if (nestEdge != null) { srcKind = 'disp'; srcTf = displayedSeries.tf; edge = nestEdge; }
    else if (getLiveTail && AS) {
      const bars = displayedSeries.bars, n = displayedSeries.length | 0;
      const live = bars && bars.__committedN != null && bars.__committedN < n;
      const lockStep = AS.stepSec(lockTf), dispStep = AS.stepSec(displayedSeries.tf);
      if (live && lockStep > 0 && dispStep > 0 && lockStep !== dispStep) {   // non-nesting HIGHER (#2) OR a LOWER lock (deferral)
        const base5m = AS.resolve(asset, '5m'), tail = getLiveTail();
        if (base5m && base5m.length) {               // forming-bucket edge — NO series build (per-frame O(tail≪5mN)).
          // mirror liveExtended5m's per-bar OHLC+monotonic filter EXACTLY so the edge == the last time of the series
          // it WILL build on a miss (else a malformed trailing tail bar would key a stale entry — review #5 LOW).
          let lastT = base5m.timeAt(base5m.length - 1);
          if (tail) for (let i = 0; i < tail.length; i++) { const bar = tail[i]; if (bar && bar.t > lastT && bar.o > 0 && bar.h > 0 && bar.l > 0 && bar.c > 0) lastT = bar.t; }
          srcKind = '5m'; srcTf = '5m'; edge = AS.bucketStartSec(lastT, lockStep);
        }
      }
    }
    if (srcKind && edge != null) {
      const k = asset + '|' + lockTf + '|' + srcTf + '|' + edge;
      let ser = liveCache.get(k);
      if (!ser) {                                    // MISS (a locked/finer CLOSE) → build the live source NOW + aggregate
        const source = srcKind === 'disp' ? displayedSeries : liveExtended5m(AS.resolve(asset, '5m'), getLiveTail ? getLiveTail() : null);
        if (source && source.length) {
          ser = (AS.stepSec(lockTf) === source.st) ? source : AS.aggregateToSeries(source, lockTf);   // 5m lock → the 5m directly
          if (ser && ser.length) { liveCache.set(k, ser); liveFifo.push(k); while (liveFifo.length > CACHE_CAP) { const old = liveFifo.shift(); if (old && old !== k) liveCache.delete(old); } }
          else ser = null;
        }
      }
      if (ser && ser.length) return { series: ser, tag: 'L' + srcTf + ':' + edge };
    }
    return { series: AS.resolve(asset, lockTf), tag: '' };   // frozen: non-live, or no feed tail
  }

  return {
    /** Merge the remapped locked columns of `lockedInsts` into ECOLS (keyed by instSeriesKey, origin winA), over the
     *  SAME displayed window [winA, winB] the main engine used (winA = renderStart−1 in the host; fullSpan 0..n−1 at
     *  K>1). A locked instance whose locked Series is not yet cached renders nothing this frame and kicks an async
     *  ensure()+reRender (deduped). Returns { pending } (true iff any locked Series had to be fetched). */
    fillColumns(
      ECOLS: Record<string, Float32Array>,
      lockedInsts: Array<{ key: string, type: string, cfg: any }>,
      displayedSeries: { asset: string, length: number, bars: any, timeAt: (i: number) => number, tf: string, st: number },
      winA: number,
      winB: number,
    ) {
      const AS = getAssetSeries();
      if (!AS || !lockedInsts || !lockedInsts.length) return { pending: false };
      const asset = displayedSeries.asset;
      let pending = false;
      for (const inst of lockedInsts) {
        const lockTf = inst.cfg.lockTf;
        const { series: lockedSeries, tag } = lockedSeriesFor(asset, lockTf, displayedSeries);
        if (!lockedSeries || !lockedSeries.length) {
          pending = true;                                   // async-derive then re-render; this instance is blank for one frame
          // kick ensure() ONLY when the series is NULL (not derived yet). A non-null but EMPTY series is derived-but-no-
          // data → blank is terminal; re-ensuring every frame (the .then deletes the dedup key) would spin a reRender loop.
          const ek = asset + ':' + lockTf;
          if (!lockedSeries && !pendingEnsure.has(ek) && typeof AS.ensure === 'function') {
            pendingEnsure.add(ek);
            AS.ensure(asset, lockTf)
              .then(() => { pendingEnsure.delete(ek); if (reRender) reRender(); })
              .catch(() => { pendingEnsure.delete(ek); });
          }
          continue;
        }
        const arrays = lockedArraysFor(asset, lockTf, inst, lockedSeries, tag);
        if (!arrays) continue;
        // HIGHER lock → an interpolated LINE that follows the locked indicator's real shape (remapLockedColumn 'line'),
        // EXCEPT discrete histograms (MACD hist / awesome) which HOLD ('step'). LOWER lock (#1) → SAMPLE the finer
        // series at each displayed bar's close. All non-repaint (closed history frozen); render loop reads ECOLS the same.
        const def = INDICATOR_REGISTRY[inst.type];
        const histNames = (def && def.series) ? new Set(def.series.filter((s: { name: string, type: string }) => s.type === 'histogram').map((s: { name: string, type: string }) => s.name)) : null;
        const lower = AS.stepSec(lockTf) < AS.stepSec(displayedSeries.tf);
        for (const name in arrays) {
          ECOLS[instSeriesKey(inst.key, name)] = lower
            ? sampleLowerColumn(arrays[name], displayedSeries, lockedSeries, winA, winB)
            : remapLockedColumn(arrays[name], displayedSeries, lockedSeries, winA, winB, (histNames && histNames.has(name)) ? 'step' : 'line');
        }
      }
      return { pending };
    },

    /** #14b-lock (user GO) — resolve the LOCKED series + the displayed-bar→source colour index map for one
     *  locked instance (the host's perBarColor/barColors sites colour from the locked TF instead of falling
     *  back to the base class colour). Reuses lockedSeriesFor's caches; null when unresolved (async derive in
     *  flight / no data) → the caller keeps the historical base-colour fallback for that frame. */
    colorSeriesFor(
      inst: { key: string, type: string, cfg: any },
      displayedSeries: { asset: string, tf: string, length: number, bars: any, st: number, timeAt: (i: number) => number },
    ): { lockedSeries: any, idx: Int32Array } | null {
      const AS = getAssetSeries();
      const lockTf = inst && inst.cfg && inst.cfg.lockTf;
      if (!AS || !displayedSeries || !lockTf) return null;
      const { series: lockedSeries } = lockedSeriesFor(displayedSeries.asset, lockTf, displayedSeries);
      if (!lockedSeries || !(lockedSeries.length > 0) || !lockedSeries.bars) return null;
      const lower = AS.stepSec(lockTf) < AS.stepSec(displayedSeries.tf);
      const idx = lockedColorIndexMap(displayedSeries, lockedSeries, 0, (displayedSeries.length | 0) - 1, lower);
      return { lockedSeries, idx };
    },

    /** Drop the locked-array cache — called by the host on an ASSET switch (bounds cross-asset memory; the cache
     *  key embeds asset so this is a memory hygiene step, not a correctness one). Also the P3 live-invalidation hook. */
    clear() { cache.clear(); fifo.length = 0; liveCache.clear(); liveFifo.length = 0; pendingEnsure.clear(); },
    dispose() { cache.clear(); fifo.length = 0; liveCache.clear(); liveFifo.length = 0; pendingEnsure.clear(); },
    _cacheSize: () => cache.size,
  };
}
