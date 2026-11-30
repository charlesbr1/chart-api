// src/indicators/engine/checkpoint-store.ts — sparse SoA checkpoint store (Phase 5, Step B).
//
// The memory backbone of the live engine. Instead of materializing every recursive indicator's full
// series (~3.8 GB for 1000×1M), we snapshot each RECURSIVE/CUMULATIVE instance's f64 CARRY every K bars
// (a few f64 per checkpoint) and REPLAY the visible window from the nearest checkpoint ≤ a. Window
// indicators (sma/cmf/vortex…) store NOTHING here — they re-seed from resident OHLCV (bounded window).
//
// ── Layout ──
// One variable-width flat Float64Array PER instance, sized `stateWidth × ceil(n/K)`, row-major
// (buf[c*W + f] = lane f of checkpoint slot c), keyed by instance.key. Rejected: a fixed stride (4×-wastes
// the EMA-dominated common case + truncates wider states) and per-field SoA (replay gathers ALL W lanes of
// ONE slot — row-major is cache-optimal). Integer flags live as exact f64 lanes inside W (one buffer, simplest LRU).
//
// ── Slot convention (fixes the design's off-by-one) ──
// Slot c stores the state to RESUME PROCESSING AT bar c*K — snapshotted by the engine RIGHT BEFORE it steps
// bar c*K (so the carry reflects bars [0 .. c*K−1]). `barOf[c] = c*K` is the resume bar. To serve a visible
// window [a,b]: `nearest(a)` finds the largest valid slot with resume-bar ≤ a; the engine loads it and replays
// from barOf[c] INCLUSIVE through b, writing the bars ≥ a. A window starting exactly on a checkpoint boundary
// (a === c*K) is covered (replay feeds bar a). No checkpoint ≤ a → −1 → the engine cold-seeds from bar 0.
//
// ── Validity ──
// A checkpoint is a valid replay ORIGIN only if its CARRY is WARM (the recursive seed has fired) — NOT if the
// output bar at c*K is finite (a warm carry can coincide with a NaN output bar inside a gap; design risk #11).
// `validFrom` = the first warm slot; slots before it (recursive warm-up) are skipped, falling back to cold-seed.
//
// ── Live frontier ──
// `committedN` = the count of committed (non-live) bars. Checkpoints NEVER cover the live region — the live
// layer rewrites the seam/tail OHLC in place every tick (live.js), so the persisted store stays history-only;
// the engine replays the bounded live region [committedN .. n−1] fresh from the last committed checkpoint.
// (committedN = the FIRST LIVE bar; bars [0, committedN) are committed/checkpointed. The B.3 host passes
// committedN = histLen − 1 so live.js's still-open seam bar [histLen−1] is the first live bar — never checkpointed.)

/** Per-instance checkpoint slot store: a flat f64 buffer (W lanes × nCkpt slots) + the resume-bar map. */
type CkptRec = { W: number; buf: Float64Array; barOf: Int32Array; validFrom: number };

export class CheckpointStore {
  declare n: number;
  declare K: number;
  declare nCkpt: number;
  declare byKey: Map<string, CkptRec>;
  declare bytes: number;
  declare committedN: number;

  /** @param n committed history length @param K checkpoint stride */
  constructor(n: number, K = 1024) {
    this.n = n;
    this.K = K;
    this.nCkpt = Math.max(1, Math.ceil(n / K));
    this.byKey = new Map<string, CkptRec>();
    this.bytes = 0;          // running byte total (LRU-by-bytes accounting at the bundle level)
    this.committedN = n;     // checkpoints only cover bars < committedN (the live region is never persisted)
  }

  /** Allocate (or replace) the per-instance store of width W. Returns the slot record. */
  alloc(key: string, W: number) {
    this.free(key);
    const buf = new Float64Array(W * this.nCkpt);
    const barOf = new Int32Array(this.nCkpt).fill(-1);   // −1 = slot not yet written
    const rec = { W, buf, barOf, validFrom: this.nCkpt };
    this.byKey.set(key, rec);
    this.bytes += buf.byteLength + barOf.byteLength;
    return rec;
  }

  /** Drop an instance's store (remove / cfg-change / asset swap). */
  free(key: string) {
    const rec = this.byKey.get(key);
    if (rec) { this.bytes -= rec.buf.byteLength + rec.barOf.byteLength; this.byKey.delete(key); }
    return !!rec;
  }

  get(key: string) { return this.byKey.get(key); }

  /**
   * Write the carry (W lanes already in `scratch[0..W)`) into slot c, recording it as the resume point for
   * bar `barIndex` (= c*K). Skips the live region. `warm` advances the validity frontier.
   * @param c slot index
   */
  put(rec: CkptRec, c: number, scratch: Float64Array, barIndex: number, warm: boolean) {
    if (barIndex >= this.committedN) return;            // never checkpoint the live region
    const W = rec.W, off = c * W;
    for (let f = 0; f < W; f++) rec.buf[off + f] = scratch[f];
    rec.barOf[c] = barIndex;
    if (warm && c < rec.validFrom) rec.validFrom = c;
  }

  /** Load slot c's W lanes into `scratch[0..W)` (zero-alloc — the engine reuses one scratch). */
  load(rec: CkptRec, c: number, scratch: Float64Array) {
    const W = rec.W, off = c * W;
    for (let f = 0; f < W; f++) scratch[f] = rec.buf[off + f];
  }

  /**
   * The largest VALID checkpoint slot whose resume-bar ≤ a, or −1 (→ the engine cold-seeds from bar 0).
   * "Valid" = written (barOf ≥ 0) AND warm (slot ≥ validFrom).
   * @returns slot index, or −1
   */
  nearest(rec: CkptRec, a: number) {
    let c = Math.floor(a / this.K);
    if (c >= this.nCkpt) c = this.nCkpt - 1;
    // barOf[c] > a is DEFENSIVE-only: the writer always stores barOf[c] = c*K and c starts at floor(a/K), so
    // barOf[c] ≤ a holds from the start and as c decrements — the clause never fires under that invariant.
    while (c >= 0 && (c < rec.validFrom || rec.barOf[c] < 0 || rec.barOf[c] > a)) c--;
    return c;                                           // c < validFrom collapses to −1 via the loop (validFrom ≥ 0)
  }

  /** The resume bar of slot c (c*K), or 0 when c = −1 (cold). */
  barAt(rec: CkptRec, c: number) { return c < 0 ? 0 : rec.barOf[c]; }
}
