// src/chart-render/lattice-stream.ts — D16 (§6.11): the STREAMING lattice producer. A fixed
// W-column ring over the P5 row-major W·H storage: appends write the next PHYSICAL column,
// the shaders un-rotate through the (col + head) % W remap (heat/surface/polar-heat all carry
// the seam), and the upload gate is the PAIR (gridId, writes) — NEVER the global version
// counter (the F8 lesson: adjacent global versions can belong to DIFFERENT grids; the removed
// column seam died of exactly that aliasing).
//
// EXTENTS are exact and O(1) amortized: each SEALED column folds to its finite (min, max)
// once (O(H)), and two MONOTONE DEQUES over those per-column summaries answer the window
// min/max — entries expire off the FRONT when their append index leaves the W-window, and
// the back pops dominated entries on push (the M4 discipline). The LIVE column (the last
// appended — the candle-live twin) NEVER enters the deques: a monotone deque cannot survive
// mutation (an update that SHRINKS the live extent cannot resurrect the entries it evicted),
// so the live summary rides beside them and domain() merges it — updateLastColumn is a pure
// O(H) refold, deque-untouched, exact by construction. A column seals into the deques when
// the NEXT append lands. A column with NO finite cell contributes no entry (missing, never
// ±Inf); an all-missing window reads a null domain (the defined empty state).
//
// UX note (documented, not built): the scroll advances by WHOLE columns — the step IS the
// data (a fractional smoothing offset would lie about time). A `fixed` domain knob freezes
// the color scale against auto-follow flicker; auto is exact-follow (honest). Hysteresis on
// the auto domain is the named upgrade.
//
// Tier T0 (chart-render): pure, no DOM, no Date/random. Node-tested in lattice-stream.test.mjs.

let NEXT_GRID_ID = 1;

interface DequeEntry { idx: number; v: number }

export interface LatticeStream {
  readonly W: number;
  readonly H: number;
  /** Row-major W·H PHYSICAL ring storage (the texture upload source — the P5 layout). */
  readonly values: Float32Array;
  /** The per-grid upload identity (F8): a new stream = a new id, full re-upload. */
  readonly gridId: number;
  /** Total columns ever appended (the incremental-upload cursor; monotone). */
  readonly appended: number;
  /** Total WRITES (appends + live updates; monotone) — the upload gate's dirty signal: a
   *  live tick mutates the ring WITHOUT advancing `appended`, so (gridId, appended) alone
   *  would ship a stale last column; (gridId, writes) never can. */
  readonly writes: number;
  /** The physical column logical 0 reads — 0 until the ring fills, then appended % W. */
  readonly headCol: number;
  /** Columns with data (grows to W, then stays — the growing-then-scrolling UX). */
  readonly visibleCols: number;
  /** Append ONE column (H values, ring index appended % W). NaN cells are holes. */
  appendColumn(col: ArrayLike<number>): void;
  /** Repaint the LAST appended column in place (the live tick) — never advances the ring.
   *  THROWS before the first append (there is no last column — family style). */
  updateLastColumn(col: ArrayLike<number>): void;
  /** Exact window extents (finite cells over the visible columns), null ⟺ all-missing. */
  domain(): { lo: number; hi: number } | null;
}

export function createLatticeStream(W: number, H: number): LatticeStream {
  if (!Number.isInteger(W) || !Number.isInteger(H) || W < 1 || H < 1) {
    throw new Error(`lattice-stream: W/H must be integers ≥ 1 (got ${W}×${H})`);
  }
  const values = new Float32Array(W * H);
  values.fill(NaN);                                          // unfilled columns are HOLES, never 0
  const gridId = NEXT_GRID_ID++;
  let appended = 0;
  let writes = 0;
  const minQ: DequeEntry[] = [];                             // ascending v — front = window min
  const maxQ: DequeEntry[] = [];                             // descending v — front = window max
  let minHead = 0, maxHead = 0;                              // deque fronts (index-shifted pops — no O(n) shift)

  const writeCol = (phys: number, col: ArrayLike<number>): { lo: number; hi: number } | null => {
    if (col.length !== H) throw new Error(`lattice-stream: a column carries H=${H} values (got ${col.length})`);
    let lo = Infinity, hi = -Infinity;
    for (let r = 0; r < H; r++) {
      const v = Number(col[r]);
      values[r * W + phys] = v;
      if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    return lo <= hi ? { lo, hi } : null;
  };
  const pushSummary = (idx: number, s: { lo: number; hi: number } | null): void => {
    if (!s) return;                                          // an all-missing column holds no entry
    while (minQ.length > minHead && minQ[minQ.length - 1].v >= s.lo) minQ.pop();
    minQ.push({ idx, v: s.lo });
    while (maxQ.length > maxHead && maxQ[maxQ.length - 1].v <= s.hi) maxQ.pop();
    maxQ.push({ idx, v: s.hi });
  };
  const expire = (): void => {
    // the visible window is [appended−W, appended−1]; the append that just landed physically
    // OVERWROTE index appended−1−W — exactly the indexes ≤ appended−W−1 have left
    const oldest = appended - W - 1;
    while (minHead < minQ.length && minQ[minHead].idx <= oldest) minHead++;
    while (maxHead < maxQ.length && maxQ[maxHead].idx <= oldest) maxHead++;
    if (minHead > 64 && minHead * 2 > minQ.length) { minQ.splice(0, minHead); minHead = 0; }
    if (maxHead > 64 && maxHead * 2 > maxQ.length) { maxQ.splice(0, maxHead); maxHead = 0; }
  };

  let liveSummary: { lo: number; hi: number } | null = null;   // the LAST column's extents — outside the deques (header)

  return {
    W, H, values, gridId,
    get appended() { return appended; },
    get writes() { return writes; },
    get headCol() { return appended >= W ? appended % W : 0; },
    get visibleCols() { return Math.min(appended, W); },
    appendColumn(col) {
      if (appended > 0) pushSummary(appended - 1, liveSummary);   // SEAL the previous live column
      liveSummary = writeCol(appended % W, col);
      appended++;
      writes++;
      expire();
    },
    updateLastColumn(col) {
      if (appended === 0) throw new Error('lattice-stream: updateLastColumn before the first append — there is no last column');
      liveSummary = writeCol((appended - 1) % W, col);         // a pure refold — the deques never see the live column
      writes++;
    },
    domain() {
      let lo = minHead < minQ.length ? minQ[minHead].v : Infinity;
      let hi = maxHead < maxQ.length ? maxQ[maxHead].v : -Infinity;
      if (liveSummary) {
        if (liveSummary.lo < lo) lo = liveSummary.lo;
        if (liveSummary.hi > hi) hi = liveSummary.hi;
      }
      return lo <= hi ? { lo, hi } : null;
    },
  };
}
