// src/chart/indicator-engine.ts — the host CLIENT for the indicator compute engine (Phase 5, Step B.2).
//
// `render()` is SYNCHRONOUS (chart/render.js composes the indicator strings straight into svg.innerHTML in
// the same tick), so an async worker pull cannot be awaited inside it. This client therefore exposes:
//   • window(ids, a, b)  — a SYNCHRONOUS read: the LAST-LANDED worker cols if they cover [a,b], else an
//                          in-thread compute from the sync engine (byte-identical — same engine-core).
//                          Never blank, never a stale-asset frame.
//   • kickValues(ids,a,b) — an ASYNC pull-ahead that refills the landed cache off-thread (the worker), kicked
//                          from precompute()/the pan-margin logic exactly like the L2 path prebuilder.
// The sync engine is ALSO the equivalence oracle: window() === engine-core.values === precomputeIndicators.
//
// Cloned from chart-render/path-prebuilder.js: a `gen` stale-drop token, single-flight pending, NEVER rejects,
// a try/catch worker boot that falls back to sync, and onerror that drops a dead worker. gen bumps on
// setSeries (asset/tf) AND on a setInstances spec/cfg change — it is the single IND-identity token (subsuming
// the host's indGen + the live __liveGen), so an in-flight pull across an asset/cfg change is stale-dropped.
//
// NOTE (timeAt, MF-1): the worker cannot receive series.timeAt (a function — not structured-cloneable), so
// SESSION-ANCHORED types — the 4 pivots (pivotStandard/Fibonacci/Woodie/Camarilla), which read cols.timeAt for
// their calendar day/week/month segments — would silently fall back to bar-blocks worker-side. So this client
// NEVER posts a session-anchored instance to the worker and never lets it into the landed cache: window()'s
// cache-hit predicate then falls through to the SYNC engine (which holds the real timeAt). (vwap is worker-safe
// — it reads only h/l/c/v, anchored from the series origin.)

import { createEngineCore, ENGINE_SUPPORTS, NEEDS_TIMEAT, REG_SEQ_OF } from '../indicators/engine-core.ts';

/** a visible indicator instance spec */
type InstanceSpec = { key: string, type: string, cfg: any };
/** cols keyed by instSeriesKey(key, name) → window column */
type SeriesCols = Record<string, Float32Array>;
/** an in-flight worker pull */
type PendingReq = { gen: number, a: number, b: number, ids: string[] };
type EngineOptions = { createWorker?: () => any, Worker?: any, onLanded?: () => void };

