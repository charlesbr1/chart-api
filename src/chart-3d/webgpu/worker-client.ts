// src/chart-3d/webgpu/worker-client.ts — the MAIN-thread CLIENT for the per-page render worker (drop-SVG §7.6). Owns the
// ONE Worker per page (spawned lazily on first registerChart), mints chart ids, transferControlToOffscreen's each
// chart's canvas, posts the ToWorker messages (built by post-frame.ts), and routes FromWorker replies back to the
// registering chart. mode3d (the per-chart producer) calls registerChart() and drives the returned ChartHandle; it
// KEEPS its <canvas> element for layout/hit-test — only the RENDERING control moves off-thread, so (unlike apichart
// under OffscreenCanvas) we lose no SVG picking. The Worker + its ONE GPUDevice + ONE GpuShared live for the page's
// lifetime (one device per page, the multi-chart prerequisite); per-chart GPU resources are freed on handle.unregister().
//
// NB: this is MAIN-thread glue (DOM types: HTMLCanvasElement/OffscreenCanvas/Worker) — NOT on the worker's import graph
// (the worker is render-worker.ts), so it is checked by the main tsconfig, not tsconfig.worker.json.

import type { ToWorker, FromWorker, ChartId, CellPayload } from './worker-protocol.ts';
import type { SpatialDraw } from './draw-frame.ts';
import { frameMessage, redrawMessage, type PostSize } from './post-frame.ts';
import { markDashLanesClean, type GpuFrame, type MorphFrame, type XfadeFrame } from './draw-frame.ts';
import type { CompToWorker, CompFromWorker } from '../../layout/chrome-compositor.ts';

/** Receives this chart's FromWorker messages: 'ready' (this chart's first paint) targeted by id; 'unavailable' +
 *  'devicelost' (worker-wide) broadcast to every registered chart. */
export type ChartListener = (m: FromWorker) => void;

/** The per-chart control surface mode3d drives (one per registered canvas). */
export type ChartHandle = {
  readonly id: ChartId;
  frame(f: GpuFrame, sz: PostSize, epoch: number): void;     // heavy seed   (= renderFull → 'frame': seed the residency cache at `epoch` + draw)
  redraw(f: GpuFrame, sz: PostSize, epoch: number): void;    // light delta  (= redrawCamera → 'redraw': reuse the resident cache + draw; dropped if epoch ≠ the cache's)
  morph(f: MorphFrame, sz: PostSize): void;
  xfade(f: XfadeFrame, sz: PostSize): void;          // ONE type-switch crossfade tick (transient — DP-3 T3-B)   // one asset-switch morph tick (= renderMorph → 'morph': a transient cross-fade pass)
  clear(sz: PostSize): void;                  // clear-only frame (degenerate / pre-data) → invalidates the worker cache
  resize(sz: PostSize): void;                 // size-only (rare; frame/redraw/clear also carry size)
  region(list: readonly { id: string; rect: { x: number; y: number; w: number; h: number } }[] | null): void;   // F4 layout-cell assignment (RendererHost.region — B3); null = base cell
  // P6 S3 §3.4 — ONE coalesced multi-cell scene paint (the cell hub's flush): the aggregated per-cell
  // payloads + the scene spatial lane, with the transfer list the payload builders accumulated.
  cells(body: { cells: readonly CellPayload[]; spatial?: readonly (SpatialDraw & { hostCellId: string })[] }, sz: PostSize, transfer: readonly Transferable[]): void;

  msaaIntent(): void;                         // F-c3 tilt-intent (orientation rising edge) — the worker prepays the 4× MSAA pair off the frame path
  deactivate(): void;                         // 3D toggled OFF — re-arm the worker's painted flag + drop its cache (+ the 4× pair; renderer/device kept)
  unregister(): void;                         // free this chart's GPU resources (the chart was destroyed/disposed)
};

