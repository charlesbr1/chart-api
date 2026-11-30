// src/chart-3d/webgpu/surface.ts — owns the canvas WebGPU context + the size-dependent render targets (the MSAA
// colour texture + the depth texture). Replaces gl-context.js's DPR-aware sizing + the implicit WebGL2 MSAA/
// depth backbuffer. The projection works in CSS-pixel space (DPR-agnostic, design M3); DPR affects ONLY the
// backing-store pixel size and therefore the texture dimensions.
//
// LEAK DISCIPLINE (design §4): the 4× colour+depth pair is destroyed BEFORE a new pair is created (a resize rebuild,
// or a release→ensure); dispose() destroys the current pair + unconfigures the context. The per-frame texture VIEWS
// are transient (created each frame by the renderer, GC'd after submit — WebGPU has no view.destroy()). The
// swap-chain texture (context.getCurrentTexture()) is owned by the browser, never destroyed here.
//
// FLAT/RELIEF (DP-2 §8 F-c): the 4× MSAA pair is ALLOCATED ON DEMAND, not eagerly. The PRODUCER owns the policy
// (`ensureMsaa` at β>0 / tilt-intent + the morph carve-out; `releaseMsaa` at the β=0 settle); the surface owns the
// mechanism. `hasMsaa()` is the ONE per-frame flat/relief signal the renderer reads (flat = the swapchain-direct
// single-sample no-depth path — analytic coverage AA carries the edges, §7.2/§7.3). `resize` NEVER force-allocates.

export const SAMPLE_COUNT = 4;                 // MSAA — the 3D substitute for the 2D device-pixel snapping (matches WebGL2 antialias:true)
export const DEPTH_FORMAT: GPUTextureFormat = 'depth24plus';   // the depth buffer that resolves occlusion (design B1)

/** The minimal canvas the surface drives — satisfied by BOTH `HTMLCanvasElement` (main thread) AND `OffscreenCanvas`
 *  (the §7.6 render worker). Named STRUCTURALLY (not `HTMLCanvasElement | OffscreenCanvas`) so this module type-checks
 *  under the worker's `lib:webworker` program, where `HTMLCanvasElement` does not exist — the worker passes an
 *  OffscreenCanvas, which has the SAME `getContext('webgpu')` + mutable `.width`/`.height`. */
export interface RenderCanvas {
  getContext(contextId: 'webgpu'): GPUCanvasContext | null;
  width: number; height: number;
}

/** The canvas surface: format/sample config + the resize/target accessors + the 4× MSAA lifecycle + dispose. */
export interface Surface {
  format: GPUTextureFormat; sampleCount: number; depthFormat: GPUTextureFormat;
  resize(cw: number, ch: number, dpr: number): boolean;
  /** the LAST resize's device-pixel ratio (1 before any resize) — TEXT-UNIFY S-B.2:
   * the chrome-text verb bakes/snaps at this dpr (the surface is the one place that
   * already knows it; a caller-threaded dpr would be a second source). */
  dpr(): number;
  // The 4× MSAA colour+depth lifecycle (F-c). The PRODUCER drives the policy (ensure β>0/tilt-intent/morph, release at
  // the β=0 settle); the surface owns the mechanism. Idempotent + leak-disciplined (destroy before null).
  ensureMsaa(): void; releaseMsaa(): void; hasMsaa(): boolean;
  // The render-target size = the 4× colour size when allocated, else the swapchain's (the flat default has no 4×
  // colour, so the 3 hot `colorTexture().width` reads — drawSlab dprScale, setClip, setRegion — route through this).
  targetSize(): { width: number; height: number };
  colorTexture(): GPUTexture; depthTexture(): GPUTexture; currentTexture(): GPUTexture;
  dispose(): void;
}

/**
 *   format = the preferred canvas format (device.js). null ⇒ the canvas has no 'webgpu' context (the caller stays 2D).
 */
