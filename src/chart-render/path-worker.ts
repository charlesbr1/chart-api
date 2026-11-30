// Path-build Worker entry (L2) — `new Worker(new URL('./path-worker.ts', import.meta.url),
// { type: 'module' })`. Protocol: in {gen, payload} → out {gen, byColor}. `gen` is an opaque
// generation token the CLIENT uses to discard stale results (a pan that moved on before the
// build landed); the worker itself is stateless and order-preserving.
import { buildOverlayPaths } from './path-builder-core.ts';

// The overlay-path payload — the param contract of buildOverlayPaths (single source of truth,
// same derivation as the client in path-prebuilder.ts). The IN message envelopes it with `gen`.
type OverlayPathPayload = Parameters<typeof buildOverlayPaths>[0];
interface PathWorkerInMessage { gen: number; payload: OverlayPathPayload; }

self.onmessage = (e: MessageEvent) => {
  const { gen, payload } = e.data as PathWorkerInMessage;
  let byColor: string[];
  try {
    byColor = buildOverlayPaths(payload);
  } catch (err) {
    self.postMessage({ gen, error: String((err && (err as Error).message) || err) });
    return;
  }
  self.postMessage({ gen, byColor });
};
