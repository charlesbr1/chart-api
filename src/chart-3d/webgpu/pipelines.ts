// src/chart-3d/webgpu/pipelines.ts — builds every GPURenderPipeline + the shared/​FX bind-group layouts, ONCE per
// device (design §2), by FOLDING the typed `PIPELINE_DESCRIPTORS` table (pipeline-descriptors.ts) into
// `device.createRenderPipeline` calls — replacing the ~20 hand-written `pipe()` literals with one loop over data.
// A new type = one descriptor row (+ a KERNELS entry for a new kernel), not a new literal here (DESIGN-b2 §4).
//
// Each kernel welds its WGSL module to its vertex layouts + bind-group-layout kind, so a pipeline can never pair a
// module with a foreign layout. All geometry pipelines: triangle-list, MSAA `sampleCount`, the surface colour
// format, `depth24plus`, the shared dynamic-offset uniform bind group; they differ only in shader module, vertex
// layout, depthCompare/depthWrite, cull/frontFace, and blend. `frontFace:'cw'` on the culling pipelines compensates
// the framebuffer-Y flip vs WebGL window space (design §1b). The four full-screen FX (doomfire/backdrop/tunnel/post)
// build vertices from `@builtin(vertex_index)` (no vertex buffers) and carry their own bind-group layout; `post` is
// single-sample + no-depth (the swapchain composite). The return is `satisfies Pipelines` so each named `renderer.ts`
// access (`pipelines.candle`) stays a statically-checked PROPERTY (a bare Record would downgrade it to an index read);
// the 34-key COMPLETENESS, however, rests on the `byKey as Record<PipelineKey>` cast — a dropped/dup descriptor key is
// caught by the tests (the label deep-equal + the length asserts), not by tsc. Byte-identical to the
// hand-written literals — pinned by renderer.test.mjs (the pipeline descriptor table) + the gpu-oracle pixels.
// (34 = the original 20 + the flip's 3 RELIEF flat variants + A2a-2's 2 planar-shadow rows + the T4 pfGlyph row
// + item C's 2 arc rows + the 4 P3-T3 scene rows + the P5 panequad row + the T5V sceneTexExt row.)

import { KERNELS, PIPELINE_DESCRIPTORS, blendState, type PipelineDescriptor, type GeomPipeline, type PipelineKey, type FlatKey, type BglKind, type Pipelines } from './pipeline-descriptors.ts';

/**
 * @param {GPUDevice} device @param {GPUTextureFormat} format @param {number} sampleCount @param {GPUTextureFormat} depthFormat
 * @returns {Pipelines} the 25 named pipelines + the shared uniform + the fire/backdrop/tunnel bind-group layouts.
 */
