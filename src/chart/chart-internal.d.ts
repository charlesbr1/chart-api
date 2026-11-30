// src/chart/chart-internal.d.ts — the PRIVILEGED internal surface's type pin (B3-c · §2.2/D5).
//
// Pinned PRE-MANGLE like chart-api.d.ts (the api-check consumes it; the minifier may mangle the
// runtime names — this file is never shipped). These members are deliberately NOT on ChartApi:
// app-chrome seams (drawings ops, magnet, sentinel, convict), engine/debug observables (the
// get3D* battery — race-free persisted counters the specs read), embedder-hostile seams
// (invalidate = the SVG chrome re-emit), and the RendererHost PORT accessor.
// D5 test h: NO member returns GPU-derived values (handles/textures/readbacks) — pinned by the
// NoGpuDerivedReturns guard in chart-internal.api-check.ts.

import type { IndicatorSpec, ScaleMode } from './chart-api';
import type { RendererHost } from '../layout/renderer-host.ts';
import type { ChartCoords } from '../chart-render/chart-coords.ts';
import type { ConvictRegister } from '../chart-ui/convict-register.ts';
import type { CameraConfig } from '../chart-3d/camera.ts';
import type { PortGeometry } from '../chart-render/geometry.ts';
import type { TextLabelKind } from '../chart-3d/webgpu/text/text-emitter.ts';
import type { TextFace } from '../chart-3d/webgpu/text/glyph-atlas.ts';

/** One drawing row as the toolbar/persistence layer sees it: the REQUIRED chrome fields the
 *  drawing-manager consumes + the host's raw line payload (open — per-tool fields vary). */
export type DrawingRow = { kind: string; hidden?: boolean; sentinel?: boolean; price?: number; text?: string } & Record<string, unknown>;

/** The privileged surface — obtain via `internalOf(api)` (chart-internal.ts); never a property
 *  of the public object (capability-by-import, D5 reachability). */
export interface ChartInternal {
  // ── app-chrome seams (page/toolbar/editor composition — not embedder API) ──
  /** Force the SVG CHROME re-emit (markers/levels stash) — distinct from the PORT's frame request. */
  invalidate(): void;
  /** P6 S5 (seal p1 MED) — force a GPU RE-SEED: drop the 3D caches + bump the render
   *  generation + schedule a FULL render (mode3d.invalidate) so the next paint POSTS a seed
   *  frame. The split-controller's requestFullRender rides this at single⇄multi flips (a
   *  fresh residency space needs seeds — a redraw against an unseeded cell THROWS by the
   *  hub's seed-before-skip law). No-op on a 2D-only view (no GPU residency to seed). */
  forceReseed(): void;
  /** P6 S6 T4 — the S4 snapshot assembler's per-cell feed: SnapshotCellInput minus the
   *  controller-owned id/rectDev. `camera` = mode3d's live camParams (the SHOWN β/yaw — the
   *  render truth the §10.2 tier law reads); `coords` = THE §15 portGeometryOf alias
   *  (identity-cached — the controller's freshness checkpoint compares it by reference).
   *  null while not ready (2D-only view, pre-layout camera, unstamped geometry) — the
   *  controller skips the cell that rebuild. Plain data (numbers + a scaleMode string). */
  snapshotCellInput(): { camera: CameraConfig; coords: PortGeometry } | null;
  /** The per-frame geometry snapshot of this instance's svg (crosshair/drawings coordinate space). */
  chartCoords(): (ChartCoords & { cw: number; ch: number; scaleMode: ScaleMode } & Record<string, unknown>) | null;
  /** Price → full label in this instance's price context (axis/legend formatting). */
  formatPrice(p: number): string;
  /** The live-extended series when live is running, else the committed one (legend read-out). */
  liveSeries(): unknown;
  /** Rendered-frame transition state (a tf preview or an asset morph owns the surface). */
  isTransitioning(): boolean;
  /** Replace the indicator instance layout (editor/page composition). */
  applyLayout(specs: IndicatorSpec[]): void;
  /** The instance list (keys+types+cfg) — the pickers/legends/3D-lock read it. */
  listInstances(): Array<{ key: string; type: string; visible?: boolean } & Record<string, unknown>>;
  /** L2 observability: overlay path-prebuild counters (specs/devtools). */
  indicatorsPrebuildStats(): unknown;

  // ── drawings / annotations (toolbar + page sync — the drawing tools' privileged ops) ──
  listDrawings(): DrawingRow[];
  updateDrawing(idx: number, patch: unknown): void;
  removeDrawing(idx: number): void;
  setDrawingHidden(idx: number, hidden: boolean): void;
  jumpToDrawing(idx: number): void;
  restampSelfgrade(): void;
  setSentinel(idx: number, on: boolean): void;
  convictRegister(): ConvictRegister | null;
  getSelection(): unknown;
  setMagnet(on: boolean): void;
  getMagnet(): boolean;

