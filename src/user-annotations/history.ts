'use strict';
/*
 * user-annotations/history.js — bounded undo/redo ring for the drawings store (P5).
 *
 * The reducer is immutable (every action returns a fresh state; `lines` is replaced wholesale), so a
 * history entry is just a REFERENCE to a `lines` array — structural sharing makes each snapshot near-free
 * (no deep copy). One ring per chart (per svgId). The ring is a pure, store-agnostic data structure: the
 * call site (events.js) decides WHEN to record (after a content-mutating action; ONCE per drag, on
 * END_DRAG — never per pointermove; never on hover/select), and applies the returned `lines` via a LOAD
 * action. Spec: docs/DRAWING-TOOLS-PERSISTENCE.md §5.
 *
 *   const h = createHistory({ cap: 100 });
 *   h.record(lines)   // push a new content state; clears the redo branch; no-op if same ref as current
 *   h.undo() -> lines|null     // the previous content state, or null at the baseline
 *   h.redo() -> lines|null     // the next content state, or null at the tip
 *   h.canUndo()/h.canRedo()/h.current()/h.size
 *   h.reset(lines?)   // re-baseline (e.g. after loading a persisted set) — empties the redo stack
 *
 * Tests: user-annotations/history.test.mjs (navigation invariants, redo-truncation, cap eviction, churn).
 */

export const HISTORY_DEFAULT_CAP = 100;

export interface History<T> {
  /** Push a new state (clears redo). No-op (false) if same ref as current. */
  record(snapshot: T): boolean;
  /** The previous snapshot, or null at the baseline. */
  undo(): T | null;
  /** The next snapshot, or null at the tip. */
  redo(): T | null;
  canUndo(): boolean;
  canRedo(): boolean;
  current(): T | null;
  /** Re-baseline (drop history); null/undefined → empty. */
  reset(snapshot?: T): void;
  readonly size: number;
}

/**
 * Create a bounded undo/redo ring. Entries are references (structural sharing → cheap).
 */
export function createHistory<T>(opts?: { cap?: number }): History<T> {
  let cap = opts && typeof opts.cap === 'number' && Number.isFinite(opts.cap) && opts.cap >= 1 ? Math.floor(opts.cap) : HISTORY_DEFAULT_CAP;
  let stack: T[] = [];                   // content snapshots, oldest → newest
  let idx = -1;                          // pointer to the current snapshot in `stack`

  // record() pushes exactly one entry before calling this, so the stack over-fills by at most one and the
  // tip (idx = length-1) is never the evicted front → idx stays ≥0 and on the tip. (Proven; no extra clamp.)
  function trimToCap() {
    while (stack.length > cap) { stack.shift(); idx--; }   // drop oldest; current pointer follows
  }

  return {
    // Push a new content state. Truncates any redo branch (standard undo semantics). A record identical by
    // reference to the current entry is a no-op (nothing changed) — so a settle that didn't mutate `lines`
    // won't create a phantom undo step.
    record(lines) {
      if (idx >= 0 && stack[idx] === lines) return false;
      if (stack.length > idx + 1) stack.length = idx + 1;  // drop the redo branch
      stack.push(lines);
      idx = stack.length - 1;
      trimToCap();
      return true;
    },
    undo() { if (idx <= 0) return null; idx--; return stack[idx]; },
    redo() { if (idx < 0 || idx >= stack.length - 1) return null; idx++; return stack[idx]; },
    canUndo() { return idx > 0; },
    canRedo() { return idx >= 0 && idx < stack.length - 1; },
    current() { return idx >= 0 ? stack[idx] : null; },
    // Re-baseline: forget all history and start fresh at `lines` (or empty). Use after loading a persisted
    // set so the first undo can't underflow into a phantom pre-load state. A null/undefined `lines` is treated
    // as "no baseline" (empty) — so reset(store.lines) can't create a phantom size-1 baseline. ([] IS a valid
    // baseline = an empty drawing set.)
    reset(lines) { stack = (arguments.length && lines != null) ? [lines] : []; idx = stack.length - 1; },
    get size() { return stack.length; },
  };
}
