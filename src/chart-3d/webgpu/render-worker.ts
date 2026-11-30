// src/chart-3d/webgpu/render-worker.ts — the per-page render worker ENTRY (DESIGN-display §7.6). Wires the REAL GPU seams
// into the dependency-injected core (render-worker-core.ts) + forwards `self.onmessage`. esbuild bundles this for
// `new Worker(new URL('./render-worker.ts', import.meta.url), { type: 'module' })`.
//
// Checked under tsconfig.worker.json (lib:webworker, NO `dom`) so a DOM reference HERE — or anywhere on its import
// graph (render-worker-core → draw-frame/camera/mat4/overlay-geometry + the GPU-typed device/surface/renderer) — is a
// type ERROR (a worker has no document/window). The DOM frame-PRODUCER + the SVG hit-test stay on the main thread; only
// this GPU consumer runs off-thread, so — unlike apichart under OffscreenCanvas — we lose no picking (§7.6).

import { createDevice } from './device.ts';
import { createSurface, SAMPLE_COUNT, DEPTH_FORMAT } from './surface.ts';
import { createGpuShared, createCanvasRenderer } from './renderer.ts';
import { drawFrame, drawMorphFrame, drawXfadeFrame } from './draw-frame.ts';
import { drawCells } from './draw-cells.ts';
import { createRenderWorker } from './render-worker-core.ts';
import type { FromWorker, ToWorker } from './worker-protocol.ts';
import { sharedDeviceProvider } from './device-share.ts';
import { createCompositor, type CompToWorker } from '../../layout/chrome-compositor.ts';
import { createRedirectTable } from './redirect-table.ts';
import { SKIN_WGSL, SKIN_GLASS2B_WGSL, SKIN_SHELL_WGSL, SKIN_BOXES_WGSL, SKIN_KAWASE_WGSL, SKIN_BLIT_WGSL } from './shaders/skin.wgsl.ts';

const W = self as unknown as DedicatedWorkerGlobalScope;

// ONE GPUDevice for BOTH message families (P-LM L3, §16 same-device invariant): the chart core
// keeps its own untouched queue-until-ready lifecycle; the compositor awaits the SAME promise.
const getDevice = sharedDeviceProvider(createDevice);

const worker = createRenderWorker({
  createDevice: getDevice,
  createSurface,
  // bake the surface format constants into makeShared (the core stays format-agnostic): ONE GpuShared per device.
  makeShared: (device, format) => createGpuShared(device, { format, sampleCount: SAMPLE_COUNT, depthFormat: DEPTH_FORMAT }),
  // P5 SPATIAL — the reverse cross-family seam (chartBackdrop mirrored): panequad resolves a
  // lifted pane's RESIDENT texture off the compositor's spatial store (same device, same
  // worker — §16). The arrow evaluates at REGISTER time, long after `compositor` initializes.
  makeRenderer: (shared, surface) => createCanvasRenderer(shared, surface, (paneId) => compositor.spatialTexOf(paneId)),
  drawFrame,
  drawMorphFrame,
  drawXfadeFrame,
  drawCells,   // P6 S3 — the multi-cell scene paint (ONE pass: setRegion per cell + drawCellBody + reset)
  post: (msg: FromWorker) => W.postMessage(msg),
  loadChromeFonts: async () => true, // The standalone package uses system fonts in both renderers.
});

// §5.3 chart-under-glass (P4-depth S3 · geometry at P4-integration I2b): the redirect message
// is handled AT THE ENTRY — the core never routes it (its logic stays untouched; rendererOf is
// introspection). The table logic (rect storage, v0 first-key resolution, null-rect guard,
// unregister sweep) is PURE in redirect-table.ts (node-proven, seal p2) — this entry keeps
// only the GPU texture lookup. A redirect for a not-yet-registered chart stores harmlessly:
// rendererOf(id) misses, and the L4 choreography re-posts ON at every gesture-intent anyway.
const redirects = createRedirectTable();

// The 2nd family (P-LM chrome compositor): 'comp/'-prefixed messages route here — everything
// else flows to the chart core exactly as before. The T1 core receives the Tint-gated WGSL by
// injection (tier law: layout never imports chart-3d).
const compositor = createCompositor({
  getDevice,
  shaders: { skin: SKIN_WGSL, glass2b: SKIN_GLASS2B_WGSL, shell: SKIN_SHELL_WGSL, boxes: SKIN_BOXES_WGSL, kawase: SKIN_KAWASE_WGSL, blit: SKIN_BLIT_WGSL },
  post: (msg) => W.postMessage(msg),
  // same worker, same device (§16): the splice samples the redirected chart's offscreen scene
  chartBackdrop: (chartId) => {
    const hit = redirects.resolve(chartId !== undefined ? Number(chartId) : undefined);
    if (hit === null) return null;                 // none redirected / no geometry ⇒ acc fallback (I2b)
    const tex = worker.rendererOf(hit.id)?.backdropTexture() ?? null;
    return tex !== null ? { tex, rect: hit.rect } : null;
  },
});

W.onmessage = (e: MessageEvent<ToWorker | CompToWorker>) => {
  const t = (e.data as { type: string }).type;
  if (t.startsWith('comp/')) { compositor.handle(e.data as CompToWorker); return; }
  if (t === 'redirect') {
    const m = e.data as Extract<ToWorker, { type: 'redirect' }>;
    redirects.apply(m);
    worker.rendererOf(m.id)?.setRedirect(m.on);
    return;
  }
  // seal I2 p1: an unregister inside a redirect window (chart unmounts mid-gesture/gel)
  // must sweep its table entry — the disarm OFF only iterates STILL-REGISTERED charts, and a
  // lingering dead id at the front would shadow every later chart's backdrop (resolve serves
  // the first key). Fall through: the core still frees resources.
  if (t === 'unregister') redirects.sweep((e.data as Extract<ToWorker, { type: 'unregister' }>).id);
  worker.handle(e.data as ToWorker);
};
