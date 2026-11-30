// src/layout/chrome-compositor.ts — the worker-side CHROME COMPOSITOR core (P-LM palier 3 GPU
// flank · L3 · T1; spec §5.6/§10.2/§16 + the L1/L2 slices it executes). The 2nd message family
// on the chart render worker: the worker entry routes 'comp/'-prefixed messages here; the
// chart core and its GPUDevice lifecycle are UNTOUCHED — both cores await the SAME device
// through the shared provider (device-share.ts), because same-device is the §16 invariant the
// 2b path stands on (and a 2nd device is forbidden).
//
// Contract decisions this module pins:
//  · T1 PURITY SEAM: the device arrives via the injected async provider; the WGSL sources
//    arrive injected (the T2 shader module is never imported upward); postMessage is a seam.
//    Node tests drive a fake device end-to-end (encoder logs are the pass-graph golden).
//  · REST = 0 GPU BYTES (§16): register stores the canvas + context and NEVER configures;
//    arm() configures the swapchain + lazily builds pipelines (once per device) — frame
//    textures (acc + the 2b blur chain) are lazily ensured while ARMED and FREED at disarm/
//    unregister/loss. Capture textures belong to the L2 station and die by 'comp/capture-drop'
//    (the sealed main-side controller owns that policy).
//  · ONE SUBMIT PER FRAME: the executor renders the L1 plan into the ACC texture (rgba8unorm —
//    one pipeline set regardless of the swapchain's preferred format), splicing per 2b pane
//    [end pass → copy acc→snap → dual-Kawase ½/¼ down/up (snap doubles as the final blur
//    target) → reopen acc with loadOp:'load' → glass2b draw], then blits acc → swapchain.
//    Everything lands in ONE queue.submit (counter-proven).
//  · MESSAGES ARE TOTAL + RACE-TOLERANT: a 'comp/frame' while unregistered/disarmed is DROPPED
//    silently (settle races are the normal §5.4 world); unknown texIds no-op in the station;
//    a malformed frame (planFrame throw = producer bug) posts 'comp/warn' and drops the frame
//    rather than killing the worker (per-message isolation, the chart core's stance).
//  · QUEUE-UNTIL-DEVICE (the chart core's exact pattern): messages arriving before the async
//    device resolves queue in order and drain on ready; a hard failure ('comp/…' with no
//    WebGPU) empties the queue — the chart core already posted 'unavailable' for the page.
//  · DEVICE LOSS: drop pipelines/buffers/chain, flush the station (destroy on a lost device
//    is a safe no-op), keep the canvas, post 'comp/lost' (the client tells L4: all capture
//    handles are stale), return to idle — the next message re-acquires through the shared
//    provider and arm() re-configures the SAME canvas context against the NEW device.
//  · STREAMS CACHED PER PANE (§10.2): panes/rings/shells storage buffers grow in place and are
//    rewritten per frame; per-pane box instance buffers are keyed by paneId (they FOLLOW a pane
//    across cells) and only rewritten when that pane's plan entry changes size — a steady 30 Hz
//    recapture never reallocates. Disarm releases them ALL (§16 rest = 0 GPU bytes is literal);
//    the gen/growBuf machinery rebuilds lazily on the next armed frame (~µs, the loss path).

import type { CompFrame, CompPlan } from './skin-renderer.ts';
import { planFrame, CompFrameError, BOX_F32 } from './skin-renderer.ts';
import type { CaptureIn, StationWarn, TextureStation } from './substrate-texture.ts';
import { createTextureStation } from './substrate-texture.ts';

// ── The 2nd message family (worker entry routes on the 'comp/' prefix) ────────────────────────

/** Structural canvas — OffscreenCanvas satisfies it (webworker-lib-clean by construction). */
export interface CompCanvas {
  width: number;
  height: number;
  getContext(id: 'webgpu'): GPUCanvasContext | null;
}

export type CompToWorker =
  | { type: 'comp/register'; canvas: CompCanvas; cw: number; ch: number; dpr: number }
  | { type: 'comp/resize'; cw: number; ch: number; dpr: number }
  | { type: 'comp/arm' }
  | { type: 'comp/disarm' }
  | { type: 'comp/capture-in'; capture: CaptureIn }
  | { type: 'comp/capture-drop'; texId: number }
  | { type: 'comp/pool-flush' }
  | { type: 'comp/frame'; frame: CompFrame }
  // ── P5 SPATIAL (DESIGN-p5-spatial §5) — the RESIDENT spatial-texture store. A DIFFERENT
  // lifetime class from the station: survives arm/disarm AND pool-flush (a parked pane's
  // texture must outlive every skin rest-cycle); dies at device-loss/unregister/drop.
  // Exact-size (never bucket-rounded — resident textures never pool-cycle), mip L0+L1
  // (bias ≤ +1 and the LOD floor make 2 levels sufficient BY DESIGN).
  // the LIFT path: DMA the grab-time capture (station texId) into residency — zero re-raster
  | { type: 'comp/spatial-adopt'; paneId: string; texId: number; w: number; h: number }
  // the RE-CAPTURE/restore path: full write, or a D4 dirty sub-write (texel space)
  | { type: 'comp/spatial-in'; paneId: string; bitmap: ImageBitmap; w: number; h: number; dirty?: { x: number; y: number; w: number; h: number } }
  | { type: 'comp/spatial-drop'; paneId: string }
  | { type: 'comp/unregister' };

export type CompFromWorker =
  | { type: 'comp/lost' }
  | { type: 'comp/warn'; code: StationWarn | 'bad-frame'; detail: string };

export interface CompositorShaders {
  readonly skin: string;
  readonly glass2b: string;
  readonly shell: string;
  readonly boxes: string;
  readonly kawase: string;
  readonly blit: string;
}