export function createIndicatorEngine(options: EngineOptions = {}) {
  const sync = createEngineCore();              // ALWAYS present: in-thread fallback AND the oracle
  let worker = (null as any), gen = 0, reqSeq = 0, disposed = false;   // worker: a Worker-like (global Worker / injected / mock) — dynamic surface
  let specSig: string | null = null; // last setInstances signature → no gen bump on a no-op re-mirror (SF-1)
  const syncOnly = new Set<string>();   // instance keys that MUST be computed in-thread (session-anchored, MF-1)
  const pending = new Map<number, PendingReq>();   // reqId -> { gen, a, b, ids }
  const landed = new Map<string, Float32Array>();  // instSeriesKey -> Float32Array (the last-landed window)
  let landedRange = { gen: -1, a: 0, b: -1, ids: (new Set() as Set<string>) };  // the window + gen + instance-ids the cache covers
  const stats = { kicks: 0, served: 0, stale: 0, errors: 0, syncReads: 0, cacheHits: 0, setSeries: 0, setLive: 0 };

  function ensureWorker() {
    if (worker || disposed) return worker;
    try {
      if (options.createWorker) worker = options.createWorker();   // injected (tests) — wins over global Worker
      else {
        const W = options.Worker || (typeof Worker !== 'undefined' ? Worker : null);
        if (!W) return null;                                       // no Worker (node / jsdom) → sync path
        worker = new W(new URL('../indicators/engine-worker.ts', import.meta.url), { type: 'module' });
      }
    } catch (_e) { worker = null; return null; }
    worker.onmessage = (e: MessageEvent) => {
      const m = e.data;
      if (!m || m.type !== 'values') return;       // only a VALUES reply lands; setSeries/setInstances acks ignored (SF-2)
      const p = pending.get(m.reqId);
      if (!p) { stats.stale++; return; }
      pending.delete(m.reqId);
      if (p.gen !== gen || !m.cols) { stats.stale++; return; }   // superseded asset/cfg, or worker-side drop
      stats.served++;
      landed.clear();
      for (const k in m.cols) landed.set(k, m.cols[k]);
      landedRange = { gen: p.gen, a: p.a, b: p.b, ids: new Set(p.ids) };
      if (options.onLanded) options.onLanded();     // host hook: re-render now that the window is cached
    };
    worker.onerror = () => {
      stats.errors++;
      try { worker.terminate(); } catch (_e) {}
      worker = null;
      pending.clear();                             // in-flight pulls are lost → window() falls back to sync
    };
    return worker;
  }

  // post a state message to the worker if present (sync engine is always updated by the caller).
  function postWorker(msg: any, transfer?: Transferable[]) {
    const w = ensureWorker();
    if (!w) return;
    try { w.postMessage(msg, transfer || []); } catch (_e) { /* non-clonable → worker simply lags; sync serves */ }
  }

  return {
    /** (Re)load the committed series. cols = { o,h,l,c,vol(|null), timeAt(|null) } (f64 columns + the index→epoch map).
     *  committedN (optional) = count of committed/checkpointed bars; bars ≥ committedN are the LIVE region (the still-open
     *  seam + forming buckets) that tick() rewrites and values() replays fresh. Omitted/undefined → the whole series is
     *  committed (engine-core defaults committedN = n). The live host passes histLen − 1 (live.js's seam = first live bar).
     *  @param asset  opaque asset identity (pass-through to engine + worker)
     *  @param tf  opaque timeframe identity (pass-through)
     *  @param committedN  count of committed/checkpointed bars (omitted → whole series committed) */
    setSeries(asset: any, tf: any, cols: { o: Float64Array, h: Float64Array, l: Float64Array, c: Float64Array, vol?: Float64Array | null, timeAt?: any }, committedN?: number) {
      gen++; stats.setSeries++; landed.clear(); landedRange = { gen: -1, a: 0, b: -1, ids: new Set() };
      sync.setSeries({ asset, tf, gen, committedN, o: cols.o, h: cols.h, l: cols.l, c: cols.c, vol: cols.vol || null, timeAt: cols.timeAt || null });
      const w = ensureWorker();
      if (!w) return;
      const o = cols.o.slice(), h = cols.h.slice(), l = cols.l.slice(), c = cols.c.slice(), vol = cols.vol ? cols.vol.slice() : null; // THROWAWAY copies (never the live store columns)
      const buf = [o.buffer, h.buffer, l.buffer, c.buffer]; if (vol) buf.push(vol.buffer);
      postWorker({ type: 'setSeries', asset, tf, gen, committedN, o, h, l, c, vol }, buf);   // timeAt omitted (not cloneable)
    },

    /** LIVE re-sync (a forming tick / shape-grow): overwrite ONLY the live region [committedN, n) — the engine keeps
     *  the committed checkpoints (O(live-region), not the O(committedN) re-checkpoint setSeries does). PRECONDITION
     *  (the host's setLive-vs-setSeries split guarantees it): SAME asset/tf/instances AND the committed history
     *  [0, committedN) is UNCHANGED (committedN matches the live bundle). cols = the FULL combined columns; this
     *  client slices the live region [committedN, n) for each side. gen is NOT bumped (identity unchanged) — instead
     *  the landed cache (which covered the OLD live region) is dropped AND in-flight pulls (computed over the now-
     *  superseded live region, same gen → they'd otherwise be accepted) are dropped; the next render re-kicks and the
     *  sync engine (updated here, the oracle) serves correct values in the meantime.
     *  @param asset  opaque asset identity (pass-through)
     *  @param tf  opaque timeframe identity (pass-through)
     *  @param cols  FULL combined columns
     *  @param committedN  the committed frontier (first live bar)
     *  @param n  the full combined length (committed + live) */
    setLive(asset: any, tf: any, cols: { o: Float64Array, h: Float64Array, l: Float64Array, c: Float64Array, vol?: Float64Array | null }, committedN: number, n: number) {
      stats.setLive++; landed.clear(); landedRange = { gen: -1, a: 0, b: -1, ids: new Set() };
      pending.clear();                              // drop pulls over the superseded live region (gen unchanged → no stale-drop fence; clear them so a late reply can't repopulate the cache)
      sync.setLive({ asset, tf, gen, committedN, n,   // in-thread: zero-copy subarray VIEWS of the live slice (the engine copies them into its raw immediately)
        o: cols.o.subarray(committedN, n), h: cols.h.subarray(committedN, n), l: cols.l.subarray(committedN, n),
        c: cols.c.subarray(committedN, n), vol: cols.vol ? cols.vol.subarray(committedN, n) : null });
      const w = ensureWorker();
      if (!w) return;
      // worker: transfer ONLY the live-region COPIES (≤ TAIL_CAP bars) — NOT the committed history (resident worker-side, unchanged)
      const o = cols.o.slice(committedN, n), h = cols.h.slice(committedN, n), l = cols.l.slice(committedN, n), c = cols.c.slice(committedN, n), vol = cols.vol ? cols.vol.slice(committedN, n) : null;
      const buf = [o.buffer, h.buffer, l.buffer, c.buffer]; if (vol) buf.push(vol.buffer);
      postWorker({ type: 'setLive', asset, tf, gen, committedN, n, o, h, l, c, vol }, buf);
    },

    /** Idempotent mirror of the visible instance specs [{key,type,cfg}]. Bumps gen + invalidates ONLY when the
     *  set/cfg actually changed (SF-1: a no-op re-mirror leaves the landed cache + an in-flight pull intact).
     *  The signature includes REG_SEQ_OF(type): a runtime def REPLACED under the same (key,type,cfg) — the
     *  flux editor's live re-register — must re-mirror (the core resolves descriptors AT SET TIME; without
     *  the seq it kept serving the PREVIOUS script's columns). Static defs contribute a constant 0.
     *  @returns true iff the spec set/cfg CHANGED (gen bumped) — the host gen-fences its prebuild on it. */
    setInstances(specs: InstanceSpec[]): boolean {
      const sig = JSON.stringify(specs.map((s) => [s.key, s.type, s.cfg, REG_SEQ_OF(s.type)]));
      if (sig === specSig) return false;           // unchanged → no gen bump, no invalidation
      specSig = sig;
      gen++; landed.clear(); landedRange = { gen: -1, a: 0, b: -1, ids: new Set() };
      syncOnly.clear();
      for (const s of specs) if (NEEDS_TIMEAT(s.type)) syncOnly.add(s.key);   // session-anchored → sync-only (MF-1)
      sync.setInstances({ gen, specs });
      postWorker({ type: 'setInstances', gen, specs });
      return true;                                 // changed
    },

    /** ASYNC pull-ahead: refill the landed cache for [a,b] off-thread. Session-anchored ids are NEVER posted to
     *  the worker (no cloneable timeAt) — window() serves them from sync. No worker → fill ALL from sync.
     *  @param ids  instance keys @param a  window start bar @param b  window end bar */
    kickValues(ids: string[], a: number, b: number) {
      stats.kicks++;
      const w = ensureWorker();
      if (!w) {                                    // sync: fill the cache in-thread for ALL ids (still O(K+window), off the precompute O(n))
        const r = sync.values({ gen, reqId: -1, ids, a, b });
        landed.clear();
        if (r.cols) { for (const k in r.cols) landed.set(k, r.cols[k]); landedRange = { gen, a, b, ids: new Set(ids) }; }
        return;
      }
      const workerIds = ids.filter((k) => !syncOnly.has(k));   // session-anchored ids stay off the worker
      if (!workerIds.length) { landed.clear(); landedRange = { gen, a, b, ids: new Set() }; return; }  // nothing for the worker → window() goes sync
      const reqId = ++reqSeq;
      pending.set(reqId, { gen, a, b, ids: workerIds });
      postWorker({ type: 'values', gen, reqId, ids: workerIds, a, b });
    },

    /** SYNCHRONOUS read for render(): the landed window if it covers [a,b] for THIS gen, else an in-thread
     *  compute (fresh arrays — the host mip WeakMap is identity-keyed). Returns { a, cols } (cols keyed by
     *  instSeriesKey; values rebased to origin `a`).
     *  @param ids  instance keys @param a  window start bar @param b  window end bar
     *  @returns cols keyed by instSeriesKey(key, name) → Float32Array (length b−a+1) */
    window(ids: string[], a: number, b: number): { a: number, cols: SeriesCols } {
      if (landedRange.gen === gen && a >= landedRange.a && b <= landedRange.b && ids.every((k) => landedRange.ids.has(k))) {
        stats.cacheHits++;
        const cols = ({} as SeriesCols), off = a - landedRange.a, len = b - a + 1;
        for (const [k, full] of landed) cols[k] = (off === 0 && len === full.length) ? full : full.subarray(off, off + len); // series-keyed; host picks
        return { a, cols };
      }
      stats.syncReads++;
      const r = sync.values({ gen, reqId: -1, ids, a, b });   // fresh Float32Arrays, byte-identical to the worker
      return { a, cols: r.cols || {} };
    },

    /** Is a registry type served by the engine (live or batch fallback)? Passthrough/unknown → false. */
    supports: (type: string) => ENGINE_SUPPORTS(type),
    stats: () => ({ ...stats }),
    _sync: () => sync,
    dispose() {
      disposed = true;
      if (worker) { try { worker.terminate(); } catch (_e) {} worker = null; }
      pending.clear();
    },
  };
}
