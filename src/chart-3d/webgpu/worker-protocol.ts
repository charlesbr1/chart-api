// src/chart-3d/webgpu/worker-protocol.ts — the message contract between the MAIN thread (mode3d, the "frame producer")
// and the ONE per-page render WORKER (render-worker.ts, the "frame consumer", DESIGN-display §7.6). Both sides import
// these types; the worker runs `drawFrame` off-thread against its per-canvas renderer, fed the posted frames. The
// hit-test + the DOM reads/writes stay main-thread, so — unlike apichart under OffscreenCanvas — we lose nothing.
//
// PHASE A3 status: A3c-1 = register/resize/frame/clear/unregister; A3c-2 = the S5-caching BUFFER-RESIDENCY split: a
// 'frame' (heavy = renderFull) SEEDS the worker's per-chart cache (the candle Float32Array + the overlay packs) THEN
// draws; a 'redraw' (light = redrawCamera) posts ONLY cam/vp/clip + the candle `upload` directive + the small panes,
// and the worker REUSES its resident candle + overlay buffers (the renderer's GrowBuffers + pack.dirty=false / upload:
// 'skip' skip the re-upload) → a pan/zoom/tilt/autoscale/live-tick re-streams 0 candle+overlay bytes across the thread.
// DP-4: the PANE PACKS ride the residency cache too — a 'frame' seeds them keyed by the pane's stable instance key;
// a 'redraw' carries only the per-pane GEOMETRY (rect/halfW/vp/aa — pan/autoscale rebuild those main-side) and the
// worker recomposes against its resident packs. Structural safety: pane packs only ever change through a re-collect,
// and every re-collect path is a renderFull ⇒ a full re-seeding 'frame' (a pane add/remove bails reusePaneDraws).
// (A3c-3 wires mode3d to post frame/redraw.)

import type { GpuFrame, MorphFrame, XfadeFrame, PaneDraw, CompareDraw, SpatialDraw } from './draw-frame.ts';

/** A per-page-unique chart id (the main thread mints it; the worker keys its Map<id, {surface, renderer}> on it). */
export type ChartId = number;

/** DP-4 — one sub-pane's PER-FRAME redraw payload. DATA-SPACE panes (they carry a `vp`) travel as a
 *  PaneDraw minus its pack: the heavy pack is RESIDENT worker-side (seeded by the last 'frame', looked up
 *  by `key`) and the fresh vp remaps it — zero pack bytes on the wire. PIXEL-BAKED panes (NO `vp` — the
 *  chopZone ribbon: column X written in absolute px, re-COLLECTED by redrawCamera on any view move) keep
 *  their `pack` on the wire: their bytes genuinely changed, a resident copy would render at the OLD view's
 *  pixels (the seal-1'' regression). The worker draws a carried pack AND refreshes its resident slot with
 *  it, so a later still-view redraw (geometry-only again) reuses the newest bytes. */
export type RedrawPaneGeom = Omit<PaneDraw, 'pack'> & { pack?: PaneDraw['pack'] };
/** The 'redraw' message's panes: the frame scalars + per-pane payloads (geometry-only when data-space). */
export type RedrawPanes = { flat: boolean; clip: GpuFrame['clip']; lineDepth: number; draws: RedrawPaneGeom[] };

/** L3a — one COMPARE lane's PER-FRAME redraw payload: GEOMETRY ONLY. The ratio-space pack is RESIDENT
 *  worker-side (seeded by the last 'frame', looked up by `key`) and the fresh `vp` remaps it — 0 pack bytes
 *  on the wire (color/alpha are static per full frame ⇒ they ride the resident cache; only the vp is
 *  camera-fresh, the ribbon-style precedent). A geom whose key is absent from the seed drops the redraw
 *  (a compare add/remove bumps the render generation ⇒ a full 're-seeding 'frame' precedes it — the pane stance). */
export type RedrawCompareGeom = { key: string; vp: CompareDraw['vp'] };

/** The 'redraw' message's MAIN-series delta — the per-pass scalars for the worker's RESIDENT main pack, KIND-TAGGED
 *  in lockstep with `GpuFrame['main']` (the worker drops a redraw whose kind ≠ its seeded cache's kind — a type swap
 *  always re-seeds through a full 'frame' first, so a mismatch means a stale message). The prism variant carries the
 *  candle affine/width scalars + the live-tick partial (`floats` = the mutated last-instance floats the worker applies
 *  to its resident copy). P4.2 grows a 'ribbon' variant (trailing-segment partial). */
