// src/indicators/lib/live/steppers.ts — resumable indicator forms (Phase 5, Step A).
//
// The LIVE/resumable counterpart of the FROZEN batch lib (ma.ts / oscillators.ts / …).
// Each batch fn maps a whole input series → a whole output series in one pass; the live
// engine needs to (a) advance ONE bar at a time (tick), (b) SNAPSHOT recursive state at
// sparse checkpoints and RESTORE+replay a visible window. This module provides those forms
// WITHOUT touching the frozen lib — which stays the golden-pinned ORACLE the equivalence
// harness (stepper.test.mjs) diffs against (the window.ts precedent).
//
// ── Two shapes (see stepper.ts for the contract typedefs) ──
//   • Stepper  : RECURSIVE indicators (ema/smma/dema/macd/mcginley…). The carry IS the
//                checkpoint. `step(state, x)` mutates state IN PLACE, returns the bar's
//                output, ZERO allocation. `snapshot`/`restore` gather/scatter the carry to a
//                flat Float64Array lane (the checkpoint store, Step B).
//   • Windowed : WINDOW indicators (sma/cmf/vortex…). NO checkpoint, NO carry — re-seed a
//                bounded accumulator from resident OHLCV over [a,b], reproducing the batch
//                fn's INDEX ARITHMETIC verbatim (so no f64 addition is re-associated → it is
//                bit-identical, NOT merely tolerance-equal). The O(n) rolling-sum rewrite is a
//                SEPARATE, deferred, separately-gated batch perf opt the live path does NOT need.
//
// ── The two bit-identity hazards this module is built around ──
//   1. THE GAP OUTPUT. The batch recurrences `.fill(NaN)` then write only finite bars: at a
//      non-finite input the loop `continue`s, so out[i] STAYS NaN while the f64 carry is
//      UNCHANGED (ma.ts:67, :121, :194). So `step` returns NaN at a gap and leaves the carry
//      alone — it does NOT return the carry. (This corrects an easy-to-make error.)
//   2. THE f32 SEAM. The batch chains EMAs through Float32Array intermediates (dema reads the
//      f32 e1[i]; macd's signal = ema(f32 line)). A naive f64 intermediate would NOT round →
//      drift. Every composition `Math.fround`s the intermediate before the next stage, exactly
//      where the batch's Float32Array store rounds it. (See ma.ts:137-138,143; oscillators.ts:188-203.)
//
// CARRY DISCIPLINE is NOT uniform: ema/smma/dema/macd keep an f64 carry; mcginley re-reads its
// own f32 OUTPUT as the carry (ma.ts:286) → it stores the f32-rounded VALUE (never an index),
// so replay from any checkpoint is self-contained even across a NaN/≤0 gap longer than K.
//
// Step A scope = the algebra + the hazard-complete lead set (ema/smma recursive f64, dema
// chain-seam, macd multi-output multi-seam, mcginley f32-carry; sma/cmf clean windowed, vortex
// cross-bar windowed). Multi-INPUT recursives (atr = smma(TR), obv…), the cumulative class, and
// the ratio/guard composites (tsi…) land in Step B with the engine that owns resident OHLCV.

import { fmax } from '../util.ts';
import { detPow } from '../det-math.ts';
import type { Stepper, Windowed } from './stepper.ts';

// ─────────────────────────── EMA carry core (shared building block) ───────────────────────────
// One EMA sub-state. Reused by emaStepper, demaStepper, macdStepper. seed = SMA of the first
// `period` CONSECUTIVE finite inputs (a non-finite RESETS the run — ma.ts:53-59); carry f64,
// NEVER re-read from a stored f32 output (ma.ts:13). Bit-identical to ema(): the seed sums the
// same `period` values in the same arrival order; the recurrence is the same expression.
/** Shared carry-core shape behind emaStepper/smmaStepper/demaStepper/macdStepper (an EMA/SMMA sub-state machine). */
interface CarryCore {
  seed: () => any;
  step: (s: any, x: number) => number;
  warm: (s: any) => boolean;
  snap: (s: any, buf: Float64Array, off: number) => void;
  load: (buf: Float64Array, off: number) => any;
}