// ── the page singleton (module-level; one render worker per page) ──
let _worker: Worker | null = null;
let _spawnFailed = false;                                  // a construction throw → don't retry every register (the caller falls back to local)
let _nextId: ChartId = 1;
const _listeners = new Map<ChartId, ChartListener>();
const _canvases = new Map<ChartId, HTMLCanvasElement>();   // I2b: the ELEMENT stays measurable after transferControlToOffscreen
let _factory: (() => Worker) | null = null;                // test injection (a fake Worker); production spawns the real module worker
let _comp: CompChannelHandlers | null = null;              // the ONE comp/* channel (P-LM L4 — the skin wiring owns the socket)

function ensureWorker(): Worker | null {
  if (_worker) return _worker;
  if (_spawnFailed) return null;
  try {
    if (_factory) { _worker = _factory(); }
    else {
      const W = (typeof Worker !== 'undefined') ? Worker : null;
      if (!W) { _spawnFailed = true; return null; }       // no Worker (SSR / a stripped runtime) → caller stays local
      _worker = new W(new URL('./render-worker.ts', import.meta.url), { type: 'module' });   // build.mjs rewrites this URL to the hashed worker bundle (WORKER_IMPORTERS)
    }
  } catch (_e) { _worker = null; _spawnFailed = true; return null; }
  _worker.onmessage = (e: MessageEvent<FromWorker | CompFromWorker>) => {
    // The 2nd message family (P-LM L4): 'comp/'-prefixed replies belong to the compositor
    // channel ALONE — routed before the chart branches (an id-less CompFromWorker would
    // otherwise broadcast to every chart listener). Mirror of render-worker.ts's inbound split.
    const t = (e.data as { type?: unknown }).type;
    if (typeof t === 'string' && t.startsWith('comp/')) { _comp?.onMessage(e.data as CompFromWorker); return; }
    const m = e.data as FromWorker;
    if (m && 'id' in m && m.id != null) { const l = _listeners.get(m.id); if (l) l(m); }   // 'ready' → its own chart
    else { for (const l of _listeners.values()) l(m); }                                     // 'unavailable' / 'devicelost' (worker-wide) → every chart
  };
  // A worker-level error = the module failed to load (404 on the hashed bundle / CSP / a syntax error) or a fatal
  // uncaught throw (the core wraps every message in try/catch, so this is essentially load failure). The page's
  // canvases are already TRANSFERRED (can't fall back to local) → fail(): every registered chart gets
  // 'unavailable' (the GPU-unsupported boundary) and the dead worker is dropped.
  _worker.onerror = () => fail();
  return _worker;
}

/** The ONE worker-death implementation (B7): drop the worker so future registers fall back to the local
 *  renderer, then broadcast 'unavailable' to a SNAPSHOT of the registered listeners (the boundary — the
 *  canvases are transferred, no local fallback exists for them). Shared by the real `onerror` AND the
 *  debug kill below — the debug path exercises THIS code, never a parallel reimplementation. */
function fail() {
  _spawnFailed = true; _worker = null;
  const dead = [..._listeners.values()]; _listeners.clear(); _canvases.clear();
  const comp = _comp; _comp = null;                        // the channel dies WITH the worker (its canvas is transferred and gone)
  for (const l of dead) l({ type: 'unavailable' });
  comp?.onWorkerDead();
}

/** B7 debug/e2e seam (`api.debug3DKillWorker` → mode3d → here): kill the page worker the way a REAL death
 *  behaves. Captures the worker BEFORE fail() nulls it, runs the shared fail() (broadcast + drop), then
 *  terminates the captured instance. Returns false when no worker is live (local sink / already dead). */
export function debugKillWorker(): boolean {
  const w = _worker;
  if (!w) return false;
  fail();
  try { w.terminate(); } catch { /* a dying worker may already be gone */ }
  return true;
}