export type RedrawMain =
  | { kind: 'prism'; viewport: Extract<GpuFrame['main'], { kind: 'prism' }>['viewport']; widthMode: boolean;
      upload?: 'skip' | { first: number; len: number; floats?: Float32Array } }
  | { kind: 'ribbon'; viewport: Extract<GpuFrame['main'], { kind: 'ribbon' }>['viewport'];
      upload?: 'skip' | { first: number; len: number; floats?: Float32Array };     // halfW/color/lineAlpha ride the seeded cache (static per full frame)
      fillUpload?: 'skip' | { first: number; len: number; floats?: Float32Array } }   // P4.3 AREA: the fill's own live partial (the trailing quad's 18 floats); absent = no fill / no change
  | { kind: 'quad'; viewport: Extract<GpuFrame['main'], { kind: 'quad' }>['viewport']; halfW: number;
      upload?: 'skip' | { first: number; len: number; floats?: Float32Array } }   // DP-3 T2.2 columns: halfW rides EVERY redraw (zoom-dependent px-per-bar); the up/down streams + colours + depth ride the seeded cache
  | { kind: 'pfglyph'; viewport: Extract<GpuFrame['main'], { kind: 'pfglyph' }>['viewport']; halfW: number;
      upload?: 'skip' | { first: number; len: number; floats?: Float32Array } }   // DP-3 T4-P3 P&F marks: halfW rides EVERY redraw (zoom-dependent); the X/O cell streams + colours + strokePx ride the seeded cache
  | { kind: 'kagi'; viewport: Extract<GpuFrame['main'], { kind: 'kagi' }>['viewport']; thinHalfW: number; thickHalfW: number;
      upload?: 'skip' | { first: number; len: number; floats?: Float32Array } };   // DP-3 Kagi: the half-widths ride EVERY redraw (zoom-dependent); the thin/thick streams + colours + lineDepth ride the seeded cache

/** P6 S3 — the redraw's CORE payload (everything a camera-delta carries, minus the message envelope),
 *  factored out so the legacy 'redraw' message AND a 'cells' cell's 'delta' payload share ONE shape (and
 *  the worker shares ONE recompose — render-worker-core.recomposeFromCache). `spatial` deliberately stays
 *  on each ENVELOPE: the legacy message carries the chart's own lane; the 'cells' message carries the
 *  SCENE lane once, hostCellId-stamped. Field semantics are unchanged from the pre-P6 'redraw' member:
 *  main = the kind-tagged delta (affine/width scalars + the upload directive); panes = geometry-only when
 *  data-space (packs worker-resident); lastPrice re-posted whole (live ticks move it); compares =
 *  geometry-only ({key, vp} — packs worker-resident). */
export type RedrawCore = {
  camParams: GpuFrame['camParams']; clip: GpuFrame['clip'];
  main: RedrawMain;
  drawColors: GpuFrame['drawColors']; ovVp: GpuFrame['ovVp']; lineDepth: GpuFrame['lineDepth'];
  panes: RedrawPanes;
  lastPrice?: GpuFrame['lastPrice'];
  compares?: RedrawCompareGeom[];
  // TEXT-UNIFY S-D.1 — the chrome-text labels ride the CORE (not the legacy envelope), so a
  // 'cells' delta carries them exactly like the legacy 'redraw': re-posted WHOLE per gesture
  // frame (tiny strings/positions; the atlas is worker-resident), never cached. The legacy
  // message's WIRE SHAPE is unchanged (its envelope already spreads RedrawCore flat).
  text?: GpuFrame['text'];
  // ② AXIS-BANDS — px-baked under-data quads, re-posted WHOLE per gesture (the lastPrice
  // discipline; the producer re-bakes them at the fresh coords each redraw).
  annotationBands?: GpuFrame['annotationBands'];
};

/** P6 S3 §3.4 — ONE cell's payload inside a 'cells' message. 'seed' (= renderFull: seed THIS cell's
 *  residency at `epoch` + draw) · 'delta' (= redrawCamera: recompose against THIS cell's residency — a
 *  stale epoch/kind/unseeded delta degrades that CELL to a transparent hole for this message, never a
 *  stale draw) · 'clear' (the cell went degenerate/pre-data or suspended: DROP its residency — a hole
 *  until re-seeded). One cellId may appear twice in order (seed then delta — the hub's same-rAF pair);
 *  the worker processes entries sequentially. */
export type CellPayload = {
  cellId: string; epoch: number;
  payload: { kind: 'seed'; frame: GpuFrame } | { kind: 'delta'; redraw: RedrawCore } | { kind: 'clear' };
};

/** MAIN → WORKER. `cw`/`ch` are the canvas CSS size, `dpr` the device-pixel ratio (the worker owns surface.resize,
 *  so the sizing the main thread's `dpr()`/getCoords read must travel WITH every render message — camParams carries
 *  cw/ch for the camera, but the surface needs cw/ch/dpr explicitly). */