function emaCore(period: number): CarryCore {
  const k = 2 / (period + 1);
  return {
    seed() { return { prev: NaN, seeded: false, sum: 0, cnt: 0 }; },
    step(s, x) {
      if (s.seeded) {
        if (!Number.isFinite(x)) return NaN;                 // gap → OUTPUT NaN; carry s.prev untouched
        s.prev = x * k + s.prev * (1 - k);                   // ma.ts:68
        return s.prev;
      }
      if (Number.isFinite(x)) {
        s.sum += x;                                          // accumulate the consecutive finite run
        if (++s.cnt >= period) { s.prev = s.sum / period; s.seeded = true; return s.prev; } // seed = SMA (ma.ts:62-65)
        return NaN;                                          // warm-up
      }
      s.sum = 0; s.cnt = 0;                                  // non-finite resets the run (ma.ts:57 finiteCount = 0)
      return NaN;
    },
    warm(s) { return s.seeded; },                            // seeded ⇒ carry finite
    snap(s, buf, off) { buf[off] = s.prev; },                // the warm f64 carry
    load(buf, off) { return { prev: buf[off], seeded: true, sum: 0, cnt: 0 }; }, // resume seeded
  };
}

// ─────────────────────────── SMMA (Wilder) carry core ───────────────────────────
// Same seed scan as ema; recurrence prev = (prev·(period−1) + x) / period (ma.ts:122). f64 carry.
function smmaCore(period: number): CarryCore {
  return {
    seed() { return { prev: NaN, seeded: false, sum: 0, cnt: 0 }; },
    step(s, x) {
      if (s.seeded) {
        if (!Number.isFinite(x)) return NaN;                 // gap → OUTPUT NaN; carry preserved (ma.ts:121)
        s.prev = (s.prev * (period - 1) + x) / period;       // ma.ts:122
        return s.prev;
      }
      if (Number.isFinite(x)) {
        s.sum += x;
        if (++s.cnt >= period) { s.prev = s.sum / period; s.seeded = true; return s.prev; }
        return NaN;
      }
      s.sum = 0; s.cnt = 0;
      return NaN;
    },
    warm(s) { return s.seeded; },
    snap(s, buf, off) { buf[off] = s.prev; },
    load(buf, off) { return { prev: buf[off], seeded: true, sum: 0, cnt: 0 }; },
  };
}

// ─────────────────────────── public RECURSIVE steppers ───────────────────────────

/** EMA — exponential MA. Bit-identical to `ma.ts::ema`. stateWidth 1, f64 carry. */
export function emaStepper(period: number): Stepper {
  const core = emaCore(period);
  return {
    outputs: ['ema'], stateWidth: 1, carry: 'f64',
    seed0: core.seed, step: core.step, isWarm: core.warm, snapshot: core.snap, restore: core.load,
  };
}

/** SMMA — Wilder smoothed MA. Bit-identical to `ma.ts::smma`. stateWidth 1, f64 carry. */
export function smmaStepper(period: number): Stepper {
  const core = smmaCore(period);
  return {
    outputs: ['smma'], stateWidth: 1, carry: 'f64',
    seed0: core.seed, step: core.step, isWarm: core.warm, snapshot: core.snap, restore: core.load,
  };
}

/** DEMA — 2·EMA(p) − EMA(EMA(p)). Bit-identical to `ma.ts::dema`. The inner e2 = ema(e1) reads
 *  the f32 e1 stream (the f32 seam), and the output combines two f32 outputs. stateWidth 2, f64 carry. */
export function demaStepper(period: number): Stepper {
  const c1 = emaCore(period), c2 = emaCore(period);
  return {
    outputs: ['dema'], stateWidth: 2, carry: 'f64',
    seed0() { return { e1: c1.seed(), e2: c2.seed() }; },
    step(s, x) {
      const y1 = c1.step(s.e1, x);
      const e1f = Number.isFinite(y1) ? Math.fround(y1) : NaN;  // e1[i] is f32-stored (dema feeds the f32 array)
      const y2 = c2.step(s.e2, e1f);                            // e2 = ema(e1) over the f32 e1 stream
      const e2f = Number.isFinite(y2) ? Math.fround(y2) : NaN;
      if (Number.isNaN(e1f) || Number.isNaN(e2f)) return NaN;   // ma.ts:142
      return 2 * e1f - e2f;                                     // ma.ts:143 (f32 store at the out[] write)
    },
    isWarm(s) { return c1.warm(s.e1) && c2.warm(s.e2); },
    snapshot(s, buf, off) { c1.snap(s.e1, buf, off); c2.snap(s.e2, buf, off + 1); },
    restore(buf, off) { return { e1: c1.load(buf, off), e2: c2.load(buf, off + 1) }; },
  };
}

