// src/chart-3d/webgpu/renderer.ts — the WebGPU candle+overlay renderer (replaces the WebGL2 renderer.js). Owns the
// pipelines, the static box geometry, the cached per-stream vertex buffers, the uniform + vertex arenas, and the
// single dynamic-offset uniform bind group. Records ONE render pass per frame between beginFrame()/endFrame()
// (design §1c); the 8 draw methods keep the SAME signatures as the GL renderer so mode3d.js only adds the frame
// bracketing. Premultiplied/​MSAA/depth + cull/winding all live in the pipelines (pipelines.js).
//
// SHARED-DEVICE SPLIT (drop-SVG PHASE A1): one page wants ONE GPUDevice + ONE pipeline set rendering MANY canvases
// (DESIGN-display §7.6, the OffscreenCanvas worker). So `createRenderer` factors into:
//   • createGpuShared(device, fmt) — the DEVICE-level half: the compiled pipelines + the static geometry (box geo,
//     intro-FX quad templates, the line-expand corner template). Built ONCE per device, shared by every canvas.
//   • createCanvasRenderer(shared, surface) — the PER-CANVAS half: the cached vertex streams, the uniform/vertex
//     arenas, the dynamic-offset bind group, the per-canvas FX targets (fire/backdrop/tunnel/post), the frame
//     state, and the draw methods (they close over BOTH halves). One per chart canvas.
// `createRenderer(device, surface)` stays a thin wrapper composing the two (and disposing both) → BYTE-IDENTICAL to
// the pre-split single-canvas renderer (same creation order, same writes, same draws — the regression net).
//
// Buffer strategy (design §1c, the write-aliasing fix): NORMAL frames write the cached streams ≤ once (each
// stream drawn once/frame → no alias); MORPH frames (beginFrame({transient:true})) bump-allocate every upload
// from the vertex arena (draw()+drawFading() and a family's src+tgt packs each land at a distinct offset).
// Uniforms ALWAYS bump from the uniform arena (per-range colours differ) → dynamic offset per draw.

import { buildBoxGeometry, INDEX_COUNT, QUAD_INDICES, FRONT_INDEX_OFFSET, WICK_INDEX_OFFSET, OTICK_INDEX_OFFSET, CTICK_INDEX_OFFSET } from '../box-geometry.ts';
import { INSTANCE_FLOATS, MAX_INSTANCES, INSTANCE_STRIDE_BYTES } from '../../chart-render/instance-buffer.ts';
import { LINE_EXPAND_CORNERS, COLUMN_CORNERS, COLUMN_VERT_COUNT, TUBE_FLOATS, SHADOW_ALPHA } from '../overlay-geometry.ts';
import { buildPipelines } from './pipelines.ts';
import type { FlatKey } from './pipeline-descriptors.ts';
import { SCENE_SHAPE_INST_FLOATS, SCENE_SEG_INST_FLOATS, SCENE_MESH_INST_FLOATS } from './pipeline-descriptors.ts';   // stride per-instance : source unique (T7.c/T7.d)
import { makeGrowBuffer, makeUniformArena, makeVertexArena } from './buffers.ts';
import { createEngineTextAtlas, dprQuantize } from './text/glyph-atlas.ts';
import type { TextFace } from './text/glyph-atlas.ts';
import { createTextPacker, prebakeChartChrome } from './text/text-emitter.ts';
import { atlasMeasure, estimateWidthPx, MONO_ADVANCE_EM, UI_ADVANCE_EM } from './text/text-metric.ts';
import type { TextLabel } from './text/text-emitter.ts';
import type { Camera } from '../camera.ts';

const align4 = (n: number) => (n + 3) & ~3;
const TUBE_COV_BAND = 0.10;   // covRamp smoothstep span (df) — matches the GL drawTube (design parity)

/**
 * Clamp an integer device-px rect to a color attachment [0..W]×[0..H] so an out-of-bounds rect can't throw at
 * setScissorRect/setViewport. `|0` truncates to int (a no-op on the solver's contractual integers). PURE + node-tested
 * — shared by setClip + setRegion (F4 region). Two adjacent SEAMLESS cells share an integer edge, so clampRect on an
 * in-bounds rect is the IDENTITY ⇒ no re-rounding, no seam (design §10.1: region receives integers, never re-rounds).
 * @param {number} x @param {number} y @param {number} w @param {number} h @param {number} W @param {number} H
 * @returns {{x:number,y:number,w:number,h:number}}
 */
export function clampRect(x: number, y: number, w: number, h: number, W: number, H: number) {
  const cx = Math.max(0, Math.min(x | 0, W));
  const cy = Math.max(0, Math.min(y | 0, H));
  return { x: cx, y: cy, w: Math.max(0, Math.min(w | 0, W - cx)), h: Math.max(0, Math.min(h | 0, H - cy)) };
}
// A2a-1 §1.3: per-range ring centroids (mean a_center, in the PACK'S OWN space — data-space in production,
// pixel-space for the legacy/morph producers) cached on the pack. Refreshed by drawTube on the SAME dirty
// lifecycle as the VBO upload — BEFORE vPack consumes the flag, and NOT df-gated (a flat-frame upload would
// otherwise consume `dirty` and leave STALE centroids for the first tilt frame). A worker-cloned pack
// arrives with `sortCenters` null and rebuilds lazily; the buffer is grown once and reused (zero
// steady-state allocation). Pure per-pack math — no renderer state.
function tubeSortCenters(pack: any) {
  const K = pack.ranges.length;
  let c: Float32Array = pack.sortCenters;
  if (!c || c.length < K * 2) { c = new Float32Array(K * 2); pack.sortCenters = c; }
  const buf = pack.buf;
  for (let i = 0; i < K; i++) {
    const r = pack.ranges[i];
    let sx = 0, sy = 0, o = r.first * TUBE_FLOATS;
    for (let n = 0; n < r.count; n++, o += TUBE_FLOATS) { sx += buf[o]; sy += buf[o + 1]; }
    c[i * 2] = sx / r.count; c[i * 2 + 1] = sy / r.count;
  }
}

// intro-FX per-instance float counts — MUST match the geometry/pipeline modules (the cached-stream strides below).
const PARTICLE_FLOATS = 7;   // x,y,size,r,g,b,alpha — MUST match particles.js PARTICLE_INSTANCE_FLOATS + pipelines.js particleInst
const TRAIL_FLOATS = 11;     // p0.xy, p1.xy, w, rgb, alpha, u0, u1 — MUST match pipelines.js trailInst (stride 44)
const RING_FLOATS = 8;       // center.xy, radius, thick, rgb, alpha — MUST match pipelines.js ringInst (stride 32); the ring reuses the particle unit quad

/** The surface format config buildPipelines needs (every canvas on a device shares it — the preferred format + MSAA + depth). */
type GpuFormat = { format: GPUTextureFormat; sampleCount: number; depthFormat: GPUTextureFormat };
/** The per-canvas render targets a canvas renderer draws into (+ the format, for the lazy post target). `hasMsaa` is
 *  the per-frame flat/relief signal beginFrame reads; `targetSize` the render-target dims (survives a released 4×). */
type RenderSurface = GpuFormat & { colorTexture: () => GPUTexture; depthTexture: () => GPUTexture; currentTexture: () => GPUTexture; hasMsaa: () => boolean; targetSize: () => { width: number; height: number };
  /** TEXT-UNIFY S-B.2 — the last resize's dpr (Surface.dpr). OPTIONAL structurally so
   * the node-test mock surfaces stay valid; absent ⇒ the text verb bakes at 1 (the
   * real Surface always provides it). */
  dpr?: () => number };

/**
 * DEVICE-level half: compile every pipeline ONCE + build the static geometry ONCE. Shared by every canvas renderer
 * on this device (DESIGN-display §7.6 — one device per page). `fmt` carries the canvas format/sampleCount/depthFormat
 * (identical across a page's canvases). Any `RenderSurface` (or the {format,sampleCount,depthFormat} the worker holds)
 * satisfies it. dispose() frees the static buffers (idempotent); the pipelines/layouts/modules are GC'd with the device.
 */
export function createGpuShared(device: GPUDevice, fmt: GpuFormat) {
  const pipelines = buildPipelines(device, fmt.format, fmt.sampleCount, fmt.depthFormat);

  // ── static box geometry: interleave sel(3)+faceId(1)+part(1) → stride-20 vertex buffer + uint16 index ──
  const geo = buildBoxGeometry();
  const staticData = new Float32Array(geo.vertCount * 5);
  for (let v = 0; v < geo.vertCount; v++) {
    staticData[v * 5] = geo.sel[v * 3]; staticData[v * 5 + 1] = geo.sel[v * 3 + 1]; staticData[v * 5 + 2] = geo.sel[v * 3 + 2];
    staticData[v * 5 + 3] = geo.faceId[v]; staticData[v * 5 + 4] = geo.part[v];
  }
  const staticBuf = device.createBuffer({ size: staticData.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, label: 'box-static' });
  device.queue.writeBuffer(staticBuf, 0, staticData);
  const idxBuf = device.createBuffer({ size: align4(geo.index.byteLength), usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST, label: 'box-index' });
  device.queue.writeBuffer(idxBuf, 0, geo.index);

  // ── intro-FX particle billboard: a static unit quad (2 tris, 6 verts in [-1,1]²); per-instance data streams below ──
  const particleQuadData = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);
  const particleQuadBuf = device.createBuffer({ size: particleQuadData.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, label: 'particle-quad' });
  device.queue.writeBuffer(particleQuadBuf, 0, particleQuadData);

  // ── intro-FX trail (glowing polyline) static quad: along {0,1} × across {-1,1}; per-segment data streams below ──
  const trailQuadData = new Float32Array([0, -1, 1, -1, 1, 1, 0, -1, 1, 1, 0, 1]);
  const trailQuadBuf = device.createBuffer({ size: trailQuadData.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, label: 'trail-quad' });
  device.queue.writeBuffer(trailQuadBuf, 0, trailQuadData);
  // ── GPU line-expand static template: the 18-vertex (along,side,zFrac,faceFlag) cap+walls; per-segment instances stream below ──
  const lineExpandCornerBuf = device.createBuffer({ size: LINE_EXPAND_CORNERS.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, label: 'line-expand-corners' });
  device.queue.writeBuffer(lineExpandCornerBuf, 0, LINE_EXPAND_CORNERS);
  // ── P2 column static template: the 30-vertex (sx,sy,sz,faceFlag) box (front cap + 4 walls); per-column instances stream below ──
  const columnCornerBuf = device.createBuffer({ size: COLUMN_CORNERS.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST, label: 'column-corners' });
  device.queue.writeBuffer(columnCornerBuf, 0, COLUMN_CORNERS);

  let disposed = false;
  return {
    device, pipelines, staticBuf, idxBuf, particleQuadBuf, trailQuadBuf, lineExpandCornerBuf, columnCornerBuf,
    dispose() {
      if (disposed) return;
      disposed = true;
      staticBuf.destroy(); idxBuf.destroy(); particleQuadBuf.destroy(); trailQuadBuf.destroy(); lineExpandCornerBuf.destroy(); columnCornerBuf.destroy();
      // pipelines / bind group layouts / shader modules have no destroy() — released by GC + device.destroy()
    },
  };
}

export type GpuShared = ReturnType<typeof createGpuShared>;

/**
 * PER-CANVAS half: the cached streams + arenas + dynamic-offset bind group + the per-canvas FX targets + the draw
 * methods (they close over `shared` for the pipelines/static geometry). One per chart canvas; `surface` is THIS
 * canvas's render targets. `shared` MUST have been built with the SAME format/sampleCount/depthFormat as `surface`.
 */
// P5 SPATIAL — the entry-injected resident-texture lookup (the chartBackdrop seam, mirrored:
// the CHART family samples a COMPOSITOR-owned texture, same device, same worker). null =
// not resident (adopt in flight / device-loss window / the LOCAL renderer path) — the quad
// draws in flat-accent MATERIAL mode instead (§5.4: never invisible because a capture is late).
export type SpatialTexOf = (paneId: string) => GPUTexture | null;