export type ToWorker =
  // transferControlToOffscreen the chart's canvas → the worker builds its surface + per-canvas renderer (sharing the
  // ONE device + ONE pipeline set). `canvas` is TRANSFERRED (the main thread keeps the <canvas> element for layout/
  // hit-test; only its rendering control moves off-thread).
  | { type: 'register'; id: ChartId; canvas: OffscreenCanvas; cw: number; ch: number; dpr: number }
  | { type: 'resize'; id: ChartId; cw: number; ch: number; dpr: number }
  // the F4 region ASSIGNMENT (a LAYOUT-CHANGE call, never per-frame — the RendererHost port's `region()`, B3):
  // the worker applies it to its per-canvas renderer between messages, i.e. never mid-pass by construction
  // (renderer.ts region contract). `null` tears the cells down to the single base cell. Mirrors renderer.region's
  // own structural argument type; the drawing cell LOOP that consumes the cells lands with the LM (palier 6).
  | { type: 'region'; id: ChartId; list: readonly { id: string; rect: { x: number; y: number; w: number; h: number } }[] | null }
  // HEAVY frame (= renderFull): the full GpuFrame (kind-tagged main pack + overlay packs + pane draws). The worker draws
  // it AND SEEDS its per-chart residency cache {main (kind-tagged data/count/scalars), overlays, EPOCH} for the next 'redraw'.
  // `epoch` = the main thread's per-chart cache GENERATION (bumped whenever it invalidates its own last/lastOverlays):
  // the worker stamps it on the seeded cache so a stale-generation 'redraw' (see below) is dropped — the structural
  // safety for the B cull (a 'redraw' posted after a DROPPED/CULLED 'frame' must not reuse an out-of-date worker cache).
  | { type: 'frame'; id: ChartId; cw: number; ch: number; dpr: number; epoch: number; frame: GpuFrame }
  // LIGHT frame (= redrawCamera): NO main-pack data, NO overlay packs — the worker reuses its resident cache (seeded by
  // the last 'frame'). Carries only the per-pass scalars (cam/clip/colours/affines) + the kind-tagged `main` delta
  // (RedrawMain: the affine/width scalars + the `upload` directive — 'skip' → reuse; {first,len,floats} → apply the
  // live-tick partial to the resident main data) + the small re-posted panes.
  // `epoch` = the CURRENT main-thread generation: the worker DROPS this redraw if it ≠ the seeded cache's epoch (the main
  // thread bumped its generation — invalidated — since the frame the worker holds; a full re-seed is coming, don't reuse
  // the stale cache in the meantime). In steady state main re-seeds (renderFull) before any redraw, so the epochs match;
  // the guard bites only when a re-seeding 'frame' was skipped (culled / lost) and a 'redraw' still reached the worker.
  | ({ type: 'redraw'; id: ChartId; cw: number; ch: number; dpr: number; epoch: number;
      spatial?: readonly SpatialDraw[] }   // P5: the lifted panes, re-posted WHOLE (the lastPrice discipline — ≤8 quads, never cached; the textures are worker-resident by paneId)
     & RedrawCore)                          // P6 S3: the core rides the factored RedrawCore (shared with a 'cells' delta) — the WIRE SHAPE is unchanged (same fields, same semantics; the per-field docs live on RedrawCore; S-D.1 moved `text` INTO the core so cells carry it too)
  // P6 S3 §3.4 — the MULTI-CELL frame: ONE message, ONE scene paint. The worker draws EVERY region cell
  // each message (region order = the solver's fold order — trap #4): cells present here draw from their
  // fresh payload; absent cells draw from their per-cell residency (epochs untouched). tier = max
  // depthFactor over the drawn cells (one tilted cell ⇒ the relief frame for the whole canvas — §10.2;
  // flat cells then draw df=0 inside it, the shipped flat-in-relief path). `spatial` = the SCENE lane,
  // hostCellId-stamped, re-posted WHOLE (≤8, the P5 discipline) — each cell draws its own subset inside
  // its region, clipped by construction (setRegion scissor). FX lanes are UNSUPPORTED inside cells
  // (renderer precondition (3)) — this message cannot express them, structurally.
  | { type: 'cells'; id: ChartId; cw: number; ch: number; dpr: number;
      cells: readonly CellPayload[];
      spatial?: readonly (SpatialDraw & { hostCellId: string })[] }
  // a clear-only frame (the transparent loadOp:clear, no draws — the pre-data/degenerate state).
  | { type: 'clear'; id: ChartId; cw: number; ch: number; dpr: number }
  // ONE asset-switch MORPH tick (A3c-3 c): a TRANSIENT cross-fade pass (NOT a GpuFrame — it doesn't touch the residency
  // cache; the post-settle 'frame' re-seeds it). All the lerp/progress MATH is done main-side; this carries the per-tick
  // result. structuredClone'd (NOT transferred): the candle/surplus buffers are REUSED main-side across ticks, the
  // src/tgt packs are constant — copies are cheap (a brief one-shot) and leave the producer's buffers intact.
  | { type: 'morph'; id: ChartId; cw: number; ch: number; dpr: number; frame: MorphFrame }
  // ONE type-switch CROSSFADE tick (DP-3 T3-B): a TRANSIENT dual-alpha pass (src @ 1−t, tgt @ t, each under
  // its own affine) — like 'morph', it never touches the residency cache; the settle 'frame' re-seeds.
  | { type: 'xfade'; id: ChartId; cw: number; ch: number; dpr: number; frame: XfadeFrame }
  // F-c3 TILT-INTENT (DESIGN-b2-fc §4): the main thread posts this at the orientation RISING EDGE (flat → relief,
  // mode3d's setRotation/setYaw/activation — BEFORE the first relief frame is even scheduled), and the worker
  // prepays the ~106 MB 4× MSAA pair (policy.intent(): ensureMsaa + defuse a pending hysteresis release) so the
  // first relief frame renders against an already-allocated pair — the alloc runs in an EARLIER task, off the
  // frame path. Purely a prefetch hint: the per-frame df policy remains the correctness fallback.
  | { type: 'msaaIntent'; id: ChartId }
  // 3D toggled OFF (the chart stays registered, the canvas hidden): RE-ARM the worker's per-chart `painted` flag (+ drop
  // its residency cache) so a re-activation's first 'frame' re-posts 'ready' → the host re-hides the 2D candles. Keeps the
  // renderer/device resources (mirrors the local device staying alive across a toggle) but drops the 4× MSAA pair
  // (policy.rest() — a hidden chart is DEEP REST, F-c3 §4); a full release is 'unregister' (dispose).
  | { type: 'deactivate'; id: ChartId }
  // §5.3 chart-under-glass REDIRECT (P4-depth S3): while ON, every frame/redraw/clear of this
  // chart resolves to its offscreen post texture and an IDENTITY composite blits it to the
  // swapchain (the shipped POST path with neutral params — visually unchanged, ~0.1 ms). The
  // texture is then readable by the compositor family through the entry's chartBackdrop seam
  // (same worker, same device — the §16 invariant grade-2b stands on). HANDLED AT THE ENTRY
  // (render-worker.ts): the core never routes it — an unregistered/queued chart drops it
  // silently, which is safe because the L4 choreography re-posts ON at every gesture-intent.
  | { type: 'redirect'; id: ChartId; on: boolean; rect?: { x: number; y: number; w: number; h: number } }
  // release this chart's GPU resources (renderer + surface) — the chart was destroyed / disposed.
  | { type: 'unregister'; id: ChartId };