export interface CompositorDeps {
  getDevice: () => Promise<{ device: GPUDevice; format: GPUTextureFormat } | null>;
  readonly shaders: CompositorShaders;
  post(msg: CompFromWorker): void;
  /** Deferred-callback seam (default setTimeout; node tests inject a controlled one). Returns
   *  a cancel. Used ONLY for the disarm→unconfigure grace window (see DISARM_UNCONFIGURE_MS). */
  defer?(cb: () => void, ms: number): () => void;
  /** The §5.3 chart-under-glass seam (P4-depth S3 · geometry paid at P4-integration I2b):
   *  the redirected chart's offscreen scene texture (same device — the worker entry reads it
   *  off the chart family's renderer) PLUS its placement rect on the COMPOSITOR canvas in
   *  DEVICE px, or null while not redirected / not ready / chart gone / no geometry posted.
   *  Consulted PER 'chart'-backdrop pane at splice time; null falls back to the
   *  below-accumulation (§5.4 not-ready is NORMAL). The texture may be ANY colour format
   *  (the swapchain's — e.g. bgra8): the splice SAMPLES it into snap through a blit pipeline
   *  instead of copyTextureToTexture, which demands format equality rgba8 never has. The
   *  rect drives a setViewport SPLAT over the acc-copy base — a pane only partly over the
   *  chart frosts below-acc outside the rect. Absent dep ⇒ every 'chart' pane falls back. */
  chartBackdrop?(chartId?: string): { tex: GPUTexture; rect: { x: number; y: number; w: number; h: number } } | null;
}

/** The disarm anti-ghost grace: the transparent present must REACH the compositor before
 *  unconfigure destroys it (a placeholder canvas only updates on a PRESENTATION — resize and
 *  unconfigure never repaint it; L3 E2E find). ~4 frames is comfortable; a re-arm inside the
 *  window cancels the deferred release (the §2bis re-grab continuity). */
export const DISARM_UNCONFIGURE_MS = 64;

export interface Compositor {
  handle(msg: CompToWorker): void;
  /** P5 SPATIAL — the reverse cross-family seam (chartBackdrop mirrored): the worker ENTRY
   *  injects this into the chart renderer so panequad samples a lifted pane's RESIDENT
   *  texture (same device, same worker — §16). null = not resident (§5.4 material-mode). */
  spatialTexOf(paneId: string): GPUTexture | null;
  /** test/debug introspection. */
  debug(): {
    state: 'idle' | 'initializing' | 'ready' | 'failed';
    registered: boolean; armed: boolean; queued: number;
    submits: number; chainAlive: boolean; stationBytes: number;
    spatialCount: number; spatialBytes: number;
  };
}

// ── internals ──────────────────────────────────────────────────────────────────────────────────

// Numeric flag constants (not GPUTextureUsage.*/GPUShaderStage.* — those ambient namespaces
// do not exist under node, where the fake-device tests drive this core end-to-end). Values
// are PINNED BY THE WEBGPU SPEC (webgpu.idl) and cross-checked EXPLICITLY against the real
// namespaces by the _harness_l3.html runtime assert (review L3-F9).
const USAGE_COPY_SRC = 0x1;
const USAGE_COPY_DST_TEX = 0x2;
const USAGE_TEXTURE_BINDING = 0x4;
const USAGE_RENDER_ATTACHMENT = 0x10;
const USAGE_COPY_DST_BUF = 0x8;
const USAGE_UNIFORM_BUF = 0x40;
const USAGE_STORAGE_BUF = 0x80;
const STAGE_VERTEX = 0x1;
const STAGE_FRAGMENT = 0x2;
// TEXTURE_BINDING | COPY_DST | RENDER_ATTACHMENT — the copyExternalImageToTexture premultiply/
// colorspace conversion renders internally; without RENDER_ATTACHMENT the copy silently
// validation-fails and the texture stays zero (the L2 harness find).
// + COPY_SRC (P5): the spatial-adopt lift path DMAs the grab-time capture's content sub-rect
// straight into the resident spatial texture (copyTextureToTexture — zero re-raster, §5).
const CAPTURE_USAGE = USAGE_TEXTURE_BINDING | USAGE_COPY_DST_TEX | USAGE_RENDER_ATTACHMENT | USAGE_COPY_SRC;

interface GrowBuf { buf: GPUBuffer; cap: number; gen: number }