/** MACD — { macd line, signal, hist }. Bit-identical to `oscillators.ts::macd`. THREE EMAs:
 *  fast/slow on the input, signal on the f32 `line`. Multi-output: after step, the bar's three
 *  values are on the state (s.macd / s.signal / s.hist) — zero-alloc (the state is reused).
 *  The primary return is the macd line. stateWidth 3, f64 carry. */
export function macdStepper(fast: number, slow: number, signalPeriod: number): Stepper {
  const cf = emaCore(fast), cs = emaCore(slow), cg = emaCore(signalPeriod);
  return {
    outputs: ['macd', 'signal', 'hist'], stateWidth: 3, carry: 'f64',
    seed0() { return { ef: cf.seed(), es: cs.seed(), eg: cg.seed(), macd: NaN, signal: NaN, hist: NaN }; },
    step(s, x) {
      const yf = cf.step(s.ef, x); const yfF = Number.isFinite(yf) ? Math.fround(yf) : NaN; // emaFast[i] (f32)
      const ys = cs.step(s.es, x); const ysF = Number.isFinite(ys) ? Math.fround(ys) : NaN; // emaSlow[i] (f32)
      const line = (Number.isNaN(yfF) || Number.isNaN(ysF)) ? NaN : Math.fround(yfF - ysF); // line[i] (f32, oscillators.ts:195)
      const yg = cg.step(s.eg, line); const sigF = Number.isFinite(yg) ? Math.fround(yg) : NaN; // signal = ema(line) (f32, :197)
      const hist = (Number.isNaN(line) || Number.isNaN(sigF)) ? NaN : Math.fround(line - sigF); // hist[i] (f32, :201)
      s.macd = line; s.signal = sigF; s.hist = hist;
      return line;
    },
    isWarm(s) { return cf.warm(s.ef) && cs.warm(s.es) && cg.warm(s.eg); }, // signal warm-up gates validity
    snapshot(s, buf, off) { cf.snap(s.ef, buf, off); cs.snap(s.es, buf, off + 1); cg.snap(s.eg, buf, off + 2); },
    restore(buf, off) { return { ef: cf.load(buf, off), es: cs.load(buf, off + 1), eg: cg.load(buf, off + 2), macd: NaN, signal: NaN, hist: NaN }; },
  };
}

/** McGinley Dynamic. Bit-identical to `ma.ts::mcginleyDynamic`. The f32-CARRY exemplar: the
 *  carry IS the f32-stored last output (re-read as `out[lastIdx]`, ma.ts:286), so the snapshot
 *  stores the f32-rounded VALUE (never an index) and replay is self-contained across a NaN/≤0
 *  gap longer than K. Seed = SMA of the EXACT first `period` values (no finite-scan; an early NaN
 *  poisons the whole series — ma.ts:277-278). stateWidth 1, f32 carry. */
export function mcginleyStepper(period: number): Stepper {
  return {
    outputs: ['mcginley'], stateWidth: 1, carry: 'f32',
    seed0() { return { last: NaN, seeded: false, dead: false, sum: 0, cnt: 0 }; },
    step(s, price) {
      if (!s.seeded) {
        if (s.dead) return NaN;
        s.sum += price; s.cnt++;                              // SMA of the EXACT first `period` values
        if (s.cnt < period) return NaN;
        const seed = s.sum / period;
        if (!Number.isFinite(seed)) { s.dead = true; return NaN; } // NaN in the seed window → all-NaN (ma.ts:278)
        s.last = Math.fround(seed);                           // out[period-1] = sma[period-1] (f32)
        s.seeded = true;
        return s.last;
      }
      if (!(price > 0)) return NaN;                           // gap (non-finite OR ≤0) → carry preserved (ma.ts:285)
      const prev = s.last;                                    // carry = out[lastIdx], f32 (ma.ts:286)
      const ratio = price / prev;
      const denom = fmax(period * detPow(ratio, 4), 1e-15);   // ma.ts:288 — pow DÉTERMINISTE (WASM), parité batch

      const candidate = prev + (price - prev) / denom;        // ma.ts:289
      if (!Number.isFinite(candidate) || candidate <= 0) return NaN; // instability → NaN, carry preserved (ma.ts:294)
      s.last = Math.fround(candidate);                        // out[i] (f32) → next carry
      return s.last;
    },
    isWarm(s) { return s.seeded && !s.dead; },
    snapshot(s, buf, off) { buf[off] = s.last; },             // f32-exact carry in an f64 lane
    restore(buf, off) { return { last: buf[off], seeded: true, dead: false, sum: 0, cnt: 0 }; },
  };
}