/** WORKER → MAIN. */
export type FromWorker =
  // the chart painted its FIRST frame → the host may now hide the 2D candles (seamless: β=0 is pixel-identical).
  // `cellId` (P6 S3): present when a CELLS paint included this cell for the first time since its seed —
  // the cell hub routes it to that cell's own listener ('ready' fires PER CELL, §3.3); absent = the
  // legacy chart-level first paint (the pre-P6 contract, byte-identical).
  | { type: 'ready'; id: ChartId; cellId?: string }
  // TEXT-UNIFY S-B.3b — the chrome webfont resolved in the WORKER FontFaceSet: every
  // chart re-renders once so a STATIC chart shows its GPU labels without waiting for a
  // gesture (the pre-ready text frames no-opped their text lane).
  | { type: 'fontsready' }
  // S-C LOW-2 — the chrome webfont load capped its retries (terminal 'failed'): every gpu-voiced
  // chart re-enables its SVG axis voice for the session (the GPU text lane would otherwise run
  // permanently blank where SVG degrades to the monospace fallback). Broadcast, like fontsready.
  | { type: 'fontsfailed' }
  // WebGPU init HARD-failed for the whole worker (no adapter/device). WebGPU is mandatory (new-devices-only), so this
  // is an error state, not a 2D fallback — the host shows a GPU-unavailable boundary.
  | { type: 'unavailable' }
  // the GPUDevice was LOST (driver reset / TDR / eviction). The worker disposed every chart's device-bound resources +
  // the shared pipelines but RETAINS each canvas; the main thread drops its frame caches (last/lastOverlays/lastPaneDraws)
  // and re-posts a frame → the worker re-acquires the device + rebuilds from the retained canvas (NOT a re-register —
  // the canvas can't be re-transferred, so the worker owns the recovery).
  | { type: 'devicelost' };
