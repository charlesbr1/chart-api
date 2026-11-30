// src/core/bar-time.ts — pure bar-time math shared across tiers (T0). Extracted from user-annotations/lifecycle.ts
// (Violation-A relocation): lastClosedBar is generic time-bucket arithmetic, not annotation-domain logic, and
// chart/structure.ts (now core/) needs it ≤ T0 — keeping it under user-annotations/ (T3/T4) made the pure tier
// import upward. No DOM, no clock (the caller owns `nowSec`), no state.

/** Last CLOSED bar index of an arbitration series: drops any trailing bucket whose window
 * [timeAt(i), timeAt(i)+stepSec) has NOT fully elapsed by `nowSec`. Derived tfs (4h, 1w, slider rungs)
 * aggregate a still-forming last bucket — judging it would be intrabar (the lie Sentinelle bans); native
 * bases (5m/1h/1d) store only closed bars → nothing dropped. Returns −1 if every bar is still open.
 * Pure (the caller owns `nowSec` — the engine never reads the clock).
 * @param timeAt bucket-start epoch (seconds) for bar index i
 * @param length number of bars in the series
 * @param stepSec bucket width in seconds (the arbitration TF step)
 * @param nowSec current wall-clock epoch in seconds
 * @returns index of the last fully-closed bar, or −1 if every bar is still open */
export function lastClosedBar(timeAt: (i: number) => number, length: number, stepSec: number, nowSec: number): number {
  let i = (length | 0) - 1;
  while (i >= 0 && stepSec > 0 && timeAt(i) + stepSec > nowSec) i--;
  return i;
}
