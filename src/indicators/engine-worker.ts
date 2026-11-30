// src/indicators/engine-worker.ts — the indicator-compute Worker entry (Phase 5, Step B).
// `new Worker(new URL('./engine-worker.ts', import.meta.url), { type: 'module' })`. Wraps the PURE
// engine-core's handle(msg) → { reply, transfer } and posts the reply with its transferable buffers.
//
// DISTINCT from chart-render/path-worker.js (which builds render PATHS, not indicator values) — but the
// same proven shape: stateless glue over a pure core, the core owns all state, transfers are zero-copy.
import { createEngineCore } from './engine-core.ts';

const core = createEngineCore();
self.onmessage = (e) => {
  const { reply, transfer } = core.handle(e.data);
  self.postMessage(reply, transfer || []);
};
