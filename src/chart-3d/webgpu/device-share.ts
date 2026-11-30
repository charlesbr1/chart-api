// src/chart-3d/webgpu/device-share.ts — ONE GPUDevice, TWO consumers (P-LM palier 3 · L3).
// The chart render-worker core owns its own queue-until-ready device lifecycle; the chrome
// compositor is the 2nd message family on the SAME worker and must share THE device (§16 —
// same-device ⇒ the 2b path can sample chart textures with zero cross-context copies; a 2nd
// device is forbidden). Instead of threading a hook through the (shipped, sealed-ish) chart
// core, the worker ENTRY wraps `createDevice` with this provider and hands the SAME wrapper to
// both cores: whoever asks first triggers the real acquisition, both await the same promise.
//
// Loss semantics: when the resolved device fires `.lost`, the memo is INVALIDATED — the next
// call re-acquires fresh (each core also has its own `.lost` listener and drops its own GPU
// state; the chart core re-acquires through this same wrapper on its next message).
// A `null` resolution (no adapter/device — WebGPU unavailable) is CACHED FOREVER: WebGPU is
// mandatory (D9), unavailability is a terminal error state, retry cannot help.

export type DeviceFactory = () => Promise<{ device: GPUDevice; format: GPUTextureFormat } | null>;

export function sharedDeviceProvider(createDevice: DeviceFactory): DeviceFactory {
  let memo: Promise<{ device: GPUDevice; format: GPUTextureFormat } | null> | null = null;
  return () => {
    if (memo) return memo;
    const p = createDevice().then((res) => {
      if (res) {
        // invalidate on loss so the NEXT acquisition builds a fresh device; the no-op reject
        // handler mirrors render-worker-core (never leak an unhandled rejection from .lost)
        res.device.lost.then(() => { if (memo === p) memo = null; }, () => {});
      }
      return res;
    }, (err) => {
      if (memo === p) memo = null;                   // a rejected acquisition is retryable
      throw err;
    });
    memo = p;
    return p;
  };
}
