/**
 * Spatial culling index for the virtualized drawing layer — data-oriented (Structure-of-Arrays).
 *
 * The workload is 1.5-D and DYNAMIC: drawings anchor to bar indices (time = the dominant, unbounded,
 * sparse axis over up to ~575k bars), price is a weakly-selective secondary axis, queries are WINDOW
 * (re-cull on pan/zoom) + POINT (hit-test on mouse-move), and edits move ONE drawing at 60 Hz. That
 * profile is why we don't use an interval tree (pointer-chasing + rebalance on every drag) or an
 * R-tree (over-indexes the weak price axis): a loose hierarchical spatial hash wins on update cost
 * and cache behaviour, with price handled as a cheap post-filter on the small candidate set.
 *
 * MEMORY / ZERO-ALLOC DESIGN:
 *   • Extents live in id-indexed typed arrays (SoA): Int32 bars, Float64 prices, Uint8 flags. The query
 *     hot loops read only these contiguous arrays — cache-friendly, branch-predictable, NO per-candidate
 *     object (the old extentOf(d) allocated one object per candidate per query → that garbage is gone).
 *   • insert/move take PRIMITIVE extents (no wrapper object). Placement is stored in id-indexed typed
 *     arrays too. Window dedup is an epoch-stamped Int32Array (zero-alloc). Queries push integer ids
 *     into a caller-owned `out` array (the scene reuses one across frames).
 *   • Drawings themselves live in the scene's `drawings[id]` array; the index is pure integer bookkeeping.
 *
 * Two production strategies (a uniform grid was benched and beaten — see .scratch_review/bench/cull.bench.mjs
 * — so it is NOT shipped here):
 *   • 'linear' — O(N) scan. Best constants for small N; the scene's auto-fallback below ~384 drawings.
 *   • 'hsig'   — Hierarchical Sparse Interval Grid. O(1) insert/move, O(log·range + k) window/point.
 *
 * API: createIndex(kind) → { insert(id,b0,b1,p0,p1,infinite), move(id,b0,b1,p0,p1,infinite), remove(id),
 *                            has(id), queryWindow(rs,re,pLo,pHi,outIds), queryPoint(bar,price,bTol,pTol,outIds), size() }
 *   b0<=b1 inclusive bar span; p0<=p1 price span; infinite ⇒ horizontally unbounded (hline) → price-only cull.
 *   move() re-places a PRESENT id only (never resurrects a removed one).
 *
 * PRECONDITION: bar extents are non-negative integers < 2^31 (true for a ≤575k-bar series). Negative
 * or ≥2^31 bars are out of contract — HSIG's bit-shift cell math assumes b≥0 and shift<32.
 */

export const HSIG_BASE = 256;        // level-0 cell width in bars
const HSIG_BASE_LOG2 = 8;            // log2(HSIG_BASE) — keep in sync
const HSIG_MAX_LEVEL = 23;           // shift = HSIG_BASE_LOG2 + L must stay < 32 for `b >> shift`; L≤23 ⇒ up to 256·2^23 bars ≫ any real series
const INIT_CAP = 1024;

function grow<T extends Int8Array | Uint8Array | Int32Array | Float64Array>(arr: T, Ctor: new (n: number) => T, n: number): T { const x = new Ctor(n); x.set(arr); return x; }