// ─────────────────────────── public WINDOWED forms ───────────────────────────
// seedWindow(cols, a, b, cfg) → { [seriesName]: Float32Array(b−a+1) }, bit-identical to the batch
// series sliced [a..b]. Reads RESIDENT columns at ABSOLUTE indices; the caller (Step B engine)
// guarantees ≥ period (+1 for cross-bar) bars of left margin before `a`. Out[k] = batch[a+k].
// Step B adds a pooled out-param for zero-alloc reuse; Step A returns fresh (bounded) arrays.

/** SMA window. Bit-identical to `ma.ts::sma` over cols.close. */
export const smaWindowed: Windowed = {
  outputs: ['sma'],
  seedWindow(cols, a, b, cfg) {
    const input = cols.close, n = input.length, period = cfg.period;
    const out = new Float32Array(b - a + 1).fill(NaN);
    if (period <= 0 || period > n) return { sma: out };       // ma.ts:27
    for (let i = Math.max(a, period - 1); i <= b; i++) {
      const start = i + 1 - period; let sum = 0;              // f64, same operands/order as ma.ts:31-32
      for (let j = 0; j < period; j++) sum += input[start + j];
      out[i - a] = sum / period;                              // f32 store at the assignment
    }
    return { sma: out };
  },
};

/** CMF window — Chaikin Money Flow. Bit-identical to `volume.ts::cmf` (contiguous [start..i] sum). */
export const cmfWindowed: Windowed = {
  outputs: ['cmf'],
  seedWindow(cols, a, b, cfg) {
    const { high, low, close, volume } = cols;
    const n = Math.min(high.length, low.length, close.length, volume.length), period = cfg.period;
    const out = new Float32Array(b - a + 1).fill(NaN);
    if (period <= 0 || period > n) return { cmf: out };       // volume.ts:101
    for (let i = Math.max(a, period - 1); i <= b; i++) {
      const start = i + 1 - period; let mfvSum = 0, volSum = 0;
      for (let j = start; j <= i; j++) {                      // volume.ts:105-110
        const range = high[j] - low[j];
        const clv = range < 1e-9 ? 0 : ((close[j] - low[j]) - (high[j] - close[j])) / range;
        mfvSum += clv * volume[j]; volSum += volume[j];
      }
      out[i - a] = volSum < 1e-15 ? 0 : mfvSum / volSum;      // volume.ts:111
    }
    return { cmf: out };
  },
};

/** RSI — Wilder. Bit-identical to `oscillators.ts::rsi`. 2-LANE recursive carry {avgGain, avgLoss}; the
 *  step reads x AND xPrev (the delta needs the previous close), so xPrev is sourced from RESIDENT closeF32
 *  every step — the checkpoint stores ONLY the 2 carries (design's resident-prevInput insight). Seed = the
 *  mean gain/loss over the first period+1 CONSECUTIVE finite values (run > period). f64 carry, stateWidth 2. */
export function rsiStepper(period: number): Stepper {
  const rsiVal = (g: number, l: number) => (l < 1e-15 ? (g < 1e-15 ? 50 : 100) : 100 - 100 / (1 + g / l)); // oscillators.ts:80
  return {
    outputs: ['rsi'], stateWidth: 2, carry: 'f64',
    seed0() { return { avgGain: 0, avgLoss: 0, seeded: false, run: 0, gSum: 0, lSum: 0 }; },
    step(s, x, xPrev) {
      if (s.seeded) {
        if (!Number.isFinite(x) || !Number.isFinite(xPrev)) return NaN;   // gap → NaN, carry preserved (oscillators.ts:97)
        const change = x - xPrev;
        const gain = change > 0 ? change : 0, loss = change < 0 ? -change : 0;
        s.avgGain = (s.avgGain * (period - 1) + gain) / period;           // oscillators.ts:101-102
        s.avgLoss = (s.avgLoss * (period - 1) + loss) / period;
        return rsiVal(s.avgGain, s.avgLoss);
      }
      if (Number.isFinite(x)) {
        s.run++;
        if (s.run >= 2 && Number.isFinite(xPrev)) {                       // a delta inside the consecutive-finite run
          const change = x - xPrev;
          if (change > 0) s.gSum += change; else s.lSum += -change;
        }
        if (s.run > period) {                                            // period+1 consecutive finite → seed (oscillators.ts:85)
          s.avgGain = s.gSum / period; s.avgLoss = s.lSum / period; s.seeded = true;
          return rsiVal(s.avgGain, s.avgLoss);
        }
        return NaN;
      }
      s.run = 0; s.gSum = 0; s.lSum = 0;                                  // non-finite resets the run
      return NaN;
    },
    isWarm(s) { return s.seeded; },
    snapshot(s, buf, off) { buf[off] = s.avgGain; buf[off + 1] = s.avgLoss; },
    restore(buf, off) { return { avgGain: buf[off], avgLoss: buf[off + 1], seeded: true, run: 0, gSum: 0, lSum: 0 }; },
  };
}