export function createCanvasRenderer(shared: GpuShared, surface: RenderSurface, spatialTexOf?: SpatialTexOf) {
  const { device, pipelines, staticBuf, idxBuf, particleQuadBuf, trailQuadBuf, lineExpandCornerBuf, columnCornerBuf } = shared;

  // ── cached vertex streams (NORMAL frames). Each is written ≤ once per frame; a 2nd write of the SAME stream
  //    in one frame is auto-rerouted to the vertex arena (see `written` below) so a mid-pass GrowBuffer grow can
  //    never destroy a buffer an earlier-recorded draw in the SAME pass already bound (leak-audit finding 7).
  //    STREAM_SPECS is the SINGLE source of each family's initial size + label: the base set (below) is built from
  //    it eagerly (byte-identical to the old literal), and a region CELL lazily mints the SAME families from it on
  //    first use (makeStream), so the per-cell cache (F4 region) and the base can never drift. ──
  const V = GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST;
  const STREAM_SPECS: Record<string, { bytes: number; label: string }> = {
    candle: { bytes: MAX_INSTANCES * INSTANCE_STRIDE_BYTES, label: 'candle-inst' },
    'tri-list': { bytes: 4096, label: 'tri-list' },
    footprint: { bytes: 4096, label: 'footprint' },
    tube: { bytes: 4096, label: 'tube' },
    slab: { bytes: 4096, label: 'slab' },
    dots: { bytes: 4096, label: 'dots' },
    tri: { bytes: 4096, label: 'tri' },
    column: { bytes: 4096, label: 'column' },   // P2 column per-instance stream (xCenter, yA, yB)
    box: { bytes: 4096, label: 'box' },          // P2 box per-instance stream (x0, x1, yT, yB, z) — the VPVR/Renko/P&F arbitrary rect
    sceneShape: { bytes: 4096, label: 'scene-shape-inst' },   // P3-T3.b1 flux scene shapes (9 f32/instance, grows)
    sceneSeg: { bytes: 4096, label: 'scene-seg-inst' },       // P3-T3.b1 flux scene segments (6 f32/instance)
    sceneTex: { bytes: 4096, label: 'scene-tex-inst' },       // P3-T3.b2 flux scene textured quads (10 f32/instance — glyph runs/image/svg)
    sceneTexExt: { bytes: 4096, label: 'scene-tex-ext-inst' }, // T5V.a quads vidéo texture_external (MÊME layout 10 f32 — un quad/vidéo, stable ⇒ 'skip')
    text: { bytes: 4096, label: 'text-inst' },                 // TEXT-UNIFY S-A engine chrome text (10 f32/instance — the sceneTexInst layout; one stream per page via streamKey)
    sceneMeshVerts: { bytes: 4096, label: 'scene-mesh-verts' }, // P3-T3.b2 sommets de paths tessellés (2 f32/sommet, ear-clip au compile)
    sceneMesh: { bytes: 4096, label: 'scene-mesh-inst' },       // P3-T3.b2 instances de mesh (4 slots/instance)
    panequad: { bytes: 1024, label: 'panequad-inst' },          // P5 spatial panes (24 f32/quad, N ≤ 8 — full re-upload per frame)
    particle: { bytes: 2048 * 28, label: 'particle-inst' },   // intro-FX billboards (grows as needed)
    trail: { bytes: 1024 * 44, label: 'trail-inst' },         // intro-FX glowing polyline segments
    ring: { bytes: 64 * 32, label: 'ring-inst' },             // intro-FX expanding shockwave / halo rings
  };
  type StreamSet = Record<string, ReturnType<typeof makeGrowBuffer>>;
  const makeStream = (key: string) => { const spec = STREAM_SPECS[key] || { bytes: 4096, label: key }; return makeGrowBuffer(device, spec.bytes, V, spec.label); };
  const streams: StreamSet = {};   // the BASE cell (no-region path) + the always-full-screen FX streams — eager (byte-identical to the old literal)
  for (const k in STREAM_SPECS) streams[k] = makeStream(k);
  const uarena = makeUniformArena(device, 'uniform-arena');
  const varena = makeVertexArena(device, 'vertex-arena');

  // ── the single dynamic-offset uniform bind group (rebuilt when the arena grows) ──
  const makeBindGroup = (buffer: GPUBuffer) => device.createBindGroup({
    layout: pipelines.bindGroupLayout, entries: [{ binding: 0, resource: { buffer, offset: 0, size: uarena.blockSize } }],
  });
  let bindGroup = makeBindGroup(uarena.buffer);
  uarena.onGrow = (b) => { bindGroup = makeBindGroup(b); for (const lr of dotsLutRes.values()) lr.bind = null; };   // §3.4: the dots-LUT binds reference the arena buffer too

  // ── doom-fire (phoenix): a low-res R8 heat texture rewritten each frame from the CPU automaton (doom-fire) +
  //    a NEAREST sampler (the pixelation) + a tiny uniform (the reveal fade). The bind group is (re)built when the
  //    grid dims change (typically once). Drawn FIRST/frame as the background the candles rise through. ──
  const fireSampler = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest', label: 'doomfire-nearest' });
  const fireUBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'doomfire-u' });
  const fireU = new Float32Array(4);
  let fireTex: GPUTexture | null = null, fireTexW = 0, fireTexH = 0, fireBind: GPUBindGroup | null = null;
  // DP-5 P5 — heatmap resources: the r32float value texture (textureLoad — unfilterable; manual
  // bilinear in-shader), the rgba8 LUT (filtered, keyed by spec.lutId — review F9), one 144B
  // uniform, one bind group. The value texture re-uploads only when the pack VERSION moves (a
  // camera frame re-uploads 0 bytes; a version move is a FULL upload — the ranged column seam
  // was removed as dead, see ensureLattice's F8 note). ONE heat draw per frame
  // (writeBuffer-before-draw is safe exactly like the backdrop).
  const heatUBuf = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'heat-u' });   // 144→160: + the D16 strm vec4
  const heatU = new Float32Array(40);
  let heatTex: GPUTexture | null = null;
  let heatTexW = 0, heatTexH = 0, heatVersion = -1;
  // D16 streaming stash: the (gridId, writes) upload gate + the incremental cursor (F8:
  // per-grid identity — the global version counter aliases across grids). −1 = no grid yet.
  let latticeGridId = -1, latticeWrites = -1, latticeAppended = 0;
  let heatLutTex: GPUTexture | null = null;
  let heatLutId: number | null = null;                     // the resident LUT's stable id (spec.lutId — review F9: id-keyed, never byte-identity)
  let heatSampler: GPUSampler | null = null;
  let heatBind: GPUBindGroup | null = null;
  // D14 (§6.9) — the POLAR view of the SAME lattice (heat + surface + polar: ONE texture,
  // three views). Its uniform buffer is LAZY (128 B — minted on the first polar draw so the
  // at-rest byte pin never moves for charts that never go polar).
  let polarBind: GPUBindGroup | null = null;
  let polarUBuf: GPUBuffer | null = null;
  const polarU = new Float32Array(32);
  // §3.4 color-by-z — the dots3d LUT residents, ID-KEYED (color-by-z p1 F2), never shared with
  // heat's resident (a heat repaint must not recolor a scatter). drawMainFaded issues up to TWO
  // dots3d draws per pass (src + tgt of a line-3D↔scatter-3D morph) with DIFFERING ids (−1 =
  // the 1×1 WHITE fallback for flag-off joins vs a ramp). The heat-style destroy-on-change
  // single resident (safe there: one heat draw per pass) would free a texture an already-
  // recorded bind group references — a submit-time validation error — and would thrash
  // create/destroy on every alternating frame of the fade. The id space is the palette registry
  // + WHITE (−1): a handful of ≤1 KiB textures, resident until evict/dispose. Same id ⇒ same
  // bytes (the heatLutFor memo contract) — an entry never re-uploads. A resident's bind
  // references the ARENA buffer and is invalidated ONLY by arena growth (onGrow nulls every
  // map bind; a different LUT is a different RESIDENT, never a mutation of this one) —
  // re-minted lazily after the push, so it always rides the current buffer.
  const dotsLutRes = new Map<number, { tex: GPUTexture; bind: GPUBindGroup | null }>();
  let dotsLutSampler: GPUSampler | null = null;
  // P9 surface — shares the value/LUT textures above; its own uniform + bind + index buffer
  // (the indexed shared-vertex grid: 6 indices per cell, rebuilt only when dims change).
  const surfUBuf = device.createBuffer({ size: 176, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'surface-u' });   // mat4 + 7×vec4 = 44 f32, exact (160→176: + the D16 strm vec4 — LIVE bytes this time, unlike the pre-P5+P9 dead pad)
  const surfU = new Float32Array(44);
  let surfaceBind: GPUBindGroup | null = null;
  let surfIndexBuf: GPUBuffer | null = null;
  let surfIndexCount = 0, surfIndexW = 0, surfIndexH = 0;
  // image marks ("pictures"): per-mark texture + uniform buffer + bind group, keyed by mark id
  // (several marks per frame ⇒ per-mark ubufs — a shared writeBuffer would last-write-win).
  // version-keyed (NOT bitmap-identity): the worker transport structured-clones frames, so the
  // same logical bitmap arrives as a fresh object every full frame — the facade bumps `version`
  // only on a real image change.
  const imageMarks = new Map<string, { tex: GPUTexture; version: number; ubuf: GPUBuffer; u: Float32Array<ArrayBuffer>; bind: GPUBindGroup }>();
  let imageSampler: GPUSampler | null = null;
  // backdrop: a full-screen gradient/tint (top RGBA + bot RGBA + global alpha) — the reusable sky/dim. 48B uniform.
  const backdropUBuf = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'backdrop-u' });
  const backdropU = new Float32Array(12);
  let backdropBind: GPUBindGroup | null = null;
  // tunnel: the wormhole — a full-screen procedural tunnel (centre/aspect/fade + spin/scroll/K/spiral + holeR/vignette). 48B uniform.
  const tunnelUBuf = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'tunnel-u' });
  const tunnelU = new Float32Array(12);
  let tunnelBind: GPUBindGroup | null = null;
  // POST pass (opt-in screen-space chroma/scanlines/tint/vignette): the scene resolves to an offscreen single-sample
  // texture (postTex), then a full-screen quad composites it to the swapchain. Off (postParams null) → the scene resolves
  // straight to the swapchain as before (mode3d + every non-post intro byte-identical). 48B uniform; bind group rebuilt on resize.
  const postSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', label: 'post-linear' });
  const postUBuf = device.createBuffer({ size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'post-u' });
  const postU = new Float32Array(12);
  let postTex: GPUTexture | null = null, postTexW = 0, postTexH = 0, postBind: GPUBindGroup | null = null, postParams: any = null;
  // §5.3 chart-under-glass REDIRECT (P4-depth S3): while ON, every frame (relief OR flat) lands in
  // postTex and reaches the swapchain through the post pass at AMOUNT 0 — the shader's documented
  // pixel-identical pass-through — so the compositor family can SAMPLE the scene (backdropTexture)
  // on the same device. OFF = the shipped paths byte-untouched (the flag only ever adds a branch).
  let redirected = false;
  // FRESHNESS BARRIER (seal p1 MED): postFresh ⇔ postTex holds the LATEST rendered frame — set
  // when a frame lands in postTex (redirect OR post-FX path), cleared when one lands swapchain-
  // direct (postTex is then stale vs the screen) or postTex dies (evict/dispose). Without it, an
  // AT-REST chart (I-LM3: rest = 0 frames) served the previous redirect session's LAST frame —
  // the frost showed an OLD view for the whole gesture. Stale now degrades to the documented
  // null → acc fallback instead; a repaint nudge alongside redirect ON is the wiring's job
  // (workspace-skin seam doc) and live charts self-heal in one tick either way.
  let postFresh = false;
  let frameInPost = false;                       // latched at beginFrame (the target decision), applied at endFrame

  const block = new Float32Array(64);   // one 256B uniform-block scratch (reused; writeBuffer copies synchronously)
  const written = new Set<string>();             // cached stream keys written THIS frame (a repeat reroutes to the arena)
  // ── the A2a-2 §2.6 RE-BIND seam: the binding each vData/vPack call returned THIS frame, keyed by SOURCE
  //    IDENTITY (the candle Float32Array / the pack object — NOT the streamKey). A same-source re-bind (the
  //    shadow re-draws) returns the recorded binding — cached OR arena — with zero writes/reroutes, in EVERY
  //    frame kind (arena slices are bump-allocated, never overwritten within a frame; no producer mutates a
  //    source between two binds of one frame). The record carries the bound floatCount and the fast path
  //    requires the re-bind's count ≤ it — a GROWN same-source re-bind (no caller today) falls through and
  //    re-pushes fresh bytes instead of binding a slice that never held them. Different sources on one
  //    streamKey keep the alias-guard reroute (slabs+bandEdges on 'slab', multi-pane columns on 'column').
  //    ONE persistent Map, .clear()ed at beginFrame AND setRegion (garbage-less; cell-local fast path). ──
  const boundSources = new Map<object, { buffer: GPUBuffer; offset: number; floatCount: number }>();
  // ── region (F4): the liquid layout splits the canvas into CELLS, each an integer device-px rect + its OWN cached
  //    stream set (the Map<cellId, streams>), so the S5 skip survives N-cell live splits — cell B's candle draw uses
  //    the CELL's 'candle' buffer, not cell A's, so it never collides on the shared `written` key and reroutes to the
  //    arena (which would re-upload ≤320 KB × (N−1)/frame and kill the skip). With NO region the base `streams`/`written`
  //    are the single active set ⇒ byte-identical to the pre-region path. `activeStreams`/`activeWritten` point at the
  //    set vData/vPack write into; setRegion repoints them per cell, beginFrame + region-teardown reset them to base. ──
  type Cell = { rect: { x: number; y: number; w: number; h: number }; streams: StreamSet; written: Set<string> };
  const cells = new Map<string, Cell>();
  let activeStreams: StreamSet = streams;
  let activeCellRect: { x: number; y: number; w: number; h: number } | null = null;   // P6 S6: the ACTIVE region cell's clamped rect (null = base) — setClip's translate/intersect anchor
  let activeWritten: Set<string> = written;
  let encoder: GPUCommandEncoder | null = null;
  let pass: GPURenderPassEncoder | null = null;
  let transient = false, disposed = false;
  let flatMode = false;   // beginFrame: flatMode = !surface.hasMsaa() — the ONE flat/relief signal (the attachment + `pick` + F-c2's painter order all read it, never β). Eager MSAA-4 (F-c1) ⇒ always false ⇒ the current render.
  // ── F-c pipeline selector: a FLAT frame (no 4× MSAA) binds the msaa:1 NO-depth `flat1x` twin (§7.3/D2-f, analytic
  //    AA carries the edges); else the main (F-a/F-b df/dp) selection is returned untouched. At `!flatMode` — the F-c1
  //    eager-MSAA default — this is the IDENTITY (byte-identical); F-c2 flips the surface policy so flatMode goes true.
  const pick = (main: GPURenderPipeline, k: FlatKey): GPURenderPipeline => (flatMode ? pipelines.flat1x[k] : main);

  // POST target: render the scene to an offscreen single-sample texture (sized to the swapchain) so the post pass can
  // sample it. (Re)built only when the swapchain size changes. Reuses the fire bind group layout (uniform+texture+sampler).
  // Sized through targetSize() — NOT colorTexture(): the 4× colour is null at flatMode (F-c3 deep rest), and the S3
  // redirect needs the target there too; targetSize returns the same dims on the MSAA path (byte-neutral).
  function ensurePostTarget() {
    const ct = surface.targetSize();
    if (postTex && postTexW === ct.width && postTexH === ct.height) return;
    if (postTex) postTex.destroy();
    postTex = device.createTexture({ size: [ct.width, ct.height], format: surface.format, sampleCount: 1, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING, label: 'post-src' });
    postTexW = ct.width; postTexH = ct.height;
    postBind = device.createBindGroup({
      layout: pipelines.fireBindGroupLayout,
      entries: [{ binding: 0, resource: { buffer: postUBuf } }, { binding: 1, resource: postTex.createView() }, { binding: 2, resource: postSampler }],
    });
  }

  function beginFrame(opts?: { transient?: boolean; post?: any }) {
    transient = !!(opts && opts.transient);
    postParams = (opts && opts.post) || null;   // opt-in screen-space POST pass (glitch/hologram); null → resolve straight to the swapchain (mode3d unchanged)
    flatMode = !surface.hasMsaa();   // F-c: no 4× allocated ⇒ the flat default (msaa:1 + NO depth + painter's order). Eager MSAA-4 (F-c1) ⇒ false ⇒ the current MSAA path unchanged.
    uarena.reset();
    varena.reset();        // reset every frame so the "2nd write → arena" reroute (vData/vPack) is always valid, not only in morph frames
    written.clear();
    boundSources.clear();  // the §2.6 seam is frame-scoped (a stale binding must never cross a frame — the arena resets above)
    for (const cell of cells.values()) cell.written.clear();   // each region cell's per-frame write-guard resets too (no region → no-op)
    activeStreams = streams; activeWritten = written; activeCellRect = null;           // every frame starts at the BASE cell (no-region path / FX after the cell loop)
    encoder = device.createCommandEncoder({ label: 'chart3d' });
    if (flatMode) {
      // FLAT default (F-c): a swapchain-DIRECT single-sample colour attachment — NO resolveTarget, NO depth. Occlusion
      // is painter's order (draw-frame's flat family sequence, F-c2) + analytic coverage AA (§7.2/§7.3). `post` is
      // UNREACHABLE here — the intro FX hold the 4× surface, so hasMsaa ⇒ !flatMode (§2 gotcha) — so no offscreen branch.
      // Defensively drop postParams (F-c2 NIT, now that flatMode goes live): the flat branch skips ensurePostTarget, so
      // a contract violation must NOT let endFrame drive the post pass through a stale/null postBind — a graceful no-op.
      // The S3 REDIRECT is the one exception: the flat scene renders INTO postTex (still single-sample, no depth) and
      // endFrame's identity composite carries it to the swapchain — the §5.3 offscreen promise on the flat default.
      postParams = null;
      let flatView: GPUTextureView;
      if (redirected) { ensurePostTarget(); flatView = postTex!.createView(); frameInPost = true; }
      else { flatView = surface.currentTexture().createView(); frameInPost = false; }
      pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: flatView,
          clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store',   // TRANSPARENT clear → the 2D SVG shows through
        }],
      });
      return;
    }
    let resolveView;
    if (postParams || redirected) { ensurePostTarget(); resolveView = postTex!.createView(); frameInPost = true; }   // scene → offscreen; endFrame composites it to the swapchain (the post pass, or the S3 identity blit)
    else { resolveView = surface.currentTexture().createView(); frameInPost = false; }
    pass = encoder.beginRenderPass({
      colorAttachments: [{
        view: surface.colorTexture().createView(),
        resolveTarget: resolveView,
        clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store',   // TRANSPARENT clear → the 2D SVG shows through
      }],
      depthStencilAttachment: {
        view: surface.depthTexture().createView(),
        depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store',
      },
    });
  }
  // DP-4 (seal finding, MEDIUM): prune ORPHANED 'pane:' streams — indicator instance keys are MONOTONIC
  // (`rsi#1` removed, RSI re-added ⇒ `rsi#2`), so a per-consumer pane stream whose key left the frame set
  // would otherwise live until dispose(), accumulating one GrowBuffer per add/remove cycle. At the end of
  // every NON-transient frame, any base-set 'pane:' key the frame did NOT bind (vData/vPack record every
  // bound key in `written`, skip included; the §2.6 shadow re-bind rides its first bind's entry) is dead:
  // its pane left the layout (a pane add/remove re-collects ⇒ this very frame is the re-seeding full).
  // Transient passes (morph/xfade) route through the arena WITHOUT touching `written` — pruning there
  // would wrongly drop every live pane stream, so they are excluded. Destroying an unreferenced buffer at
  // endFrame is safe: this frame never recorded against it, prior frames' submits already own their
  // (deferred-destroy) references.
  // The per-INSTANCE stream families ('pane:'+key sub-panes AND, L3a, 'cmp:'+key compare lanes) whose keys
  // are minted per live instance and go orphan when that instance leaves the layout — pruned at the next
  // steady frame (add/remove re-collects ⇒ this very frame is the re-seeding full). The candle/overlay/main
  // streams are singletons (fixed keys, always re-bound) so they are NEVER pruned.
  const isInstanceStreamKey = (k: string) => k.startsWith('pane:') || k.startsWith('cmp:');
  function pruneOrphanPaneStreams() {
    for (const k in streams) {
      if (isInstanceStreamKey(k) && !written.has(k)) { streams[k].destroy(); delete streams[k]; }
    }
    // region cells too (seal 1' NIT): each cell carries its OWN per-frame write-guard — same rule, per
    // cell (the P6 split-controller drives the cell loop live); the invariant must not fork per path.
    for (const cell of cells.values()) {
      for (const k in cell.streams) {
        if (isInstanceStreamKey(k) && !cell.written.has(k)) { cell.streams[k].destroy(); delete cell.streams[k]; }
      }
    }
  }
  function endFrame() {
    if (!pass || !encoder) { pass = null; encoder = null; transient = false; postParams = null; return; }
    pass.end();
    uarena.flush();   // DP-4 staging: land the whole frame's uniform blocks in ONE queue write (before submit — queue-ordered ⇒ visible to it). Mid-frame grows already flushed their own generation.
    if (!transient) pruneOrphanPaneStreams();
    if (postParams) {   // composite the offscreen scene → swapchain through the POST shader (chroma/scanlines/tint/vignette)
      const p = postParams, t = p.tint || [1, 1, 1];
      postU[0] = p.chroma || 0; postU[1] = p.scan || 0; postU[2] = p.vignette || 0; postU[3] = p.amount != null ? p.amount : 1;
      postU[4] = postTexW > 0 ? 1 / postTexW : 0; postU[5] = p.jitter || 0; postU[6] = p.scanFreq || 0; postU[7] = 0;
      postU[8] = t[0]; postU[9] = t[1]; postU[10] = t[2]; postU[11] = p.tintAmount || 0;
      device.queue.writeBuffer(postUBuf, 0, postU, 0, 12);
      const pp = encoder.beginRenderPass({ colorAttachments: [{ view: surface.currentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }] });
      pp.setPipeline(pipelines.post);
      pp.setBindGroup(0, postBind);
      pp.draw(6, 1, 0, 0);
      pp.end();
    } else if (redirected && postTex && postBind) {
      // §5.3 REDIRECT identity composite: the post pass at AMOUNT 0 — the shader's documented
      // pixel-identical pass-through — lands the offscreen scene on the swapchain byte-unchanged
      // while postTex stays alive for the compositor's chartBackdrop seam (~0.1 ms, the §16 line).
      postU.fill(0);
      device.queue.writeBuffer(postUBuf, 0, postU, 0, 12);
      const pp = encoder.beginRenderPass({ colorAttachments: [{ view: surface.currentTexture().createView(), clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: 'clear', storeOp: 'store' }] });
      pp.setPipeline(pipelines.post);
      pp.setBindGroup(0, postBind);
      pp.draw(6, 1, 0, 0);
      pp.end();
    }
    device.queue.submit([encoder.finish()]);
    postFresh = frameInPost;                       // the freshness barrier tracks the LATEST landing
    pass = null; encoder = null; transient = false; postParams = null;
  }

  // Clip subsequent draws in THIS pass to a framebuffer-px rect (GPU scissor) — used by the step-3 overscan path so
  // the off-view (pan/zoom margin) candles packed beyond the plot don't bleed into the pads/axis at β=0. Call AFTER
  // beginFrame, BEFORE the draws; persists for the whole pass; each beginFrame starts fresh (default = full viewport,
  // so NOT calling this is byte-identical). rect is clamped to the color target so an out-of-bounds rect can't throw.
  function setClip(rect: { x: number; y: number; w: number; h: number } | null) {
    if (!pass || !rect) return;
    const ct = surface.targetSize();   // the render-target dims (the 4× colour is null at flatMode — §2's 3 hot reads route through targetSize)
    let r;
    if (activeCellRect !== null) {
      // P6 S6 — INSIDE A REGION CELL the frame's clip is CELL-LOCAL: translate by the cell
      // origin and INTERSECT with the cell rect. The scissor is PASS-GLOBAL state (the S3
      // audit class: setRegion swaps streams, never this), so an absolute local clip here
      // ERASED the region scissor — the first live multi witness caught the right-hand cell
      // rendering zero fragments exactly this way (viewport 612+ ∩ scissor [40..580] = ∅).
      const tx = rect.x + activeCellRect.x, ty = rect.y + activeCellRect.y;
      const x0 = Math.max(tx, activeCellRect.x), y0 = Math.max(ty, activeCellRect.y);
      const x1 = Math.min(tx + rect.w, activeCellRect.x + activeCellRect.w);
      const y1 = Math.min(ty + rect.h, activeCellRect.y + activeCellRect.h);
      r = clampRect(x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0), ct.width, ct.height);
    } else {
      r = clampRect(rect.x, rect.y, rect.w, rect.h, ct.width, ct.height);   // base path — byte-identical (the N=1 law)
    }
    pass.setScissorRect(r.x, r.y, r.w, r.h);
  }

  // ★ CONTRACT for the palier-6 cell loop (LIVE since P6-S5 C6 default-ON — the production caller is
  //   chart-split-controller: scene.region() over the 'cells' hub protocol; N=1 never calls it). The consumer
  //   MUST honor three preconditions the renderer does NOT enforce in code:
  //   (1) SEED-BEFORE-SKIP — a NEW cell's FIRST frame must issue a FULL candle write; an `upload:'skip'` on a cell
  //       whose stream was never seeded binds a fresh ALL-ZERO buffer (renders nothing) — the SAME rule as the base
  //       skip (see vData's "SAFE (skip + partial)" note): skip only ever follows a renderFull, per cell.
  //   (2) BETWEEN-FRAMES — call region() at LAYOUT-CHANGE, never mid-pass: it may destroy a cell buffer a draw already
  //       recorded THIS frame bound (use-after-free at submit). The base streams are shielded from a mid-frame grow by
  //       the finding-7 arena reroute; region() has no such net.
  //   (3) FX ARE FULL-SCREEN — the FX methods (drawParticles/drawTrails/drawRings/drawBackdrop/drawFireField/drawTunnel
  //       + the endFrame POST) read the BASE streams + their own SHARED uniform buffers DIRECTLY, not activeStreams.
  //       Draw them ONCE, full-screen, AFTER setRegion(null) — never inside a cell (two cells' FX would alias to the
  //       last write, the shared-uniform footgun the region seam test dodges with one-backdrop-per-frame).
  // region (F4) — the LAYOUT-CHANGE assignment (NOT a per-frame GPU call): take the current cell list (each an integer
  // device-px rect + a stable id = the layout leaf / svg.id §10.2) and reconcile the per-cell stream cache — mint state
  // for new ids, DESTROY the GPU buffers of ids that went away (else a live split/close leaks ≤320 KB/cell). Rects are
  // stored VERBATIM (contractual integers, never re-rounded); the clamp happens at apply-time (setRegion), mirroring
  // setClip, so a resize between region() and the frame can't push a stale rect out of bounds. An empty/null list tears
  // the region DOWN → back to the single base cell. This SUBSUMES the per-rect setClip scissor: the per-cell viewport+
  // scissor is setRegion; the engine's per-frame cell LOOP stays engine-internal (draw-frame.ts / the factored drawScene).
  function region(list: readonly { id: string; rect: { x: number; y: number; w: number; h: number } }[] | null) {
    const want = new Set((list || []).map((c) => c.id));
    for (const [id, cell] of cells) {                          // ids no longer present → free their GPU buffers (leak-safe)
      if (!want.has(id)) { for (const k in cell.streams) cell.streams[k].destroy(); cells.delete(id); }
    }
    for (const c of (list || [])) {
      const cell = cells.get(c.id);
      const rect = { x: c.rect.x, y: c.rect.y, w: c.rect.w, h: c.rect.h };
      if (cell) cell.rect = rect;                              // existing id → keep its cached streams, just re-place the rect
      else cells.set(c.id, { rect, streams: {}, written: new Set() });   // new id → empty stream set (families mint lazily)
    }
    if (cells.size === 0) { activeStreams = streams; activeWritten = written; }   // torn down → the base is the only cell again
  }

  // Enter a region cell for the subsequent draws in THIS pass: viewport + scissor TOGETHER (clamped, contractual
  // integers) AND select the cell's OWN cached stream set (so its S5 skip is independent of the other cells). id=null
  // RESETS to the full attachment + the base stream set (the explicit end-of-cell-loop reset before full-screen FX).
  // The per-frame cell LOOP that calls this is engine-internal (draw-frame.ts / the factored drawScene): region() is
  // the layout-change assignment, setRegion its per-frame apply. Unknown id (or no pass) → no-op (defensive).
  function setRegion(id: string | null) {
    if (!pass) return;
    boundSources.clear();   // §2.6 day-one belt: the recorded bindings point into the PREVIOUS cell's stream set — the fast path never crosses a cell boundary (closes the region deferred)
    const ct = surface.targetSize();   // render-target dims (survives a released 4× colour at flatMode)
    if (id == null) {
      pass.setViewport(0, 0, ct.width, ct.height, 0, 1);
      pass.setScissorRect(0, 0, ct.width, ct.height);
      activeStreams = streams; activeWritten = written; activeCellRect = null;
      return;
    }
    const cell = cells.get(id);
    if (!cell) return;
    const r = clampRect(cell.rect.x, cell.rect.y, cell.rect.w, cell.rect.h, ct.width, ct.height);
    if (r.w > 0 && r.h > 0) pass.setViewport(r.x, r.y, r.w, r.h, 0, 1);   // a degenerate (off-screen) cell → empty scissor draws nothing; skip the viewport
    pass.setScissorRect(r.x, r.y, r.w, r.h);
    activeCellRect = r;                                        // P6 S6: setClip translates/intersects against THIS while a cell is active
    activeStreams = cell.streams; activeWritten = cell.written;
  }

  // Vertex source: cached stream (normal) or the vertex arena (transient/morph → distinct offset per upload).
  // `upload` (S5 caching, the candle path's dirty-flag — mirrors the overlay pack.dirty reuse in vPack below):
  //   'skip' → bind the cached buffer with ZERO bytes uploaded (a camera-only redraw — tilt/pan/zoom/autoscale —
  //            reuses the unchanged instance stream, so a flat WebGPU-default frame doesn't re-stream ~6–320 KB/frame).
  //   { first, len } → a PARTIAL sub-range writeBuffer of only f32[first..first+len] (the live tick's O(1) last-instance
  //            tail-rewrite — the rest of the cached buffer already matches last.data).
  //   undefined / 'full' → a full write (the default: renderFull, the morph, the intro — all byte-identical to before).
  // SAFE (skip + partial): both are passed ONLY by redrawCamera, where the cached 'candle' stream already holds last.data
  // AT THIS count (renderFull is the sole writer of last.data/last.count + it full-writes; a live tick mutates the last
  // instance in place then partial-uploads it). So floatCount EQUALS the prior write's → s.ensure finds cap ≥ need → it
  // does NOT grow ⇒ the prior contents are kept (the 320 KB candle cap also means a sub-MAX_INSTANCES pack never grows).
  function vData(streamKey: string, f32: Float32Array<ArrayBuffer>, floatCount: number, upload?: string | { first: number; len: number }) {
    // §2.6 fast path — SOURCE IDENTITY, not flag state: a same-source re-bind asking for NO write
    // (upload:'skip' — the shadow re-draw) returns the recorded binding, cached OR arena, every frame kind,
    // COUNT-BOUNDED: the record only serves a count ≤ the one it was bound at (a grown re-bind would read
    // floats the recorded slice never held — no caller grows today; the miss re-pushes fresh bytes below).
    // A same-source call asking for a WRITE keeps the alias-guard reroute below.
    const hit = boundSources.get(f32);
    if (hit && upload === 'skip' && floatCount <= hit.floatCount) return hit;
    let b: { buffer: GPUBuffer; offset: number; floatCount: number };
    if (transient || activeWritten.has(streamKey)) { const offset = varena.push(f32, floatCount); b = { buffer: varena.buffer, offset, floatCount }; }   // push BEFORE reading .buffer — a mid-frame arena grow swaps the buffer
    else {
      activeWritten.add(streamKey);
      const s = activeStreams[streamKey] || (activeStreams[streamKey] = makeStream(streamKey));   // base holds all families (short-circuits); a region cell mints on first use
      if (upload === 'skip') s.ensure(floatCount * 4);                                                          // reuse: bind the cached buffer, no re-upload (item #6 reuse, for the candle)
      else if (upload && typeof upload === 'object') { s.ensure(floatCount * 4); s.writeRange(f32, upload.first, upload.len); }   // partial: only the mutated last-instance floats (live tick O(1))
      else s.write(f32, floatCount);
      b = { buffer: s.buffer, offset: 0, floatCount };
    }
    boundSources.set(f32, b);
    return b;
  }
  function vPack(streamKey: string, pack: any) {
    // §2.6 fast path — same-PACK re-bind returns the recorded binding (the arena reroute below
    // deliberately does NOT consume pack.dirty: dirty means "the CACHED stream is stale", while a recorded
    // arena slice holds THIS frame's fresh bytes — a !dirty gate would re-upload the 2nd+ column pack).
    // Same count bound as vData: a pack whose buf GREW since the record (no mid-frame grower today —
    // packs build before the frame draws) misses and re-pushes fresh bytes.
    const hit = boundSources.get(pack);
    if (hit && pack.buf.length <= hit.floatCount) return hit;
    let b: { buffer: GPUBuffer; offset: number; floatCount: number };
    if (transient || activeWritten.has(streamKey)) { const offset = varena.push(pack.buf, pack.buf.length); b = { buffer: varena.buffer, offset, floatCount: pack.buf.length }; }   // push BEFORE reading .buffer (mid-frame grow)
    else {
      activeWritten.add(streamKey);
      const s = activeStreams[streamKey] || (activeStreams[streamKey] = makeStream(streamKey));   // base holds all families (short-circuits); a region cell mints on first use
      if (pack.dirty) { s.write(pack.buf, pack.buf.length); pack.dirty = false; }   // upload once (item #6 reuse → skip on tilt)
      else s.ensure(pack.buf.byteLength);
      b = { buffer: s.buffer, offset: 0, floatCount: pack.buf.length };
    }
    boundSources.set(pack, b);
    return b;
  }

  const setMat = (m: number[]) => { for (let i = 0; i < 16; i++) block[i] = m[i]; };
  const a3 = (c: number[]) => (c.length > 3 ? c[3] : 1);   // straight alpha, default 1
  // Write the per-pane VIEWPORT affine [sxX,txX,syY,tyY] into block[k..k+3]; DEFAULT identity (1,0,1,0) so a draw
  // with no viewport maps DATA ≡ pixel (the WGSL prologue's 1·a+0) → byte-identical to the legacy pixel producers.
  const setVp = (k: number, vp?: number[] | null) => {
    block[k] = vp ? vp[0] : 1; block[k + 1] = vp ? vp[1] : 0; block[k + 2] = vp ? vp[2] : 1; block[k + 3] = vp ? vp[3] : 0;
  };

  // ── candle (opaque main draw) ── beginFrame already cleared; count 0 ⇒ clear-only (no draw)
  function draw(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData('candle', data, count * INSTANCE_FLOATS, u && u.upload);   // u.upload 'skip' ⇒ reuse the cached stream (camera-only redraw); else a full write
    candleUniform(cam, u, 1);
    const off = uarena.push(block, 48);   // 48 floats: + fold @28 + plasma @32 + viewport @36 + body-width mode @40 + morph @44 (all no-op/identity by default)
    // RELIEF variant (§8): the FLAT candle (relief:0, z-extrude DCE'd) at depthFactor 0, else the relief prism
    // (relief:1). df default 1 (pixel producers / intro reveal → relief) mirrors candleUniform's depthFactor default.
    const df = u && u.depthFactor != null ? u.depthFactor : 1;
    pass.setPipeline(pick(df > 0 ? pipelines.candle : pipelines.candleFlat, 'candleFlat'));   // flat frame ⇒ the msaa:1 candleFlat twin (flatMode ⟹ df=0 ⟹ candleFlat is already the main arg)
    pass.setVertexBuffer(0, staticBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    pass.setIndexBuffer(idxBuf, 'uint16');
    pass.setBindGroup(0, bindGroup, [off]);
    if (flatMode) {
      // FLAT quad (F-c2 §3.3): NO depth ⇒ paint the WICK then the FRONT cap only (body OVER wick — the 2D SVG order,
      // candle-reflow.ts wick-then-body; the current depth path = front writes depth 0, the coplanar wick fails `less`
      // where covered). The collapsed back/side/top/bottom faces are DROPPED (a coplanar back would over-paint the
      // front without depth). This is the INVERSE of drawFading's front-then-wick (which relies on the depth test). 42→12 idx.
      // DP-3 candle-node STYLE selects the flat quad set (the spine = the wick, drawn for every style):
      //   candle(0)/hollow(1) → WICK + FRONT (byte-identical order); ohlc-bar(2) → WICK + OTICK + CTICK (no body);
      //   hi-low(3) → WICK + CTICK (spine + close mark). The relief path draws the full prism, the shader degenerating off-style quads.
      pass.drawIndexed(QUAD_INDICES, count, WICK_INDEX_OFFSET, 0, 0);          // spine / wick — every style
      const mo = u && u.morph;
      if (mo && mo.blend > 0) {
        // DP-3 T2.4 silhouetteMorph: at flat there is NO full-prism draw, so draw the UNION of the from+to flat
        // quad sets — a quad absent from BOTH styles has no verts for the shader to collapse/bud (it just degenerates).
        const from = mo.from | 0, to = mo.to | 0;
        if (from < 2 || to < 2) pass.drawIndexed(QUAD_INDICES, count, FRONT_INDEX_OFFSET, 0, 0);     // candle(0)/hollow(1) carry a body
        if (from === 2 || to === 2) pass.drawIndexed(QUAD_INDICES, count, OTICK_INDEX_OFFSET, 0, 0);  // only ohlc-bar has an open tick
        if (from >= 2 || to >= 2) pass.drawIndexed(QUAD_INDICES, count, CTICK_INDEX_OFFSET, 0, 0);    // ohlc-bar + hi-low carry a close mark
      } else {
        const style = u && u.style ? u.style : 0;
        if (style === 2) {                                                        // ohlc-bar: open + close ticks
          pass.drawIndexed(QUAD_INDICES, count, OTICK_INDEX_OFFSET, 0, 0);
          pass.drawIndexed(QUAD_INDICES, count, CTICK_INDEX_OFFSET, 0, 0);
        } else if (style === 3) {                                                 // hi-low: close mark only
          pass.drawIndexed(QUAD_INDICES, count, CTICK_INDEX_OFFSET, 0, 0);
        } else {                                                                  // candle + hollow: the FRONT body cap
          pass.drawIndexed(QUAD_INDICES, count, FRONT_INDEX_OFFSET, 0, 0);
        }
      }
    } else {
      pass.drawIndexed(INDEX_COUNT, count, 0, 0, 0);   // relief: the full indexed prism (depth resolves the faces)
    }
  }
  // FADING reflow surplus — front-face + wick only (single coverage), translucent, no depth write. ALWAYS in a
  // transient (morph) frame → vData arena-allocates, distinct from draw()'s instances (no write-alias).
  function drawFading(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any, alpha: number) {
    if (!pass || !(count > 0) || !(alpha > 0)) return;
    const v = vData('candle', data, count * INSTANCE_FLOATS);
    candleUniform(cam, u, alpha > 1 ? 1 : alpha);
    const off = uarena.push(block, 48);   // 48 floats: + fold @28 + plasma @32 + viewport @36 + body-width mode @40 + morph @44 (all no-op/identity by default)
    const df = u && u.depthFactor != null ? u.depthFactor : 1;   // RELIEF variant (§8): the flat fading surplus at df 0, else relief
    pass.setPipeline(df > 0 ? pipelines.candleFading : pipelines.candleFadingFlat);
    pass.setVertexBuffer(0, staticBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    pass.setIndexBuffer(idxBuf, 'uint16');
    pass.setBindGroup(0, bindGroup, [off]);
    pass.drawIndexed(QUAD_INDICES, count, FRONT_INDEX_OFFSET, 0, 0);   // body FRONT face quad
    pass.drawIndexed(QUAD_INDICES, count, WICK_INDEX_OFFSET, 0, 0);    // wick quad
  }
  // A2a-2 §2.4/§2.5 — the candle's PLANAR SHADOW: the SAME instance stream re-drawn through the SHADOW
  // pipeline (the VS shears world onto the price plane along the fixed light; the colour rides the unchanged
  // FS as premultiplied black). Draws right AFTER draw() — the candle's written depth rejects every shadow
  // fragment behind an opaque body/wick, and the stream re-bind hits the §2.6 seam via upload:'skip' (zero
  // re-upload, cached OR arena). df ≤ 0 bails BEFORE any bind (flat frames + the msaa hysteresis window keep
  // a byte-identical command stream). RELIEF-only ⇒ never routed through `pick` (no flat twin exists).
  function drawCandleShadow(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const df = u && u.depthFactor != null ? u.depthFactor : 1;
    if (!(df > 0)) return;
    const v = vData('candle', data, count * INSTANCE_FLOATS, 'skip');
    candleUniform(cam, u, SHADOW_ALPHA * df);   // alpha = the umbra ×df ramp (geometry ramps via world.z∝df in the VS)
    block[27] = 0;   // emissive MUST be 0 explicitly: the FS adds e·(0.16,0.11,0.04) even at colour 0 (§2.5)
    const off = uarena.push(block, 48);   // 48 floats. block[44..47] rides from candleUniform: 0 for a steady/non-morph shadow (byte-identical), but during a TILTED style morph it carries the live blend so the planar shadow tracks the morphing silhouette (a non-morphing shadow would cast the full body while the candle collapses to ticks — a stale ghost)
    pass.setPipeline(pipelines.candleShadow);
    pass.setVertexBuffer(0, staticBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    pass.setIndexBuffer(idxBuf, 'uint16');
    pass.setBindGroup(0, bindGroup, [off]);
    pass.drawIndexed(INDEX_COUNT, count, 0, 0, 0);   // the FULL prism sheared — body + wick silhouettes (shadowMax unions them)
  }
  function candleUniform(cam: Camera, u: any, alpha: number) {
    setMat(cam.matrix());
    const up = u.upColor, dn = u.downColor;
    block[16] = up[0]; block[17] = up[1]; block[18] = up[2]; block[19] = 0;
    block[20] = dn[0]; block[21] = dn[1]; block[22] = dn[2]; block[23] = 0;
    block[24] = cam.sinBeta; block[25] = u.depthFactor != null ? u.depthFactor : 1; block[26] = alpha; block[27] = u.emissive != null ? u.emissive : 0;
    // intro page/accordion BOOK-FOLD (hingeX, pleatW, enable, _) — ALWAYS written (0 default) so a prior overlay
    // draw's stale block[28..31] can't leak in. enable 0 (mode3d + every non-fold style) ⇒ the WGSL hinge no-ops.
    block[28] = u.foldHingeX != null ? u.foldHingeX : 0;
    block[29] = u.pleatW != null ? u.pleatW : 0;
    block[30] = u.foldEnable ? 1 : 0;
    block[31] = 0;
    // intro plasma per-candle RAINBOW hue (amount, hueStep, phase, _) — ALWAYS written (0 default) so a prior draw's
    // stale block[32..35] can't leak in. amount 0 (mode3d + every non-plasma style) ⇒ the WGSL hue rotate no-ops.
    block[32] = u.plasmaAmount != null ? u.plasmaAmount : 0;
    block[33] = u.plasmaStep != null ? u.plasmaStep : 0;
    block[34] = u.plasmaPhase != null ? u.plasmaPhase : 0;
    block[35] = 0;
    // per-pane VIEWPORT affine (sxX, txX, syY, tyY) → maps the per-instance DATA-space centre/values → pixels.
    // ALWAYS written so a prior draw's stale block[36..39] can't leak; DEFAULT identity (1,0,1,0) → the WGSL maps
    // data ≡ pixel (1·a+0), keeping the pixel-space producers (intro reveal / morph / pre-data-space mode3d) byte-identical.
    const vp = u.viewport;
    block[36] = vp ? vp[0] : 1; block[37] = vp ? vp[1] : 0; block[38] = vp ? vp[2] : 1; block[39] = vp ? vp[3] : 0;
    // BODY-WIDTH mode (bodyFrac, widthMode, _, _) — ALWAYS written (default widthMode 0 ⇒ a_halfW is the px half-width,
    // used direct → byte-identical; widthMode 1 ⇒ a_halfW is the bar span, the shader recomputes the body width from sxX).
    block[40] = u.bodyFrac != null ? u.bodyFrac : 0; block[41] = u.widthMode ? 1 : 0; block[42] = u.style != null ? u.style : 0; block[43] = 0;   // block[42] = the DP-3 candle-node draw STYLE (0 candle default ⇒ byte-identical)
    // DP-3 T2.4 silhouetteMorph (styleFrom, styleTo, blend, _) — ALWAYS written so a prior draw's stale block[44..47]
    // can't leak. blend 0 (the default — no u.morph) ⇒ the WGSL morph gate no-ops ⇒ the byte-identical single-style draw.
    const mo = u.morph;
    block[44] = mo ? mo.from : 0; block[45] = mo ? mo.to : 0; block[46] = mo ? mo.blend : 0; block[47] = 0;
  }

  // ── generic single-pipeline overlay pass: bind the vertex stream once, loop ranges pushing a fresh uniform
  //    block (matrix + per-pass params + per-range colour) and one draw per range. `fillRange(i)` writes the
  //    program-specific uniform floats 16..N into `block` for range i and returns the float count to push. ──
  function overlayPass(pipeline: GPURenderPipeline, streamKey: string, pack: any, cam: Camera, fillRange: (i: number) => number) {
    if (!pass || !pack || !pack.ranges.length) return;
    const v = vPack(streamKey, pack);
    const m = cam.matrix();
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, v.buffer, v.offset);
    for (let i = 0; i < pack.ranges.length; i++) {
      setMat(m);
      const n = fillRange(i);
      const off = uarena.push(block, n);
      pass.setBindGroup(0, bindGroup, [off]);
      pass.draw(pack.ranges[i].count, 1, pack.ranges[i].first, 0);
    }
  }

  // S5 honest rename (né drawLines): flat TRIANGLE SOUPS (3 floats/vertex, ranges in
  // vertices) — treemap leaf fills + the intro line-fold ride it. Never feed line-list
  // segment pairs expecting strokes (the D15 chrome trap: pairs degenerate to invisible
  // slivers) — strokes ride drawMainRibbon (the lineExpand kernel).
  function drawTriList(cam: Camera, pack: any, depthFactor: number, fade = 1, foldZDirect = false, vp?: number[] | null) {
    const df = depthFactor != null ? depthFactor : 1;
    overlayPass(pick(pipelines.triList, 'triList'), 'tri-list', pack, cam, (i) => {
      const c = pack.batchU[i].color;
      block[16] = df; block[17] = foldZDirect ? 1 : 0; block[18] = 0; block[19] = 0;   // params.y = intro line-fold z-direct flag (0 ⇒ mode3d unchanged)
      block[20] = c[0]; block[21] = c[1]; block[22] = c[2]; block[23] = a3(c) * fade;
      setVp(24, vp);   // identity ⇒ pixel-space (byte-identical); data-space pack supplies the real per-pane affine
      return 28;
    });
  }
  // FOOTPRINT — z=0 cloud depth-shadow; alpha fades ×depthFactor (0 at β=0) ×fade (morph cross-fade). Uses the
  // `footprint` pipeline (depthCompare LESS → the coplanar β=0 candle occludes it = zero footprint at flat).
  function drawFootprint(cam: Camera, pack: any, depthFactor: number, fade = 1, vp?: number[] | null) {
    const df = depthFactor != null ? depthFactor : 1;
    overlayPass(pick(pipelines.footprint, 'footprint'), 'footprint', pack, cam, (i) => {
      const c = pack.batchU[i].color;
      block[16] = df; block[17] = 0; block[18] = 0; block[19] = 0;
      block[20] = c[0]; block[21] = c[1]; block[22] = c[2]; block[23] = a3(c) * df * fade;
      setVp(24, vp);
      return 28;
    });
  }
  function drawDots(cam: Camera, pack: any, radiusPx: number, fade = 1, vp?: number[] | null) {
    const r = radiusPx != null ? radiusPx : 2;
    overlayPass(pick(pipelines.dots, 'dots'), 'dots', pack, cam, (i) => {
      const c = pack.batchU[i].color;
      block[16] = 2 / cam.cw; block[17] = 2 / cam.ch; block[18] = r; block[19] = 0;   // pxScale + radiusPx
      block[20] = c[0]; block[21] = c[1]; block[22] = c[2]; block[23] = a3(c) * fade;
      setVp(24, vp);   // identity ⇒ centre in pixel space (byte-identical); the corner offset stays clip-space px
      return 28;
    });
  }
  // TRI — flat Williams-Fractal triangle markers (own pipeline). `extra` is unused (kept for the morph xfade
  // contract drawFn(cam,pack,extra,fade)). vp maps the centre data→px; the per-vertex px offset is added in-shader.
  function drawTri(cam: Camera, pack: any, _extra: number, fade = 1, vp?: number[] | null) {
    if (!pass) return;   // dprS reads the live colour target (mirrors drawSlab)
    // F-c2 analytic edge AA: at msaa:1 the slanted marker sides would staircase — tri.wgsl expands each marker by a
    // 0.5-device-px pad about its incenter and feathers coverage over the interpolated edge distances. Keyed on
    // flatMode (§1 — the SAME signal as the attachment/pick/painter order, never β): at msaa:4 the hardware MSAA does
    // the edge AA and aa=0 is the exact pre-F-c2 shader path (the pinned overlays-tilt golden stays byte-identical).
    const aaz = flatMode ? 1 : 0;
    const dprS = surface.targetSize().width / cam.cw;   // device px per CSS px (targetSize — survives the released 4×)
    overlayPass(pick(pipelines.tri, 'tri'), 'tri', pack, cam, (i) => {
      const c = pack.batchU[i].color;
      block[16] = c[0]; block[17] = c[1]; block[18] = c[2]; block[19] = a3(c) * fade;
      setVp(20, vp);
      block[24] = aaz; block[25] = dprS; block[26] = 0; block[27] = 0;   // params: aaEnable (flat frames only) + dprScale — written UNCONDITIONALLY (no stale-leak from a wider program's scratch)
      return 28;
    });
  }
  // ── generic INSTANCED-TEMPLATE pass: a static corner template (18-vert line-expand slab / 30-vert column box)
  //    expanded per instance — bind the template + the per-batch instance stream once, then loop ranges pushing a
  //    fresh uniform block + one instanced draw each. `pipeline` is chosen by the caller (slab: fixed lineExpand;
  //    column/box: the flat/extrude cull switch); `fillRange(i)` writes the program-specific uniform floats 16..N
  //    into `block` for batch i and returns N. Mirrors overlayPass, for the template-instanced families. ──
  function templatePass(cam: Camera, pipeline: GPURenderPipeline, cornerBuf: GPUBuffer, vertCount: number, streamKey: string, pack: any, fillRange: (i: number) => number) {
    if (!pass || !pack || !pack.ranges.length) return;
    const v = vPack(streamKey, pack);
    const m = cam.matrix();
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, cornerBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    for (let i = 0; i < pack.ranges.length; i++) {
      setMat(m);
      const n = fillRange(i);
      const off = uarena.push(block, n);
      pass.setBindGroup(0, bindGroup, [off]);
      const r = pack.ranges[i];
      pass.draw(vertCount, r.count, 0, r.first);   // vertCount-vert template × r.count instances, from instance r.first
    }
  }

  // SLAB / on-chart line — GPU-EXPANDED: each (p0,p1,ds0,ds1) instance → the 18-vertex template (cap + 2 depth walls).
  // The cap width (halfW CSS px) is a SCREEN-perpendicular offset (clip-space · clip.w) → fixed on-screen at any zoom/
  // tilt; the depth lifts by slabDepth·ds·depthFactor (β=0 → flat cap). vp maps the DATA-space endpoints → px (identity
  // = pixel). `streamKey` (DP-4 upload-path): a per-CONSUMER cache slot — distinct steady consumers (bandEdges, each
  // pane) pass their own key so the pack.dirty skip serves each of them; same-key different-source stays the arena
  // reroute (the finding-7 alias guard). Default 'slab' keeps every legacy caller byte-identical.
  function drawSlab(cam: Camera, pack: any, depthFactor: number, slabDepth: number, halfW: number, fade = 1, vp?: number[] | null, aa = true, streamKey = 'slab') {
    if (!pass) return;   // dprS reads the live colour target
    const df = depthFactor != null ? depthFactor : 1;
    const sd = slabDepth != null ? slabDepth : 16;
    const hw = halfW != null ? halfW : 0.5;
    const aaz = aa ? 1 : 0;   // GATE 1: analytic cap-edge AA (u.a.z) — ON for strokes/separated bars, OFF for the ribbon's abutting full-slot columns
    // dprScale (device px per CSS px) → the shader's width-clamp floor + 1-DEVICE-px AA ramp (B5: the CSS-px ramp
    // read ~dpr× blurrier than SVG at DPR≥2, and unclamped sub-px strokes dashed out).
    const dprS = surface.targetSize().width / cam.cw;   // device px per CSS px — targetSize (not colorTexture) so it survives the released 4× at flatMode
    // RELIEF variant (§8): the FLAT line (relief:0, wall/lift DCE'd) at depthFactor 0, else the relief slab (relief:1).
    templatePass(cam, pick(df > 0 ? pipelines.lineExpand : pipelines.lineExpandFlat, 'lineExpandFlat'), lineExpandCornerBuf, 18, streamKey, pack, (i) => {
      const u = pack.batchU[i], c = u.color;
      block[16] = df; block[17] = sd; block[18] = hw; block[19] = 0;                  // depthFactor, slabDepth, halfW
      block[20] = 2 / cam.cw; block[21] = 2 / cam.ch; block[22] = dprS; block[23] = 0;   // pxScale + dprScale (p1.z)
      block[24] = c[0]; block[25] = c[1]; block[26] = c[2]; block[27] = 0;
      block[28] = (u.lineAlpha != null ? u.lineAlpha : 1.0) * fade;                   // line cap (border) — opaque
      block[29] = (u.depthAlpha != null ? u.depthAlpha : 0.6) * fade;                 // depth walls — translucent
      block[30] = aaz; block[31] = 0;                                                 // a.z = aaEnable (GATE 1 cap AA)
      setVp(32, vp);
      return 36;
    });
  }
  // MAIN-series RIBBON (P4.2 — the line/area close-polyline): the SAME line-expand kernel as drawSlab, but over the
  // kind-tagged main pack's instance stream on its OWN persistent vData stream ('main-ribbon') — so a camera-only
  // redraw re-streams 0 bytes ('skip') and a live tick partial-uploads ONLY the trailing segment ({first,len} —
  // §7.1, the prism's exact discipline; the overlay 'slab' vPack path full-re-uploads on dirty and can do neither).
  // ONE draw, one uniform block (no batches): u = { viewport, halfW, color, lineAlpha, upload, depthFactor,
  // lineDepth }. Flat main line = ds 0 in the stream → the depth walls collapse at every β; cap-edge AA ON (a stroke).
  function drawMainRibbon(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData(u.streamKey || 'main-ribbon', data, count * 6, u && u.upload);   // streamKey: Kagi draws thin/thick on distinct persistent streams (the drawMainColumn two-stream idiom)
    const df = u.depthFactor != null ? u.depthFactor : 1;
    const dprS = surface.targetSize().width / cam.cw;
    pass.setPipeline(pick(df > 0 ? pipelines.lineExpand : pipelines.lineExpandFlat, 'lineExpandFlat'));
    pass.setVertexBuffer(0, lineExpandCornerBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    setMat(cam.matrix());
    const c = u.color || [1, 1, 1];
    block[16] = df; block[17] = u.lineDepth != null ? u.lineDepth : 16; block[18] = u.halfW != null ? u.halfW : 0.5; block[19] = 0;
    block[20] = 2 / cam.cw; block[21] = 2 / cam.ch; block[22] = dprS; block[23] = 0;
    block[24] = c[0]; block[25] = c[1]; block[26] = c[2]; block[27] = 0;
    block[28] = u.lineAlpha != null ? u.lineAlpha : 1;   // stroke alpha — the P4.5 reveal head-fade seam
    block[29] = 0.6;                                      // depth walls (inert at ds=0 — the flat main line)
    block[30] = 1; block[31] = 0;                         // GATE 1 cap-edge AA ON (a stroke, not abutting columns)
    setVp(32, u.viewport);
    const off = uarena.push(block, 36);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(18, count, 0, 0);
  }
  // ITEM C — the ARC-LENGTH ribbon draw (the dashed arc-length draw-on): drawMainRibbon's exact uniform
  // layout + ONE extra vec4 `d` @ block[36..39] = (mode bits: 1 reveal | 2 dash, revealArcPx, dashPeriodPx,
  // dashDuty), over the lineExpandArc pipeline pair (3 vertex buffers — the loc-3 arc stream carries the
  // pen-order prefix sums the fragment interpolates). u.reveal (world px) gates the pen front; u.dash
  // {periodPx, duty} gates the analytic dash. Used by the crossfade draw-on (transient pass — both vData
  // calls bump-allocate) and any future dashed line style; the steady ribbon keeps drawMainRibbon.
  function drawMainRibbonArc(cam: Camera, data: Float32Array<ArrayBuffer>, arcData: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const key = u.streamKey || 'main-ribbon-arc';
    const v = vData(key, data, count * 6, u && u.upload);
    const va = vData(key + '-arc', arcData, count * 4, u && u.upload);
    const df = u.depthFactor != null ? u.depthFactor : 1;
    const dprS = surface.targetSize().width / cam.cw;
    pass.setPipeline(pick(df > 0 ? pipelines.lineExpandArc : pipelines.lineExpandArcFlat, 'lineExpandArcFlat'));
    pass.setVertexBuffer(0, lineExpandCornerBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    pass.setVertexBuffer(2, va.buffer, va.offset);
    setMat(cam.matrix());
    const c = u.color || [1, 1, 1];
    block[16] = df; block[17] = u.lineDepth != null ? u.lineDepth : 16; block[18] = u.halfW != null ? u.halfW : 0.5; block[19] = 0;
    block[20] = 2 / cam.cw; block[21] = 2 / cam.ch; block[22] = dprS; block[23] = 0;
    block[24] = c[0]; block[25] = c[1]; block[26] = c[2]; block[27] = 0;
    block[28] = u.lineAlpha != null ? u.lineAlpha : 1;
    block[29] = 0.6;                                      // depth walls (inert at ds=0 — the flat streams)
    block[30] = 1; block[31] = 0;                         // GATE 1 cap-edge AA ON (a stroke)
    setVp(32, u.viewport);
    block[36] = (u.reveal != null ? 1 : 0) | (u.dash ? 2 : 0);              // d.x = mode bits (0 would be the inert base path)
    block[37] = u.reveal != null ? u.reveal : 0;                             // d.y = revealArcPx (world px)
    block[38] = u.dash ? u.dash.periodPx : 0;                                // d.z = dashPeriodPx
    block[39] = u.dash ? (u.dash.duty != null ? u.dash.duty : 0.5) : 0;      // d.w = dashDuty
    const off = uarena.push(block, 40);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(18, count, 0, 0);
  }
  // P4.3 AREA band fill — footprintStrip-style quads on the EXISTING `triList` kernel row (D8: no new
  // WGSL, no new pipeline row; premult/LEQUAL/flat1x), on its OWN persistent 'main-area-fill' vData
  // stream (skip/partial like the stroke — the trailing quad's 18 floats on a live tick). ONE draw,
  // the drawTriList 28-float uniform layout VERBATIM (df@16, fold@17=0, rgb@20-22 + alpha@23, vp@24-27);
  // count = QUADS (verts = ×6). Called BEFORE drawMainRibbon in the frame (painter's order = draw order).
  function drawAreaFill(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const p = pass;   // narrowed non-null — the `range` closure below loses the outer mutable `pass`'s guard narrowing
    const v = vData('main-area-fill', data, count * 18, u && u.upload);
    const df = u.depthFactor != null ? u.depthFactor : 1;
    p.setPipeline(pick(pipelines.triList, 'triList'));
    p.setVertexBuffer(0, v.buffer, v.offset);
    setMat(cam.matrix());
    const gt = u.gradTop != null ? u.gradTop : 0, gb = u.gradBase != null ? u.gradBase : 0;
    const a = u.alpha != null ? u.alpha : 1;
    // ONE upload (above), then one draw per COLOUR range — the DP-3 baseline's two-colour split (above|below the
    // reference) rides the SAME buffer as drawRibbonReveal's two-draw pattern (never two same-key uploads). The
    // single-colour else branch (area / HLC band) is byte-identical to the pre-DP-3 fill.
    const range = (color: number[], vtxCount: number, firstVtx: number) => {
      // params.z/w = the value-space [gradTop, gradBase] for the vertical gradient (tri-list.wgsl); 0,0 = flat.
      block[16] = df; block[17] = 0; block[18] = gt; block[19] = gb;
      block[20] = color[0]; block[21] = color[1]; block[22] = color[2]; block[23] = a;
      setVp(24, u.viewport);
      const off = uarena.push(block, 28);
      p.setBindGroup(0, bindGroup, [off]);
      p.draw(vtxCount, 1, firstVtx, 0);
    };
    if (u.color2 != null && u.split != null) {
      const sv = u.split * 6;
      range(u.color || [1, 1, 1], sv, 0);            // above the reference → up colour
      range(u.color2, count * 6 - sv, sv);           // below → down colour
    } else {
      range(u.color || [1, 1, 1], count * 6, 0);     // single colour (byte-identical to the shipped area fill)
    }
  }
  // DP-3 line-with-markers — fixed-px round MARKERS at each close point, via the shipped DOTS billboard kernel
  // (dots.wgsl): the dot CENTRE rides the data-space viewport affine (u.viewport — tracks the bar/price) while the
  // ±radius corner is a fixed CLIP-space px offset (round, never foreshortened). ONE draw on its OWN persistent
  // 'main-markers' stream (skip on a camera redraw — the dots are a full-render snapshot, no live partial in v1).
  // count = DOTS (verts = ×6); the drawDots uniform layout VERBATIM (pxScale@16, radiusPx@18, rgb@20 + α@23, vp@24).
  function drawMainMarkers(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData('main-markers', data, count * 6 * 4, u && u.upload);
    const r = u.radiusPx != null ? u.radiusPx : 2;
    pass.setPipeline(pick(pipelines.dots, 'dots'));
    pass.setVertexBuffer(0, v.buffer, v.offset);
    setMat(cam.matrix());
    const c = u.color || [1, 1, 1];
    block[16] = 2 / cam.cw; block[17] = 2 / cam.ch; block[18] = r; block[19] = 0;   // pxScale + radiusPx
    block[20] = c[0]; block[21] = c[1]; block[22] = c[2]; block[23] = u.alpha != null ? u.alpha : 1;
    setVp(24, u.viewport);
    const off = uarena.push(block, 28);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(count * 6, 1, 0, 0);
  }
  // DP-5 bubble — the SIZED markers twin: the dotsSized kernel (per-vertex radius, 5-float stride)
  // over its OWN persistent stream. params.z (the uniform radius) is unused by the sized module.
  function drawMainMarkersSized(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData('main-markers-sized', data, count * 6 * 5, u && u.upload);
    pass.setPipeline(pick(pipelines.dotsSized, 'dotsSized'));
    pass.setVertexBuffer(0, v.buffer, v.offset);
    setMat(cam.matrix());
    const c = u.color || [1, 1, 1];
    block[16] = 2 / cam.cw; block[17] = 2 / cam.ch; block[18] = 0; block[19] = 0;   // pxScale; radius is per-vertex
    block[20] = c[0]; block[21] = c[1]; block[22] = c[2]; block[23] = u.alpha != null ? u.alpha : 1;
    setVp(24, u.viewport);
    const off = uarena.push(block, 28);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(count * 6, 1, 0, 0);
  }
  // DP-5 P9 relief dots — the per-vertex-DEPTH markers (scatter-3D series dots + line-3D round
  // joins): the dots3d kernel (round SDF, depth less+WRITE, 5-float stream) on its own persistent
  // stream. u: { viewport, color, alpha?, radiusPx, zSpanPx, depthFactor, streamKey?, upload? }.
  // zOffPx = zSpanPx·depthFactor is folded CPU-side (params.w) — 0 at β=0, and the flat frame's
  // pick() binds the flat1x twin: the SAME stream degrades to the plane cloud (positional-exact).
  function drawMainMarkers3d(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData((u && u.streamKey) || 'main-markers-3d', data, count * 6 * 5, u && u.upload);
    const dprS = surface.targetSize().width / cam.cw;
    pass.setPipeline(pick(pipelines.dots3d, 'dots3d'));
    pass.setVertexBuffer(0, v.buffer, v.offset);
    setMat(cam.matrix());
    const c = u.color || [1, 1, 1];
    const df = u.depthFactor != null ? u.depthFactor : 1;
    // §3.4 color-by-z: the dots3d layout carries LUT bindings unconditionally — get-or-mint the
    // ID-KEYED resident (the producer's ramp when the flag rides, the 1×1 WHITE at -1). NEVER a
    // destroy here: two differing-id draws share one pass (the declaration comment, p1 F2).
    const wantId = u.colorByZ && u.lut ? (u.lutId != null ? u.lutId : 0) : -1;
    let lutRes = dotsLutRes.get(wantId);
    if (!lutRes) {
      const bytes: Uint8Array<ArrayBuffer> = wantId >= 0 ? u.lut : new Uint8Array([255, 255, 255, 255]);
      const n = bytes.length / 4;
      const tex = device.createTexture({ size: [n, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, label: 'dots3d-lut' });
      device.queue.writeTexture({ texture: tex }, bytes, { bytesPerRow: n * 4 }, [n, 1]);
      lutRes = { tex, bind: null };
      dotsLutRes.set(wantId, lutRes);
    }
    if (!dotsLutSampler) dotsLutSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', label: 'dots3d-lut-samp' });
    block[16] = 2 / cam.cw; block[17] = 2 / cam.ch; block[18] = u.radiusPx != null ? u.radiusPx : 2; block[19] = (u.zSpanPx != null ? u.zSpanPx : 0) * df;   // pxScale + radiusPx + zOffPx
    block[20] = dprS; block[21] = wantId >= 0 ? 1 : 0; block[22] = wantId >= 0 ? u.lut.length / 4 : 1; block[23] = 0;   // colorByZ flag + lutN
    block[24] = c[0]; block[25] = c[1]; block[26] = c[2]; block[27] = u.alpha != null ? u.alpha : 1;
    setVp(28, u.viewport);
    const off = uarena.push(block, 32);   // may GROW the arena → onGrow nulls every dots-LUT bind — so the bind (re)mints AFTER the push
    if (!lutRes.bind) {
      lutRes.bind = device.createBindGroup({
        layout: pipelines.dotsLutBindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: uarena.buffer, offset: 0, size: uarena.blockSize } },
          { binding: 1, resource: lutRes.tex.createView() },
          { binding: 2, resource: dotsLutSampler },
        ],
        label: 'dots3d-lut-bind',
      });
    }
    pass.setBindGroup(0, lutRes.bind, [off]);
    pass.draw(count * 6, 1, 0, 0);
  }
  // DP-5 P5 HEATMAP — one data-space quad through the heat pipeline (own BGL). spec:
  //   values Float32Array(W·H row-major) · W · H · version (re-upload gate) · lut Uint8Array
  //   (RGBA8) · lutId (the LUT's stable id — the texture cache key) · quad [x0,y0,x1,y1]
  //   pack-space · colOff (packOrigin+0.5) · mode (0 lin, 1 log) · yLoPrice · invPitch ·
  //   vOrigin · smooth (0|1) · lo · hi · alpha · viewport (per-pane affine).
  /** Shared lattice resources (heat + surface — ONE texture, two views of one lattice):
   *  version-gated value uploads, id-keyed LUT, the bind group against the given uniform
   *  buffer. Returns null while the spec is degenerate.
   *  Review F8 NOTE (handoff-worthy): the ranged `cols {x0,x1}` column-upload seam was REMOVED
   *  here as dead code — no producer ever set it, and its `version === heatVersion + 1`
   *  adjacency test was a latent aliasing trap (versions come from ONE global NEXT_VERSION
   *  counter, so adjacent versions can belong to DIFFERENT grids). The §7.1 live-append
   *  producer must bring its own design with a per-grid identity, not resurrect this. */
  function ensureLattice(spec: any, ubuf: GPUBuffer, cache: { bind: GPUBindGroup | null }): GPUBindGroup | null {
    if (!spec || !(spec.W > 0) || !(spec.H > 0)) return null;
    let rebind = false;
    if (!heatTex || heatTexW !== spec.W || heatTexH !== spec.H) {
      if (heatTex) heatTex.destroy();
      heatTex = device.createTexture({ size: [spec.W, spec.H], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, label: 'heat-values' });
      heatTexW = spec.W; heatTexH = spec.H; heatVersion = -1; latticeGridId = -1; latticeWrites = -1;
      rebind = true;
      heatBind = null; surfaceBind = null; polarBind = null;   // all three views rebind onto the fresh texture
    }
    if (spec.gridId != null) {
      // D16 STREAMING (§6.11): the (gridId, writes) PAIR gates uploads — per-grid identity
      // (F8: the global version counter aliases across grids), writes = the dirty signal (a
      // live tick mutates the ring WITHOUT advancing `appended`). Incremental: only the
      // columns written since the last upload ship — logical [stashAppended−1, appended−1]
      // (the −1 re-ships the then-live column, which may have mutated since — always correct,
      // at most one extra column), ≤ 2 physical regions once the ring wraps. The region reads
      // STRAIGHT out of the row-major ring storage via a strided dataLayout (offset = x0·4,
      // bytesPerRow = W·4) — zero staging copies CPU-side. A batch ≥ W, or a fresh gridId,
      // ships the whole texture once.
      if (latticeGridId !== spec.gridId) {
        device.queue.writeTexture({ texture: heatTex! }, spec.values, { bytesPerRow: spec.W * 4 }, [spec.W, spec.H]);
        latticeGridId = spec.gridId; latticeWrites = spec.writes; latticeAppended = spec.appended;
      } else if (spec.writes !== latticeWrites) {
        const firstDirty = Math.max(0, latticeAppended - 1);
        const lastDirty = spec.appended - 1;
        if (lastDirty - firstDirty + 1 >= spec.W) {
          device.queue.writeTexture({ texture: heatTex! }, spec.values, { bytesPerRow: spec.W * 4 }, [spec.W, spec.H]);
        } else {
          const writeCols = (xa: number, xb: number) => device.queue.writeTexture(
            { texture: heatTex!, origin: [xa, 0] },
            spec.values,
            { offset: xa * 4, bytesPerRow: spec.W * 4, rowsPerImage: spec.H },
            [xb - xa + 1, spec.H],
          );
          const x0 = firstDirty % spec.W, x1 = lastDirty % spec.W;
          if (x0 <= x1) writeCols(x0, x1);
          else { writeCols(x0, spec.W - 1); writeCols(0, x1); }   // the ring wrapped: two regions
        }
        latticeWrites = spec.writes; latticeAppended = spec.appended;
      }
      heatVersion = -1;                                      // the legacy gate never matches a streamed grid
    } else if (heatVersion !== spec.version) {
      device.queue.writeTexture({ texture: heatTex! }, spec.values, { bytesPerRow: spec.W * 4 }, [spec.W, spec.H]);
      heatVersion = spec.version;
    }
    // Review F9 — the LUT texture is keyed by the spec's STABLE lutId (0 = sequential, 1 =
    // diverging — mode3d's heatLutFor), NOT by the Uint8Array identity: the worker transport
    // structured-clones every posted 'frame', minting a fresh byte-array identity per full
    // render — identity keying destroyed+recreated the 256×1 LUT (and both bind groups) on
    // every worker full frame. The bytes still feed the upload when the id first appears.
    const lutId = spec.lutId != null ? spec.lutId : -1;    // -1 = an id-less spec (fixtures): one shared slot
    if (!heatLutTex || heatLutId !== lutId) {
      if (heatLutTex) heatLutTex.destroy();
      const n = Math.max(2, spec.lut.length >> 2);
      heatLutTex = device.createTexture({ size: [n, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, label: 'heat-lut' });
      device.queue.writeTexture({ texture: heatLutTex }, spec.lut, { bytesPerRow: n * 4 }, [n, 1]);
      heatLutId = lutId;
      rebind = true;
      heatBind = null; surfaceBind = null; polarBind = null;
    }
    if (!heatSampler) heatSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', label: 'heat-lut-samp' });
    if (!cache.bind || rebind) {
      cache.bind = device.createBindGroup({
        layout: pipelines.heatBindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: ubuf } },
          { binding: 1, resource: heatTex!.createView() },
          { binding: 2, resource: heatLutTex!.createView() },
          { binding: 3, resource: heatSampler },
        ],
      });
    }
    return cache.bind;
  }
  const heatBindCache = { get bind() { return heatBind; }, set bind(v: GPUBindGroup | null) { heatBind = v; } };
  const polarBindCache = { get bind() { return polarBind; }, set bind(v: GPUBindGroup | null) { polarBind = v; } };
  // D14 (§6.9) — the polar heatmap draw: ONE bbox quad, the fragment inverts px → (r, θ) →
  // cell over the SHARED lattice residents (ensureLattice verbatim — value texture, id-keyed
  // LUT, version gate). spec: values/W/H/version/lut/lutId (the lattice contract) + cx/cy/
  // rIn/rOut px + startRad/sweepRad (signed) + lo/hi/alpha/smooth + fullCircle + headCol
  // (the D16 ring remap; 0 = static).
  function drawPolarHeat(cam: Camera, spec: any) {
    if (!pass) return;
    if (!polarUBuf) polarUBuf = device.createBuffer({ size: 128, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: 'polar-heat-u' });
    const bind = ensureLattice(spec, polarUBuf, polarBindCache);
    if (!bind) return;
    polarU.set(cam.matrix(), 0);
    polarU[16] = spec.cx; polarU[17] = spec.cy; polarU[18] = spec.rIn; polarU[19] = spec.rOut;
    polarU[20] = spec.startRad; polarU[21] = spec.sweepRad; polarU[22] = spec.W; polarU[23] = spec.H;
    polarU[24] = spec.lo; polarU[25] = spec.hi; polarU[26] = spec.alpha != null ? spec.alpha : 1; polarU[27] = spec.lut.length >> 2;
    polarU[28] = surface.targetSize().width / cam.cw;        // device px per css px (the feather metric)
    polarU[29] = spec.smooth ? 1 : 0; polarU[30] = spec.fullCircle ? 1 : 0; polarU[31] = spec.headCol || 0;
    device.queue.writeBuffer(polarUBuf, 0, polarU, 0, 32);
    pass.setPipeline(flatMode ? pipelines.polarHeatFlat : pipelines.polarHeat);
    pass.setBindGroup(0, polarBind);
    pass.draw(6, 1, 0, 0);
  }
  function drawHeatmap(cam: Camera, spec: any) {
    if (!pass) return;
    const bind = ensureLattice(spec, heatUBuf, heatBindCache);
    if (!bind) return;
    heatU.set(cam.matrix(), 0);
    const vp = spec.viewport;
    heatU[16] = vp ? vp[0] : 1; heatU[17] = vp ? vp[1] : 0; heatU[18] = vp ? vp[2] : 1; heatU[19] = vp ? vp[3] : 0;
    heatU[20] = spec.quad[0]; heatU[21] = spec.quad[1]; heatU[22] = spec.quad[2]; heatU[23] = spec.quad[3];
    heatU[24] = spec.W; heatU[25] = spec.H; heatU[26] = spec.colOff; heatU[27] = spec.mode;
    heatU[28] = spec.yLoPrice; heatU[29] = spec.invPitch; heatU[30] = spec.vOrigin; heatU[31] = spec.smooth ? 1 : 0;
    heatU[32] = spec.lo; heatU[33] = spec.hi; heatU[34] = spec.alpha != null ? spec.alpha : 1; heatU[35] = spec.lut.length >> 2;
    heatU[36] = spec.headCol || 0; heatU[37] = 0; heatU[38] = 0; heatU[39] = 0;   // D16 ring head (0 = static)
    device.queue.writeBuffer(heatUBuf, 0, heatU, 0, 40);
    pass.setPipeline(flatMode ? pipelines.heatFlat : pipelines.heat);
    pass.setBindGroup(0, heatBind);
    pass.draw(6, 1, 0, 0);
  }
  // DP-5 P8 PARTITION SHADING — one draw per closed ring (pie/donut/sunburst level): the
  // 16-trapezoid hull with the ring's cumulative-boundary + color STORAGE tables. Buffers are
  // keyed by the caller's ring key (a sunburst holds ≤ ~12 stable rings); a boundary tween is
  // ONE small writeBuffer (the §6.2 SSBO-rewrite animation contract).
  const radialRings = new Map<string, { bBuf: GPUBuffer; cBuf: GPUBuffer; bCap: number; cCap: number; ubuf: GPUBuffer; u: Float32Array<ArrayBuffer>; bind: GPUBindGroup | null }>();
  function drawRadialPartition(cam: Camera, spec: any) {
    if (!pass || !spec || !(spec.count > 0)) return;
    const key = String(spec.key ?? 'ring0');
    let ring = radialRings.get(key);
    const bBytes = (spec.count + 1) * 4, cBytes = spec.count * 16;
    if (!ring || ring.bCap < bBytes || ring.cCap < cBytes) {
      if (ring) { ring.bBuf.destroy(); ring.cBuf.destroy(); ring.ubuf.destroy(); }
      const bBuf = device.createBuffer({ size: Math.max(64, bBytes), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, label: `radial-bounds-${key}` });
      const cBuf = device.createBuffer({ size: Math.max(64, cBytes), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, label: `radial-colors-${key}` });
      const ubuf = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: `radial-u-${key}` });
      ring = { bBuf, cBuf, bCap: Math.max(64, bBytes), cCap: Math.max(64, cBytes), ubuf, u: new Float32Array(24), bind: null };
      radialRings.set(key, ring);
    }
    device.queue.writeBuffer(ring.bBuf, 0, spec.bounds, 0, spec.count + 1);
    device.queue.writeBuffer(ring.cBuf, 0, spec.colors, 0, spec.count * 4);
    if (!ring.bind) {
      ring.bind = device.createBindGroup({
        layout: pipelines.radialBindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: ring.ubuf } },
          { binding: 1, resource: { buffer: ring.bBuf } },
          { binding: 2, resource: { buffer: ring.cBuf } },
        ],
      });
    }
    ring.u.set(cam.matrix(), 0);
    ring.u[16] = spec.cx; ring.u[17] = spec.cy; ring.u[18] = spec.rIn; ring.u[19] = spec.rOut;
    ring.u[20] = spec.startRad; ring.u[21] = spec.sweepRad; ring.u[22] = spec.count; ring.u[23] = spec.alpha != null ? spec.alpha : 1;
    device.queue.writeBuffer(ring.ubuf, 0, ring.u, 0, 24);
    pass.setPipeline(flatMode ? pipelines.radialPartitionFlat : pipelines.radialPartition);
    pass.setBindGroup(0, ring.bind);
    pass.draw(96, 1, 0, 0);                                // 16 hull trapezoids × 6
  }
  // D13 SPIDER — the star-polygon SDF: radii/colors storage tables (radial BGL), ONE
  // instanced draw for ALL series (instance = series, painter's order). Key-cached like rings.
  function drawStar(cam: Camera, spec: any) {
    if (!pass || !spec || !(spec.N >= 3) || !(spec.S > 0)) return;
    const key = 'star:' + String(spec.key ?? '0');
    let ring = radialRings.get(key);
    const bBytes = spec.radii.length * 4, cBytes = spec.S * 16;
    if (!ring || ring.bCap < bBytes || ring.cCap < cBytes) {
      if (ring) { ring.bBuf.destroy(); ring.cBuf.destroy(); ring.ubuf.destroy(); }
      const bBuf = device.createBuffer({ size: Math.max(64, bBytes), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, label: `${key}-radii` });
      const cBuf = device.createBuffer({ size: Math.max(64, cBytes), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, label: `${key}-colors` });
      const ubuf = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: `${key}-u` });
      ring = { bBuf, cBuf, bCap: Math.max(64, bBytes), cCap: Math.max(64, cBytes), ubuf, u: new Float32Array(24), bind: null };
      radialRings.set(key, ring);
    }
    device.queue.writeBuffer(ring.bBuf, 0, spec.radii, 0, spec.radii.length);
    device.queue.writeBuffer(ring.cBuf, 0, spec.colors, 0, spec.S * 4);
    if (!ring.bind) {
      ring.bind = device.createBindGroup({
        layout: pipelines.radialBindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: ring.ubuf } },
          { binding: 1, resource: { buffer: ring.bBuf } },
          { binding: 2, resource: { buffer: ring.cBuf } },
        ],
      });
    }
    ring.u.set(cam.matrix(), 0);
    ring.u[16] = spec.cx; ring.u[17] = spec.cy; ring.u[18] = spec.rMax; ring.u[19] = spec.N;
    ring.u[20] = spec.strokeW != null ? spec.strokeW : 1.5; ring.u[21] = spec.fillAlpha != null ? spec.fillAlpha : 0.18; ring.u[22] = spec.S; ring.u[23] = spec.startRad != null ? spec.startRad : -Math.PI / 2;
    device.queue.writeBuffer(ring.ubuf, 0, ring.u, 0, 24);
    pass.setPipeline(flatMode ? pipelines.starFlat : pipelines.star);
    pass.setBindGroup(0, ring.bind);
    pass.draw(6, spec.S, 0, 0);
  }
  /** Free rings the container no longer draws (id-keyed, like image marks; star:* keys ride the same map). */
  function pruneRadialRings(keep: string[]) {
    if (!radialRings.size) return;
    const set = new Set(keep);
    for (const [k, r] of [...radialRings.entries()]) if (!set.has(k)) { r.bBuf.destroy(); r.cBuf.destroy(); r.ubuf.destroy(); radialRings.delete(k); }
  }
  // DP-5 P8 WEDGE — instanced analytic arc-SDF (gauge zones/needle sweeps, exploded slices):
  // 16-float instances on their own persistent stream, the shared dynamic-offset uniform arena.
  function drawWedges(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData((u && u.streamKey) || 'wedges', data, count * 16, u && u.upload);
    pass.setPipeline(pick(pipelines.wedge, 'wedge'));
    pass.setVertexBuffer(0, v.buffer, v.offset);
    setMat(cam.matrix());
    block[16] = u && u.alpha != null ? u.alpha : 1; block[17] = 0; block[18] = 0; block[19] = 0;
    const off = uarena.push(block, 20);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(6, count, 0, 0);
  }
  // §6.4 AA-QUAD — instanced analytic-edge convex quads (12 floats: 4 corners + rgba, either
  // winding). The MSAA mitigation's replacement: funnel/pyramid/bullet stages and polar-area
  // slices draw ONE instance each at msaa:1 with a 1-device-px analytic feather. params.y
  // carries dprScale (the feather is DEVICE-px true at any dpr — the tri.wgsl discipline).
  function drawQuads(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData((u && u.streamKey) || 'quads', data, count * 12, u && u.upload);
    pass.setPipeline(pick(pipelines.quadAA, 'quadAA'));
    pass.setVertexBuffer(0, v.buffer, v.offset);
    setMat(cam.matrix());
    const dprS = surface.targetSize().width / cam.cw;
    block[16] = u && u.alpha != null ? u.alpha : 1; block[17] = dprS; block[18] = 0; block[19] = 0;
    const off = uarena.push(block, 20);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(6, count, 0, 0);
  }
  // DP-5 P9 SURFACE — the indexed shared-vertex grid over the SAME lattice texture the
  // heatmap uploads (ensureLattice: one texture, two views). spec = the heat spec + zSpanPx +
  // depthFactor + light. Only drawn under tilt (draw-frame degrades β=0 to drawHeatmap).
  const surfBindCache = { get bind() { return surfaceBind; }, set bind(v: GPUBindGroup | null) { surfaceBind = v; } };
  function drawSurface(cam: Camera, spec: any) {
    if (!pass) return;
    const bind = ensureLattice(spec, surfUBuf, surfBindCache);
    if (!bind) return;
    const W = spec.W | 0, H = spec.H | 0;
    if (W < 2 || H < 2) return;                            // a mesh needs at least one cell (1×N degrades to heat at flat)
    if (!surfIndexBuf || surfIndexW !== W || surfIndexH !== H) {
      if (surfIndexBuf) surfIndexBuf.destroy();
      const cells = (W - 1) * (H - 1);
      const idx = new Uint32Array(cells * 6);
      let o = 0;
      for (let r = 0; r < H - 1; r++) {
        for (let c = 0; c < W - 1; c++) {
          const a = r * W + c, b = a + 1, d = a + W, e = d + 1;
          idx[o++] = a; idx[o++] = b; idx[o++] = d;
          idx[o++] = d; idx[o++] = b; idx[o++] = e;
        }
      }
      surfIndexBuf = device.createBuffer({ size: idx.byteLength, usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST, label: 'surface-indices' });
      device.queue.writeBuffer(surfIndexBuf, 0, idx);
      surfIndexCount = idx.length; surfIndexW = W; surfIndexH = H;
    }
    surfU.set(cam.matrix(), 0);
    const vp = spec.viewport;
    surfU[16] = vp ? vp[0] : 1; surfU[17] = vp ? vp[1] : 0; surfU[18] = vp ? vp[2] : 1; surfU[19] = vp ? vp[3] : 0;
    surfU[20] = spec.quad[0]; surfU[21] = spec.quad[1]; surfU[22] = spec.quad[2]; surfU[23] = spec.quad[3];
    surfU[24] = W; surfU[25] = H; surfU[26] = spec.mode != null ? spec.mode : 0; surfU[27] = spec.zSpanPx != null ? spec.zSpanPx : 0;
    // Review F4 — the row LEVEL map (lvl0 = the FIRST row's price, pitch = the price-space level
    // step, vOrigin = the pack rebase): under mode=log the VS places each row at its TRUE value
    // log(lvl0 + r·pitch) − vOrigin instead of the linear chord between the log-transformed quad
    // endpoints — exact vs heat's per-fragment exp inverse, so the β→0 degrade flip cannot pop
    // and heatLevelAt tooltips agree. Linear mode keeps the original mix (byte-identical).
    const pitch = spec.invPitch ? 1 / spec.invPitch : 1;
    surfU[28] = (spec.yLoPrice != null ? spec.yLoPrice : 0) + pitch / 2;
    surfU[29] = pitch; surfU[30] = spec.vOrigin != null ? spec.vOrigin : 0; surfU[31] = spec.depthFactor != null ? spec.depthFactor : 1;
    surfU[32] = spec.lo; surfU[33] = spec.hi; surfU[34] = spec.alpha != null ? spec.alpha : 1; surfU[35] = spec.lut.length >> 2;
    surfU[36] = -0.45; surfU[37] = -0.5; surfU[38] = 0.74; surfU[39] = 0.5;   // wrap-Lambert headlight (up-left) + wrap k
    surfU[40] = spec.headCol || 0; surfU[41] = 0; surfU[42] = 0; surfU[43] = 0;   // D16 ring head (0 = static)
    device.queue.writeBuffer(surfUBuf, 0, surfU, 0, 44);
    pass.setPipeline(pipelines.surface);
    pass.setBindGroup(0, bind);
    pass.setIndexBuffer(surfIndexBuf, 'uint32');
    pass.drawIndexed(surfIndexCount, 1, 0, 0, 0);
  }
  // DP-5 P5 IMAGE MARK ("pictures") — one textured data-space quad per mark. spec: { id,
  // version (bump = re-upload), bitmap? (ImageBitmap — read when version moves), quad,
  // opacity, viewport }.
  function drawImageMark(cam: Camera, spec: any) {
    if (!pass || !spec || !spec.id) return;
    let m = imageMarks.get(spec.id);
    if (spec.bitmap && (!m || m.version !== spec.version)) {
      if (m) { m.tex.destroy(); m.ubuf.destroy(); }
      const w = spec.bitmap.width, h = spec.bitmap.height;
      const tex = device.createTexture({ size: [w, h], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT, label: `image-mark-${spec.id}` });
      device.queue.copyExternalImageToTexture({ source: spec.bitmap }, { texture: tex }, [w, h]);
      if (!imageSampler) imageSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge', label: 'image-mark-samp' });
      const ubuf = device.createBuffer({ size: 112, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: `image-mark-u-${spec.id}` });
      const bind = device.createBindGroup({
        layout: pipelines.imageBindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: ubuf } },
          { binding: 1, resource: tex.createView() },
          { binding: 2, resource: imageSampler },
        ],
      });
      m = { tex, version: spec.version, ubuf, u: new Float32Array(28), bind };
      imageMarks.set(spec.id, m);
    }
    if (!m) return;                                        // no bitmap yet (still loading)
    m.u.set(cam.matrix(), 0);
    const vp = spec.viewport;
    m.u[16] = vp ? vp[0] : 1; m.u[17] = vp ? vp[1] : 0; m.u[18] = vp ? vp[2] : 1; m.u[19] = vp ? vp[3] : 0;
    m.u[20] = spec.quad[0]; m.u[21] = spec.quad[1]; m.u[22] = spec.quad[2]; m.u[23] = spec.quad[3];
    m.u[24] = spec.opacity != null ? spec.opacity : 1; m.u[25] = 0; m.u[26] = 0; m.u[27] = 0;
    device.queue.writeBuffer(m.ubuf, 0, m.u, 0, 28);
    pass.setPipeline(flatMode ? pipelines.imageFlat : pipelines.image);
    pass.setBindGroup(0, m.bind);
    pass.draw(6, 1, 0, 0);
  }
  /** Free a removed mark's GPU resources (the facade calls it from setImageMarks' diff). */
  function releaseImageMark(id: string) {
    const m = imageMarks.get(id);
    if (m) { m.tex.destroy(); m.ubuf.destroy(); imageMarks.delete(id); }
  }
  /** Frame-driven GC: release every cached mark NOT in this frame's id set (worker-safe —
   *  the prune rides the frame, no release side channel). */
  function pruneImageMarks(keep: string[]) {
    if (imageMarks.size === 0) return;
    const set = new Set(keep);
    for (const id of [...imageMarks.keys()]) if (!set.has(id)) releaseImageMark(id);
  }
  // DP-3 T2.2 MAIN-series COLUMN (histogram) — the P2 column kernel (column.wgsl) over a RAW columnInstances stream
  // (xCenter,yA,yB) on its OWN persistent stream (u.streamKey = 'main-column-up' | 'main-column-down'), so a camera
  // redraw re-streams 0 bytes ('skip') like the ribbon. ONE draw, ONE per-draw colour — the mode3d quad arm calls it
  // TWICE (up token, then down token) so the two directions two-colour WITHOUT a per-instance-colour shader. Flat at
  // β=0 (df=0 ⇒ the walls collapse, only the front cap rasterizes); extrudes to `depth·df` at β>0 (columnExtrude).
  function drawMainColumn(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData(u.streamKey || 'main-column', data, count * 3, u && u.upload);   // COLUMN_INSTANCE_FLOATS = 3
    const df = u.depthFactor != null ? u.depthFactor : 1;
    const dp = u.depth != null ? u.depth : 0;
    pass.setPipeline(pick(dp > 0 && df > 0 ? pipelines.columnExtrude : pipelines.column, 'column'));
    pass.setVertexBuffer(0, columnCornerBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    setMat(cam.matrix());
    const c = u.color || [1, 1, 1];
    block[16] = df; block[17] = dp; block[18] = u.halfW != null ? u.halfW : 0.5; block[19] = u.aa ? 1 : 0;   // depthFactor, depth, halfW, aaEnable
    block[20] = c[0]; block[21] = c[1]; block[22] = c[2]; block[23] = 0;
    block[24] = u.capAlpha != null ? u.capAlpha : 1;    // front cap — opaque bar fill
    block[25] = u.wallAlpha != null ? u.wallAlpha : 0.6; // depth walls — damped (β>0 only)
    block[26] = 0; block[27] = 0;
    setVp(28, u.viewport);
    const off = uarena.push(block, 32);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(COLUMN_VERT_COUNT, count, 0, 0);   // COLUMN_VERT_COUNT-vert template × count instances
  }
  // DP-3 T4-P3 MAIN-series P&F GLYPHS — the pfglyph SDF kernel over a RAW columnInstances-layout stream
  // (xCenter, yA, yB = one CELL per instance) on its OWN persistent stream ('main-pfglyph-x' | '-o'), the
  // drawMainColumn idiom: ONE draw, ONE per-draw colour + MODE (0 = X, 1 = O) — the mode3d pfglyph arm
  // calls it TWICE. Per-draw glyphAlpha (u.alpha) is the crossfade hook (drawMainFaded — zero extra
  // pipeline). FLAT-only marks: z = 0 at any tilt; the ±1 particle unit quad is the template.
  function drawPfGlyphs(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData(u.streamKey || 'main-pfglyph', data, count * 3, u && u.upload);   // COLUMN_INSTANCE_FLOATS = 3
    pass.setPipeline(pick(pipelines.pfGlyph, 'pfGlyph'));
    pass.setVertexBuffer(0, particleQuadBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    setMat(cam.matrix());
    const c = u.color || [1, 1, 1];
    block[16] = u.halfW != null ? u.halfW : 0.5;         // cell half-width (world px)
    block[17] = u.mode != null ? u.mode : 0;             // 0 = X, 1 = O
    block[18] = u.strokePx != null ? u.strokePx : 0;     // 0 = auto (26% of the mark's minor half-extent)
    block[19] = u.alpha != null ? u.alpha : 1;           // glyphAlpha — the crossfade per-draw hook
    block[20] = c[0]; block[21] = c[1]; block[22] = c[2]; block[23] = 0;
    setVp(24, u.viewport);
    // T4-P6 "crystallization": OPTIONAL per-BAND alpha phases (the drawRibbonReveal split idiom — ONE
    // uploaded stream, several {firstInstance, count} draws each with its own uniform block). Cells are
    // emitted column-by-column left→right, so contiguous instance bands sweep like columns. Absent bands
    // (the steady path) keep the single draw — byte-identical to pre-P6.
    if (u.bands && u.bands.length) {
      for (const b of u.bands) {
        if (!(b.count > 0) || !(b.alpha > 0)) continue;
        block[19] = b.alpha;
        const off = uarena.push(block, 28);
        pass.setBindGroup(0, bindGroup, [off]);
        pass.draw(6, b.count, 0, b.first);
      }
      return;
    }
    const off = uarena.push(block, 28);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(6, count, 0, 0);                           // 6-vert unit quad × count cell instances
  }
  // ── P3-T3.b1 — flux scene primitives (the retained-scene overlay's instanced draws). The renderer
  //    stays BLIND to flux: `data` is a neutral packed stream (see pipeline-descriptors sceneShapeInst/
  //    sceneSegInst layouts — 9/6 f32-slots per instance, colors as unorm8x4 bytes r,g,b,a). One draw =
  //    one scene NODE's instances (shape kind is PER-DRAW — the flux §7.2 per-barre instancing model).
  //    u: { shape? (0 disc, 1 ring, 2 box, 3 tri, 4 ngon — drawSceneShapes only), alpha?, viewport?
  //    (data→px affine, identity ⇒ px space), streamKey?, upload?, anim? } — the pfglyph contract
  //    verbatim. T5.b: u.anim = 16 NEUTRAL floats (3 program slots {sel,K,clock,stag} + meta
  //    {targetRow, slotMask, 0, 0} — the scene-anim packSel wire contract); absent ⇒ zeros = the
  //    PROVEN-inert default (sel 0 slots: deltas +0, alpha ×1 — byte-identical pixels). ──
  const setAnim = (at: number, anim: ArrayLike<number> | undefined) => {
    if (anim) for (let k = 0; k < 16; k++) block[at + k] = anim[k] || 0;
    else for (let k = 0; k < 16; k++) block[at + k] = 0;
  };
  // T7.f.3 — le P de l'affine-conteneur (u.parent = [P.x, P.y, flags, spare], f32 px pleins)
  // écrit AVANT le push (comme l'anchor seg — PAS pokeU32 : P n'est jamais un motif NaN).
  // TOUJOURS écrit (le scratch `block` est RÉUTILISÉ — absent ⇒ 4 zéros, jamais l'héritage
  // sale du draw précédent) : parent = 0 + aucun slot ch12/13 ⇒ containerAffine = identité
  // bit-exacte (byte-identique).
  const setParent = (at: number, parent: ArrayLike<number> | undefined) => {
    if (parent) { block[at] = parent[0] || 0; block[at + 1] = parent[1] || 0; block[at + 2] = parent[2] || 0; block[at + 3] = parent[3] || 0; }
    else { block[at] = 0; block[at + 1] = 0; block[at + 2] = 0; block[at + 3] = 0; }
  };
  function drawSceneShapes(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData((u && u.streamKey) || 'sceneShape', data, count * SCENE_SHAPE_INST_FLOATS, u && u.upload);   // SCENE_SHAPE_INST_FLOATS = 10 (T7.d — +i_amp)
    // c2.b — draw éphémère BATCHÉ-ANIMÉ : la variante EphA lie l'offset d'horloge
    // per-instance (u.t0 : Float32Array count — a_t0 = bornMs_j − t0RefMs) au slot 2 ;
    // sans u.t0, le pipeline legacy est BYTE-IDENTIQUE (goldens stables).
    const t0 = u && u.t0;
    if (t0) {
      const vt = vData(((u && u.streamKey) || 'sceneShape') + ':t0', t0, count, u && u.upload);
      pass.setPipeline(pick(pipelines.sceneShapeEphA, 'sceneShapeEphA'));
      pass.setVertexBuffer(0, particleQuadBuf);
      pass.setVertexBuffer(1, v.buffer, v.offset);
      pass.setVertexBuffer(2, vt.buffer, vt.offset);
    } else {
    pass.setPipeline(pick(pipelines.sceneShape, 'sceneShape'));
    pass.setVertexBuffer(0, particleQuadBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    }
    setMat(cam.matrix());
    block[16] = u && u.shape != null ? u.shape : 0;      // shape kind (per-draw — one node, one shape)
    block[17] = u && u.alpha != null ? u.alpha : 1;      // alphaMul (composé au compositeur T5)
    block[18] = 0; block[19] = 0;
    setVp(20, u && u.viewport);
    setAnim(24, u && u.anim);
    setParent(40, u && u.parent); // T7.f.3 — parent @40..43 (push 40 → 44)
    if (u && u.glow) block[43] = u.glow; // T7.j.4 — base glow per-draw → parent.w (@43, la lane spare — f32 direct, jamais un motif NaN) ; absent/0 ⇒ la lane reste 0 (byte-identique)
    const off = uarena.push(block, 44);
    // T7.e #8 — colorMix : B_fill/B_stroke (u.mixB = [u32 LE, u32 LE]) → p0.z/p0.w en
    // BIT-COPY dans le scratch de l'arena (pokeU32, APRÈS le push) — jamais via
    // block[18] = f32 : un pattern NaN (bleu opaque 0xFFFF0000) serait canonicalisé par
    // le hop number JS (JSC NaN-boxing). Absent ⇒ 18/19 restent 0.0 (byte-identique).
    const mixB = u && u.mixB;
    if (mixB) { uarena.pokeU32(off, 18, mixB[0]); uarena.pokeU32(off, 19, mixB[1]); }
    const auxB = u && u.auxB; if (auxB != null) uarena.pokeU32(off, 39, auxB); // T7.e (dernier volet) — bases aux packées (unorm16 fill|stroke) → animMeta.w (float 39, spare) ; `!= null` couvre undefined+null ; absent ⇒ 39 reste 0 = byte-identique
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(6, count, 0, 0);
  }
  // P3-T3.b2 — textured quads (glyph runs / image / svg). u.texture (GPUTexture, STRAIGHT-alpha
  //    RGBA) est REQUIS — le bind group texture+sampler est bâti UNE fois par texture et caché
  //    (WeakMap par identité — purge A-F3 r1 t3.b : une texture détruite/remplacée par
  //    l'appelant sans evict() laisse son entrée être GC'ée, jamais une accumulation ;
  //    les textures appartiennent à l'appelant).
  const sceneTexGroups = new WeakMap<GPUTexture, GPUBindGroup>();
  const sceneTexSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', label: 'scene-tex-linear' }); // trilinéaire — les assets mippés (T3.c) minifient proprement ; sans effet sur les atlas 1-niveau
  // get-or-create the per-texture uniformTex group(1) — shared by sceneTex AND panequad (the
  // SAME layout + sampler; identity-keyed, GC'd with the texture — never an accumulation).
  function texGroupFor(texture: GPUTexture): GPUBindGroup {
    let g = sceneTexGroups.get(texture);
    if (!g) {
      g = device.createBindGroup({
        label: 'scene-tex-group',
        layout: pipelines.sceneTexBindGroupLayout,
        entries: [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: sceneTexSampler }],
      });
      sceneTexGroups.set(texture, g);
    }
    return g;
  }
  function drawSceneTex(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0) || !u || !u.texture) return;
    const v = vData((u && u.streamKey) || 'sceneTex', data, count * 10, u && u.upload);   // SCENE_TEX_FLOATS = 10
    pass.setPipeline(pick(pipelines.sceneTex, 'sceneTex'));
    pass.setVertexBuffer(0, particleQuadBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    setMat(cam.matrix());
    block[16] = u.alpha != null ? u.alpha : 1;           // alphaMul
    block[17] = u.mode != null ? u.mode : 0;             // 0 = image, 1 = glyphe SDF (uniform branch)
    block[18] = 0; block[19] = 0;
    setVp(20, u.viewport);
    setAnim(24, u.anim);
    setParent(40, u.parent); // T7.f.3 — parent @40..43 (push 40 → 44)
    if (u.glow) block[43] = u.glow; // T7.j.4 — base glow per-draw → parent.w (@43, la lane spare) ; absent/0 ⇒ 0 (byte-identique)
    const off = uarena.push(block, 44);
    const mixB = u && u.mixB; if (mixB) { uarena.pokeU32(off, 18, mixB[0]); uarena.pokeU32(off, 19, mixB[1]); } // T7EK — colorMix B / fade base (u32 LE) → p0.z/w en BIT-COPY (patron drawSceneShapes ; absent ⇒ 18/19 restent 0 = byte-identique)
    const auxB = u && u.auxB; if (auxB != null) uarena.pokeU32(off, 39, auxB); // T7.e (dernier volet) — bases aux packées (unorm16 fill|stroke) → animMeta.w (float 39, spare) ; `!= null` couvre undefined+null ; absent ⇒ 39 reste 0 = byte-identique
    pass.setBindGroup(0, bindGroup, [off]);
    pass.setBindGroup(1, texGroupFor(u.texture));
    pass.draw(6, count, 0, 0);
  }
  // TEXT-UNIFY S-A — engine chrome text (chart-3d/webgpu/text/): per-page instanced quads
  //    from the text-emitter packs (ONE draw per page). Uniform = the sceneTex 40-float
  //    block VERBATIM with the anim lanes ZEROED (the sceneTexExt parity precedent — one
  //    arena discipline, the uniformTex BGL + per-texture group cache REUSED);
  //    p0 = {alphaMul, mode (0 RUN raw-alpha / 1 SDF), sdfRamp, 0}.
  // S-E: the cam param + its cam.matrix() fallback are DROPPED (confirmed unreachable —
  // the chrome lane always supplies the pixel-ortho). Text draws in PIXEL SPACE by
  // contract (the S-C bake-off catch: the flat camera's css-composed scale drifts against
  // the device-rounded backing at fractional dpr; css·(2d/W_backing) is exact), so
  // u.pixelMatrix is REQUIRED — absent ⇒ defensive no-op like the other guards.
  function drawText(data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0) || !u || !u.texture || !u.pixelMatrix) return;
    const v = vData((u && u.streamKey) || 'text', data, count * 10, u && u.upload);   // TEXT_FLOATS = 10 (the sceneTexInst layout)
    pass.setPipeline(pick(pipelines.text, 'text'));
    pass.setVertexBuffer(0, particleQuadBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    setMat(u.pixelMatrix);
    block[16] = u.alpha != null ? u.alpha : 1;           // alphaMul
    block[17] = u.mode != null ? u.mode : 0;             // 0 = RUN, 1 = SDF (uniform branch)
    block[18] = u.sdfRamp != null ? u.sdfRamp : 0;       // SDF screen-px ramp (SDF_RANGE · dpr · renderScale)
    block[19] = 0;
    setVp(20, u.viewport);
    setAnim(24, undefined);                              // parity zeros — the text kernel declares the anim slots inert
    const off = uarena.push(block, 40);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.setBindGroup(1, texGroupFor(u.texture));
    pass.draw(6, count, 0, 0);
  }
  // T5V.a — VIDÉO ZÉRO-COPIE : la variante texture_external de drawSceneTex (brief V5).
  //    u.externalTexture (GPUExternalTexture, neutre — le renderer reste aveugle à flux) est
  //    REQUIS ; le bind group est créé PAR APPEL, JAMAIS caché (une GPUExternalTexture EXPIRE
  //    à la fin de la tâche — c'est le « bind group par frame borné » : 1 par draw vidéo par
  //    frame, l'appelant importe 1 texture par vidéo par frame). Sampler DÉDIÉ sans
  //    mipmapFilter (une texture externe n'a pas de mips). Uniform = le layout drawSceneTex
  //    VERBATIM (40 floats) avec p0.y ÉCRIT 0 — jamais un glyphe, champ inerte côté ext.
  const sceneTexExtSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', label: 'scene-tex-ext-linear' });
  function drawSceneTexExt(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0) || !u || !u.externalTexture) return;
    const v = vData((u && u.streamKey) || 'sceneTexExt', data, count * 10, u && u.upload);   // SCENE_TEX_FLOATS = 10 (layout sceneTexInst partagé)
    pass.setPipeline(pick(pipelines.sceneTexExt, 'sceneTexExt'));
    pass.setVertexBuffer(0, particleQuadBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    setMat(cam.matrix());
    block[16] = u.alpha != null ? u.alpha : 1;           // alphaMul
    block[17] = 0; block[18] = 0; block[19] = 0;         // p0.y = 0 (parité layout — pas de branche SDF côté ext)
    setVp(20, u.viewport);
    setAnim(24, u.anim);
    setParent(40, u.parent); // T7.f.3 — parent @40..43 (push 40 → 44, parité layout tex)
    if (u.glow) block[43] = u.glow; // T7.j.4 — parité de lane (le FS ext IGNORE le glow — vidéo sans halo v1, consigné) ; absent/0 ⇒ 0 (byte-identique)
    const off = uarena.push(block, 44);
    const mixB = u && u.mixB; if (mixB) { uarena.pokeU32(off, 18, mixB[0]); uarena.pokeU32(off, 19, mixB[1]); } // T7EK — colorMix B / fade base (u32 LE) → p0.z/w en BIT-COPY (patron drawSceneShapes ; absent ⇒ 18/19 restent 0 = byte-identique)
    const auxB = u && u.auxB; if (auxB != null) uarena.pokeU32(off, 39, auxB); // T7.e (dernier volet) — bases aux packées (unorm16 fill|stroke) → animMeta.w (float 39, spare) ; `!= null` couvre undefined+null ; absent ⇒ 39 reste 0 = byte-identique
    pass.setBindGroup(0, bindGroup, [off]);
    pass.setBindGroup(1, device.createBindGroup({
      label: 'scene-tex-ext-group',
      layout: pipelines.sceneTexExtBindGroupLayout,
      entries: [{ binding: 0, resource: u.externalTexture }, { binding: 1, resource: sceneTexExtSampler }],
    }));
    pass.draw(6, count, 0, 0);
  }
  // ── P5 SPATIAL — the lifted panes (panequad, DESIGN-p5-spatial §3.4/§4) ─────────────────────
  // The caller (draw-frame) hands a PRE-SORTED back-to-front set; this draws it IN ORDER under
  // a FULL-ATTACHMENT scissor (quads honor the CELL, not the plot x-clip — palier 6 moves this
  // inside setRegion). Textures resolve through the entry-injected `spatialTexOf`; a missing
  // one (adopt in flight / device-loss / LOCAL path) folds into flat-accent MATERIAL mode —
  // never invisible (§5.4). Instances fully re-upload each call (≤ 8 × 96 B — cheaper than
  // dirty tracking); adjacent same-texture quads batch into one instanced draw.
  const PANEQUAD_FLOATS = 24;
  let pqScratch = new Float32Array(8 * PANEQUAD_FLOATS);
  const pqTex: (GPUTexture | null)[] = [];
  let pqWhite: GPUTexture | null = null;               // 1×1 premult white — the material/flat bind (group(1) is non-optional in the layout)
  function pqFallback(): GPUTexture {
    if (pqWhite === null) {
      pqWhite = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, label: 'panequad-white' });
      device.queue.writeTexture({ texture: pqWhite }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, { width: 1, height: 1 });
    }
    return pqWhite;
  }
  function drawPaneQuads(cam: Camera, quads: readonly import('./draw-frame.ts').SpatialDraw[]) {
    if (!pass || quads.length === 0) return;
    const n = quads.length;
    if (pqScratch.length < n * PANEQUAD_FLOATS) pqScratch = new Float32Array(n * PANEQUAD_FLOATS);
    pqTex.length = n;
    for (let i = 0; i < n; i++) {
      const q = quads[i];
      const tex = q.flat ? null : (spatialTexOf !== undefined ? spatialTexOf(q.paneId) : null);
      pqTex[i] = tex;
      const materialMode = tex === null;               // LOD point rung OR material fallback (named ≠ the module flatMode — seal p1 readability)
      const chart = q.anchorMode === 'chart';
      const o = i * PANEQUAD_FLOATS;
      const s = pqScratch;
      s[o] = q.anchorX; s[o + 1] = q.anchorY; s[o + 2] = q.halfW; s[o + 3] = q.halfH;
      s[o + 4] = q.depth;
      s[o + 5] = (chart ? 1 : 0) + (chart && q.billboard ? 2 : 0) + (materialMode ? 4 : 0);   // mode bits
      s[o + 6] = 0; s[o + 7] = 0;                      // uv0 (resident textures are exact-size — full [0,1])
      s[o + 8] = 1; s[o + 9] = 1;                      // uv1
      s[o + 10] = q.mipBias; s[o + 11] = q.opacity;
      s[o + 12] = q.radiusPx; s[o + 13] = q.bandPx; s[o + 14] = q.halfW; s[o + 15] = q.halfH;   // restHalf = current half (S3; the LOD ladder re-anchors it later)
      s[o + 16] = q.accent[0] ?? 0; s[o + 17] = q.accent[1] ?? 0; s[o + 18] = q.accent[2] ?? 0; s[o + 19] = q.accent[3] ?? 1;
      s[o + 20] = 0; s[o + 21] = 0; s[o + 22] = 0; s[o + 23] = 0;   // reserved — written 0, one stride
    }
    const v = vData('panequad', pqScratch, n * PANEQUAD_FLOATS);
    pass.setPipeline(pick(pipelines.panequad, 'panequad'));
    pass.setVertexBuffer(0, particleQuadBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    setMat(cam.matrix());
    block[16] = cam.cw; block[17] = cam.ch; block[18] = cam.d; block[19] = cam.zLim;
    const off = uarena.push(block, 20);
    pass.setBindGroup(0, bindGroup, [off]);
    const ct = surface.targetSize();
    pass.setScissorRect(0, 0, ct.width, ct.height);    // §4: quads honor the CELL (full attachment today)
    let start = 0;
    while (start < n) {
      let end = start + 1;
      while (end < n && pqTex[end] === pqTex[start]) end++;
      pass.setBindGroup(1, texGroupFor(pqTex[start] ?? pqFallback()));
      pass.draw(6, end - start, 0, start);
      start = end;
    }
  }

  // P3-T3.b2 — mesh de path tessellé : verts = sommets LOCAUX px (tessellés au compile,
  //    upload 'skip' dès la 2e frame — statiques), instances = ancres/rot/tint/scale per-barre.
  function drawSceneMesh(cam: Camera, verts: Float32Array<ArrayBuffer>, vertCount: number, insts: Float32Array<ArrayBuffer>, instCount: number, u: any) {
    if (!pass || !(vertCount > 0) || !(instCount > 0)) return;
    const vv = vData((u && u.vertsKey) || 'sceneMeshVerts', verts, vertCount * 2, u && u.vertsUpload);
    const vi = vData((u && u.streamKey) || 'sceneMesh', insts, instCount * SCENE_MESH_INST_FLOATS, u && u.upload); // T7.c #3 : +i_scale (5 slots)
    pass.setPipeline(pick(pipelines.sceneMesh, 'sceneMesh'));
    pass.setVertexBuffer(0, vv.buffer, vv.offset);
    pass.setVertexBuffer(1, vi.buffer, vi.offset);
    setMat(cam.matrix());
    block[16] = u && u.alpha != null ? u.alpha : 1;      // alphaMul
    block[17] = 0; block[18] = 0; block[19] = 0;
    setVp(20, u && u.viewport);
    setAnim(24, u && u.anim);
    setParent(40, u && u.parent); // T7.f.3 — parent @40..43 (push 40 → 44)
    if (u && u.glow) block[43] = u.glow; // T7.j.4 — base glow per-draw → parent.w (@43, la lane spare) ; absent/0 ⇒ 0 (byte-identique)
    const off = uarena.push(block, 44);
    const mixB = u && u.mixB; if (mixB) { uarena.pokeU32(off, 18, mixB[0]); uarena.pokeU32(off, 19, mixB[1]); } // T7EK — colorMix B / fade base (u32 LE) → p0.z/w en BIT-COPY (patron drawSceneShapes ; absent ⇒ 18/19 restent 0 = byte-identique)
    const auxB = u && u.auxB; if (auxB != null) uarena.pokeU32(off, 39, auxB); // T7.e (dernier volet) — bases aux packées (unorm16 fill|stroke) → animMeta.w (float 39, spare) ; `!= null` couvre undefined+null ; absent ⇒ 39 reste 0 = byte-identique
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(vertCount, instCount, 0, 0);
  }
  function drawSceneSegs(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, u: any) {
    if (!pass || !(count > 0)) return;
    const v = vData((u && u.streamKey) || 'sceneSeg', data, count * SCENE_SEG_INST_FLOATS, u && u.upload);   // T7.c #4 : stride 6→8 (+i_anchor per-instance)
    const t0 = u && u.t0; // c2.b — variante EphA (voir drawSceneShapes)
    if (t0) {
      const vt = vData(((u && u.streamKey) || 'sceneSeg') + ':t0', t0, count, u && u.upload);
      pass.setPipeline(pick(pipelines.sceneSegEphA, 'sceneSegEphA'));
      pass.setVertexBuffer(0, particleQuadBuf);
      pass.setVertexBuffer(1, v.buffer, v.offset);
      pass.setVertexBuffer(2, vt.buffer, vt.offset);
    } else {
    pass.setPipeline(pick(pipelines.sceneSeg, 'sceneSeg'));
    pass.setVertexBuffer(0, particleQuadBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    }
    setMat(cam.matrix());
    block[16] = u && u.alpha != null ? u.alpha : 1;      // alphaMul
    block[17] = 0; block[18] = 0; block[19] = 0;
    setVp(20, u && u.viewport);
    setAnim(24, u && u.anim);
    // T6R.d d3 / T7.c #4 — u.anchor {0, 0, 0, mode} : le pivot du rot animé est PER-INSTANCE
    // (i_anchor au stream) ; ne reste ici que le MODE per-draw : 1 = contour (autour de i_anchor,
    // MULTI-ANCRE OK) ; 0 = milieu du segment (line/sparkline self-spin). ax/ay morts.
    block[40] = 0; block[41] = 0; block[42] = 0; block[43] = u && u.segMode ? 1 : 0;
    setParent(44, u && u.parent); // T7.f.3 — parent @44..47 (après l'anchor ; push 44 → 48)
    if (u && u.glow) block[47] = u.glow; // T7.j.4 — base glow per-draw → parent.w (@47 côté seg — l'anchor tient 40..43) ; absent/0 ⇒ 0 (byte-identique)
    const off = uarena.push(block, 48);
    const mixB = u && u.mixB; if (mixB) { uarena.pokeU32(off, 18, mixB[0]); uarena.pokeU32(off, 19, mixB[1]); } // T7EK — colorMix B / fade base (u32 LE) → p0.z/w en BIT-COPY (patron drawSceneShapes ; absent ⇒ 18/19 restent 0 = byte-identique)
    const auxB = u && u.auxB; if (auxB != null) uarena.pokeU32(off, 39, auxB); // T7.e (dernier volet) — bases aux packées (unorm16 fill|stroke) → animMeta.w (float 39, spare) ; `!= null` couvre undefined+null ; absent ⇒ 39 reste 0 = byte-identique
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(6, count, 0, 0);
  }
  // P4.5 — the RIBBON REVEAL writer (the intro's per-kind main draw-on): the drawMainRibbon uniform
  // layout VERBATIM over ONE uploaded stream ('intro-ribbon' — the intro driver owns its own renderer,
  // so the key never meets the steady 'main-ribbon'), split into TWO draws so the HEAD segment carries
  // its own partial lineAlpha@28: the full-alpha prefix draw(18, k−1, 0, 0) + the head
  // draw(18, 1, 0, k−1). One buffer + firstInstance offsets — NEVER two same-key vData uploads per
  // frame (both draws would read the LAST write at submit). At k=total & headAlpha=1 the split
  // rasterizes the SAME triangles in the SAME order as drawMainRibbon's one draw → the byte-identical
  // settle (the gpu-oracle reveal-settle scenes pin it). `total` sizes the upload (u.upload 'skip'
  // after the first frame — the reveal geometry is a static play()-time snapshot); k ∈ [1, total].
  function drawRibbonReveal(cam: Camera, data: Float32Array<ArrayBuffer>, total: number, k: number, headAlpha: number, u: any) {
    if (!pass || !(total > 0) || !(k > 0)) return;
    const v = vData('intro-ribbon', data, total * 6, u && u.upload);
    const df = u.depthFactor != null ? u.depthFactor : 1;   // default 1 = the steady twin's (drawMainRibbon) — an omitted df must never fork the pipeline choice
    const dprS = surface.targetSize().width / cam.cw;
    pass.setPipeline(pick(df > 0 ? pipelines.lineExpand : pipelines.lineExpandFlat, 'lineExpandFlat'));
    pass.setVertexBuffer(0, lineExpandCornerBuf);
    pass.setVertexBuffer(1, v.buffer, v.offset);
    setMat(cam.matrix());
    const c = u.color || [1, 1, 1];
    block[16] = df; block[17] = u.lineDepth != null ? u.lineDepth : 16; block[18] = u.halfW != null ? u.halfW : 0.5; block[19] = 0;
    block[20] = 2 / cam.cw; block[21] = 2 / cam.ch; block[22] = dprS; block[23] = 0;
    block[24] = c[0]; block[25] = c[1]; block[26] = c[2]; block[27] = 0;
    block[29] = 0.6;                                      // depth walls (inert at ds=0 — the flat reveal stream)
    block[30] = 1; block[31] = 0;                         // GATE 1 cap-edge AA ON (a stroke)
    setVp(32, u.viewport);
    const kk = k > total ? total : k;
    if (kk > 1) {                                         // the full-alpha prefix (segments 0 … k−2)
      block[28] = 1;
      const off = uarena.push(block, 36);
      pass.setBindGroup(0, bindGroup, [off]);
      pass.draw(18, kk - 1, 0, 0);
    }
    if (headAlpha > 0) {                                  // the HEAD segment at its partial progress
      block[28] = headAlpha < 1 ? headAlpha : 1;
      const off = uarena.push(block, 36);
      pass.setBindGroup(0, bindGroup, [off]);
      pass.draw(18, 1, 0, kk - 1);
    }
  }
  // P4.5 — the AREA-FILL REVEAL twin: the drawAreaFill layout over ONE uploaded stream
  // ('intro-area-fill' by default; V2-2's xfade sweep passes its own key), drawing only the k-quad
  // PREFIX (the band sweeps with the stroke head by construction — the caller passes the SAME k).
  // `totalQuads` sizes the upload; verts 0 … k·6. V2-2 grew the OPTIONAL gradient (gradTop/gradBase —
  // absent ⇒ 0,0 flat, the intro byte-identical) and the baseline two-colour split (color2/split —
  // the drawAreaFill two-draw pattern, both draws clipped to the revealed prefix).
  function drawAreaFillReveal(cam: Camera, data: Float32Array<ArrayBuffer>, totalQuads: number, k: number, u: any) {
    if (!pass || !(totalQuads > 0) || !(k > 0)) return;
    const p = pass;   // narrowed non-null for the range closure (the drawAreaFill discipline)
    const v = vData(u.streamKey || 'intro-area-fill', data, totalQuads * 18, u && u.upload);
    const df = u.depthFactor != null ? u.depthFactor : 1;   // default 1 = the steady twin's (drawAreaFill)
    p.setPipeline(pick(pipelines.triList, 'triList'));
    p.setVertexBuffer(0, v.buffer, v.offset);
    setMat(cam.matrix());
    const gt = u.gradTop != null ? u.gradTop : 0, gb = u.gradBase != null ? u.gradBase : 0;
    const a = u.alpha != null ? u.alpha : 1;
    const kk = k > totalQuads ? totalQuads : k;
    const range = (color: number[], vtxCount: number, firstVtx: number) => {
      if (!(vtxCount > 0)) return;
      block[16] = df; block[17] = 0; block[18] = gt; block[19] = gb;
      block[20] = color[0]; block[21] = color[1]; block[22] = color[2]; block[23] = a;
      setVp(24, u.viewport);
      const off = uarena.push(block, 28);
      p.setBindGroup(0, bindGroup, [off]);
      p.draw(vtxCount, 1, firstVtx, 0);
    };
    if (u.color2 != null && u.split != null) {
      if (u.revealSplit) {
        // V2-2 (seal finding): the BASELINE two-colour stream is [above…|below…] — NOT segment order —
        // so the caller reveals EACH GROUP by the pen front's X and passes per-group prefixes. Clamped
        // defensively to each group's real extent; each group draws from its own base offset.
        const above = Math.max(0, Math.min(u.revealSplit.above | 0, u.split)) * 6;
        const below = Math.max(0, Math.min(u.revealSplit.below | 0, totalQuads - u.split)) * 6;
        range(u.color || [1, 1, 1], above, 0);
        range(u.color2, below, u.split * 6);
      } else {
        const sv = Math.min(u.split, kk) * 6;            // the above-reference run, clipped to the revealed prefix
        range(u.color || [1, 1, 1], sv, 0);
        range(u.color2, kk * 6 - sv, sv);                // the below run — only the part the pen has passed
      }
    } else {
      range(u.color || [1, 1, 1], kk * 6, 0);            // single colour (the intro path, byte-identical)
    }
  }
  // P2 COLUMN — the flat-at-β=0 rect-to-baseline (the candle-flat recipe: cull:'none' + a full-XY front cap; the ONLY
  // rect that rasterizes flat at β=0). Each (xCenter, yA, yB) instance → the 30-vertex template; halfW/depth (world px,
  // ×depthFactor) are per-draw uniforms. FLAT (β=0, or a depth-0 tilting-flat ribbon) → `column` (cull:'none' → the
  // cap rasterizes, the walls collapsed); EXTRUDING (depth>0 AND β>0) → `columnExtrude` (cull:'back' → single coverage
  // of the convex box, so the far walls don't over-blend a translucent cap). vp maps DATA→px. GATE 1 `aa` per-draw.
  function drawColumn(cam: Camera, pack: any, depthFactor: number, depth: number, halfW: number, fade = 1, vp?: number[] | null, aa = true, streamKey = 'column') {
    const df = depthFactor != null ? depthFactor : 1;
    const dp = depth != null ? depth : 0;
    const hw = halfW != null ? halfW : 0.5;
    const aaz = aa ? 1 : 0;   // GATE 1: analytic L/R cap-edge AA (u.p0.w) — ON for separated bars, OFF for the abutting ribbon
    templatePass(cam, pick(dp > 0 && df > 0 ? pipelines.columnExtrude : pipelines.column, 'column'), columnCornerBuf, COLUMN_VERT_COUNT, streamKey, pack, (i) => {
      const u = pack.batchU[i], c = u.color;
      block[16] = df; block[17] = dp; block[18] = hw; block[19] = aaz;                   // depthFactor, depth (world px), halfW (world px), aaEnable
      block[20] = c[0]; block[21] = c[1]; block[22] = c[2]; block[23] = 0;               // color rgb
      block[24] = (u.capAlpha != null ? u.capAlpha : 1) * fade;                          // front cap — the 2D fill α (opaque bar)
      block[25] = (u.wallAlpha != null ? u.wallAlpha : 0.6) * fade;                      // depth walls — damped (β>0 only; collapsed at β=0)
      block[26] = 0; block[27] = 0;
      setVp(28, vp);
      return 32;
    });
  }
  // P2 BOX — the arbitrary-rect sibling of drawColumn (the VPVR bins; + P&F/Renko boxes later). Each (x0,x1,yT,yB,z)
  // instance → the 30-vertex COLUMN_CORNERS template expanded in box.wgsl; the x-RANGE + z are PER-INSTANCE (no halfW/
  // depth uniform). β>0 → boxExtrude (cull:'back' = single coverage of the convex box, translucent-correct); β=0 (df=0)
  // → box (cull:'none' flat cap = the 2D rect, the candle-recipe proven-flat rect the binbox lacked). vp maps DATA→px
  // (identity = the VPVR's pixel-baked bins). aa per-draw (GATE 1 L/R-edge AA; the VPVR passes false — hard seams).
  function drawBox(cam: Camera, pack: any, depthFactor: number, fade = 1, vp?: number[] | null, aa = false) {
    const df = depthFactor != null ? depthFactor : 1;
    const aaz = aa ? 1 : 0;
    templatePass(cam, pick(df > 0 ? pipelines.boxExtrude : pipelines.box, 'box'), columnCornerBuf, COLUMN_VERT_COUNT, 'box', pack, (i) => {
      const u = pack.batchU[i], c = u.color;
      block[16] = df; block[17] = 0; block[18] = 0; block[19] = aaz;                          // depthFactor, (unused), (unused), aaEnable
      block[20] = c[0]; block[21] = c[1]; block[22] = c[2]; block[23] = 0;                     // color rgb
      block[24] = (u.capAlpha != null ? u.capAlpha : a3(c) >= 1 ? 0.16 : a3(c)) * fade;        // front cap = bin 2D fill α
      block[25] = (u.wallAlpha != null ? u.wallAlpha : 0.09) * fade;                           // depth walls — damped
      block[26] = 0; block[27] = 0;
      setVp(28, vp);
      return 32;
    });
  }
  // A2a-2 §2.5 — the extruding pane column's PLANAR SHADOW: the SAME pack through the SHADOW pipeline, the
  // GEOMETRY uniforms copied VERBATIM from drawColumn (the same df/depth/halfW/vp its column draw pushes —
  // any drift detaches the sheared silhouette from its column), overriding ONLY the colour (black), the
  // alphas (SHADOW_ALPHA·df on cap AND walls — shadowMax unions everything to one umbra) and aaEnable (0 —
  // the analytic L/R feather is meaningless on a sheared silhouette; the relief msaa:4 covers the edges).
  // Draws in the shadow stage, far ahead of the pane loop — the later drawColumn of the SAME pack re-binds
  // through the §2.6 seam (the shadow's vPack consumed pack.dirty first; one upload total).
  function drawColumnShadow(cam: Camera, pack: any, depthFactor: number, depth: number, halfW: number, vp?: number[] | null, streamKey = 'column') {
    const df = depthFactor != null ? depthFactor : 1;
    if (!(df > 0)) return;
    const dp = depth != null ? depth : 0;
    const hw = halfW != null ? halfW : 0.5;
    templatePass(cam, pipelines.columnShadow, columnCornerBuf, COLUMN_VERT_COUNT, streamKey, pack, (i) => {
      block[16] = df; block[17] = dp; block[18] = hw; block[19] = 0;      // GEOMETRY verbatim (df, depth, halfW); aaEnable = 0
      block[20] = 0; block[21] = 0; block[22] = 0; block[23] = 0;         // colour = black ⇒ premult (0,0,0,α) out of the unchanged FS
      block[24] = SHADOW_ALPHA * df;                                      // cap α — the umbra ×df ramp
      block[25] = SHADOW_ALPHA * df;                                      // wall α — same umbra (max unions overlaps anyway)
      block[26] = 0; block[27] = 0;
      setVp(28, vp);
      return 32;
    });
  }
  // GLASS TUBE — always two-pass (back faces then front faces) per range for correct convex translucency. Both
  // passes read the SAME uniform block (one push per range); only the pipeline (cull front/back) differs.
  // A2a-1 (§1.3/§1.4): cross-range BACK-TO-FRONT painter order — the one family with genuine cross-instance
  // translucent VOLUME overlap (premultiplied `over` is order-dependent; buffer order composited a far band
  // over a near one). Key = the homogeneous w of the frame's ONE camera at the VP-MAPPED centroid — the
  // production tube pack is DATA-space with syY<0, so a raw-centroid key would INVERT the y-order under
  // pitch while every identity-vp fixture passed; larger w = farther ⇒ sort DESCENDING w. `ranges.length ≤ 1`
  // skips the key path ENTIRELY (a 1-element permutation is the identity — the §1.4 CONTRACT: cam.project
  // gains its first renderer-side consumer here and a single-range draw must never need it); df=0 skips too
  // (every key equals 1 there — buffer order bit-exact, and zero sort work at rest). Stable insertion sort
  // (ties keep buffer order) on a reused per-pack scratch — zero steady-state allocation on the sort path.
  function drawTube(cam: Camera, pack: any, depthFactor: number, fade = 1, vp?: number[] | null) {
    if (!pass || !pack || !pack.ranges.length) return;
    const df = depthFactor != null ? depthFactor : 1;
    const ct = Math.min(1, df / TUBE_COV_BAND);
    const covRamp = ct * ct * (3 - 2 * ct);
    const K = pack.ranges.length;
    if (K >= 2 && (pack.dirty || !pack.sortCenters || pack.sortCenters.length < K * 2)) tubeSortCenters(pack);
    let order: Int32Array | null = null;
    if (df > 0 && K >= 2) {
      let s = pack.sortScratch;
      if (!s || s.order.length < K) { s = { keys: new Float64Array(K), order: new Int32Array(K) }; pack.sortScratch = s; }
      const cs = pack.sortCenters;
      const sxX = vp ? vp[0] : 1, txX = vp ? vp[1] : 0, syY = vp ? vp[2] : 1, tyY = vp ? vp[3] : 0;   // identity ⇒ the shader's setVp default
      for (let i = 0; i < K; i++) { s.keys[i] = cam.project(sxX * cs[i * 2] + txX, syY * cs[i * 2 + 1] + tyY, 0).w; s.order[i] = i; }
      for (let i = 1; i < K; i++) {                       // insertion sort: DESCENDING w (farthest first), stable, K ~ ≤8
        const oi = s.order[i], k = s.keys[oi];
        let j = i - 1;
        for (; j >= 0 && s.keys[s.order[j]] < k; j--) s.order[j + 1] = s.order[j];
        s.order[j + 1] = oi;
      }
      order = s.order;
    }
    const v = vPack('tube', pack);
    const m = cam.matrix();
    pass.setVertexBuffer(0, v.buffer, v.offset);
    for (let ii = 0; ii < K; ii++) {
      const i = order ? order[ii] : ii;
      const u = pack.batchU[i], c = u.color;
      const flatA = c.length > 3 ? c[3] : 0.1;
      const glassBase = u.glassBase != null ? u.glassBase : flatA;
      setMat(m);
      block[16] = df; block[17] = cam.sinBeta; block[18] = cam.cosBeta; block[19] = cam.cosYaw != null ? cam.cosYaw : 1;   // p0
      block[20] = covRamp; block[21] = 0; block[22] = 0; block[23] = 0;                                                     // p1
      block[24] = c[0]; block[25] = c[1]; block[26] = c[2]; block[27] = (flatA + (glassBase - flatA) * df) * fade;          // color + ramped base α
      block[28] = (u.rim != null ? u.rim : 0.22) * fade; block[29] = 0; block[30] = 0; block[31] = 0;                       // p2 rim
      setVp(32, vp);   // identity ⇒ centre+radii in pixel space (byte-identical); data-space pack supplies the real affine
      const off = uarena.push(block, 36);
      const r = pack.ranges[i];
      pass.setBindGroup(0, bindGroup, [off]);
      pass.setPipeline(pick(pipelines.tubeBack, 'tubeBack')); pass.draw(r.count, 1, r.first, 0);    // back faces first
      pass.setPipeline(pick(pipelines.tubeFront, 'tubeFront')); pass.draw(r.count, 1, r.first, 0);   // then front faces
    }
  }

  // ── generic intro-FX INSTANCED pass: additive billboards / glowing segments from a per-instance stream — write the
  //    stream, run `fillUniform` (setMat + the per-family block[16..19]), push ONE uniform block, one instanced draw
  //    of the 6-vert template × count. SAME once-per-frame-last invariant per family (its OWN stream, written-then-
  //    bound once → no write-alias; the candles draw a DIFFERENT stream, so FX before OR after them is fine). ──
  function fxInstancedPass(pipeline: GPURenderPipeline, quadBuf: GPUBuffer, streamKey: string, floatsPerInstance: number, data: Float32Array<ArrayBuffer>, count: number, fillUniform: () => void) {
    if (!pass || !(count > 0)) return;
    const stream = streams[streamKey] || (streams[streamKey] = makeStream(streamKey));   // lazy re-mint — evict() may have dropped the FX streams (deep rest); BASE set always (FX are full-screen, never per-cell)
    stream.write(data, count * floatsPerInstance);
    fillUniform();
    const off = uarena.push(block, 20);
    pass.setPipeline(pipeline);
    pass.setVertexBuffer(0, quadBuf);
    pass.setVertexBuffer(1, stream.buffer, 0);
    pass.setBindGroup(0, bindGroup, [off]);
    pass.draw(6, count, 0, 0);   // 6 verts (2 tris) × count instances
  }

  // ── intro-FX additive particles: instanced billboards. `data` = count·PARTICLE_FLOATS (x,y,size,r,g,b,alpha);
  //    opts.globalAlpha scales the layer. ──
  function drawParticles(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, opts: any) {
    fxInstancedPass(pipelines.particle, particleQuadBuf, 'particle', PARTICLE_FLOATS, data, count, () => {
      setMat(cam.matrix());
      block[16] = 2 / cam.cw; block[17] = 2 / cam.ch;   // pxScale (CSS px → NDC) for the billboard offset
      block[18] = opts && opts.globalAlpha != null ? opts.globalAlpha : 1; block[19] = 0;
    });
  }

  // ── intro-FX additive trails (glowing polylines as instanced segments). `data` = count·TRAIL_FLOATS
  //    (p0.xy,p1.xy,w,rgb,alpha,u0,u1); opts.globalAlpha scales the layer, opts.drawProgress (0..1) is the draw-on. ──
  function drawTrails(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, opts: any) {
    fxInstancedPass(pipelines.trail, trailQuadBuf, 'trail', TRAIL_FLOATS, data, count, () => {
      setMat(cam.matrix());
      block[16] = 2 / cam.cw; block[17] = 2 / cam.ch;
      block[18] = opts && opts.globalAlpha != null ? opts.globalAlpha : 1;
      block[19] = opts && opts.drawProgress != null ? opts.drawProgress : 1;
    });
  }

  // ── intro-FX additive rings (shockwave / ripple / halo). Reuses the particle unit quad; OWN 'ring' stream. `data`
  //    = count·RING_FLOATS (center.xy,radius,thick,rgb,alpha). ──
  function drawRings(cam: Camera, data: Float32Array<ArrayBuffer>, count: number, opts: any) {
    fxInstancedPass(pipelines.ring, particleQuadBuf, 'ring', RING_FLOATS, data, count, () => {
      setMat(cam.matrix());
      block[16] = 0; block[17] = 0; block[18] = opts && opts.globalAlpha != null ? opts.globalAlpha : 1; block[19] = 0;
    });
  }

  // ── doom-fire (phoenix) background: upload the low-res heat grid (R8 bytes) to the texture, draw the full-screen
  //    quad (NEAREST → pixelated, doom palette in the shader). `grid` = W·H Uint8Array (0..255 heat); alpha = the
  //    reveal fade (→0 before the handoff → byte-clean final frame). The (re)build of texture+bind group happens only
  //    when the grid dims change (once). Call FIRST in the frame so the candles draw over it. ──
  function drawFireField(grid: Uint8Array<ArrayBuffer>, W: number, H: number, alpha: number) {
    if (!pass || !(W > 0) || !(H > 0) || !(alpha > 0) || !grid) return;
    if (!fireTex || fireTexW !== W || fireTexH !== H) {
      if (fireTex) fireTex.destroy();
      fireTex = device.createTexture({ size: [W, H], format: 'r8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST, label: 'doomfire' });
      fireTexW = W; fireTexH = H;
      fireBind = device.createBindGroup({
        layout: pipelines.fireBindGroupLayout,
        entries: [{ binding: 0, resource: { buffer: fireUBuf } }, { binding: 1, resource: fireTex.createView() }, { binding: 2, resource: fireSampler }],
      });
    }
    device.queue.writeTexture({ texture: fireTex }, grid, { bytesPerRow: W, rowsPerImage: H }, { width: W, height: H });
    fireU[0] = alpha > 1 ? 1 : alpha; device.queue.writeBuffer(fireUBuf, 0, fireU, 0, 4);
    pass.setPipeline(pipelines.doomfire);
    pass.setBindGroup(0, fireBind);
    pass.draw(6, 1, 0, 0);
  }

  // ── backdrop: a full-screen VERTICAL gradient/tint (top→bot RGBA) × a global alpha. The reusable sky/dim drawn FIRST
  //    in the frame (behind the candles). `top`/`bot` = [r,g,b,a] in 0..1 (a optional, default 1); alpha = the reveal
  //    fade (→0 → invisible → byte-clean handoff). Bind group built once (lazy). Call FIRST so the candles draw over it. ──
  function drawBackdrop(top: number[], bot: number[], alpha: number) {
    if (!pass || !(alpha > 0)) return;
    if (!backdropBind) backdropBind = device.createBindGroup({
      layout: pipelines.backdropBindGroupLayout,
      entries: [{ binding: 0, resource: { buffer: backdropUBuf } }],
    });
    backdropU[0] = top[0]; backdropU[1] = top[1]; backdropU[2] = top[2]; backdropU[3] = top[3] != null ? top[3] : 1;
    backdropU[4] = bot[0]; backdropU[5] = bot[1]; backdropU[6] = bot[2]; backdropU[7] = bot[3] != null ? bot[3] : 1;
    backdropU[8] = alpha > 1 ? 1 : alpha; backdropU[9] = 0; backdropU[10] = 0; backdropU[11] = 0;
    device.queue.writeBuffer(backdropUBuf, 0, backdropU, 0, 12);
    pass.setPipeline(pipelines.backdrop);
    pass.setBindGroup(0, backdropBind);
    pass.draw(6, 1, 0, 0);
  }

  // ── tunnel (wormhole): a full-screen procedural rotating TUNNEL with an expanding central reveal hole. Drawn FIRST
  //    (behind the candles), like the backdrop. `p` = { centerX, centerY (uv 0..1), aspect, fade, spin, scroll, K,
  //    spiral, holeR, vignette, brightness } from wormhole-step. fade ≤ 0 → skip (byte-clean handoff). Opt-in (only the
  //    wormhole reveal calls this); mode3d never does → untouched. ──
  function drawTunnel(p: any) {
    if (!pass || !p || !(p.fade > 0)) return;
    if (!tunnelBind) tunnelBind = device.createBindGroup({
      layout: pipelines.tunnelBindGroupLayout,
      entries: [{ binding: 0, resource: { buffer: tunnelUBuf } }],
    });
    tunnelU[0] = p.centerX; tunnelU[1] = p.centerY; tunnelU[2] = p.aspect; tunnelU[3] = p.fade > 1 ? 1 : p.fade;
    tunnelU[4] = p.spin; tunnelU[5] = p.scroll; tunnelU[6] = p.K; tunnelU[7] = p.spiral;
    tunnelU[8] = p.holeR; tunnelU[9] = p.vignette != null ? p.vignette : 0; tunnelU[10] = p.brightness != null ? p.brightness : 1; tunnelU[11] = 0;
    device.queue.writeBuffer(tunnelUBuf, 0, tunnelU, 0, 12);
    pass.setPipeline(pipelines.tunnel);
    pass.setBindGroup(0, tunnelBind);
    pass.draw(6, 1, 0, 0);
  }

  // ── TEXT-UNIFY S-B.2 — the high-level chrome-text verb ──────────────────────
  // The renderer OWNS the engine text atlas + packer (the imageMarks ownership
  // pattern): lazy-minted at first use at the surface's dpr quantum, prebaked once
  // (zero hot-path rasterization), re-minted on a dpr change (monitor swap — the old
  // pages die with their atlas), freed at evict(). The FONTS GATE: in a worker the
  // FontFaceSet starts EMPTY — baking before the chrome webfont loads would cache
  // FALLBACK glyphs permanently (the S-A named trap); the host flips
  // setTextFontsReady(true) when self.fonts has the family (main-thread default =
  // ready — the page's own font pipeline governs there). Until ready, the verb is a
  // clean no-op (the SVG backend is the default voice anyway until S-C flips it).
  let textEngine: { atlas: ReturnType<typeof createEngineTextAtlas>; packer: ReturnType<typeof createTextPacker>; dprQ: number } | null = null;
  // main thread (document present) = ready by default (the page's font pipeline governs);
  // worker AND node scopes start NOT-ready — the worker host flips it after self.fonts
  // resolves the chrome family (render-worker-core), tests flip it explicitly.
  // (globalThis probe — this file also compiles under tsconfig.worker.json, no `dom` lib.)
  let textFontsReady = typeof (globalThis as { document?: unknown }).document !== 'undefined';
  function setTextFontsReady(ready: boolean) { textFontsReady = !!ready; }
  /** mint (or re-mint at a new dpr quantum) the text engine — shared by the draw verb and the
   *  ③ measure verb, which runs OUTSIDE a pass during layout. */
  function ensureTextEngine(dpr: number): NonNullable<typeof textEngine> {
    const q = dprQuantize(dpr);
    if (textEngine && textEngine.dprQ !== q) { textEngine.atlas.dispose(); textEngine = null; }
    if (!textEngine) {
      textEngine = { atlas: createEngineTextAtlas(device), packer: createTextPacker(), dprQ: q };
      prebakeChartChrome(textEngine.atlas, dpr);
    }
    return textEngine;
  }
  /** ③ — the EXACT width a label will occupy, in logical px, as the atlas would draw it.
   *  Layout callers that must place one run RELATIVE to another (the pie's name + value tail)
   *  need the real advance, not an em estimate. DISPLAY-ONLY by the determinism firewall: it
   *  positions pixels, it never decides an authoritative value.
   *  Before the fonts are ready it returns the DETERMINISTIC estimate and bakes nothing — a
   *  bake now would cache fallback-family glyphs for the session (the S-A trap). */
  function measureTextLabel(text: string, sizePx: number, weight = 400, face: TextFace = 'num'): number {
    const dpr = surface.dpr ? surface.dpr() : 1;
    if (!textFontsReady) return estimateWidthPx(text, sizePx, face === 'num' ? MONO_ADVANCE_EM : UI_ADVANCE_EM);
    const eng = ensureTextEngine(dpr);
    return atlasMeasure(eng.atlas, text, sizePx, dprQuantize(dpr), weight, face);
  }
  // S-C — the text lane's PIXEL-ORTHO matrix (column-major, reused scratch — zero-alloc):
  // css px → clip via the BACKING (x·2d/W − 1, 1 − y·2d/H), so a snapped label lands on a
  // whole device px by construction at EVERY dpr — no camera/box rounding in the chain.
  const textPixelMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -1, 1, 0, 1]);
  function drawTextLabels(cam: Camera, labels: readonly TextLabel[], u?: any) {
    if (!pass || !labels || labels.length === 0 || !textFontsReady) return;
    // chrome text paints the GUTTERS/strips too — never plot-clipped. Full attachment on the main
    // chart; INSIDE an active region cell the scissor stays the CELL, so a cell's labels can never
    // leak across its siblings. That bound is real, not hypothetical: the P6 multi regime IS N cell
    // frames each carrying its own text lane (draw-cells sets the region per cell, drawCellBody draws
    // `f.text` — draw-frame.ts:500 — and mode3d puts it on every flat frame, mode3d.ts:1886).
    // ⚠ WHAT GUARDS WHAT, measured rather than assumed: setRegion (:513-514) sets the VIEWPORT and
    // the scissor to the same rect, and clip-space clipping already bounds every fragment to the
    // viewport — so widening THIS scissor is pixel-identical on screen. The guard that fails on that
    // mutant is the command-emission unit test, renderer.test.mjs:2099; :2092-2093 pin BOTH
    // textPixelMat rows to the cell dims. The 2-cell e2e (tests/gpu-oracle/skin/p6-text-cells.spec.mjs)
    // is indifferent to the scissor and confirms the `vw` row END-TO-END only: a mutant giving each
    // cell its neighbour's width fails it 12/12 at both dprs, at the residency baseline, because the
    // swapped scale moves each cell's labels off its own bands. The `vh` row is out of that spec's
    // scope by its own header. The scissor stays because the viewport is the contract that must not
    // silently change under it.
    const ct = surface.targetSize();
    if (activeCellRect) {
      pass.setScissorRect(activeCellRect.x, activeCellRect.y, activeCellRect.w, activeCellRect.h);
    } else {
      pass.setScissorRect(0, 0, ct.width, ct.height);
    }
    const dpr = surface.dpr ? surface.dpr() : 1;
    // S-D.1 — CELL-SPACE mapping: inside a region cell the GPU VIEWPORT *is* the cell rect
    // (setRegion's setViewport, :513), so NDC spans the cell — the pixel-ortho scale must use the CELL dims
    // and the viewport does the translation. Cell rects are contractual integers (device px),
    // so a snapped chart-local label lands on a whole device pixel exactly like the
    // full-canvas path: device = r.x + round(x·d). Full-attachment path unchanged (ct dims).
    const vw = activeCellRect ? activeCellRect.w : ct.width;
    const vh = activeCellRect ? activeCellRect.h : ct.height;
    textPixelMat[0] = (2 * dpr) / Math.max(1, vw);
    textPixelMat[5] = (-2 * dpr) / Math.max(1, vh);
    const packs = ensureTextEngine(dpr).packer.pack(textEngine!.atlas, labels, dpr);
    // ARRAY ORDER IS PAINT ORDER — the packer emits every ③ halo bucket ahead of every fill
    // bucket, and the text pipeline blends with no depth test, so `paint-order: stroke fill`
    // survives only as long as this loop stays in order.
    for (let i = 0; i < packs.length; i++) {
      const p = packs[i];
      // The FIRST pack rides the REGISTERED eager 'text' stream (the AA-QUAD registry lesson —
      // the chrome charset fits one page in practice); the rest mint lazy keys. WHICH bucket
      // that is now varies per frame (a halo bucket takes index 0 whenever one exists), and
      // that is harmless by construction: a stream key names a vertex-data slice and nothing
      // else — the page texture rides u.texture and the RUN/SDF branch rides u.mode, per draw.
      drawText(p.data, p.count, { texture: p.texture, mode: p.mode, sdfRamp: p.sdfRamp, alpha: u && u.alpha != null ? u.alpha : 1, streamKey: i === 0 ? 'text' : 'text:' + i, pixelMatrix: textPixelMat });
    }
  }

  // DP-4 option S — DEEP-REST eviction (3D toggled off / chart hidden): free every per-canvas stream
  // (base + region cells' — the cells keep their rects; streams re-mint lazily on first use), the two
  // lazily-built FX textures (post-src is W×H×4 ≈ 5.7 MB at 1600×900 once an intro's POST pass ran;
  // doom-fire is small but free to drop), AND the P5/P9/P8 lattice + marks residents (P5+P9 review:
  // heatTex is W·H·4 r32float — up to 268 MB at the 8192² ceiling — and surfIndexBuf up to ~264 MB at
  // MAX_SURFACE_CELLS; leaving them resident defeated the whole point of deep rest). The uniform/vertex
  // arenas stay (the dynamic-offset bind group anchors the uniform buffer; together ~80 KB). SAFE by the
  // same structural re-seed that guards 'deactivate': the caller nulls its frame caches (worker
  // cache=null / mode3d last=null), so the next render is a FULL frame that re-writes every stream, and
  // every ensure* here re-creates on a null handle (ensureLattice resets dims/version with the texture;
  // image marks re-mint on Map miss; radial rings on ring-key miss). Call BETWEEN frames only
  // (deactivate is a message/API boundary, never mid-pass). Idempotent.
  function evict() {
    for (const k in streams) { streams[k].destroy(); delete streams[k]; }
    for (const cell of cells.values()) { for (const k in cell.streams) { cell.streams[k].destroy(); delete cell.streams[k]; } }
    boundSources.clear();
    if (postTex) { postTex.destroy(); postTex = null; postBind = null; postTexW = 0; postTexH = 0; postFresh = false; }
    if (fireTex) { fireTex.destroy(); fireTex = null; fireBind = null; fireTexW = 0; fireTexH = 0; }
    if (heatTex) { heatTex.destroy(); heatTex = null; }      // P5 value lattice (largest possible resident)
    if (heatLutTex) { heatLutTex.destroy(); heatLutTex = null; }
    heatBind = null; surfaceBind = null; polarBind = null;   // all three views bound the dead textures
    for (const lr of dotsLutRes.values()) lr.tex.destroy();   // §3.4 color-by-z LUTs (id-keyed; re-mint on next draw)
    dotsLutRes.clear();
    if (surfIndexBuf) { surfIndexBuf.destroy(); surfIndexBuf = null; surfIndexCount = 0; surfIndexW = 0; surfIndexH = 0; }
    for (const m of imageMarks.values()) { m.tex.destroy(); m.ubuf.destroy(); }
    imageMarks.clear();                                      // picture marks re-mint on Map miss (version-keyed)
    for (const r of radialRings.values()) { r.bBuf.destroy(); r.cBuf.destroy(); r.ubuf.destroy(); }
    radialRings.clear();                                     // P8 partition rings (small, but same policy)
    if (pqWhite) { pqWhite.destroy(); pqWhite = null; }   // P5: deep rest = 0 bytes (lazily re-minted)
    if (textEngine) { textEngine.atlas.dispose(); textEngine = null; }   // S-B.2: atlas pages die at deep rest (re-mint + re-prebake lazily)
  }

  return {
    beginFrame, endFrame, setClip, region, setRegion, evict,
    /** §5.3 S3 rider — flip the redirect (idempotent; takes effect at the NEXT beginFrame). */
    setRedirect(on: boolean) { redirected = on; },
    /** §5.3 S3 rider — the offscreen scene while redirected AND FRESH (postTex holds the
     *  latest rendered frame — the seal-p1 barrier), null otherwise: right after
     *  setRedirect(true) on an at-rest chart, after any swapchain-direct frame, after evict.
     *  Null is the §5.4 not-ready-is-NORMAL world — the compositor falls back to its
     *  below-accumulation; a STALE view is never served. The wiring pairs redirect ON with a
     *  repaint nudge to close the gap for at-rest charts (live ones self-heal in one tick). */
    backdropTexture: () => (redirected && postFresh ? postTex : null),
    isFlatFrame: () => flatMode,   // the flat/relief signal for THIS frame (after beginFrame) — draw-frame.ts branches the painter's family order on it at the flip (F-c2); dormant at F-c1 (eager MSAA-4 ⇒ always false)
    draw, drawMainRibbon, drawMainRibbonArc, drawAreaFill, drawMainMarkers, drawMainMarkersSized, drawMainMarkers3d, drawMainColumn, drawPfGlyphs, drawSceneShapes, drawSceneSegs, drawSceneTex, drawSceneTexExt, drawText, drawTextLabels, measureTextLabel, setTextFontsReady, drawSceneMesh, drawPaneQuads, drawRibbonReveal, drawAreaFillReveal, drawFading, drawCandleShadow, drawColumnShadow, drawTriList, drawFootprint, drawDots, drawTri, drawSlab, drawBox, drawColumn, drawTube, drawParticles, drawTrails, drawRings, drawFireField, drawBackdrop, drawTunnel, drawHeatmap, drawSurface, drawPolarHeat, drawImageMark, releaseImageMark, pruneImageMarks, drawRadialPartition, pruneRadialRings, drawWedges, drawQuads, drawStar,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const k in streams) streams[k].destroy();   // includes 'candle' — ONE destroy site for every cached stream
      for (const cell of cells.values()) for (const k in cell.streams) cell.streams[k].destroy();   // + every region cell's own cached streams
      cells.clear();
      uarena.destroy(); varena.destroy();
      fireUBuf.destroy(); if (fireTex) fireTex.destroy();   // doom-fire (sampler/bind group have no destroy — GC'd)
      backdropUBuf.destroy();   // backdrop (bind group GC'd)
      heatUBuf.destroy(); if (heatTex) heatTex.destroy(); if (heatLutTex) heatLutTex.destroy();   // P5 heatmap (sampler/bind GC'd)
      if (polarUBuf) polarUBuf.destroy();   // D14 polar view (lazy)
      for (const lr of dotsLutRes.values()) lr.tex.destroy();   // §3.4 color-by-z LUTs
      dotsLutRes.clear();
      surfUBuf.destroy(); if (surfIndexBuf) surfIndexBuf.destroy();   // P9 surface (shares the lattice textures above)
      for (const r of radialRings.values()) { r.bBuf.destroy(); r.cBuf.destroy(); r.ubuf.destroy(); }
      radialRings.clear();   // P8 partition rings
      for (const m of imageMarks.values()) { m.tex.destroy(); m.ubuf.destroy(); }
      imageMarks.clear();
      tunnelUBuf.destroy();     // tunnel (bind group GC'd)
      postUBuf.destroy(); if (postTex) postTex.destroy();   // post (sampler/bind group GC'd)
      if (pqWhite) pqWhite.destroy();                        // P5 panequad material fallback (bind group GC'd)
      if (textEngine) { textEngine.atlas.dispose(); textEngine = null; }   // S-C LOW-1: the chrome text atlas is per-canvas state on the SHARED device — an active destroy (unregister → dispose, no evict) must not leak its R8 pages
      // the SHARED static buffers (box geo + intro-FX templates) belong to createGpuShared.dispose() — NOT freed here.
    },
  };
}

export type CanvasRenderer = ReturnType<typeof createCanvasRenderer>;

/**
 * @param {GPUDevice} device
 * @param {{ format:GPUTextureFormat, sampleCount:number, depthFormat:GPUTextureFormat,
 *           colorTexture:()=>GPUTexture, depthTexture:()=>GPUTexture, currentTexture:()=>GPUTexture }} surface
 *
 * Single-canvas, single-device renderer (the original API): build the shared device half + one canvas half, owned
 * together. dispose() frees BOTH (per-canvas then shared) → byte-identical to the pre-split renderer. Multi-canvas
 * callers (the worker) build createGpuShared ONCE and createCanvasRenderer per chart instead.
 */
export function createRenderer(device: GPUDevice, surface: RenderSurface) {
  const shared = createGpuShared(device, surface);
  const canvas = createCanvasRenderer(shared, surface);
  return {
    ...canvas,
    dispose() { canvas.dispose(); shared.dispose(); },
  };
}