/** §5.3 P4-I2: flip the scene→postTex reroute for EVERY registered chart. v0 = the single
 *  main chart; the palier-6 multi-chart pass narrows this to the FOCUSED id (CompPane id
 *  threading — see the P4 handoff « LEFT OPEN »). Posts ride the same ordered socket as the
 *  frames, so an ON posted before a repaint nudge reroutes that very redraw. Never SPAWNS a
 *  worker (display-only rider): no worker (local sink / dead / never registered) ⇒ no-op —
 *  the compositor's 'chart' panes then fall back to the below-accumulation (§5.4, correct).
 *
 *  I2b geometry: `measure` maps each chart's CANVAS ELEMENT (it stays in the DOM — only its
 *  CONTROL was transferred) to its placement rect on the compositor canvas in DEVICE px; the
 *  rect rides the redirect message and drives the splice's setViewport splat. The boot owns
 *  the geometry policy (it knows the workspace root and the dpr); this module only owns the
 *  id⇄canvas registry. No measure / a null rect ⇒ the message carries none and the worker
 *  serves the acc fallback (never a stretched full-canvas blit). Re-posting ON with a fresh
 *  rect is the layout-change path (idempotent worker-side — the map entry just updates). */
export function redirectCharts(on: boolean, measure?: (canvas: HTMLCanvasElement) => { x: number; y: number; w: number; h: number } | null): void {
  if (_worker === null) return;
  for (const id of _listeners.keys()) {
    const canvas = _canvases.get(id);
    const rect = on && measure !== undefined && canvas !== undefined ? measure(canvas) : null;
    const m: ToWorker = rect !== null ? { type: 'redirect', id, on, rect } : { type: 'redirect', id, on };
    _worker.postMessage(m);
  }
}

// ── the compositor channel (P-LM L4 — the ONE comp/* socket, owned by the skin wiring) ──

export interface CompChannelHandlers {
  /** every inbound 'comp/*' message ('comp/lost' device loss, 'comp/warn' telemetry). */
  onMessage(m: CompFromWorker): void;
  /** the WORKER died (load failure / fatal throw): the compositor canvas is transferred and
   *  gone with it — the wiring must tear the skin down entirely (vs comp/lost, where the
   *  compositor survives on a fresh device and only capture handles are stale). */
  onWorkerDead(): void;
}

export interface CompChannel {
  post(msg: CompToWorker, transfer?: unknown[]): void;
  /** detach the handlers (idempotent; a dead channel's post is a silent no-op). */
  release(): void;
}

/** Claim the page worker's comp/* family. ONE channel at a time (the L4 wiring owns the
 *  socket — a second claim is a caller bug, fail-loud); null when the worker can't spawn
 *  (SSR / stripped runtime / prior spawn failure — the workspace stays a pure-DOM workspace).
 *  Spawns the page worker if absent: the compositor may attach before any chart registers
 *  (the lm-workspace harness has no chart at all). */
export function acquireCompChannel(handlers: CompChannelHandlers): CompChannel | null {
  if (_comp !== null) throw new Error('worker-client: the comp channel is already claimed');
  const worker = ensureWorker();
  if (!worker) return null;
  _comp = handlers;
  return {
    post(msg, transfer) {
      // Post through the LIVE singleton, not a captured worker: after a fail() the dead
      // channel must go quiet, and _comp is nulled exactly there. The cast is the T1→DOM
      // wire boundary: compositor-client speaks unknown[] (layout never sees lib.dom's
      // Transferable), the real payloads are OffscreenCanvas/ImageBitmap.
      if (_comp === handlers && _worker !== null) _worker.postMessage(msg, (transfer ?? []) as Transferable[]);
    },
    release() {
      if (_comp === handlers) _comp = null;
    },
  };
}

/** Can this canvas be driven by the worker? (Worker + OffscreenCanvas + transferControlToOffscreen all present.) A
 *  false → mode3d uses the main-thread (local) renderer instead. */
export function canUseRenderWorker(canvas: HTMLCanvasElement): boolean {
  return typeof Worker !== 'undefined'
    && typeof OffscreenCanvas !== 'undefined'
    && typeof canvas.transferControlToOffscreen === 'function';
}