export function buildPipelines(device: GPUDevice, format: GPUTextureFormat, sampleCount: number, depthFormat: GPUTextureFormat): Pipelines {
  // ── the shared single dynamic-offset uniform bind group (every geometry pipeline). minBindingSize 0 → the
  //    per-draw binding spans a full 256B UniformArena block (≥ every struct). ──
  const bindGroupLayout = device.createBindGroupLayout({
    label: 'chart3d-uniform',
    entries: [{
      binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
      buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 0 },
    }],
  });
  const uniformLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] });

  // §3.4 color-by-z (dots3d): the SAME dynamic-offset arena block as 'uniform' (vertex+fragment)
  // PLUS the LUT texture/sampler the fragment ramps heights through. Its own layout — 'fire' is
  // FRAGMENT-only and non-dynamic, so neither the arena push nor the vertex read fit it.
  const dotsLutBindGroupLayout = device.createBindGroupLayout({
    label: 'dots-lut',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 0 } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });
  const dotsLutLayout = device.createPipelineLayout({ bindGroupLayouts: [dotsLutBindGroupLayout] });

  // doom-fire needs its OWN bind group layout (uniform + a sampled texture + a sampler); `post` reuses it.
  const fireBindGroupLayout = device.createBindGroupLayout({
    label: 'doomfire',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });
  const fireLayout = device.createPipelineLayout({ bindGroupLayouts: [fireBindGroupLayout] });
  // backdrop + tunnel: a uniform-only layout each (a full-screen tint/sky · a procedural wormhole tunnel, no texture).
  const backdropBindGroupLayout = device.createBindGroupLayout({
    label: 'backdrop',
    entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
  });
  const backdropLayout = device.createPipelineLayout({ bindGroupLayouts: [backdropBindGroupLayout] });
  const tunnelBindGroupLayout = device.createBindGroupLayout({
    label: 'tunnel',
    entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
  });
  const tunnelLayout = device.createPipelineLayout({ bindGroupLayouts: [tunnelBindGroupLayout] });
  // DP-5 P5 — heat (VERTEX-visible uniform: the quad corners live there; UNFILTERABLE r32float
  // values read by textureLoad; filterable rgba8 LUT + its sampler) and image (uniform + one
  // filterable texture + sampler — like fire, but the vertex stage reads the uniform too).
  const heatBindGroupLayout = device.createBindGroupLayout({
    label: 'heat',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      // VERTEX too: the P9 surface displaces its mesh from the SAME value texture (heat reads it in FS only — a visibility superset is harmless)
      { binding: 1, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });
  const heatLayout = device.createPipelineLayout({ bindGroupLayouts: [heatBindGroupLayout] });
  const imageBindGroupLayout = device.createBindGroupLayout({
    label: 'image',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });
  const imageLayout = device.createPipelineLayout({ bindGroupLayouts: [imageBindGroupLayout] });
  // DP-5 P8 partition shading — uniform + the ring's cumulative-boundary/color STORAGE tables.
  const radialBindGroupLayout = device.createBindGroupLayout({
    label: 'radial',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    ],
  });
  const radialLayout = device.createPipelineLayout({ bindGroupLayouts: [radialBindGroupLayout] });
  // P3-T3.b2 — sceneTex : group(0) = l'uniforme dynamique partagé (VS+FS), group(1) = texture + sampler
  // (bind group PER-TEXTURE, bâti/caché par le renderer via ce layout exporté).
  const sceneTexBindGroupLayout = device.createBindGroupLayout({
    label: 'scene-tex',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });
  const uniformTexLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout, sceneTexBindGroupLayout] });
  // T5V.a — sceneTexExt : group(1) = texture EXTERNE (vidéo zéro-copie) + sampler. Le bind
  // group est créé PAR APPEL par le renderer (une GPUExternalTexture EXPIRE en fin de tâche —
  // jamais de cache) ; le layout seul est partagé ici.
  const sceneTexExtBindGroupLayout = device.createBindGroupLayout({
    label: 'scene-tex-ext',
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, externalTexture: {} },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });
  const uniformTexExtLayout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout, sceneTexExtBindGroupLayout] });

  // ── one shader module per KERNEL (built lazily, memoized) → two pipelines sharing a kernel (candle/candleFading,
  //    line/footprint, tube back/front, column/columnExtrude, box/boxExtrude) share the SAME module object. ──
  const modules: Record<string, GPUShaderModule> = {};
  const moduleFor = (kernelKey: string, code: string, label: string) => (modules[kernelKey] ??= device.createShaderModule({ code, label }));
  const layoutFor = (bgl: BglKind) => (bgl === 'uniform' ? uniformLayout : bgl === 'uniformTex' ? uniformTexLayout : bgl === 'uniformTexExt' ? uniformTexExtLayout : bgl === 'dotsLut' ? dotsLutLayout : bgl === 'fire' ? fireLayout : bgl === 'backdrop' ? backdropLayout : bgl === 'heat' ? heatLayout : bgl === 'image' ? imageLayout : bgl === 'radial' ? radialLayout : tunnelLayout);
  const target = (blend: GPUBlendState | undefined): GPUColorTargetState[] => [{ format, blend, writeMask: GPUColorWrite.ALL }];
  // RELIEF (§8) + SHADOW (A2a-2) overrides — BOTH vertex-stage-only, each joined iff present on the row (the
  // ONE constants seam, shared by the main builder AND the flat1x twin derivation so the two can't drift).
  // Absent axes take the WGSL defaults (RELIEF=1, SHADOW=0) — such rows pass no constants at all.
  const geomConstants = (d: GeomPipeline): Record<string, number> | undefined => {
    if (d.relief == null && d.shadow == null) return undefined;
    const c: Record<string, number> = {};
    if (d.relief != null) c.RELIEF = d.relief;
    if (d.shadow != null) c.SHADOW = d.shadow;
    return c;
  };

  // Fold ONE descriptor → its GPURenderPipeline, resolving kernel/blend/depth/cull. GEOM: the shared layout, the
  // kernel's vertex buffers, an always-present depth attachment, MSAA `sampleCount`. FX: the kernel's own layout, NO
  // vertex buffers, cull:'none' + no frontFace (a full-screen pass), depth per `ms.depth` ('none' → omitted), count
  // per `ms.sampleCount` ('one' → 1). Reproduces the hand-written descriptors field-for-field (§4).
  function buildPipeline(d: PipelineDescriptor): GPURenderPipeline {
    const targets = target(blendState(d.blend));
    if (d.cat === 'geom') {
      const kernel = KERNELS[d.kernel];   // d.kernel narrowed to GeomKernelKey → GeomKernel (has `buffers`)
      const module = moduleFor(d.kernel, kernel.module, kernel.label ?? d.kernel);
      // RELIEF/SHADOW overrides: set on the VERTEX stage (the only stage that reads them) via the shared
      // geomConstants seam. Absent (line/dots/tri/tube — no overrides) → no `constants` at all.
      const vertex: GPUVertexState = { module, entryPoint: 'vs', buffers: [...kernel.buffers] };
      const constants = geomConstants(d);
      if (constants) vertex.constants = constants;
      return device.createRenderPipeline({
        label: d.gpuLabel ?? d.key, layout: layoutFor(kernel.bgl),
        vertex,
        fragment: { module, entryPoint: 'fs', targets },
        primitive: { topology: 'triangle-list', cullMode: d.cull, frontFace: d.frontFace ?? 'ccw' },
        depthStencil: { format: depthFormat, depthWriteEnabled: d.depthWrite, depthCompare: d.depthTest },
        multisample: { count: sampleCount },
      });
    }
    const kernel = KERNELS[d.kernel];     // d.kernel narrowed to FxKernelKey → FxKernel (its own bgl, no buffers)
    const module = moduleFor(d.kernel, kernel.module, kernel.label ?? d.kernel);
    return device.createRenderPipeline({
      label: d.gpuLabel ?? d.key, layout: layoutFor(kernel.bgl),
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: d.ms.depth === 'none' ? undefined : { format: depthFormat, depthWriteEnabled: d.depthWrite === true, depthCompare: d.ms.depth },   // P9: the self-occluding surface writes; every other fx stays read-only
      multisample: { count: d.ms.sampleCount === 'one' ? 1 : sampleCount },
    });
  }

  // ── F-b: DERIVE a flat-frame geom pipeline's msaa:1 NO-depth twin (the F-c flat default). Identical module/vertex/
  //    fragment/blend/cull/frontFace + RELIEF constant — ONLY count→1 and the depthStencil dropped (painter's order,
  //    single-sample; analytic coverage AA carries the edges — B5). Because it is DERIVED from the descriptor, the
  //    twin's state can never drift from its parent, and "msaa:1 + depth" is unauthorable. DORMANT until the flip (F-c).
  function buildGeomFlat1x(d: GeomPipeline): GPURenderPipeline {
    const kernel = KERNELS[d.kernel];
    const module = moduleFor(d.kernel, kernel.module, kernel.label ?? d.kernel);
    const vertex: GPUVertexState = { module, entryPoint: 'vs', buffers: [...kernel.buffers] };
    const constants = geomConstants(d);
    if (constants) vertex.constants = constants;
    return device.createRenderPipeline({
      label: `${d.gpuLabel ?? d.key}-1x`, layout: layoutFor(kernel.bgl),
      vertex,
      fragment: { module, entryPoint: 'fs', targets: target(blendState(d.blend)) },
      primitive: { topology: 'triangle-list', cullMode: d.cull, frontFace: d.frontFace ?? 'ccw' },
      // no depthStencil — painter's order at flat; single-sample — the swapchain-direct target (§7.3, D2-f).
      multisample: { count: 1 },
    });
  }

  const byKey: Record<string, GPURenderPipeline> = {};
  const flat1x: Record<string, GPURenderPipeline> = {};
  for (const d of PIPELINE_DESCRIPTORS) {
    byKey[d.key] = buildPipeline(d);
    if (d.cat === 'geom' && d.flat1x) flat1x[d.key] = buildGeomFlat1x(d);   // the 12 flat-frame twins (candleFadingFlat un-flagged — morph is always MSAA-4)
  }

  return {
    bindGroupLayout,
    dotsLutBindGroupLayout,
    ...(byKey as Record<PipelineKey, GPURenderPipeline>),
    flat1x: flat1x as Record<FlatKey, GPURenderPipeline>,
    fireBindGroupLayout, backdropBindGroupLayout, tunnelBindGroupLayout, sceneTexBindGroupLayout, sceneTexExtBindGroupLayout,
    heatBindGroupLayout, imageBindGroupLayout, radialBindGroupLayout,
  } satisfies Pipelines;
}
