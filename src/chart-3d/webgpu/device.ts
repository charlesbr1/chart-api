// src/chart-3d/webgpu/device.ts — async WebGPU adapter/device acquisition (replaces gl-context.js's synchronous
// getContext('webgl2')). Returns null when WebGPU is unavailable (no navigator.gpu, no adapter, or device
// request fails) → the caller funnels notifyUnavailable → the host's GPU-unsupported BOUNDARY on a
// GPU-mandatory chart (B7, §11-1: WebGPU is mandatory — the SVG series never quietly stands in; no WebGL2
// fallback either, new devices only).
//
// WebGPU device init is ASYNC, unlike WebGL2. The controller (mode3d.js) kicks this off on first activation
// and builds the renderer when it resolves; until then the (transparent) 3D canvas shows the 2D SVG through.
// Device LOSS is surfaced via the returned `device.lost` promise — the controller drops the renderer and
// re-acquires (mirrors the old webglcontextlost/restored cycle; all GPU objects are device-local → full
// rebuild is the clean recovery).

/**
 * Acquire a WebGPU device + the preferred canvas format. Pure async; no canvas/DOM side effects.
 *   null ⇒ WebGPU unavailable — the caller surfaces the GPU-unsupported boundary (B7; never the SVG series).
 */
export async function createDevice(): Promise<{ device: GPUDevice, format: GPUTextureFormat } | null> {
  if (typeof navigator === 'undefined' || !navigator.gpu) return null;
  let adapter: GPUAdapter | null = null;
  try { adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); } catch (_e) { adapter = null; }
  if (!adapter) {
    // a software/fallback adapter is better than nothing on an unusual config (still "new device" capable).
    try { adapter = await navigator.gpu.requestAdapter({ forceFallbackAdapter: true }); } catch (_e2) { adapter = null; }
    if (!adapter) return null;
  }
  let device: GPUDevice | null = null;
  try { device = await adapter.requestDevice(); } catch (_e) { device = null; }
  if (!device) return null;
  const format = navigator.gpu.getPreferredCanvasFormat();
  return { device, format };
}