/** Transfer the canvas to the page worker + register the chart. Returns a handle, or null if the worker can't spawn
 *  (the caller falls back to the local renderer). transferControlToOffscreen is PERMANENT, so registerChart is called
 *  ONCE per canvas (mode3d's ensureGPU); the chart stays registered across a 3D off→on toggle. */
export function registerChart(canvas: HTMLCanvasElement, sz: PostSize, onMessage: ChartListener): ChartHandle | null {
  const worker = ensureWorker();
  if (!worker) return null;
  const id = _nextId++;
  const off = canvas.transferControlToOffscreen();
  _listeners.set(id, onMessage);
  _canvases.set(id, canvas);
  const reg: ToWorker = { type: 'register', id, canvas: off, cw: sz.cw, ch: sz.ch, dpr: sz.dpr };
  worker.postMessage(reg, [off]);                          // the OffscreenCanvas is TRANSFERRED (its rendering control moves off-thread)
  return {
    id,
    frame(f, s, epoch) { const { msg, transfer } = frameMessage(id, s, f, epoch); worker.postMessage(msg, transfer); markDashLanesClean(f); },     // transfers the right-sized candle COPY (zero-copy); overlays/panes ride structuredClone. Clean AFTER the post (trap #11 — the clone must carry dirty=true so the worker seeds/writes its residents)
    redraw(f, s, epoch) { const { msg, transfer } = redrawMessage(id, s, f, epoch); worker.postMessage(msg, transfer); markDashLanesClean(f); },    // transfers only the 44-B live-tick floats copy (else nothing); clean AFTER the post (same discipline)
    morph(f, s) { const m: ToWorker = { type: 'morph', id, cw: s.cw, ch: s.ch, dpr: s.dpr, frame: f }; worker.postMessage(m); },   // structuredClone (NO transfer): the candle/surplus buffers are reused main-side across ticks, the packs are constant
    xfade(f, s) { const m: ToWorker = { type: 'xfade', id, cw: s.cw, ch: s.ch, dpr: s.dpr, frame: f }; worker.postMessage(m); },   // structuredClone (NO transfer): the src snapshot is reused across ticks; the tgt stream is the reused fullOut scratch

    clear(s) { const m: ToWorker = { type: 'clear', id, cw: s.cw, ch: s.ch, dpr: s.dpr }; worker.postMessage(m); },
    resize(s) { const m: ToWorker = { type: 'resize', id, cw: s.cw, ch: s.ch, dpr: s.dpr }; worker.postMessage(m); },
    region(list) { const m: ToWorker = { type: 'region', id, list }; worker.postMessage(m); },   // F4 layout-cell assignment (structuredClone — a tiny list, layout-change cadence)
    cells(body, s, transfer) { const m: ToWorker = { type: 'cells', id, cw: s.cw, ch: s.ch, dpr: s.dpr, cells: body.cells, ...(body.spatial !== undefined ? { spatial: body.spatial } : {}) }; worker.postMessage(m, transfer as Transferable[]); },   // P6 S3 — the coalesced scene paint (the hub cleans the producer lanes AFTER this returns, trap #11)
    msaaIntent() { const m: ToWorker = { type: 'msaaIntent', id }; worker.postMessage(m); },     // F-c3 tilt-intent prefetch (gesture-time, before the first relief frame)
    deactivate() { const m: ToWorker = { type: 'deactivate', id }; worker.postMessage(m); },
    unregister() { const m: ToWorker = { type: 'unregister', id }; worker.postMessage(m); _listeners.delete(id); _canvases.delete(id); },
  };
}

/** test-only: inject a fake Worker factory + reset the singleton (the production worker is page-lived, so a test that
 *  re-registers needs a clean slate). Pass null to clear the injection. */
export function __setWorkerFactoryForTest(factory: (() => Worker) | null) {
  try { _worker?.terminate(); } catch { /* */ }
  _factory = factory; _worker = null; _spawnFailed = false; _nextId = 1; _listeners.clear(); _canvases.clear();
  _comp = null;
}