/** OBV — On-Balance Volume. Bit-identical to `volume.ts::obv`. The CUMULATIVE class: warm from bar 0 (no
 *  seed scan), folds one bar at a time. The step reads close, closePrev (= NaN at bar 0, which makes sign 0
 *  → out[0]=0, no special case), and volume. f64 carry (the running cum), stateWidth 1. */
export function obvStepper(): Stepper {
  return {
    outputs: ['obv'], stateWidth: 1, carry: 'f64',
    seed0() { return { cum: 0 }; },
    step(s, close, closePrev, vol) {
      const sign = close > closePrev ? 1 : (close < closePrev ? -1 : 0);  // closePrev=NaN (bar 0) → 0 (volume.ts:23)
      if (Number.isFinite(vol)) s.cum += sign * vol;                      // volume NaN → carry preserved (volume.ts:24)
      return s.cum;
    },
    isWarm() { return true; },                                           // cumulative: every bar is a valid origin
    snapshot(s, buf, off) { buf[off] = s.cum; },
    restore(buf, off) { return { cum: buf[off] }; },
  };
}

/** Bollinger Bands window — { upper, middle, lower }. Bit-identical to `volatility.ts::bollinger`: SMA ±
 *  mult·population-stddev, the SAME two-pass mean-then-variance over [start..i]. */
export const bollingerWindowed: Windowed = {
  outputs: ['upper', 'middle', 'lower'],
  seedWindow(cols, a, b, cfg) {
    const input = cols.close, n = input.length, period = cfg.period, mult = cfg.mult;
    const len = b - a + 1;
    const upper = new Float32Array(len).fill(NaN), middle = new Float32Array(len).fill(NaN), lower = new Float32Array(len).fill(NaN);
    if (period <= 0 || period > n) return { upper, middle, lower };
    for (let i = Math.max(a, period - 1); i <= b; i++) {
      const start = i + 1 - period; let sum = 0;
      for (let j = 0; j < period; j++) sum += input[start + j];           // volatility.ts:50-51
      const mean = sum / period;
      let varr = 0;
      for (let j = 0; j < period; j++) { const d = input[start + j] - mean; varr += d * d; } // volatility.ts:53-54
      const dev = mult * Math.sqrt(varr / period);
      const k = i - a;
      upper[k] = mean + dev; middle[k] = mean; lower[k] = mean - dev;
    }
    return { upper, middle, lower };
  },
};

/** Vortex window — { plus, minus }. Bit-identical to `trend.ts::vortex`: reproduces the j===0
 *  skip and the CROSS-BAR reads high[j−1]/low[j−1]/close[j−1] at the window's left edge. */
export const vortexWindowed: Windowed = {
  outputs: ['plus', 'minus'],
  seedWindow(cols, a, b, cfg) {
    const { high, low, close } = cols;
    const n = Math.min(high.length, low.length, close.length), period = cfg.period;
    const plus = new Float32Array(b - a + 1).fill(NaN);
    const minus = new Float32Array(b - a + 1).fill(NaN);
    if (period <= 0 || period >= n) return { plus, minus };   // trend.ts:196 (NB: period >= n)
    for (let i = Math.max(a, period); i <= b; i++) {          // trend.ts:197 loops from `period`
      const start = i + 1 - period; let pvm = 0, nvm = 0, trSum = 0;
      for (let j = start; j <= i; j++) {                      // trend.ts:200-205
        if (j === 0) continue;
        pvm += Math.abs(high[j] - low[j - 1]);
        nvm += Math.abs(low[j] - high[j - 1]);
        trSum += fmax(fmax(high[j] - low[j], Math.abs(high[j] - close[j - 1])), Math.abs(low[j] - close[j - 1]));
      }
      if (trSum < 1e-9) continue;                             // trend.ts:206
      plus[i - a] = pvm / trSum;
      minus[i - a] = nvm / trSum;
    }
    return { plus, minus };
  },
};
