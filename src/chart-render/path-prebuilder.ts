// Path prebuilder client (L2) — kicks overlay-path builds OFF the main thread behind the
// overscan margin, with a SYNC fallback that is byte-identical (same core). chart-v1 Phase 5
// is the consumer: when the pan margin drops under ~60%, prebuild(nextWindowPayload); on the
// rebuild frame, the strings are (usually) already there — the main thread pays a structured
// clone (~ms) instead of the 70-78% build share (tens to hundreds of ms at N series).
//
// STALENESS: each prebuild() bumps an internal generation; a result whose gen is no longer
// the latest is DISCARDED (resolved as { stale: true }) — the canonical guard against a pan
// that reversed/jumped while a build was in flight. dispose() terminates the worker.
//
// FAIL-SOFT — THE PROMISE NEVER REJECTS (review L2: the documented race-the-deadline pattern
// drops the promise without a .catch, so a rejection would surface as unhandledRejection).
// Every outcome RESOLVES to { byColor, stale, error? }: a worker failure resolves
// { byColor:null, stale:false, error } — to the caller it is just another "result missing,
// fall back to buildSync" (the SAME core, so output bytes are identical either way). A
// worker-level crash also DROPS the dead worker so the next prebuild rebuilds a fresh one.

import { buildOverlayPaths } from './path-builder-core.ts';

/** The overlay-path payload — the param contract of buildOverlayPaths (single source of truth). */
type OverlayPathPayload = Parameters<typeof buildOverlayPaths>[0];

/** Every prebuild()/buildSync() outcome RESOLVES to this — the promise NEVER rejects. */
interface PrebuildResult {
  byColor: string[] | null;
  stale: boolean;
  error?: string;
}

interface PathPrebuilderOptions {
  Worker?: typeof Worker;          // Worker constructor override (a test injects a fake)
  createWorker?: () => Worker;     // full worker-factory override (a test injects)
}

export function createPathPrebuilder(options: PathPrebuilderOptions = {}) {
  let worker: Worker | null = null;
  let gen = 0;
  let disposed = false;
  let pending: { gen: number; resolve: (v: PrebuildResult) => void } | null = null;   // single-flight: a new prebuild supersedes
  const stats = { kicked: 0, served: 0, stale: 0, errors: 0, syncFallbacks: 0 };

  function ensureWorker(): Worker | null {
    if (worker || disposed) return worker;
    const W = options.Worker || (typeof Worker !== 'undefined' ? Worker : null);
    if (!W) return null;
    try {
      worker = options.createWorker
        ? options.createWorker()
        : new W(new URL('./path-worker.ts', import.meta.url), { type: 'module' });
    } catch (_e) {
      worker = null;
      return null;
    }
    worker.onmessage = (e: MessageEvent) => {
      const { gen: g, byColor, error } = e.data;
      if (!pending || g !== pending.gen) { stats.stale++; return; }   // superseded/late → drop
      const p = pending; pending = null;
      if (error) { stats.errors++; p.resolve({ byColor: null, stale: false, error }); }
      else { stats.served++; p.resolve({ byColor, stale: false }); }
    };
    // Worker-LEVEL crash: carries no gen — in single-flight the in-flight build is lost either
    // way, so resolve the pending as an error AND drop the dead worker (it would otherwise
    // keep swallowing postMessages forever).
    const w = worker;   // capture the just-created instance: the handler operates on the worker it is bound to
    worker.onerror = (e: ErrorEvent) => {
      stats.errors++;
      try { w.terminate(); } catch (_e) {}
      worker = null;
      if (pending) { const p = pending; pending = null; p.resolve({ byColor: null, stale: false, error: (e && e.message) || 'worker error' }); }
    };
    return worker;
  }

  return {
    // Promise of { byColor, stale, error? } — NEVER rejects. stale:true = superseded by a newer
    // prebuild (drop it). error = worker failed (treat as missing → buildSync). No Worker
    // available (or disposed) → SYNC build resolved on the spot (stats.syncFallbacks).
    prebuild(payload: OverlayPathPayload) {
      const myGen = ++gen;
      stats.kicked++;
      const w = ensureWorker();
      if (!w) {
        stats.syncFallbacks++;
        return Promise.resolve({ byColor: buildOverlayPaths(payload), stale: false });
      }
      if (pending) { const old = pending; pending = null; old.resolve({ byColor: null, stale: true }); stats.stale++; }
      return new Promise<PrebuildResult>((resolve) => {
        pending = { gen: myGen, resolve };
        try {
          w.postMessage({ gen: myGen, payload });
        } catch (err) {                                   // non-clonable payload → resolve as error, free the slot
          if (pending && pending.gen === myGen) pending = null;
          stats.errors++;
          resolve({ byColor: null, stale: false, error: String((err && (err as Error).message) || err) });
        }
      });
    },
    // The byte-identical synchronous build (same core) — the rebuild-deadline fallback.
    buildSync(payload: OverlayPathPayload) { return buildOverlayPaths(payload); },
    stats() { return { ...stats }; },
    // Terminal: a post-dispose prebuild falls back to the sync build (no worker resurrection).
    dispose() {
      disposed = true;
      if (worker) { try { worker.terminate(); } catch (_e) {} worker = null; }
      if (pending) { const p = pending; pending = null; p.resolve({ byColor: null, stale: true }); }
    },
  };
}