export function createSurface(canvas: RenderCanvas, device: GPUDevice, format: GPUTextureFormat): Surface | null {
  const ctx = canvas.getContext('webgpu');   // RenderCanvas = HTMLCanvasElement (main) OR OffscreenCanvas (the §7.6 worker) — same getContext('webgpu'): GPUCanvasContext|null + .width/.height
  if (!ctx) return null;
  // alphaMode:'premultiplied' — the candles/opaque lines (a=1) composite as-is; the translucent tube (fractional
  // α, frag emits rgb·α) composites correctly over the page. The clear is (0,0,0,0) so the 2D SVG shows through.
  ctx.configure({ device, format, alphaMode: 'premultiplied' });

  let colorTex: GPUTexture | null = null;
  let depthTex: GPUTexture | null = null;
  let texW = -1, texH = -1;   // the device-px size the CURRENT 4× pair was built at (−1 = released); a resize rebuilds an allocated pair when this drifts from the backing store
  let lastDpr = 1;            // S-B.2 — the last resize's dpr (see the interface note)

  function freeTargets() {
    if (colorTex) { colorTex.destroy(); colorTex = null; }
    if (depthTex) { depthTex.destroy(); depthTex = null; }
    texW = -1; texH = -1;
  }
  // Build the 4× MSAA colour + depth pair at W×H (the caller freed any old pair FIRST — leak discipline §4).
  function allocTargets(W: number, H: number) {
    colorTex = device.createTexture({ size: [W, H], sampleCount: SAMPLE_COUNT, format, usage: GPUTextureUsage.RENDER_ATTACHMENT, label: 'chart3d-msaa' });
    depthTex = device.createTexture({ size: [W, H], sampleCount: SAMPLE_COUNT, format: DEPTH_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT, label: 'chart3d-depth' });
    texW = W; texH = H;
  }

  return {
    format, sampleCount: SAMPLE_COUNT, depthFormat: DEPTH_FORMAT,
    /**
     * Size the backing store to device pixels (CSS size is owned by CSS). Does NOT force-allocate the 4× pair — the
     * PRODUCER's policy owns that (`ensureMsaa`/`releaseMsaa`); resize only REBUILDS an ALREADY-allocated pair when the
     * pixel size changes (destroying the old pair FIRST — no leak). Returns true if the backing store OR the 4× pair
     * changed (the caller may need a redraw). Clamps to ≥1 to avoid a 0-sized texture.
     */
    resize(cw, ch, dpr) {
      lastDpr = dpr;
      const W = Math.max(1, Math.round(cw * dpr));
      const H = Math.max(1, Math.round(ch * dpr));
      const sizeChanged = W !== canvas.width || H !== canvas.height;
      if (sizeChanged) { canvas.width = W; canvas.height = H; }
      let rebuilt = false;
      if (colorTex && (W !== texW || H !== texH)) { freeTargets(); allocTargets(W, H); rebuilt = true; }   // rebuild the ALLOCATED pair at the new size (leak: old freed first; policy owns whether one exists)
      return sizeChanged || rebuilt;
    },
    dpr() { return lastDpr; },
    /** Allocate the 4× MSAA colour+depth at the backing-store size if absent (idempotent — the relief/tilt path + the
     *  morph carve-out ensure it before drawing; the always-relief intro producers ensure it every frame). */
    ensureMsaa() { if (!colorTex) allocTargets(Math.max(1, canvas.width), Math.max(1, canvas.height)); },
    /** Free the 4× pair (idempotent; destroy-before-null). The β=0 flat default then holds ZERO multisample bytes. */
    releaseMsaa() { freeTargets(); },
    hasMsaa() { return !!colorTex; },
    /** The render-target size: the 4× colour when allocated, else the swapchain (the SAME device-px size — the flat
     *  default targets the swapchain directly). Survives a released 4× colour (which would be null). */
    targetSize() { if (colorTex) return { width: texW, height: texH }; const t = ctx.getCurrentTexture(); return { width: t.width, height: t.height }; },
    colorTexture() { return colorTex as GPUTexture; },
    depthTexture() { return depthTex as GPUTexture; },
    currentTexture() { return ctx.getCurrentTexture(); },
    dispose() {
      freeTargets();
      try { ctx.unconfigure(); } catch (_e) { /* already gone */ }
    },
  };
}