// Shared id-indexed extent store (SoA). Bars are integers (fit Int32, ±2.1B ≫ 575k); prices need
// Float64 (BTC ~1e5 with sub-cent ticks exceeds Float32's ~7 digits). present[] guards stale ids.
function makeStore() {
  return {
    cap: INIT_CAP,
    b0: new Int32Array(INIT_CAP), b1: new Int32Array(INIT_CAP),
    p0: new Float64Array(INIT_CAP), p1: new Float64Array(INIT_CAP),
    inf: new Uint8Array(INIT_CAP), present: new Uint8Array(INIT_CAP),
    ensure(id: number): void {
      if (id < this.cap) return;
      let n = this.cap; while (n <= id) n <<= 1;
      this.b0 = grow(this.b0, Int32Array, n); this.b1 = grow(this.b1, Int32Array, n);
      this.p0 = grow(this.p0, Float64Array, n); this.p1 = grow(this.p1, Float64Array, n);
      this.inf = grow(this.inf, Uint8Array, n); this.present = grow(this.present, Uint8Array, n);
      this.cap = n;
    },
    set(id: number, b0v: number, b1v: number, p0v: number, p1v: number, infv: boolean): void {
      this.ensure(id);
      this.b0[id] = b0v; this.b1[id] = b1v; this.p0[id] = p0v; this.p1[id] = p1v;
      this.inf[id] = infv ? 1 : 0; this.present[id] = 1;
    },
  };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// LINEAR — O(N) scan. Small-N fallback (best constants) and the test oracle.
// ════════════════════════════════════════════════════════════════════════════════════════════════
export function createLinearIndex() {
  const st = makeStore();
  const ids: number[] = [];   // present ids (order irrelevant; swap-remove)
  return {
    kind: 'linear',
    insert(id: number, b0: number, b1: number, p0: number, p1: number, infinite: boolean): void { st.set(id, b0, b1, p0, p1, infinite); ids.push(id); },
    remove(id: number): void { if (id < st.cap) st.present[id] = 0; const i = ids.indexOf(id); if (i >= 0) { ids[i] = ids[ids.length - 1]; ids.pop(); } },
    move(id: number, b0: number, b1: number, p0: number, p1: number, infinite: boolean): void { if (id >= st.cap || !st.present[id]) return; st.b0[id] = b0; st.b1[id] = b1; st.p0[id] = p0; st.p1[id] = p1; st.inf[id] = infinite ? 1 : 0; },
    has(id: number): boolean { return id < st.cap && st.present[id] === 1; },
    queryWindow(rs: number, re: number, pLo: number, pHi: number, out: number[]): number[] {
      const b0 = st.b0, b1 = st.b1, p0 = st.p0, p1 = st.p1, inf = st.inf;
      for (let k = 0; k < ids.length; k++) { const id = ids[k];
        if (!inf[id] && (b1[id] < rs || b0[id] > re)) continue;
        if (p1[id] < pLo || p0[id] > pHi) continue;
        out.push(id);
      }
      return out;
    },
    queryPoint(bar: number, price: number, bTol: number, pTol: number, out: number[]): number[] {
      const b0 = st.b0, b1 = st.b1, p0 = st.p0, p1 = st.p1, inf = st.inf;
      for (let k = 0; k < ids.length; k++) { const id = ids[k];
        if (!inf[id] && (b1[id] < bar - bTol || b0[id] > bar + bTol)) continue;
        if (p1[id] < price - pTol || p0[id] > price + pTol) continue;
        out.push(id);
      }
      return out;
    },
    size() { return ids.length; },
  };
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// HSIG — Hierarchical Sparse Interval Grid.
//
// Each finite drawing is stored at the COARSEST level whose cell width covers its bar-span, so it
// occupies ≤2 cells at exactly one level ⇒ O(1) membership & move regardless of length. Window proof
// (no ±1 fudge): for [b0,b1] overlapping [rs,re], c1=b1>>shift ≥ rs>>shift and c0=b0>>shift ≤ re>>shift;
// with c1-c0≤1, a stored cell falls inside the queried range. Epoch dedup covers the ≤2-cell overlap.
// ════════════════════════════════════════════════════════════════════════════════════════════════
function spanLevel(span: number): number { let L = 0, w = HSIG_BASE; while (span > w && L < HSIG_MAX_LEVEL) { L++; w <<= 1; } return L; }

export function createHsigIndex() {
  const st = makeStore();
  const levels: Map<number, number[]>[] = [];          // levels[L] = Map<cellIdx, number[] of ids>
  const infIds: number[] = [];          // horizontally-infinite ids (price-only cull)
  let count = 0;
  // id-indexed placement + epoch dedup (typed → zero-alloc, cache-friendly)
  let pcap = INIT_CAP;
  let plLevel = new Int8Array(pcap), plC0 = new Int32Array(pcap), plC1 = new Int32Array(pcap), plInf = new Uint8Array(pcap);
  let seenBuf = new Int32Array(pcap), epoch = 0;
  function ensureP(id: number): void {
    if (id < pcap) return;
    let n = pcap; while (n <= id) n <<= 1;
    plLevel = grow(plLevel, Int8Array, n); plC0 = grow(plC0, Int32Array, n); plC1 = grow(plC1, Int32Array, n);
    plInf = grow(plInf, Uint8Array, n); seenBuf = grow(seenBuf, Int32Array, n); pcap = n;
  }
  // Wrap-safe query epoch: seenBuf is Int32, so an unbounded JS counter would desync after 2^31
  // queries. Keep epoch in (0, 2^31) and clear seenBuf on the (astronomically rare) wrap.
  function nextEpoch() { epoch = (epoch + 1) | 0; if (epoch <= 0) { seenBuf.fill(0); epoch = 1; } return epoch; }
  const lvl = (L: number): Map<number, number[]> => { let m = levels[L]; if (!m) { m = new Map(); levels[L] = m; } return m; };
  function place(id: number, b0v: number, b1v: number, infv: number): void {
    if (infv) { plInf[id] = 1; infIds.push(id); return; }
    plInf[id] = 0;
    const L = spanLevel(b1v - b0v), shift = HSIG_BASE_LOG2 + L;
    const c0 = (b0v < 0 ? 0 : b0v) >> shift, c1 = (b1v < 0 ? 0 : b1v) >> shift;
    const m = lvl(L);
    for (let c = c0; c <= c1; c++) { let a = m.get(c); if (!a) { a = []; m.set(c, a); } a.push(id); }
    plLevel[id] = L; plC0[id] = c0; plC1[id] = c1;
  }
  function unplace(id: number): void {
    if (plInf[id]) { const i = infIds.indexOf(id); if (i >= 0) { infIds[i] = infIds[infIds.length - 1]; infIds.pop(); } return; }
    const m = levels[plLevel[id]]; if (!m) return;
    for (let c = plC0[id]; c <= plC1[id]; c++) { const a = m.get(c); if (!a) continue; const i = a.indexOf(id); if (i >= 0) { a[i] = a[a.length - 1]; a.pop(); } if (!a.length) m.delete(c); }
  }
  return {
    kind: 'hsig',
    insert(id: number, b0: number, b1: number, p0: number, p1: number, infinite: boolean): void { ensureP(id); st.set(id, b0, b1, p0, p1, infinite); place(id, b0, b1, infinite ? 1 : 0); count++; },
    remove(id: number): void { if (id >= st.cap || !st.present[id]) return; unplace(id); st.present[id] = 0; count--; },
    move(id: number, b0: number, b1: number, p0: number, p1: number, infinite: boolean): void {
      if (id >= st.cap || !st.present[id]) return;
      unplace(id);
      st.b0[id] = b0; st.b1[id] = b1; st.p0[id] = p0; st.p1[id] = p1; st.inf[id] = infinite ? 1 : 0;
      place(id, b0, b1, infinite ? 1 : 0);
    },
    has(id: number): boolean { return id < st.cap && st.present[id] === 1; },
    queryWindow(rs: number, re: number, pLo: number, pHi: number, out: number[]): number[] {
      const e = nextEpoch();
      const b0 = st.b0, b1 = st.b1, p0 = st.p0, p1 = st.p1;
      const sLo = rs < 0 ? 0 : rs;
      for (let L = 0; L < levels.length; L++) { const m = levels[L]; if (!m || m.size === 0) continue;
        const shift = HSIG_BASE_LOG2 + L, qc0 = sLo >> shift, qc1 = re >> shift;
        for (let c = qc0; c <= qc1; c++) { const a = m.get(c); if (!a) continue;
          for (let j = 0; j < a.length; j++) { const id = a[j];
            if (seenBuf[id] === e) continue;
            if (b1[id] < rs || b0[id] > re) continue;
            if (p1[id] < pLo || p0[id] > pHi) continue;
            seenBuf[id] = e; out.push(id);
          }
        }
      }
      for (let k = 0; k < infIds.length; k++) { const id = infIds[k]; if (p1[id] < pLo || p0[id] > pHi) continue; out.push(id); }
      return out;
    },
    queryPoint(bar: number, price: number, bTol: number, pTol: number, out: number[]): number[] {
      const e = nextEpoch();
      const b0 = st.b0, b1 = st.b1, p0 = st.p0, p1 = st.p1;
      const lo = bar - bTol < 0 ? 0 : bar - bTol, hi = bar + bTol;
      for (let L = 0; L < levels.length; L++) { const m = levels[L]; if (!m || m.size === 0) continue;
        const shift = HSIG_BASE_LOG2 + L, qc0 = lo >> shift, qc1 = hi >> shift;
        for (let c = qc0; c <= qc1; c++) { const a = m.get(c); if (!a) continue;
          for (let j = 0; j < a.length; j++) { const id = a[j];
            if (seenBuf[id] === e) continue;
            if (b1[id] < bar - bTol || b0[id] > bar + bTol) continue;
            if (p1[id] < price - pTol || p0[id] > price + pTol) continue;
            seenBuf[id] = e; out.push(id);
          }
        }
      }
      for (let k = 0; k < infIds.length; k++) { const id = infIds[k]; if (p1[id] < price - pTol || p0[id] > price + pTol) continue; out.push(id); }
      return out;
    },
    size() { return count; },
  };
}

const KINDS = { linear: createLinearIndex, hsig: createHsigIndex };
export function createIndex(kind: string): ReturnType<typeof createLinearIndex> | ReturnType<typeof createHsigIndex> {
  const f = KINDS[kind as keyof typeof KINDS]; if (!f) throw new Error('unknown cull index kind: ' + kind);
  return f();
}
