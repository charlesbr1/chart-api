// src/indicators/lib/live/stepper.ts — the resumable-form CONTRACT + generic replay helpers (Phase 5, Step A).
//
// This is the "algebra" home: the Stepper / Windowed typedefs every indicator's live form
// implements (steppers.ts), plus the GENERIC mechanics that drive ANY single-output Stepper —
// cold full-series replay (the recursive analog of a batch fn), checkpoint-window replay, and a
// build-to-bar seed. The Step B engine-core and the equivalence harness both consume these.
//
// WHY a wrapper module (not overloaded batch exports): the batch lib (ma.ts / oscillators.ts / …)
// is a frozen, golden-pinned ORACLE; the live forms live BESIDE it (the window.ts precedent),
// proven bit-identical by stepper.test.mjs, with a clean live → util dependency and ZERO new
// surface on the batch exports that every golden/oracle/conformance test imports.
//
// SINGLE-OUTPUT scope (Step A): coldReplay / replaySegment assume `step(state, x) → number`
// over a single scalar input column. Multi-OUTPUT (macd: state fields s.macd/s.signal/s.hist)
// is driven directly by its caller; multi-INPUT recursives (atr/obv, which read several resident
// columns per bar) and the cumulative class generalize in Step B's engine-core, which owns the
// resident OHLCV and the per-instance "sampleAt(i)" extraction.

/** A RECURSIVE indicator's resumable form. The carry IS the checkpoint. */
export interface Stepper {
  /** the named output series (1 for ema/smma/dema/mcginley; 3 for macd) */
  outputs: string[];
  /** f64 lanes a checkpoint reserves for this stepper's WARM carry */
  stateWidth: number;
  /** carry discipline — 'f64' (ema/smma/dema/macd) or 'f32' (mcginley re-reads its f32 output) */
  carry: 'f64' | 'f32';
  /** cold init (the only allocation; allowed at cold start) */
  seed0: () => any;
  /** advance ONE bar IN PLACE, return the bar's primary output; NaN at a gap (carry preserved); ZERO-alloc. Multi-INPUT forms (rsi/obv) read extra resident columns via the trailing args. */
  step: (state: any, x: number, ...rest: any[]) => number;
  /** is the carry valid as a checkpoint origin? (gates on CARRY warmth, NOT on the output bar being finite) */
  isWarm: (state: any) => boolean;
  /** write `stateWidth` carry lanes into buf at off */
  snapshot: (state: any, buf: Float64Array, off: number) => void;
  /** scatter from buf at off into a fresh resumable state (allocated once per replay, NOT per tick; Step B may add an out-param to reuse the identity) */
  restore: (buf: Float64Array, off: number) => any;
}

/** A WINDOW indicator's resumable form. NO carry, NO checkpoint — re-seed from resident OHLCV. */
export interface Windowed {
  /** the named output series (1 for sma/cmf; 2 for vortex plus/minus) */
  outputs: string[];
  /**
   * compute outputs for the absolute window [a,b] (length b−a+1 each), bit-identical to batch[a..b];
   * reads resident columns at absolute indices (caller guarantees the needed left margin AND b < column
   * length — the Step B engine asserts the in-bounds window; out-of-bounds b degrades to trailing NaN).
   */
  seedWindow: (cols: any, a: number, b: number, cfg: any) => { [name: string]: Float32Array };
}

/**
 * Cold full-series replay of a single-output Stepper over `input` — the LIVE analog of the batch
 * fn (and the Step B engine's cold-compute). Writes each step's output into an f32 array (matching
 * the batch's Float32Array store, so the result is bit-identical to the batch series).
 */
export function coldReplay(stepper: Stepper, input: ArrayLike<number>, out?: Float32Array): Float32Array {
  if (stepper.outputs.length !== 1) throw new Error(`coldReplay: single-output only; '${stepper.outputs}' has ${stepper.outputs.length} outputs (macd-style multi-output drives its own loop)`);
  const n = input.length;
  const dst = out || new Float32Array(n);
  const s = stepper.seed0();
  for (let i = 0; i < n; i++) dst[i] = stepper.step(s, input[i]); // f32 store rounds the f64 return
  return dst;
}

/**
 * Build a single-output Stepper's state by replaying `input[0..end]` (inclusive) — the cold path
 * to a checkpoint bar (the design's derived `seedAt`). Returns the live state AS OF bar `end`.
 * @returns the state after consuming input[0..end]
 */
export function seedTo(stepper: Stepper, input: ArrayLike<number>, end: number): any {
  if (stepper.outputs.length !== 1) throw new Error(`seedTo: single-output only; '${stepper.outputs}' has ${stepper.outputs.length} outputs`);
  const s = stepper.seed0();
  for (let i = 0; i <= end; i++) stepper.step(s, input[i]);
  return s;
}

/**
 * Replay a single-output Stepper from an already-restored `state` over the absolute window [a,b],
 * writing outputs into `out[0..b−a]` (f32). The caller restored `state` from the nearest checkpoint
 * c ≤ a, then this replays (c+1 … a-1) to position the carry and (a … b) into out. Here `start` is
 * the first bar to FEED (c+1); only bars ≥ a are written to out. ZERO-alloc (no new state).
 * @param start first bar to feed (the checkpoint bar + 1, or 0 from cold)
 * @param a first VISIBLE bar (first written)
 * @param b last visible bar
 * @param out length ≥ b − a + 1
 */
export function replaySegment(stepper: Stepper, state: any, input: ArrayLike<number>, start: number, a: number, b: number, out: Float32Array): Float32Array {
  if (stepper.outputs.length !== 1) throw new Error(`replaySegment: single-output only; '${stepper.outputs}' has ${stepper.outputs.length} outputs`);
  for (let i = start; i <= b; i++) {
    const y = stepper.step(state, input[i]);
    if (i >= a) out[i - a] = y;                          // f32 store
  }
  return out;
}