  // ── engine/debug observables (race-free persisted counters — the spec suites' oracles) ──
  get3DInView(): boolean;
  get3DPostCount(): number;
  get3DMsaaIntentCount(): number;
  /** B7 e2e seams: destroy the live LOCAL device (false on the worker sink) / kill the page render worker through the shared death path (false when no worker). */
  debug3DKillDevice(): boolean;
  debug3DKillWorker(): boolean;
  /** DP4-1 e2e seam: one production-shaped live tick (close-only forming-bar rewrite + the live fast-path tail). Returns whether the O(1) path landed (false = fell back to scheduleRender). */
  debug3DLiveTick(close: number): boolean;
  get3DPackStats(): { full: number; fast: number };
  get3DPaneStats(): { collect: number; reuse: number; lastDraws: number };
  get3DPaneInfo(): unknown[];
  /** T7.b b3a: the volume band {maxV, volBottom, volH} of the last render (the flux overlay projects a volume-axis coord through it), or null when no volume indicator drew this frame. */
  volumeBand(): { maxV: number; volBottom: number; volH: number } | null;
  /** P5-B tests/debug: the VP bin-group classes of the last 3D overlay collect (['vp-up','vp-dn'] under line/area + updown proves the RAW-direction threading). */
  get3DVpBinClasses(): string[];
  get3DDashLevels(): number[];
  get3DLastPrice(): { y: number; price: number; up: boolean | null; color: number[] } | null;
  /** D15 — the cached box chrome summary ({whiskerCount, medianCount, bodyAlpha}; null = none) — tests/debug. */
  get3DBoxChrome(): { whiskerCount: number; medianCount: number; bodyAlpha: number | null } | null;
  get3DRevealBand(): unknown;
  /** S-D.1 — the GPU-label ORACLE (tests/debug): the mounted TextLabel set or null when the
   * lane is silent (svg voice / tilt / fonts fallback). Display-only observability.
   * `kind` is the GPU-voice twin of the SVG voice's CSS class — without it, an assertion about a
   * pane REF label cannot tell itself apart from a plain tick carrying the same digits, which is
   * exactly what made three specs weaken to the fallback voice when the labels moved backends.
   * ③ widened it with `font` (the atlas face — the twin of the SVG voice's font-family, and the
   * only way an assertion can tell the mono chrome numerals from the sans label text). */
  getTextLabels(): readonly { text: string; kind?: TextLabelKind; cls?: string; font?: TextFace; halo?: { color: number; widthPx: number }; letterSpacingEm?: number; x: number; y: number; sizePx: number; anchor?: 'start' | 'middle' | 'end'; weight?: number; color: number; opacity?: number }[] | null;
  get3DMorphInfo(): unknown;
  get3DLastMorphOvDraws(): number;
  get3DLastMorphPlan(): unknown;
  get3DLastMorphProg(): { n: number; ticks: unknown[] };
  get3DLastMorphSrcCount(): number;
  get3DMorphSeq(): number;
  get3DOverlayCounts(): Record<string, number>;
  get3DSlabAlphas(): unknown[];
  get3DDotCount(): number;
  get3DFootprintCount(): number;
  get3DFacileOverlayParity(): unknown;
  /** #14b tests/debug: the per-bar u32 `0xRRGGBBAA` barColors column the GPU candle pack renders (flux
   *  `color bars:`), as a plain number[] — restores the END-TO-END candle-body-barcolor coverage the SVG
   *  `path.body.flux-barcolor` proxy lost to the b8 GPU demolition. It is `indicators.barColors(series)` — the
   *  EXACT column `barColorsOf` feeds the GPU — so it carries the LIVE MTF-lock recolor + stacked-last-wins
   *  merge. null when no visible barcolor instance (⇒ default up/down candles). */
  barColorsForTest(): number[] | null;
  /** P2 probe (flux editor): windowed pull of an instance's COMPUTED series columns — delegates
   *  `indicators.zSeries` (the mode3d/arcade seam; `ok` gates on per-key length) plus the rendered
   *  series length `n` (time-travel bounds). `seriesKeys` = `instSeriesKey(key, name)` composed via
   *  `getIndicators().instSeriesKey`. null on a torn-down chart. */
  instanceSeriesWindow(seriesKeys: string[], a: number, b: number):
    { n: number; a: number; len: number; cols: Record<string, Float32Array>; ok: boolean } | null;

  // ── the RendererHost PORT (B3-a — the layout/LM lifecycle boundary) ──
  rendererHost(): RendererHost;

  // ── the SPATIAL port (P5 S7 — the LM spatial session's chart seam, rendererHost sibling).
  //    null when the GPU renderer is absent (pure-DOM degrade — spatial lifts stay refused
  //    through hostCellPresent, never a half-wired session). cameraParams is the OPAQUE
  //    CamToken producer (tier law: the LM never reads a field off it); setSpatialQuads
  //    accepts the session's structural SpatialDraw twins verbatim. ──
  spatialPort(): {
    cameraParams(): unknown;
    setSpatialQuads(list: readonly import('../chart-3d/webgpu/draw-frame.ts').SpatialDraw[] | null): void;
    dataFromWorld(x: number, y: number): { bar: number; price: number } | null;
    worldFromData(bar: number, price: number): { x: number; y: number } | null;
    sparkline(n: number): Float32Array | null;
  } | null;

  // ── page probe stashes (chart-boot assigns; scratch Playwright probes read them via
  //    ChartPageInternal — they must NEVER sit on the PUBLIC object, the walk forbids it) ──
  _tampons?: unknown;
  _noise?: unknown;
  _bottomInset?: unknown;
}