export function createCompositor(deps: CompositorDeps): Compositor {
  let state: 'idle' | 'initializing' | 'ready' | 'failed' = 'idle';
  const queue: CompToWorker[] = [];
  let device: GPUDevice | null = null;
  let format: GPUTextureFormat = 'bgra8unorm';         // assigned from the shared device resolution

  let canvas: CompCanvas | null = null;
  let ctx: GPUCanvasContext | null = null;
  let registered = false;
  let armed = false;
  let configured = false;
  let submits = 0;
  let sizeCss = { cw: 1, ch: 1, dpr: 1 };              // last register/resize (arm re-applies as a belt)
  let cancelDisarm: (() => void) | null = null;        // the pending deferred unconfigure (grace window)
  const defer = deps.defer ?? ((cb: () => void, ms: number) => { const id = setTimeout(cb, ms); return () => clearTimeout(id); });

  let station: TextureStation<GPUTexture> | null = null;
  let pipes: {
    skin: [GPURenderPipeline, GPURenderPipeline];      // [linear, catmull]
    glass: [GPURenderPipeline, GPURenderPipeline];
    shell: [GPURenderPipeline, GPURenderPipeline];
    boxes: GPURenderPipeline;
    kawaseDown: GPURenderPipeline;
    kawaseUp: GPURenderPipeline;
    blit: GPURenderPipeline;
    /** The S3 'chart' splice source: an identity blit INTO snap (rgba8unorm) — sampling is
     *  format-proof where copyTextureToTexture is not (the chart texture is swapchain-format). */
    blitToSnap: GPURenderPipeline;
    l0: GPUBindGroupLayout; lShell: GPUBindGroupLayout; lGlass: GPUBindGroupLayout;
    lBoxes: GPUBindGroupLayout; lKawase: GPUBindGroupLayout; lBlit: GPUBindGroupLayout;
    sampler: GPUSampler;
  } | null = null;

  // frame streams (grow-in-place; gen bumps invalidate the cached group0)
  let frameU: GPUBuffer | null = null;
  let panes: GrowBuf | null = null;
  let rings: GrowBuf | null = null;
  let ringPos: GrowBuf | null = null;                  // CORNER-2D densified windows (binding 3)
  let shells: GrowBuf | null = null;
  let group0: GPUBindGroup | null = null;
  let group0Gen = -1;
  const boxBufs = new Map<string, GrowBuf>();          // per-pane instance streams (§10.2 cached per cell)

  // 2b chain (lazily ensured while armed; freed at disarm/unregister/loss)
  let acc: GPUTexture | null = null;
  let snap: GPUTexture | null = null;
  let half: GPUTexture | null = null;
  let quarter: GPUTexture | null = null;
  let chainW = 0, chainH = 0;
  let kawaseU: GPUBuffer | null = null;                // 2 slots of 16 B (half-pixel per level)
  // ── cached bind groups (O2: a steady-state frame allocates ZERO GPU objects) ──
  let accView: GPUTextureView | null = null;
  let blitGroup: GPUBindGroup | null = null;           // acc + sampler — lives with the chain
  let glassGroup: GPUBindGroup | null = null;          // snap + sampler — lives with the 2b chain
  let snapView: GPUTextureView | null = null;          // snap as a render TARGET (the S3 chart blit)
  let kawaseGroups: { pipeDown: boolean; group: GPUBindGroup; dstView: GPUTextureView }[] = [];
  // S3 chart-splice source group — keyed by TEXTURE IDENTITY (the chart's offscreen texture is
  // recreated on chart resize/evict; a stale view must never be sampled on the fresh device)
  let chartGroup: { tex: GPUTexture; group: GPUBindGroup } | null = null;
  let shellGroup: GPUBindGroup | null = null;          // shells buffer — gen-keyed
  let shellGroupGen = -1;
  const boxGroupCache = new Map<string, { group: GPUBindGroup; bufGen: number; tex: GPUTexture }>();   // per-pane, identity-keyed

  const post = deps.post;
  const warn = (code: StationWarn | 'bad-frame', detail: string) => post({ type: 'comp/warn', code, detail });

  // ── device lifecycle (the chart core's queue-until-ready pattern) ──
  async function ensureDevice(): Promise<void> {
    if (state !== 'idle') return;
    state = 'initializing';
    let res: { device: GPUDevice; format: GPUTextureFormat } | null = null;
    try { res = await deps.getDevice(); } catch { res = null; }
    if (!res) {
      state = 'failed';
      for (const q of queue) {                         // review L3-P1: transferred bitmaps in queued
        if (q.type === 'comp/capture-in') q.capture.bitmap.close();   // captures must still be closed (EVERY-PAYLOAD-CLOSED contract)
        if (q.type === 'comp/spatial-in') q.bitmap.close();           // P5: the spatial lane carries transferred bitmaps too
      }
      queue.length = 0;
      return;                                          // the chart core already posted 'unavailable'
    }
    device = res.device;
    format = res.format;
    device.lost.then(onLost, () => {});
    station = createTextureStation<GPUTexture>({
      createTexture: (bw, bh, label) => device!.createTexture({ size: [bw, bh], format: 'rgba8unorm', usage: CAPTURE_USAGE, label }),
      copyExternalImage: (src, dst, w, h) => device!.queue.copyExternalImageToTexture(
        { source: src.source as ImageBitmap, origin: src.origin },
        { texture: dst.texture, origin: dst.origin, premultipliedAlpha: true, colorSpace: 'srgb' },
        [w, h],
      ),
      destroyTexture: (t) => t.destroy(),
    }, { onWarn: (code, texId) => warn(code, `texId ${texId}`) });
    state = 'ready';
    const drain = queue.splice(0);
    for (const m of drain) { try { route(m); } catch { /* per-message isolation — one bad message never strands its siblings */ } }
  }

  function onLost(): void {
    if (state === 'failed') return;
    if (cancelDisarm) { cancelDisarm(); cancelDisarm = null; }
    releaseChain();
    releaseStreams();
    station?.flush();                                   // destroy() on a lost device is a safe no-op
    for (const e of spatialTex.values()) e.tex.destroy();   // P5: same safe no-op on a lost device
    spatialTex.clear();                                 // comp/lost already tells the client every handle is stale — the glue re-captures (§5)
    station = null;
    pipes = null;
    device = null;
    configured = false;
    armed = false;
    state = 'idle';                                     // next message re-acquires via the shared provider
    post({ type: 'comp/lost' });
  }

  // ── GPU resource helpers ──
  function ensurePipelines(): void {
    if (pipes || !device) return;
    const d = device;
    const V = STAGE_VERTEX | STAGE_FRAGMENT;
    const F = STAGE_FRAGMENT;
    const l0 = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: V, buffer: { type: 'uniform' } },
        { binding: 1, visibility: V, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: V, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: V, buffer: { type: 'read-only-storage' } },   // CORNER-2D ringPos
      ], label: 'comp-g0',
    });
    const lShell = d.createBindGroupLayout({ entries: [{ binding: 0, visibility: V, buffer: { type: 'read-only-storage' } }], label: 'comp-shell' });
    const lGlass = d.createBindGroupLayout({
      entries: [{ binding: 0, visibility: F, texture: {} }, { binding: 1, visibility: F, sampler: {} }], label: 'comp-glass',
    });
    const lBoxes = d.createBindGroupLayout({
      entries: [{ binding: 0, visibility: V, buffer: { type: 'read-only-storage' } }, { binding: 1, visibility: F, texture: {} }], label: 'comp-boxes',
    });
    const lKawase = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: F, buffer: { type: 'uniform' } },
        { binding: 1, visibility: F, texture: {} },
        { binding: 2, visibility: F, sampler: {} },
      ], label: 'comp-kawase',
    });
    const lBlit = d.createBindGroupLayout({
      entries: [{ binding: 0, visibility: F, texture: {} }, { binding: 1, visibility: F, sampler: {} }], label: 'comp-blit',
    });

    const PREMUL: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    };
    const strip: GPUPrimitiveState = { topology: 'triangle-strip' };
    const mod = (code: string, label: string) => d.createShaderModule({ code, label });
    const skinMod = mod(deps.shaders.skin, 'comp-skin');
    const glassMod = mod(deps.shaders.glass2b, 'comp-glass2b');
    const shellMod = mod(deps.shaders.shell, 'comp-shell');
    const boxesMod = mod(deps.shaders.boxes, 'comp-boxes');
    const kawaseMod = mod(deps.shaders.kawase, 'comp-kawase');
    const blitMod = mod(deps.shaders.blit, 'comp-blit');

    const skinLike = (m: GPUShaderModule, layouts: GPUBindGroupLayout[], lookup: number) => d.createRenderPipeline({
      layout: d.createPipelineLayout({ bindGroupLayouts: layouts }),
      vertex: { module: m, entryPoint: 'vs', constants: { SMOOTH_LOOKUP: lookup } },
      fragment: { module: m, entryPoint: 'fs', constants: { SMOOTH_LOOKUP: lookup }, targets: [{ format: 'rgba8unorm', blend: PREMUL }] },
      primitive: strip,
    });
    const fsOnly = (m: GPUShaderModule, entry: string, layouts: GPUBindGroupLayout[], format: GPUTextureFormat, blend?: GPUBlendState) => d.createRenderPipeline({
      layout: d.createPipelineLayout({ bindGroupLayouts: layouts }),
      vertex: { module: m, entryPoint: 'vs' },
      fragment: { module: m, entryPoint: entry, targets: [{ format, blend }] },
      primitive: { topology: 'triangle-list' },
    });

    pipes = {
      skin: [skinLike(skinMod, [l0], 0), skinLike(skinMod, [l0], 2)],
      glass: [skinLike(glassMod, [l0, lGlass], 0), skinLike(glassMod, [l0, lGlass], 2)],
      shell: [skinLike(shellMod, [l0, lShell], 0), skinLike(shellMod, [l0, lShell], 2)],
      boxes: d.createRenderPipeline({
        layout: d.createPipelineLayout({ bindGroupLayouts: [l0, lBoxes] }),
        vertex: { module: boxesMod, entryPoint: 'vs' },
        fragment: { module: boxesMod, entryPoint: 'fs', targets: [{ format: 'rgba8unorm', blend: PREMUL }] },
        primitive: strip,
      }),
      kawaseDown: fsOnly(kawaseMod, 'fsDown', [lKawase], 'rgba8unorm'),
      kawaseUp: fsOnly(kawaseMod, 'fsUp', [lKawase], 'rgba8unorm'),
      blit: fsOnly(blitMod, 'fs', [lBlit], ctxFormat()),
      blitToSnap: fsOnly(blitMod, 'fs', [lBlit], 'rgba8unorm'),
      l0, lShell, lGlass, lBoxes, lKawase, lBlit,
      sampler: d.createSampler({ magFilter: 'linear', minFilter: 'linear', label: 'comp-linear' }),
    };
  }

  function ctxFormat(): GPUTextureFormat { return format; }

  function growBuf(g: GrowBuf | null, bytes: number, usage: number, label: string): GrowBuf {
    if (g && g.cap >= bytes) return g;
    if (g) g.buf.destroy();
    const cap = Math.max(bytes, g ? g.cap * 2 : 4096);
    return { buf: device!.createBuffer({ size: cap, usage, label }), cap, gen: (g ? g.gen : 0) + 1 };
  }

  function releaseStreams(): void {
    frameU?.destroy(); frameU = null;
    panes?.buf.destroy(); panes = null;
    rings?.buf.destroy(); rings = null;
    ringPos?.buf.destroy(); ringPos = null;
    shells?.buf.destroy(); shells = null;
    kawaseU?.destroy(); kawaseU = null;
    for (const b of boxBufs.values()) b.buf.destroy();
    boxBufs.clear();
    boxGroupCache.clear();
    group0 = null; group0Gen = -1;
    shellGroup = null; shellGroupGen = -1;
  }

  function releaseChain(): void {
    acc?.destroy(); acc = null;
    snap?.destroy(); snap = null;
    half?.destroy(); half = null;
    quarter?.destroy(); quarter = null;
    chainW = 0; chainH = 0;
    accView = null; blitGroup = null; glassGroup = null; snapView = null;
    kawaseGroups = [];
    chartGroup = null;
  }

  function ensureChain(w: number, h: number, with2b: boolean): void {
    if (acc && chainW === w && chainH === h && (!with2b || snap)) return;
    const d = device!;
    const p = pipes!;
    if (!acc || chainW !== w || chainH !== h) {
      releaseChain();
      acc = d.createTexture({ size: [w, h], format: 'rgba8unorm', usage: USAGE_RENDER_ATTACHMENT | USAGE_TEXTURE_BINDING | USAGE_COPY_SRC, label: 'comp-acc' });
      chainW = w; chainH = h;
    }
    if (!accView) {
      accView = acc!.createView();
      blitGroup = d.createBindGroup({
        layout: p.lBlit,
        entries: [{ binding: 0, resource: accView }, { binding: 1, resource: p.sampler }],
        label: 'comp-blit-g',
      });
    }
    if (with2b && !snap) {
      snap = d.createTexture({ size: [w, h], format: 'rgba8unorm', usage: USAGE_RENDER_ATTACHMENT | USAGE_TEXTURE_BINDING | USAGE_COPY_DST_TEX, label: 'comp-snap' });
      half = d.createTexture({ size: [Math.max(1, w >> 1), Math.max(1, h >> 1)], format: 'rgba8unorm', usage: USAGE_RENDER_ATTACHMENT | USAGE_TEXTURE_BINDING, label: 'comp-half' });
      quarter = d.createTexture({ size: [Math.max(1, w >> 2), Math.max(1, h >> 2)], format: 'rgba8unorm', usage: USAGE_RENDER_ATTACHMENT | USAGE_TEXTURE_BINDING, label: 'comp-quarter' });
      // per-level Kawase half-pixels (256-aligned dynamic slots) — rewritten HERE so a resize
      // (chain recreation) can never sample with stale offsets
      if (!kawaseU) kawaseU = d.createBuffer({ size: 512, usage: USAGE_UNIFORM_BUF | USAGE_COPY_DST_BUF, label: 'comp-kawaseU' });
      d.queue.writeBuffer(kawaseU, 0, new Float32Array([0.5 / Math.max(1, w >> 1), 0.5 / Math.max(1, h >> 1), 0, 0]));
      d.queue.writeBuffer(kawaseU, 256, new Float32Array([0.5 / Math.max(1, w >> 2), 0.5 / Math.max(1, h >> 2), 0, 0]));
      // the 4-pass blur chain is FIXED (snap→½→¼→½→snap) — bake its groups once per chain (O2)
      const kg = (src: GPUTexture, slot: number) => d.createBindGroup({
        layout: p.lKawase,
        entries: [
          { binding: 0, resource: { buffer: kawaseU!, offset: slot * 256, size: 16 } },
          { binding: 1, resource: src.createView() },
          { binding: 2, resource: p.sampler },
        ],
      });
      const halfView = half!.createView();
      const quarterView = quarter!.createView();
      snapView = snap.createView();
      kawaseGroups = [
        { pipeDown: true, group: kg(snap, 0), dstView: halfView },
        { pipeDown: true, group: kg(half!, 1), dstView: quarterView },
        { pipeDown: false, group: kg(quarter!, 1), dstView: halfView },
        { pipeDown: false, group: kg(half!, 0), dstView: snapView },
      ];
      glassGroup = d.createBindGroup({
        layout: p.lGlass,
        entries: [{ binding: 0, resource: snap.createView() }, { binding: 1, resource: p.sampler }],
        label: 'comp-glass-g',
      });
    }
  }

  /** The S3 'chart' splice source group — cached by texture identity (see chartGroup). */
  function chartGroupFor(tex: GPUTexture): GPUBindGroup {
    if (chartGroup && chartGroup.tex === tex) return chartGroup.group;
    const group = device!.createBindGroup({
      layout: pipes!.lBlit,
      entries: [{ binding: 0, resource: tex.createView() }, { binding: 1, resource: pipes!.sampler }],
      label: 'comp-chart-g',
    });
    chartGroup = { tex, group };
    return group;
  }

  // ── the executor: ONE submit per frame ──
  function executeFrame(frame: CompFrame): void {
    if (!device || !ctx || !configured || !pipes || !station) return;
    let plan: CompPlan;
    try {
      plan = planFrame(frame, (texId) => station!.get(texId));
    } catch (e) {
      if (e instanceof CompFrameError) { warn('bad-frame', e.message); return; }   // producer bug: loud telemetry, never a dead worker
      throw e;
    }
    const { w, h } = plan.canvasDev;
    const has2b = plan.draws.some((dd) => dd.kind === 'glass2b');
    ensureChain(w, h, has2b);

    // streams (grow-in-place, rewrite per frame)
    if (!frameU) frameU = device.createBuffer({ size: 16, usage: USAGE_UNIFORM_BUF | USAGE_COPY_DST_BUF, label: 'comp-frameU' });
    panes = growBuf(panes, Math.max(16, plan.panesF32.byteLength), USAGE_STORAGE_BUF | USAGE_COPY_DST_BUF, 'comp-panes');
    rings = growBuf(rings, Math.max(16, plan.ringsF32.byteLength), USAGE_STORAGE_BUF | USAGE_COPY_DST_BUF, 'comp-rings');
    ringPos = growBuf(ringPos, Math.max(16, plan.ringPosF32.byteLength), USAGE_STORAGE_BUF | USAGE_COPY_DST_BUF, 'comp-ringpos');
    shells = growBuf(shells, Math.max(16, plan.shellsF32.byteLength), USAGE_STORAGE_BUF | USAGE_COPY_DST_BUF, 'comp-shells');
    device.queue.writeBuffer(frameU, 0, new Float32Array([w, h, plan.invGrid, 0]));   // FrameU: canvas + the dpr-corrected graticule period
    if (plan.panesF32.length) device.queue.writeBuffer(panes.buf, 0, plan.panesF32);
    if (plan.ringsF32.length) device.queue.writeBuffer(rings.buf, 0, plan.ringsF32);
    if (plan.ringPosF32.length) device.queue.writeBuffer(ringPos.buf, 0, plan.ringPosF32);
    if (plan.shellsF32.length) device.queue.writeBuffer(shells.buf, 0, plan.shellsF32);

    const streamsGen = ((panes.gen * 1000 + rings.gen) * 1000 + ringPos.gen) * 1000 + shells.gen;
    if (!group0 || group0Gen !== streamsGen) {
      group0 = device.createBindGroup({
        layout: pipes.l0,
        entries: [
          { binding: 0, resource: { buffer: frameU } },
          { binding: 1, resource: { buffer: panes.buf } },
          { binding: 2, resource: { buffer: rings.buf } },
          { binding: 3, resource: { buffer: ringPos.buf } },
        ], label: 'comp-g0',
      });
      group0Gen = streamsGen;
    }
    if (!shellGroup || shellGroupGen !== shells.gen) {
      shellGroup = device.createBindGroup({
        layout: pipes.lShell, entries: [{ binding: 0, resource: { buffer: shells.buf } }], label: 'comp-shells-g',
      });
      shellGroupGen = shells.gen;
    }

    // per-pane box streams + groups — cached by paneId, invalidated only when the buffer grows
    // or the capture texture changes identity (O2: steady-state frames allocate nothing)
    const frameBoxGroups: (GPUBindGroup | null)[] = plan.boxes.map((b) => {
      const paneId = frame.panes[b.pane].paneId;
      const entry = station!.get(b.texId);
      if (!entry) return null;                          // raced a drop between plan and now — skip the draw
      let g = boxBufs.get(paneId) ?? null;
      g = growBuf(g, Math.max(16, b.instF32.byteLength), USAGE_STORAGE_BUF | USAGE_COPY_DST_BUF, `comp-boxes:${paneId}`);
      boxBufs.set(paneId, g);
      device!.queue.writeBuffer(g.buf, 0, b.instF32);
      const cached = boxGroupCache.get(paneId);
      if (cached && cached.bufGen === g.gen && cached.tex === entry.texture) return cached.group;
      const group = device!.createBindGroup({
        layout: pipes!.lBoxes,
        entries: [{ binding: 0, resource: { buffer: g.buf } }, { binding: 1, resource: entry.texture.createView() }],
        label: `comp-boxes-g:${paneId}`,
      });
      boxGroupCache.set(paneId, { group, bufGen: g.gen, tex: entry.texture });
      return group;
    });

    const lk = plan.lookup === 'catmull' ? 1 : 0;
    const enc = device.createCommandEncoder({ label: 'comp-frame' });
    let pass = enc.beginRenderPass({
      colorAttachments: [{ view: accView!, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }],
    });

    for (const dd of plan.draws) {
      if (dd.kind === 'glass2b') {
        // splice: freeze the pane's backdrop SOURCE into snap, blur it, reopen and draw the
        // glass — the fixed 4-pass chain runs off the groups baked at ensureChain (O2).
        // The acc copy is the BASE in every case (I2b geometry payment): a pane only PARTLY
        // over the chart must frost the below-accumulation outside the chart's rect. A
        // 'chart' pane (§5.3 S3) then SPLATS the redirected chart's offscreen texture over
        // its placement rect — a setViewport render (the fullscreen triangle stretches
        // exactly onto the rect; sampling, because the chart texture is swapchain-format
        // (bgra8 on Metal) and copyTextureToTexture demands format equality with the rgba8
        // snap). WebGPU validates viewport ⊆ attachment, so a rect not fully inside the
        // canvas skips the splat (acc-only degrade — never reachable from the wired boot:
        // cells live inside the container; §5.4 style, never a throw). A null source (not
        // redirected / not ready / no geometry / no seam) falls back the same way.
        pass.end();
        const src = frame.panes[dd.pane]?.backdrop === 'chart' ? deps.chartBackdrop?.() ?? null : null;
        enc.copyTextureToTexture({ texture: acc! }, { texture: snap! }, [w, h]);
        if (src !== null) {
          const r = src.rect;
          const inBounds = r.x >= 0 && r.y >= 0 && r.w > 0 && r.h > 0 && r.x + r.w <= w && r.y + r.h <= h;
          if (inBounds) {
            const cp = enc.beginRenderPass({
              colorAttachments: [{ view: snapView!, loadOp: 'load', storeOp: 'store' }],
            });
            cp.setPipeline(pipes.blitToSnap);
            cp.setBindGroup(0, chartGroupFor(src.tex));
            cp.setViewport(r.x, r.y, r.w, r.h, 0, 1);
            cp.setScissorRect(r.x, r.y, r.w, r.h);
            cp.draw(3, 1, 0, 0);
            cp.end();
          }
        }
        for (const k of kawaseGroups) {
          const p = enc.beginRenderPass({ colorAttachments: [{ view: k.dstView, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }] });
          p.setPipeline(k.pipeDown ? pipes.kawaseDown : pipes.kawaseUp);
          p.setBindGroup(0, k.group);
          p.draw(3, 1, 0, 0);
          p.end();
        }
        pass = enc.beginRenderPass({
          colorAttachments: [{ view: accView!, loadOp: 'load', storeOp: 'store' }],
        });
        pass.setPipeline(pipes.glass[lk]);
        pass.setBindGroup(0, group0);
        pass.setBindGroup(1, glassGroup!);
        pass.draw(4, 1, 0, dd.pane);
      } else if (dd.kind === 'skin') {
        pass.setPipeline(pipes.skin[lk]);
        pass.setBindGroup(0, group0);
        pass.draw(4, 1, 0, dd.pane);
      } else if (dd.kind === 'shell') {
        pass.setPipeline(pipes.shell[lk]);
        pass.setBindGroup(0, group0);
        pass.setBindGroup(1, shellGroup);
        pass.draw(4, 1, 0, dd.shell);
      } else {
        const g = frameBoxGroups[dd.boxes];
        if (!g) continue;
        pass.setPipeline(pipes.boxes);
        pass.setBindGroup(0, group0);
        pass.setBindGroup(1, g);
        pass.draw(4, plan.boxes[dd.boxes].count, 0, 0);
      }
    }
    pass.end();

    // acc → swapchain (the swapchain view is per-frame by nature; the group is chain-cached)
    const bp = enc.beginRenderPass({
      colorAttachments: [{ view: ctx.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }],
    });
    bp.setPipeline(pipes.blit);
    bp.setBindGroup(0, blitGroup!);
    bp.draw(3, 1, 0, 0);
    bp.end();

    device.queue.submit([enc.finish()]);
    submits++;
  }

  function applySize(): void {
    if (!canvas) return;
    canvas.width = Math.max(1, Math.round(sizeCss.cw * sizeCss.dpr));
    canvas.height = Math.max(1, Math.round(sizeCss.ch * sizeCss.dpr));
  }

  /** Present ONE transparent frame — the ONLY thing that updates the placeholder canvas (a
   *  resize or an unconfigure never repaints it: without this present, the last composited
   *  skin lingers frozen over the DOM at rest — the L3 E2E disarm probe caught it). */
  function presentClear(): void {
    if (!device || !ctx || !configured) return;
    const enc = device.createCommandEncoder({ label: 'comp-clear' });
    const p = enc.beginRenderPass({
      colorAttachments: [{ view: ctx.getCurrentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }],
    });
    p.end();
    device.queue.submit([enc.finish()]);
    submits++;
  }

  // ── message routing ──
  // ── P5 SPATIAL — the resident spatial-texture store (§5) ────────────────────────────────────
  // A DIFFERENT lifetime class from the station: survives arm/disarm AND pool-flush (a parked
  // pane's texture outlives every skin rest-cycle); dies at device-loss / unregister / drop.
  // Exact-size (never bucket-rounded), mipLevelCount 2 where dimensions allow (bias ≤ +1 and
  // the LOD floor make two levels sufficient BY DESIGN; a 1×1 edge case gets 1).
  const spatialTex = new Map<string, { tex: GPUTexture; w: number; h: number; levels: number }>();

  function ensureSpatialTexture(paneId: string, w: number, h: number): { tex: GPUTexture; w: number; h: number; levels: number } | null {
    if (!device || !(w > 0) || !(h > 0)) return null;
    const cur = spatialTex.get(paneId);
    if (cur && cur.w === w && cur.h === h) return cur;
    if (cur) cur.tex.destroy();
    const levels = Math.min(2, 1 + Math.floor(Math.log2(Math.max(w, h))));
    const tex = device.createTexture({
      size: [w, h], format: 'rgba8unorm', mipLevelCount: levels,
      usage: USAGE_TEXTURE_BINDING | USAGE_COPY_DST_TEX | USAGE_RENDER_ATTACHMENT | USAGE_COPY_SRC,
      label: `spatial:${paneId}`,
    });
    const entry = { tex, w, h, levels };
    spatialTex.set(paneId, entry);
    return entry;
  }

  // L1 downsample: ONE fullscreen-triangle pass sampling the mip-0 view into the mip-1 view
  // (bilinear at half res ≡ the standard box mip pass; mip-level-scoped views keep the
  // subresource usage disjoint — the canonical WebGPU mipmap-generator shape). `dirty`
  // scissors the WRITE to the half-res rect (+1 texel guard) while the FULL viewport keeps
  // the uv mapping frame-true (the D4 ranged-refresh).
  function spatialL1Blit(entry: { tex: GPUTexture; w: number; h: number; levels: number }, dirty?: { x: number; y: number; w: number; h: number }): void {
    if (!device || entry.levels < 2) return;
    ensurePipelines();
    if (!pipes) return;
    const w1 = Math.max(1, entry.w >> 1), h1 = Math.max(1, entry.h >> 1);
    const enc = device.createCommandEncoder({ label: 'spatial-mip' });
    const pass0 = enc.beginRenderPass({
      colorAttachments: [{ view: entry.tex.createView({ baseMipLevel: 1, mipLevelCount: 1 }), loadOp: dirty ? 'load' : 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
      label: 'spatial-mip-pass',
    });
    pass0.setPipeline(pipes.blitToSnap);
    pass0.setBindGroup(0, device.createBindGroup({
      layout: pipes.lBlit,
      entries: [{ binding: 0, resource: entry.tex.createView({ baseMipLevel: 0, mipLevelCount: 1 }) }, { binding: 1, resource: pipes.sampler }],
      label: 'spatial-mip-src',
    }));
    if (dirty) {
      const x = Math.max(0, (dirty.x >> 1) - 1), y = Math.max(0, (dirty.y >> 1) - 1);
      const wS = Math.min(w1 - x, (dirty.w >> 1) + 2), hS = Math.min(h1 - y, (dirty.h >> 1) + 2);
      if (wS <= 0 || hS <= 0) { pass0.end(); device.queue.submit([enc.finish()]); return; }
      pass0.setScissorRect(x, y, wS, hS);
    }
    pass0.draw(3);
    pass0.end();
    device.queue.submit([enc.finish()]);
  }

  function route(m: CompToWorker): void {
    switch (m.type) {
      case 'comp/register': {
        if (registered) return;                        // duplicate register — ignore (chart-core stance)
        canvas = m.canvas;
        sizeCss = { cw: m.cw, ch: m.ch, dpr: m.dpr };
        applySize();
        ctx = canvas.getContext('webgpu');
        registered = ctx !== null;
        return;
      }
      case 'comp/resize': {
        if (!canvas) return;
        sizeCss = { cw: m.cw, ch: m.ch, dpr: m.dpr };
        applySize();
        return;                                        // acc re-ensures at the next frame; the configured swapchain follows the canvas size
      }
      case 'comp/arm': {
        if (!registered || !ctx || !device) return;
        if (cancelDisarm) { cancelDisarm(); cancelDisarm = null; }   // re-grab inside the grace window: stay configured (§2bis continuity)
        ensurePipelines();
        applySize();
        if (!configured) { ctx.configure({ device, format, alphaMode: 'premultiplied' }); configured = true; }
        armed = true;
        return;
      }
      case 'comp/disarm': {
        armed = false;
        presentClear();                                // the placeholder only updates on a PRESENT — this is the anti-ghost
        releaseChain();                                // interaction over — transient textures freed NOW (§16)
        releaseStreams();                              // review L3-F5: §16 "rest = 0 GPU bytes" is LITERAL — the
                                                       // frame/pane/ring/shell/box buffers (~12-60 KB) go too;
                                                       // gen/growBuf rebuilds lazily at the next armed frame (~µs)
        if (configured && !cancelDisarm) {
          cancelDisarm = defer(() => {                 // unconfigure AFTER the present reached the compositor
            cancelDisarm = null;
            if (!armed && configured && ctx) { ctx.unconfigure(); configured = false; }
          }, DISARM_UNCONFIGURE_MS);
        }
        return;
      }
      case 'comp/capture-in': {
        // review L3-F4: a rasterize resolving AFTER client.dispose() (a missed L4 abort) posts
        // post-unregister — ingesting would pin a multi-MB texture for the worker's lifetime
        // (nothing flushes it). Same EVERY-PAYLOAD-CLOSED discipline as the failed-state path.
        if (!registered) { m.capture.bitmap.close(); return; }
        station?.captureIn(m.capture);
        return;
      }
      case 'comp/capture-drop': {
        station?.drop(m.texId);
        return;
      }
      case 'comp/pool-flush': {
        station?.flush();
        return;
      }
      case 'comp/frame': {
        if (!registered || !armed) return;             // settle races are normal — silent drop
        executeFrame(m.frame);
        return;
      }
      case 'comp/spatial-adopt': {
        // The LIFT path (§5): DMA the grab-time capture's CONTENT sub-rect (top-left of the
        // bucket-rounded station texture) into residency — zero re-raster at event time.
        // A missing texId (raced drop / LRU) is §5.4 not-ready-is-NORMAL: warn, the quad
        // rides material-mode until a spatial-in lands.
        const src = station?.get(m.texId);
        if (!src || !device) { warn('bad-frame', `spatial-adopt: texId ${m.texId} not resident (pane ${m.paneId})`); return; }
        // extent clamped to the STATION texture dims (seal p1 defense-in-depth: the producer
        // owns sizes, but an oversized claim must degrade to a partial copy, never a GPU
        // validation error — §5.4 material-mode covers the gap until the next full write).
        const cw2 = Math.min(m.w, src.texture.width ?? m.w), ch2 = Math.min(m.h, src.texture.height ?? m.h);
        const entry = ensureSpatialTexture(m.paneId, m.w, m.h);
        if (!entry) return;
        const enc = device.createCommandEncoder({ label: 'spatial-adopt' });
        enc.copyTextureToTexture({ texture: src.texture, origin: { x: 0, y: 0 } }, { texture: entry.tex }, [cw2, ch2]);
        device.queue.submit([enc.finish()]);
        spatialL1Blit(entry);
        return;
      }
      case 'comp/spatial-in': {
        // The RE-CAPTURE/restore path (§5/§9): full write (fresh raster) or a D4 dirty
        // sub-write; L1 refreshes full or scissored to the half-res dirty rect.
        if (!device) { m.bitmap.close(); return; }
        if (m.dirty) {
          const entry = spatialTex.get(m.paneId);
          // a dirty write against a missing/resized target is stale advice — drop it (the
          // producer's next full write re-seeds); never under-paint with a mismatched base.
          if (!entry || entry.w !== m.w || entry.h !== m.h) { m.bitmap.close(); return; }
          const dx = Math.max(0, Math.min(entry.w - 1, m.dirty.x | 0));
          const dy = Math.max(0, Math.min(entry.h - 1, m.dirty.y | 0));
          const dw = Math.max(0, Math.min(entry.w - dx, m.dirty.w | 0));
          const dh = Math.max(0, Math.min(entry.h - dy, m.dirty.h | 0));
          if (dw > 0 && dh > 0) {
            device.queue.copyExternalImageToTexture(
              { source: m.bitmap, origin: { x: 0, y: 0 } },
              { texture: entry.tex, origin: { x: dx, y: dy }, premultipliedAlpha: true, colorSpace: 'srgb' },
              [Math.min(dw, m.bitmap.width), Math.min(dh, m.bitmap.height)],
            );
            spatialL1Blit(entry, { x: dx, y: dy, w: dw, h: dh });
          }
          m.bitmap.close();
          return;
        }
        const entry = ensureSpatialTexture(m.paneId, m.w, m.h);
        if (!entry) { m.bitmap.close(); return; }
        device.queue.copyExternalImageToTexture(
          { source: m.bitmap, origin: { x: 0, y: 0 } },
          { texture: entry.tex, premultipliedAlpha: true, colorSpace: 'srgb' },
          [Math.min(m.w, m.bitmap.width), Math.min(m.h, m.bitmap.height)],
        );
        m.bitmap.close();
        spatialL1Blit(entry);
        return;
      }
      case 'comp/spatial-drop': {
        const entry = spatialTex.get(m.paneId);
        if (entry) { entry.tex.destroy(); spatialTex.delete(m.paneId); }
        return;
      }
      case 'comp/unregister': {
        armed = false;
        if (cancelDisarm) { cancelDisarm(); cancelDisarm = null; }
        try { presentClear(); } catch { /* teardown best-effort */ }
        // synchronous terminal teardown: the present may or may not reach the compositor
        // before unconfigure — unregister's product use is pane/page teardown where L4 removes
        // the placeholder element anyway (documented in the L4 boundary)
        if (configured && ctx) { try { ctx.unconfigure(); } catch { /* already gone */ } configured = false; }
        releaseChain();
        releaseStreams();
        station?.flush();
        for (const e of spatialTex.values()) e.tex.destroy();   // P5: residency ends WITH the compositor, never with a rest-cycle
        spatialTex.clear();
        canvas = null; ctx = null; registered = false;
        return;
      }
    }
  }

  return {
    handle(m) {
      if (state === 'failed') {
        // WebGPU unavailable is terminal, but the client is a pure transport with NO comp-channel
        // failure signal (comp/lost fires on device LOSS, not on a null acquisition), so it keeps
        // relaying the sealed controller's captures. Each carries a TRANSFERRED bitmap that pins
        // memory until close() — an unbounded leak over the session. Close it here, the same
        // EVERY-PAYLOAD-CLOSED discipline as the ensureDevice drain (which only covers the
        // captures ALREADY queued at the moment of failure — this is the after-failure case).
        if (m.type === 'comp/capture-in') m.capture.bitmap.close();
        if (m.type === 'comp/spatial-in') m.bitmap.close();           // P5: EVERY-PAYLOAD-CLOSED, after-failure case
        return;
      }
      if (state !== 'ready') { queue.push(m); void ensureDevice(); return; }
      try { route(m); } catch { /* per-message isolation — a throwing frame/capture never kills the worker */ }
    },
    // P5 SPATIAL — the reverse cross-family seam (the chartBackdrop mirror): the CHART
    // family's panequad resolves a lifted pane's resident texture here, same device, same
    // worker. null = not resident (adopt in flight / dropped / device-loss window) — the
    // quad rides material-mode (§5.4 not-ready is NORMAL).
    spatialTexOf: (paneId: string) => spatialTex.get(paneId)?.tex ?? null,
    debug: () => ({
      state, registered, armed, queued: queue.length,
      submits, chainAlive: acc !== null, stationBytes: station ? station.heldBytes() : 0,
      spatialCount: spatialTex.size, spatialBytes: [...spatialTex.values()].reduce((s, e) => s + e.w * e.h * 4 + (e.levels > 1 ? (e.w >> 1) * (e.h >> 1) * 4 : 0), 0),
    }),
  };
}
