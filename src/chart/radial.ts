// src/chart/radial.ts — the RADIAL CONTAINERS (DESIGN-chart-types §2): pie · donut · sunburst
// · gauge · bullet · funnel · pyramid · spider as the ONE engine parameterized — same device/
// surface/renderer/pipelines, same theme tokens, same a11y discipline — with NO BarStore/axes
// (a pie has no cartesian frame; its categories are slice labels, §8). Scope: the closed-
// partition render (one drawRadialPartition per ring), the §6.5 gauge composition (band+zones+
// needle = ONE drawWedges; ticks/read-out = SVG chrome; bullet = the linear twin on quadAA
// rects), the §6.4 funnel/pyramid trapezoid stack (quadAA instances + true-centroid inside
// labels), the §6.8 spider (ALL series = ONE instanced drawStar on the D13 star-SDF; polygonal
// web + spoke/ring labels = SVG chrome), the D8 pie/donut SIDE LABELS (pieLabelLayout columns
// + elbow leaders on the SVG chrome; the pie radius is label-budgeted — pieRadiusBudget) and
// EXPLODE (setExploded: the partition paints the exploded slice TRANSPARENT — the sunburst-
// filler mechanism — and ONE arc-SDF wedge instance repaints it at the offset center, so the
// partition-of-unity seams of every remaining neighbor pair survive and nothing double-draws),
// the CPU hit + tooltip + ARIA mirror per type, resize, destroy. Sunburst carries NO D8 side
// labels: the design's sunburst labels are D7's own mined work (chord-gate arc labels, upright
// flip — a different mechanism), deliberately not built here.
//
// §9.2 MOTION (the polish slice, wired): needle spring (closed-form under-damped, C1
// retarget — radial-anim.ts), zone recolor fade (OKLAB mix at the DATA change, never at a
// needle crossing), funnel/pyramid stage grow (staggered width pop), pie explode glide (the
// HOLE stays immediate — premult-zero at set; only the repainted wedge glides). The driver is
// render() itself: its tail re-schedules ONLY while a tween lives (finite-settle — no idle
// rAF loop, ever). The clock is INJECTED (config.clock) for deterministic tests;
// prefers-reduced-motion (or config.motion 'off') SNAPS — no tween is ever installed. Hits,
// read-outs and ARIA mirrors read FINAL state only (motion is display-only by construction).
// The radar draw-on remains deliberately unwired (not in the owner's §3.4 build list).
//
// Angle conventions: the partition path is noon-start clockwise (radial-partition.ts); the
// gauge and spider paths are the radial-gauge.ts family convention (degrees from +x, positive
// toward noon — a screen point at angle a lies along (cos a, −sin a); radar spokes at
// spokeAngle(k, N), and drawStar's default startRad −π/2 IS that convention read in screen
// atan2 space, so the GPU polygon and the SVG chrome agree by construction). Authoritative
// hits are CPU walks (sliceAtPoint / pointInTrapezoid / activeZone / spokeSnap + vertex
// distance); the pointer→angle inverses here are display-grade tooltips only (the one
// sanctioned atan2, like the sunburst ring inverse).
//
// AA policy (§6.4 AA-QUAD — the recorded upgrade path, BUILT): EVERY radial container runs
// the FLAT msaa:1 default. Pie/donut/sunburst/gauge/spider always did (P8/star kernels carry
// analytic AA); funnel/pyramid/bullet stages+rects and polar-area slices now ride the quadAA
// kernel (one instance per quad, 1-device-px analytic edge feather) — the 4× MSAA mitigation
// those paths held over the AA-less `line` kernel is DEAD (memory + fill-rate ×4 reclaimed).

import { createDevice } from '../chart-3d/webgpu/device.ts';
import { createSurface } from '../chart-3d/webgpu/surface.ts';
import { createRenderer } from '../chart-3d/webgpu/renderer.ts';
import { makeCamera } from '../chart-3d/camera.ts';
import { partition, sliceAtPoint, explodeOffset, type PartitionSlice, type PartitionError } from '../chart-render/radial-partition.ts';
import { treemapLayout, type TreemapNode } from '../chart-render/treemap-layout.ts';
import { categoricalColor, hexToRgb, hexToU32, CHART_TOKENS, SITE_TOKENS, SOFT_FILL_ALPHA, LINE_ALPHA, sampleColormap, DIVERGING_STOPS, EASE, MOTION_MS, rgbToOklab, oklabToRgb, colormapLUT, SEQUENTIAL_STOPS } from '../chart-render/chart-theme.ts';
import type { TextLabel, TextLabelKind } from '../chart-3d/webgpu/text/text-emitter.ts';
import type { TextFace } from '../chart-3d/webgpu/text/glyph-atlas.ts';
import { springStart, springAt, springRetarget, transitionU, staggerU, NEEDLE_SPRING, type SpringState } from '../chart-render/radial-anim.ts';
import { formatQty } from '../chart-render/interaction-registry.ts';
import { tableOf, bindTable, type Table, type CategoricalColumn, type NumericColumn } from '../chart-render/table.ts';
import { valueToAngle, gaugeTicks, activeZone, fitGauge, radarRadii, radarPreconditions, spokeSnap, spokeAngle, type GaugeZone } from '../chart-render/radial-gauge.ts';
import { stack, type StackOpts, type StackSlice, type StackError } from '../chart-render/radial-stack.ts';
import { validatePolarGrid, polarCellAt, physicalCol, fitPolar, polarCellPath, polarLabelStep, polarLabelVisible, type PolarGeom } from '../chart-render/polar-heat.ts';
import { createLatticeStream, type LatticeStream } from '../chart-render/lattice-stream.ts';
import { dotVertices, DOT_FLOATS, AREA_FILL_ALPHA } from '../chart-3d/overlay-geometry.ts';   // D14-full §6.9: points billboards + the area data-voice alpha (P4 parity)
import { packBatches } from '../chart-3d/webgpu/draw-frame.ts';                                // D14-full §6.9: the shared pack shape (ranges in VERTEX units)
import { WEDGE_FLOATS, wedgeInstance, gaugeNeedleWedge, pointInTrapezoid, quadrantAnchor, ellipsizeToWidth, radarWebScale, pieRadiusBudget, pieLabelLayout, funnelLabelPlan, PIE_LABEL_MIN_FRAC, PIE_EXPLODE_CLAMP_PX, PIE_LEADER_GAP_PX, FUNNEL_LABEL_FONT_PX, UI_ADVANCE_EM, type PieLabelSlice, MONO_ADVANCE_EM } from '../chart-render/radial-chrome.ts';

export interface RadialConfig {
  type: 'pie' | 'donut' | 'sunburst' | 'gauge' | 'bullet' | 'funnel' | 'pyramid' | 'spider' | 'polar';
  /** donut hole as a RADIUS fraction of the outer radius (the apichart diameter-as-radius
   *  trap is the documented deob trap — this is a radius ratio). Default 0.55 for donut. */
  holeFrac?: number;
  /** D8 side labels for pie/donut: 'sides' (default — leader-line columns, label-budgeted
   *  radius) or 'none' (the bare partition, DOM and radius exactly as before). Other types
   *  ignore it. */
  labels?: 'sides' | 'none';
  /** §3.4 polish — BULLET only (any other type THROWS at create: a silently-ignored knob is
   *  the family anti-pattern): 'vertical' runs the track bottom→top (min at the BOTTOM),
   *  tick labels to the RIGHT, read-out ABOVE. Default 'horizontal'. */
  orientation?: 'horizontal' | 'vertical';
  /** §9.2 motion policy: 'auto' (default — honors prefers-reduced-motion by SNAPPING),
   *  'off' (always snap — no tween is ever installed), 'on' (force motion — demos/tests). */
  motion?: 'auto' | 'on' | 'off';
  /** §9.2 driver clock in ms (default performance.now) — inject a fake for deterministic
   *  motion tests; every tween samples THIS clock, never Date. */
  clock?: () => number;
  a11y?: boolean;
}

/** setGauge's parameter (gauge + bullet doors). Angles are family-convention degrees
 *  (defaults 210 → −30: the classic speedometer sweep); the bullet maps the SAME value model
 *  onto a horizontal track and ignores the angles. */
export interface GaugeSpec {
  value: number;
  min: number;
  max: number;
  /** Ordered zones (first-match-wins overlap policy — activeZone's contract). Without an
   *  explicit color a zone samples the DIVERGING colormap at its midpoint (ruby low →
   *  neutral → mint high — the §9.5 semantic). */
  zones?: Array<{ from: number; to: number; color?: string }>;
  /** Semantic threshold values → strongest ticks (nice ∪ thresholds, arc-length thinning). */
  thresholds?: number[];
  startDeg?: number;
  endDeg?: number;
  unit?: string;
  /** 'log' (§3.4): logarithmic value→angle over [min, max] — REQUIRES min > 0 and max > 0
   *  (a log interval touching zero is a LOUD config error). Decade tick ladder. */
  scale?: 'linear' | 'log';
}

export interface StageOpts {
  encoding?: StackOpts['encoding'];
  gapPx?: number;
  neckWidthFrac?: number;
  apex?: StackOpts['apex'];
  minHeightPx?: number;
}

/** setSpider's parameter (the spider/radar door): N ≥ 3 labeled axes (top-start, clockwise —
 *  spokeAngle's convention) × M ≥ 1 series of N finite values ≥ 0 on the SHARED [0, rim]
 *  scale (radarWebScale states the §6.8 ring-semantics decision; per-axis independent scales
 *  are the DESIGN-axes §13 upgrade). `rings` = the nice-ladder density target (default 4 —
 *  lands 3–6 web levels); `color` defaults to categoricalColor(input index). */
export interface SpiderSpec {
  axes: string[];
  series: Array<{ label: string; values: number[]; color?: string }>;
  rings?: number;
}

/** setPolarGrid's parameter (the D14 polar-heatmap door). values is ROW-MAJOR sectors×rings
 *  (sector k, ring j at [j·sectors + k] — the P5 lattice layout); NaN cells are HOLES.
 *  Angles are family-convention degrees (defaults 90 → −270: a full circle from noon,
 *  clockwise); |sweep| clamps to 360. `domain` FIXES the color scale (the streaming
 *  anti-flicker knob) — absent = exact-follow auto. */
export interface PolarGridSpec {
  values: ArrayLike<number>;
  sectors: number;
  rings: number;
  startDeg?: number;
  endDeg?: number;
  rInFrac?: number;
  smooth?: boolean;
  domain?: { lo: number; hi: number };
  /** Rim labels, one per sector (LOUD length check). Their presence widens the disc inset
   *  to carve the label ring (the GAUGE_LABEL_INSET precedent) and voices hits by name. */
  sectorLabels?: readonly string[];
}

/** setPolarSeries' parameter (the D14-full §6.9 traced-series door) — series drawn OVER the
 *  polar disc, painter order = array order, composing with setPolarGrid heat (charter #4).
 *  points/line carry PAIRED thetaDeg/r samples — NaN in EITHER is a HOLE (a line breaks, a
 *  point drops; holes are data, violations are bugs). area fills between rOut(θ) and rIn(θ)
 *  (absent rIn = the center baseline; a crossing pair normalizes per-sample — the "between"
 *  reading, never a bowtie). sector is a FRACTION-addressed from→to highlight band
 *  (scale-free; |sweep| clamps to 360, the grid-door parity). ONE shared amplitude scale
 *  spans every finite r (radarWebScale, 0-based — the family stance; apichart's min≠0
 *  amplitude is scoped out); `domain.max` FIXES it and overflow clamps at the rim (the gauge
 *  discipline); a NEGATIVE finite r refuses LOUD (amplitude is magnitude — never abs).
 *  `radians: true` converts every angle at the door. Angles are family-convention degrees
 *  (from +x, counter-clockwise on screen). The default chord reading matches apichart;
 *  `curved: true` densifies to ≤ 2° shared-boundary subdivision (§6.4 — C0 silhouette). */
export type PolarSeriesSpec =
  | { kind: 'points'; thetaDeg: ArrayLike<number>; r: ArrayLike<number>; label?: string; color?: string; radiusPx?: number }
  | { kind: 'line'; thetaDeg: ArrayLike<number>; r: ArrayLike<number>; label?: string; color?: string; widthPx?: number; curved?: boolean }
  | { kind: 'area'; thetaDeg: ArrayLike<number>; rOut: ArrayLike<number>; rIn?: ArrayLike<number>; label?: string; color?: string; curved?: boolean }
  | { kind: 'sector'; fromDeg: number; toDeg: number; rInFrac?: number; rOutFrac?: number; label?: string; color?: string };

export interface PolarSeriesOpts {
  /** Fixes the shared amplitude scale's max (0-based — the family stance); absent = auto
   *  (radarWebScale over the finite data max, exact-follow). */
  domain?: { max: number };
  /** Input angles are radians — converted once at the door. */
  radians?: boolean;
}

/** The door-normalized series (angles in degrees, channels as Float64Array, every default
 *  resolved) — the ONE shape render/hit/mirror consume. */
type PolarSeriesNorm =
  | { kind: 'points'; theta: Float64Array; r: Float64Array; label: string; color: string; radiusPx: number }
  | { kind: 'line'; theta: Float64Array; r: Float64Array; label: string; color: string; widthPx: number; curved: boolean }
  | { kind: 'area'; theta: Float64Array; rOut: Float64Array; rIn: Float64Array | null; label: string; color: string; curved: boolean }
  | { kind: 'sector'; fromDeg: number; toDeg: number; rInFrac: number; rOutFrac: number; label: string; color: string };

/** `series: true` marks a §6.9 traced-series hit (ring = series index, index = sample index)
 *  — the heat hover outline must ignore those (ring/index are NOT cell coordinates there). */
export interface RadialHit { ring: number; index: number; label: string; value: number; tip?: string; series?: boolean }

const GAUGE_LABEL_INSET_PX = 26;   // reserved label band outside the arc (~the dossier's 18 + side-label slack; the §13 label-margin→radius FIXPOINT is the named upgrade)
const TICK_MIN_ARC_PX = 60;        // label pitch on the arc/track (s = r·θ): lands the [0,100] ladder on step 10 at the proof size — denser reads cluttered (headed-proven)

const RADAR_LABEL_INSET_PX = 28;   // vertical axis-label band outside the rim (one line + pad; the horizontal band is label-derived — see spiderGeom)
const RADAR_HIT_PX = 24;           // vertex snap reach — the catalog's discrete-mark distance (a miss is a miss)
const RADAR_STROKE_PX = 1.5;       // series outline width (full alpha over the SOFT_FILL_ALPHA fill — the §6.8 no-double-blend composition)
const RADAR_MIN_R_PX = 0.75;       // star-kernel strict-positivity floor (sub-AA-feather) — see renderSpider
const RADAR_AXIS_FONT_PX = 11;     // FONT_UI axis labels (UI_ADVANCE_EM now imported — the chrome's shared measure)
const PIE_LABEL_FONT_PX = 11;      // FONT_UI slice-name labels (D8 side columns)
const PIE_NUM_FONT_PX = 10;        // FONT_NUM value/percent tail
const MIRROR_MAX_ROWS = 48;        // the D6 a11y summarization cap (treemap's pin) — F5: an unbounded mirror is a DOM bomb
const PIE_ROW_H_PX = PIE_LABEL_FONT_PX + 4;   // label row pitch (font + leading — pieLabelLayout's rowHPx)
const PIE_MAX_LABEL_FRAC = 0.3;    // per-side width cap: a pathological label ellipsizes against its true room instead of crushing the pie to the hide-all floor (the mined two-column-overflow trap, fixed)
const PIE_EXPLODE_FRAC = 0.08;     // default explode offset as a fraction of rOut (apichart ships 20 px ≈ 0.1–0.13 of its proof radii)
const PIE_EXPLODE_BARE_CLAMP_PX = 10;   // labels off: geo()'s 12 px container margin − the wedge bbox AA margin
const POLAR_CHROME_MIN_ROUT_PX = 40;    // below: the disc alone (legend/labels/head hidden — the family hide-when-tiny floor; the disc keeps its own rOut > 8 empty-state gate)
const POLAR_LABEL_INSET_PX = 26;        // disc shrink when rim sector labels ride (GAUGE_LABEL_INSET_PX parity)
const POLAR_LABEL_FONT_PX = 11;         // FONT_UI rim labels (RADAR_AXIS_FONT_PX parity)
const POLAR_LABEL_MIN_ARC_PX = 60;      // rim-label pitch (TICK_MIN_ARC_PX parity — denser reads cluttered)
const POLAR_LEGEND_W_PX = 96;           // domain gradient bar (shrinks with the frame; hidden under the chrome floor)
const POLAR_SWEEP_MS = 400;             // §9.2 entrance reveal (MOTION_MS.slow — a disc unveiling reads rushed at base)
const POLAR_SERIES_FADE_MS = MOTION_MS.base;   // D14-full §9.2 series entrance: alpha through the draw verbs' fade params (zero re-tessellation — see polarSeriesFade)
const POLAR_CURVE_PITCH_DEG = 2;        // §6.9 curved densification pitch (shared-boundary subdivision ⇒ C0 silhouette)
const POLAR_CURVE_MAX_SEG = 360 / POLAR_CURVE_PITCH_DEG;   // p1 MED: the per-pair subdivision CAP — any real polar curve is sampled within a turn; an uncapped ceil(|dθ|/pitch) on a finite huge θ (1e7° passes every gate) was a per-frame OOM/hang, the radarWebScale-subnormal class
/** Segments a curved pair densifies into (pure — the render loops and the unit pin share it):
 *  ⌈|dθ|/pitch⌉ clamped to [1, one full turn]. Display-only — hits stay on INPUT vertices. */
export const polarCurveSegments = (dth: number): number =>
  Math.min(POLAR_CURVE_MAX_SEG, Math.max(1, Math.ceil(Math.abs(dth) / POLAR_CURVE_PITCH_DEG)));
const POLAR_SECTOR_ALPHA = SOFT_FILL_ALPHA;    // sector highlight bands = a wash UNDER data voices (the spider soft-fill weight)
let POLAR_GRAD_SEQ = 0;                 // per-container SVG gradient id (gradient ids are document-global; a deterministic counter, never Math.random)
const RAD = Math.PI / 180;
const SVG_NS = 'http://www.w3.org/2000/svg';
/** D14: the polar heatmap's OKLAB sequential ramp, baked once (lutId 0 = the sequential
 *  semantic, heatLutFor parity — ensureLattice keys the texture by this stable id). */
const POLAR_LUT = colormapLUT(SEQUENTIAL_STOPS, 256);

interface SliceRow { id: string; label: string; value: number }
/** Radii live as FRACTIONS of geo().rOut (rInFrac/rOutFrac) — every consumer re-derives px
 *  radii from the CURRENT size at render/hit time (resize-true, F4: the sunburst used to
 *  freeze px radii at setTree — a hidden/pre-layout mount kept the 300×300 fallback forever). */
interface Ring { key: string; rInFrac: number; rOutFrac: number; slices: readonly PartitionSlice[]; bounds: Float32Array; colors: Float32Array; labels: string[]; values: number[] }

const RADIAL_DATA_SPEC = {
  type: 'radial',
  channels: [
    { channel: 'label', kinds: ['categorical'] as const, required: true },
    { channel: 'value', kinds: ['numeric'] as const, required: true, constraint: 'nonNegative' as const },
  ],
};

function rgbaOf(hex: string, alpha = 1): [number, number, number, number] {
  const c = hexToRgb(hex);
  return [c.r / 255, c.g / 255, c.b / 255, alpha];
}

/** Per-depth brightness ramp (the mined sunburst HSV ramp, done as a linear mix toward the
 *  raised surface — deeper = quieter; display-only). */
function depthColor(base: [number, number, number, number], depth: number): [number, number, number, number] {
  const k = Math.min(0.55, 0.18 * (depth - 1));
  const s = rgbaOf(CHART_TOKENS.surfaceRaised);
  return [base[0] * (1 - k) + s[0] * k, base[1] * (1 - k) + s[1] * k, base[2] * (1 - k) + s[2] * k, base[3]];
}

/** §9.2 stage-grow stagger step (per stage, ms) — the design's ~40 ms cascade. */
const STAGE_STAGGER_MS = 40;

/** §9.2 zone recolor fade: mix two 0..1 rgba paints PERCEPTUALLY (OKLAB on the color, linear
 *  on alpha) — an RGB lerp between the diverging stops bows through gray (the §2b ramp gate's
 *  own finding; same reason the LUTs interpolate in OKLAB). */
function mixRgbaOklab(a: [number, number, number, number], b: [number, number, number, number], t: number): [number, number, number, number] {
  const A = rgbToOklab({ r: a[0] * 255, g: a[1] * 255, b: a[2] * 255 });
  const B = rgbToOklab({ r: b[0] * 255, g: b[1] * 255, b: b[2] * 255 });
  const c = oklabToRgb({ L: A.L + (B.L - A.L) * t, a: A.a + (B.a - A.a) * t, b: A.b + (B.b - A.b) * t });
  return [c.r / 255, c.g / 255, c.b / 255, a[3] + (b[3] - a[3]) * t];
}

export function createRadialChart(el: HTMLElement, config: RadialConfig) {
  if (config.orientation !== undefined && config.type !== 'bullet') {
    throw new Error(`radial: orientation is the bullet knob (got type '${config.type}') — a silently-ignored knob is the family anti-pattern`);
  }
  if (config.orientation !== undefined && config.orientation !== 'horizontal' && config.orientation !== 'vertical') {
    throw new Error(`radial: orientation must be 'horizontal' or 'vertical' (got ${String(config.orientation)})`);
  }
  const type = config.type;
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
  el.appendChild(canvas);
  const tooltip = document.createElement('div');
  tooltip.className = 'series-tooltip-card';
  tooltip.style.cssText = 'position:absolute;left:0;top:0;display:none;pointer-events:none;z-index:6;';
  el.appendChild(tooltip);
  const mirror = document.createElement('div');
  mirror.style.cssText = 'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;';
  el.appendChild(mirror);

  let device: GPUDevice | null = null;
  let surface: ReturnType<typeof createSurface> = null;
  let renderer: ReturnType<typeof createRenderer> | null = null;
  let destroyed = false;
  let rings: Ring[] = [];
  let raf = 0;

  // ── gauge / bullet / funnel / spider state: INPUT SPECS only — layout re-derives per render
  //    AND per hit through the shared geom helpers below (resize-true; no stored-snapshot
  //    staleness). Spider's scale/levels/order ARE stored: they derive from data only. ──
  interface GaugeState { value: number; min: number; max: number; zones: GaugeZone[]; zoneColors: (string | undefined)[]; thresholds: number[]; startDeg: number; endDeg: number; unit: string; scale: 'linear' | 'log' }
  interface SpiderState { axes: string[]; labels: string[]; values: number[][]; colors: string[]; scaleMax: number; levels: number[]; drawOrder: number[] }
  let gaugeState: GaugeState | null = null;
  let stageState: { labels: string[]; values: number[]; total: number; opts: StackOpts } | null = null;
  let spiderState: SpiderState | null = null;
  // D14 polar-heat state: the ring stream IS the storage (a static grid = a stream filled in
  // one door call — head lands back on 0, one render path for static AND streaming).
  let polarState: { stream: LatticeStream; startDeg: number; endDeg: number; rInFrac: number; smooth: boolean; domain: { lo: number; hi: number } | null; sectorLabels: readonly string[] | null; streamed: boolean } | null = null;
  // The polar polish chrome (domain legend + rim labels + hover outline), built ONCE and
  // mutated in place — a 30 Hz stream must never rebuild label/gradient DOM per append (the
  // key gates static rebuilds; hover is a per-move attribute write). NO "now" cursor line,
  // deliberately: the ring is a SCROLL (setPolarGrid always seeds the full W, the write edge
  // is FIXED at endDeg and new data slides through) — a moving radar cursor has no truthful
  // angle to sit at, a static endDeg marker is data noise, and a seam marker would paint
  // over the zero-seam wrap the slices lot pixel-proved. The §9.2 sweep-in entrance IS the
  // radar moment.
  let polarChrome: { key: string; gradId: string; gStatic: SVGGElement; hover: SVGElement; defs: SVGElement } | null = null;
  let chrome: SVGSVGElement | null = null;   // the SVG tick/label/read-out layer (gauge/bullet/funnel/spider + the D8 pie/donut side labels — the sunburst keeps its DOM byte-identical)
  // ── D8 pie/donut state: exploded SLICE POSITIONS (slices-array order — a new partition
  //    re-seeds positions, so setData/setTable clears the set) + the one offset fraction.
  const pieLabelsOn = (type === 'pie' || type === 'donut') && config.labels !== 'none';
  let pieExploded = new Set<number>();
  let pieExplodeFrac = PIE_EXPLODE_FRAC;
  let pieRowCount = 0;               // input NONZERO rows (≠ slice count once the others bucket folds; zero rows are F6-excluded and must not inflate the caption)
  let pieInputRows: Array<{ label: string; value: number }> = [];   // the explode door's zero-row diagnostic (F6 voice)
  let pieTotal = 0;                  // input-order sum, pinned at setRows (the mirror's total voice)

  // ── §9.2 MOTION state (header block): tweens are DATA-CHANGE installed by the doors below,
  //    sampled+cleared by the render fns, and the render tail re-schedules while any lives.
  //    Nothing here is ever read by a hit, a read-out or the mirror (final-state contract). ──
  const clock: () => number = config.clock ?? (() => performance.now());
  const motionOn: boolean = config.motion === 'on' ? true
    : config.motion === 'off' ? false
    : !(typeof globalThis.matchMedia === 'function' && globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches);
  let needleSpring: SpringState | null = null;      // gauge needle, DEGREE units (the sweep is angle-fixed ⇒ resize-safe)
  let zoneFade: { t0Ms: number; from: Array<[number, number, number, number]> } | null = null;   // pre-change zone paints (same-count changes only)
  let stagesGrow: { t0Ms: number } | null = null;   // funnel/pyramid stagger clock origin
  let explodeGlide: Map<number, number> | null = null;   // slice pos → glide t0 (per-position: joining a set never re-glides the veterans)
  let polarSweep: { t0: number } | null = null;     // §9.2 polar entrance: the sweep-in reveal clock (setPolarGrid arms it; appends never re-arm)
  // D14-full traced-series state + its §9.2 entrance: a one-shot alpha fade THROUGH the draw
  // verbs' native fade param (zero re-tessellation — the heat sweep would need per-frame
  // re-tessellation for series). A re-set re-fades (the sweep/stage-grow precedent); the
  // clear drops it. The door arms the clock; renderPolar samples+clears it (final-state
  // contract: hits, read-outs and the mirror never read it).
  let polarSeriesState: { series: PolarSeriesNorm[]; domainMax: number | null } | null = null;
  let polarSeriesFade: { t0: number } | null = null;
  const animLive = (): boolean => !!(needleSpring || zoneFade || stagesGrow || (explodeGlide && explodeGlide.size) || polarSweep || polarSeriesFade);

  // ── layout derivation, shared by render AND hit (pure fns of spec × container size — the
  //    one-source rule holds by determinism, and a hit BEFORE the first rAF still answers). ──
  /** The hit path's t→value inverse — the exact mirror of valueToAngle's scale mapping
   *  (linear lerp, or log: min·(max/min)^t — display-grade, the tooltip voice). */
  function gaugeValueAt(g: GaugeState, t: number): number {
    if (g.scale === 'log' && g.min > 0 && g.max > 0) return g.min * Math.pow(g.max / g.min, t);
    return g.min + t * (g.max - g.min);
  }
  function gaugeGeom(g: GaugeState, w: number, h: number) {
    const fit = fitGauge({ startDeg: g.startDeg, endDeg: g.endDeg, wPx: w, hPx: h, labelInsetPx: GAUGE_LABEL_INSET_PX });
    return { cx: fit.cx, cy: fit.cy, rOut: fit.radiusPx, rIn: fit.radiusPx * 0.86 };
  }
  /** Polar disc geometry, ONE source for render AND hit: rim labels widen the inset (the
   *  gauge's label-band rule) — deriving it in only one of the two would split the disc
   *  the hit answers from the disc the fragment paints. */
  function polarGeomOf(ps: NonNullable<typeof polarState>, w: number, h: number): PolarGeom {
    return fitPolar(w, h, ps.startDeg, ps.endDeg, ps.rInFrac, ps.sectorLabels ? POLAR_LABEL_INSET_PX : 12);
  }
  /** D14-full: the ONE disc both doors share — a live grid's geometry wins (series draw ON
   *  the grid's disc, hole and label inset included); series alone get the grid door's own
   *  defaults (full circle from noon, no hole, the bare inset). */
  function polarDiscGeom(w: number, h: number): PolarGeom {
    const ps = polarState;
    return ps && ps.stream.appended > 0 ? polarGeomOf(ps, w, h) : fitPolar(w, h, 90, -270, 0, 12);   // series-only defaults — radial.test.mjs GEOM mirrors these four literals (change ⇒ update the test)
  }
  /** D14-full: the shared amplitude max (§6.9) — the fixed domain, or the exact-follow max
   *  over every DRAWABLE sample (pair-finite: a holed sample must not stretch the scale).
   *  ONE source for render, hit and chrome; radarWebScale over it gives the ring ladder. */
  function polarAmpMax(ss: NonNullable<typeof polarSeriesState>): number {
    if (ss.domainMax != null) return ss.domainMax;
    let vMax = 0;
    for (const s of ss.series) {
      if (s.kind === 'sector') continue;
      const rr = s.kind === 'area' ? s.rOut : s.r;
      const ri = s.kind === 'area' ? s.rIn : null;
      for (let k = 0; k < rr.length; k++) {
        if (!Number.isFinite(s.theta[k]) || !Number.isFinite(rr[k]) || (ri && !Number.isFinite(ri[k]))) continue;
        if (rr[k] > vMax) vMax = rr[k];
        if (ri && ri[k] > vMax) vMax = ri[k];
      }
    }
    return vMax;
  }
  /** Bullet layout, ORIENTED (§3.4): one geometry contract for both tracks. `along0` is the
   *  track origin on the value axis (left end horizontal / BOTTOM end vertical — min sits
   *  there), `trackLen` its px length; `band0/band1` bound the band on the cross axis. The
   *  read-out reserves a probe-string width (horizontal, right) or a fixed row (vertical,
   *  top) so the track never moves as the value's digits change. */
  function bulletGeom(g: GaugeState, w: number, h: number) {
    const unitW = g.unit ? g.unit.length * MONO_ADVANCE_EM * 11 + 5 : 0;
    const probeCh = Math.max(fq(g.min).length, fq(g.max).length, fq(g.value).length);
    if (config.orientation === 'vertical') {
      const readH = 26;                                      // one read-out row above the track
      const bandW = Math.min(22, Math.max(10, w * 0.2));
      const band0 = w / 2 - bandW / 2 - 6;
      const along0 = h - 14;                                 // the BOTTOM end (min) — along grows UP (y shrinks)
      const trackLen = h - 14 - (14 + readH);
      return { along0, trackLen, band0, band1: band0 + bandW, unitW, vertical: true as const };
    }
    const readW = probeCh * MONO_ADVANCE_EM * 16 + unitW + 12;   // probe-string reservation: the track never moves as the value's digits change
    const along0 = 14;
    const trackLen = w - along0 - 14 - readW;
    const bandH = Math.min(22, Math.max(10, h * 0.2));
    const band0 = h / 2 - bandH / 2 - 6;
    return { along0, trackLen, band0, band1: band0 + bandH, unitW, vertical: false as const };
  }
  /** §3.4: the ONE funnel/pyramid snapshot — reservation fixpoint + stack + label plan
   *  (funnelLabelPlan). Render, hit and labels all read THIS geometry; null = geometry
   *  failure at THIS size (the defined empty state — value errors were setStages's job). */
  function stagesGeom(st: NonNullable<typeof stageState>, w: number, h: number): ReturnType<typeof funnelLabelPlan> {
    return funnelLabelPlan(st.values, st.labels, st.opts, w, h);
  }
  function spiderGeom(s: SpiderState, w: number, h: number): { cx: number; cy: number; R: number } {
    // ONE-PASS approximation of the §13 label-margin→radius FIXPOINT (the exact quadrant-
    // signed fixpoint is the DESIGN-axes §13 named upgrade, same as the gauge's inset note):
    // side-cone labels reserve their advance-estimate width — capped, so a pathological label
    // ellipsizes against its true room instead of eating the chart; top/bottom labels are one
    // line high and ride the base inset. Pure fn of spec × size (render + hit share it).
    let side = 0;
    for (let k = 0; k < s.axes.length; k++) {
      if (quadrantAnchor(spokeAngle(k, s.axes.length)).anchor !== 'middle') {
        side = Math.max(side, s.axes[k].length * RADAR_AXIS_FONT_PX * UI_ADVANCE_EM);
      }
    }
    const hInset = Math.min(96, Math.max(RADAR_LABEL_INSET_PX, side + 12));
    return { cx: w / 2, cy: h / 2, R: Math.min(h / 2 - RADAR_LABEL_INSET_PX, w / 2 - hInset) };
  }
  /** Normalized [0, 1] spoke radii for series i, via radarRadii over the SHARED [0, scaleMax]
   *  axis set — its clamp/degenerate policy IS the contract (scaleMax 0 ⇒ all-center; the
   *  ≤0.1% rim overshoot radarWebScale allows pins to 1). */
  function spiderNorm(s: SpiderState, i: number): Float64Array {
    return radarRadii(s.axes.map((_, k) => ({ min: 0, max: s.scaleMax, value: s.values[i][k] })), { missing: 'center' }).radii;
  }
  /** D8 label text per slice position: name (FONT_UI) + the value/percent tail (FONT_NUM —
   *  the §9.3 "value + %" voice), with the deterministic advance-estimate width the radius
   *  budget consumes (capped at PIE_MAX_LABEL_FRAC·w — see the constant). */
  function pieLabelText(pos: number, w: number): { name: string; num: string; widthPx: number } {
    const ring = rings[0];
    const total = ring.values.reduce((s, v) => s + v, 0);
    const name = ring.labels[pos];
    const num = `${fq(ring.values[pos])} · ${total > 0 ? fq((ring.values[pos] / total) * 100) : '0'} %`;
    const est = name.length * PIE_LABEL_FONT_PX * UI_ADVANCE_EM + 6 + num.length * PIE_NUM_FONT_PX * MONO_ADVANCE_EM;
    return { name, num, widthPx: Math.min(est, PIE_MAX_LABEL_FRAC * w) };
  }
  /** Pie/donut layout, shared by render AND hit (pure fn of state × size — the file's
   *  one-source rule): labels ON budgets the radius from the measured (estimated) widths of
   *  the labels that will SHOW (suppressed sub-2% slices don't shrink the pie) and falls
   *  back to the bare radius under the hide-all floor; labels OFF reproduces geo() exactly.
   *  explodePx is the per-render offset every exploded slice uses — offsetFrac·rOut clamped
   *  against the label ring (the mined apichart clamp) or the bare container margin. */
  function pieGeom(w: number, h: number): { cx: number; cy: number; rIn: number; rOut: number; labeled: boolean; explodePx: number } {
    const cx = w / 2, cy = h / 2;
    const base = Math.max(10, Math.min(w, h) / 2 - 12);      // geo()'s radius — the labels-off truth
    const hole = type === 'donut' ? (config.holeFrac ?? 0.55) : 0;
    let rOut = base, labeled = false;
    const ring = rings[0];
    if (pieLabelsOn && ring && ring.labels.length) {
      const total = ring.values.reduce((s, v) => s + v, 0);
      let maxW = 0;
      for (let i = 0; i < ring.labels.length; i++) {
        if (total > 0 && ring.values[i] / total < PIE_LABEL_MIN_FRAC) continue;   // suppressed labels must not budget
        const est = pieLabelText(i, w).widthPx;
        if (est > maxW) maxW = est;
      }
      const b = pieRadiusBudget(maxW, w, h, { fontPx: PIE_LABEL_FONT_PX });
      if (b.labeled) { rOut = Math.min(b.rOut, base); labeled = true; }
    }
    const explodePx = Math.min(pieExplodeFrac * rOut, labeled ? PIE_EXPLODE_CLAMP_PX : PIE_EXPLODE_BARE_CLAMP_PX);
    return { cx, cy, rIn: rOut * hole, rOut, labeled, explodePx };
  }

  function ensureChrome(): SVGSVGElement {
    if (!chrome) {
      chrome = document.createElementNS(SVG_NS, 'svg');
      chrome.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none;z-index:5;';
      el.insertBefore(chrome, tooltip);
    }
    return chrome;
  }
  function svgNode(tag: string, attrs: Record<string, string>, text?: string): SVGElement {
    const n = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text !== undefined) n.textContent = text;
    return n;
  }
  // ── ③ the radial BODY-LABEL lane ──────────────────────────────────────────
  // Every per-datum label — slice/axis NAMES, tick values, the gauge read-out — rides the ①
  // GPU text emitter. There is NO SVG twin: radial is WebGPU-only (no device ⇒ no chart at
  // all, the repo's mandatory-WebGPU stance), so a second text voice would be unreachable
  // code, not a fallback. Lines, circles, rects and the leader polylines stay SVG chrome.
  //
  // THE THREE ZEROS: the array handed to the renderer is reused (length reset per frame) and
  // the TextLabel OBJECTS come from a grow-only pool indexed by push order — a spring-animated
  // gauge re-labels at 60 Hz with zero object churn. The renderer consumes the array
  // synchronously inside the pass, so nothing retains it.
  const labelsOut: TextLabel[] = [];
  const labelPool: TextLabel[] = [];
  /** one label, in the SVG idiom the sites already speak: `y` is the BASELINE and `dyEm` the
   *  em-relative nudge the old `dy` attribute carried. */
  function pushText(x: number, y: number, text: string, o: {
    kind: TextLabelKind; sizePx: number; color: string;
    anchor?: 'start' | 'middle' | 'end'; dyEm?: number; face?: TextFace; opacity?: number; weight?: number;
  }): void {
    const i = labelsOut.length;
    let l = labelPool[i];
    if (!l) { l = { text: '', x: 0, y: 0, sizePx: 10, color: 0 }; labelPool[i] = l; }
    l.text = text; l.kind = o.kind; l.x = x; l.y = y + (o.dyEm ?? 0) * o.sizePx;
    l.anchor = o.anchor ?? 'start'; l.sizePx = o.sizePx; l.weight = o.weight ?? 400;
    l.color = hexToU32(o.color); l.opacity = o.opacity ?? 1; l.font = o.face ?? 'num';
    // EVERY field, including the ones no radial site uses: a pooled object is only safe while
    // it is fully re-initialised. Slot 7 carrying a halo left by whatever occupied it last
    // frame is the classic pool bug, and TextLabel grew three optionals (halo, tracking,
    // rotation) after this pool was written — none of which existed to be forgotten then.
    l.halo = undefined; l.letterSpacingEm = undefined; l.rotate = undefined; l.screenFixed = undefined;
    labelsOut.push(l);
  }
  const fq = formatQty;
  const concatF32 = (parts: Float32Array[]): Float32Array<ArrayBuffer> => {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Float32Array(n);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  };
  /** §9.2 per-render zone painter: samples the fade ONCE per frame (clearing it on its last
   *  frame) and OKLAB-mixes each zone from its captured pre-change paint toward zoneRgba's
   *  current answer. Without a live fade it IS zoneRgba (zero-cost identity path). */
  function zonePainter(g: GaugeState, zi: number): (i: number) => [number, number, number, number] {
    if (zoneFade) {
      const { u, done } = transitionU(zoneFade.t0Ms, MOTION_MS.base, clock());
      if (done) { zoneFade = null; }
      else {
        const from = zoneFade.from;
        const e = EASE.standard(u);
        return (i) => mixRgbaOklab(from[i], zoneRgba(g, i, i === zi), e);
      }
    }
    return (i) => zoneRgba(g, i, i === zi);
  }

  /** Zone paint: explicit color, else the diverging semantic (ruby low → mint high) at the
   *  zone midpoint; the ACTIVE zone is opaque, the rest SOFT_FILL_ALPHA (§6.5). */
  function zoneRgba(g: GaugeState, i: number, active: boolean): [number, number, number, number] {
    const a = active ? 1 : SOFT_FILL_ALPHA;
    const hex = g.zoneColors[i];
    if (hex) return rgbaOf(hex, a);
    // the DIVERGING position follows the gauge's SCALE (a [1,10] zone on a log [1,1e6] gauge
    // IS low) — valueToAngle normalized onto [0,1] buys the clamps and the poison for free
    const tv = valueToAngle((g.zones[i].from + g.zones[i].to) / 2, { min: g.min, max: g.max, startDeg: 0, endDeg: 1, scale: g.scale });
    const t = Number.isFinite(tv) ? tv : 0.5;
    const c = sampleColormap(DIVERGING_STOPS, t);
    return [c.r / 255, c.g / 255, c.b / 255, a];
  }

  const ready = createDevice().then((res) => {
    if (!res || destroyed) return false;
    surface = createSurface(canvas, res.device, res.format);
    if (!surface) { res.device.destroy(); return false; }
    try { renderer = createRenderer(res.device, surface); } catch { surface.dispose(); res.device.destroy(); return false; }
    device = res.device;
    schedule();
    return true;
  });

  function geo() {
    const w = el.clientWidth || 300, h = el.clientHeight || 300;
    const cx = w / 2, cy = h / 2;
    const rOut = Math.max(10, Math.min(w, h) / 2 - 12);
    return { w, h, cx, cy, rOut };
  }

  function schedule() {
    if (raf || destroyed) return;
    raf = requestAnimationFrame(() => { raf = 0; render(); });
  }

  function render() {
    if (destroyed || !renderer || !surface) return;
    const { w, h, cx, cy, rOut } = geo();
    const dpr = Math.max(1, Math.min(3, (globalThis.devicePixelRatio || 1)));
    surface.resize(w, h, dpr);
    const cam = makeCamera({ cw: w, ch: h, padX: 0, padR: 0, padT: 0, chartH: h, betaDeg: 0, yawDeg: 0 });
    labelsOut.length = 0;                       // ③: the per-type painters below re-fill it from the pool
    renderer.beginFrame();
    if (type === 'gauge') renderGauge(renderer, cam, w, h);
    else if (type === 'bullet') renderBullet(renderer, cam, w, h);
    else if (type === 'funnel' || type === 'pyramid') renderStages(renderer, cam, w, h);
    else if (type === 'spider') renderSpider(renderer, cam, w, h);
    else if (type === 'polar') renderPolar(renderer, cam, w, h);
    else if (type === 'sunburst') {
      for (const ring of rings) {
        renderer.drawRadialPartition(cam, {
          key: ring.key, cx, cy, rIn: ring.rInFrac * rOut, rOut: ring.rOutFrac * rOut,   // px from the CURRENT size (resize-true, F4)
          startRad: -Math.PI / 2, sweepRad: Math.PI * 2,     // noon start, clockwise in y-down px
          count: ring.labels.length, bounds: ring.bounds, colors: ring.colors, alpha: 1,   // labels = the slice count (sunburst rings carry no PartitionSlice[])
        });
      }
      renderer.pruneRadialRings?.(rings.map((r) => r.key));
    } else renderPie(renderer, cam, w, h);
    renderer.drawTextLabels(cam, labelsOut);   // ③: ONE text draw per page, after every family
    renderer.endFrame();
    // §9.2 finite-settle driver: the render fns above sampled every live tween and CLEARED
    // the finished ones — re-arm ONLY if one still lives. When the last settles, its final
    // frame lands here with animLive() false and the loop simply ends (no idle rAF, ever).
    if (animLive()) schedule();
  }

  type Rend = NonNullable<ReturnType<typeof createRenderer>>;
  type Cam = ReturnType<typeof makeCamera>;

  /** §6.5 gauge: band + zones + needle = ONE drawWedges; ticks + read-out = SVG chrome. The
   *  chrome and the GPU stream derive from the SAME fitGauge snapshot (the one-snapshot
   *  constraint) — both rebuild together on every render (data set / resize; no rAF loop). */
  function renderGauge(rend: Rend, cam: Cam, w: number, h: number): void {
    const g = gaugeState;
    const svg = ensureChrome();
    if (!g) { needleSpring = null; zoneFade = null; svg.replaceChildren(); return; }
    const lg = gaugeGeom(g, w, h);
    const r = lg.rOut;
    // polish p1 MAJOR: every empty-state early-return DROPS its family's tweens — the driver's
    // sample-and-clear lives in the body BELOW these returns, so a live tween would otherwise
    // never settle and animLive() would re-arm the rAF loop forever on a small container. A
    // regrown container re-renders its FINAL state (hits/read-outs never read tween state).
    if (!(r > 8)) { needleSpring = null; zoneFade = null; svg.replaceChildren(); return; }   // container smaller than its insets: the defined empty state
    const bandIn = lg.rIn;
    const iv = { min: g.min, max: g.max, startDeg: g.startDeg, endDeg: g.endDeg, scale: g.scale };
    const zi = activeZone(g.value, g.zones);
    const text = hexToRgb(SITE_TOKENS.text);
    const paintZone = zonePainter(g, zi);                    // §9.2 fade-aware (identity when no fade lives)
    const parts: Float32Array[] = [];
    // background band: the whole sweep at the grid-stroke voice (text @ line.grid)
    parts.push(wedgeInstance(lg.cx, lg.cy, bandIn, r, g.startDeg, g.endDeg, [text.r / 255, text.g / 255, text.b / 255, LINE_ALPHA.grid]));
    for (let i = 0; i < g.zones.length; i++) {
      const a0 = valueToAngle(g.zones[i].from, iv);
      const a1 = valueToAngle(g.zones[i].to, iv);
      if (!Number.isFinite(a0) || !Number.isFinite(a1) || a0 === a1) continue;   // out-of-sweep zones clamp; zero-span paints nothing
      parts.push(wedgeInstance(lg.cx, lg.cy, bandIn, r, a0, a1, paintZone(i)));
    }
    // needle: clamped by valueToAngle; a NaN angle (min === max / NaN poison) yields NO
    // instance while the read-out below still prints the RAW value (the §6.5 policy split).
    // §9.2: a live spring supplies the DISPLAYED angle (settled ⇒ clear + exact target — the
    // driver's stop condition); the target/read-out/hit all stay on the FINAL value.
    let needleDeg = valueToAngle(g.value, iv);
    if (needleSpring) {
      const s = springAt(needleSpring, NEEDLE_SPRING, clock());
      if (s.settled) needleSpring = null;
      else needleDeg = s.x;
    }
    parts.push(gaugeNeedleWedge(lg.cx, lg.cy, needleDeg, r, [text.r / 255, text.g / 255, text.b / 255, 1]));
    const data = concatF32(parts);
    rend.drawWedges(cam, data, data.length / WEDGE_FLOATS, { alpha: 1, streamKey: 'gauge' });

    // ── SVG chrome: ticks (nice ∪ thresholds, arc-length thinned) + the width-stable read-out.
    const frag: SVGElement[] = [];
    for (const t of gaugeTicks({ min: g.min, max: g.max, thresholds: g.thresholds, startDeg: g.startDeg, endDeg: g.endDeg, radiusPx: r, minLabelArcPx: TICK_MIN_ARC_PX, scale: g.scale })) {
      if (!t.kept) continue;
      const qa = quadrantAnchor(t.angleDeg);
      const strong = t.kind === 'threshold';
      frag.push(svgNode('line', {
        x1: String(lg.cx + (r + 2) * qa.ux), y1: String(lg.cy + (r + 2) * qa.uy),
        x2: String(lg.cx + (r + 6) * qa.ux), y2: String(lg.cy + (r + 6) * qa.uy),
        stroke: strong ? SITE_TOKENS.text : SITE_TOKENS.muted, 'stroke-width': strong ? '1.5' : '1', opacity: strong ? '0.8' : '0.6',
      }));
      pushText(lg.cx + (r + 9) * qa.ux, lg.cy + (r + 9) * qa.uy, fq(t.value), {
        kind: 'radial-tick', sizePx: 10, anchor: qa.anchor, dyEm: qa.dyEm,
        color: strong ? SITE_TOKENS.text : SITE_TOKENS.muted,
      });
    }
    // read-out: RAW value (even when the needle clamps) + unit; the unit is anchored at the
    // PROBE half-width (max of the min/max/value formatted lengths — the mined probe-string
    // reservation) so a value-width change never shifts it.
    const roY = lg.cy + 0.42 * r;
    const probeCh = Math.max(fq(g.min).length, fq(g.max).length, fq(g.value).length);
    const probeW = probeCh * MONO_ADVANCE_EM * 16;
    pushText(lg.cx, roY, fq(g.value), { kind: 'radial-readout', sizePx: 16, anchor: 'middle', color: SITE_TOKENS.text });
    if (g.unit) pushText(lg.cx + probeW / 2 + 5, roY, g.unit, { kind: 'radial-readout', sizePx: 11, anchor: 'start', color: SITE_TOKENS.muted });
    svg.replaceChildren(...frag);
  }

  /** The linear/bullet gauge (§6.5 sibling — "nearly free" §0): band + zones + value bar as
   *  axis-aligned rects (ONE quadAA instance each — §6.4); the SAME tick model at linear
   *  positions (gaugeTicks at radius 180/π ⇒ arc length ≡ px — the radial WHERE metric IS the
   *  linear one at unit "radius"). */
  function renderBullet(rend: Rend, cam: Cam, w: number, h: number): void {
    const g = gaugeState;
    const svg = ensureChrome();
    if (!g) { zoneFade = null; svg.replaceChildren(); return; }
    const { along0, trackLen, band0, band1, unitW, vertical } = bulletGeom(g, w, h);
    if (trackLen < 40) { zoneFade = null; svg.replaceChildren(); return; }   // the defined empty state (tween DROP — see renderGauge's p1-MAJOR note)
    const bandTh = band1 - band0;
    const li = { min: g.min, max: g.max, startDeg: 0, endDeg: trackLen, scale: g.scale };   // value→px offset (clamped, reversed-interval-true; 'log' maps the track logarithmically)
    // along-axis position of a value: horizontal grows RIGHT, vertical grows UP (y shrinks)
    const posOf = (v: number): number => (vertical ? along0 - valueToAngle(v, li) : along0 + valueToAngle(v, li));
    // an (alongA→alongB × band) rect in SCREEN px, orientation-resolved (the ONE transposition)
    // — §6.4 AA-QUAD: a rect is ONE instance [4 corners + rgba] (the drawLines soup died)
    const bandRect = (a: number, b: number, c0: number, c1: number): [number, number, number, number] => {
      const lo = Math.min(a, b), hi = Math.max(a, b);
      return vertical ? [c0, lo, c1, hi] : [lo, c0, hi, c1];
    };
    const text = hexToRgb(SITE_TOKENS.text);
    const zi = activeZone(g.value, g.zones);
    const paintZone = zonePainter(g, zi);                    // §9.2 fade-aware (identity when no fade lives)
    const aEnd = vertical ? along0 - trackLen : along0 + trackLen;
    const quads: number[] = [];
    const pushRect = (r0: [number, number, number, number], rgba: readonly number[]): void => {
      const [x0, y0, x1, y1] = r0;
      quads.push(x0, y0, x1, y0, x1, y1, x0, y1, rgba[0], rgba[1], rgba[2], rgba[3]);
    };
    pushRect(bandRect(along0, aEnd, band0, band1), [text.r / 255, text.g / 255, text.b / 255, LINE_ALPHA.grid]);
    for (let i = 0; i < g.zones.length; i++) {
      const za = posOf(g.zones[i].from), zb = posOf(g.zones[i].to);
      if (!Number.isFinite(za) || !Number.isFinite(zb) || za === zb) continue;
      pushRect(bandRect(za, zb, band0, band1), paintZone(i));
    }
    const vx = posOf(g.value);
    if (Number.isFinite(vx) && (vertical ? vx < along0 : vx > along0)) {   // the value BAR (the needle analog): min end → clamped value
      const barPad = bandTh * 0.28;
      pushRect(bandRect(along0, vx, band0 + barPad, band1 - barPad), [text.r / 255, text.g / 255, text.b / 255, 1]);
    }
    // ONE instanced draw (12 floats each: 4 corners + rgba) — the analytic-edge kernel
    rend.drawQuads(cam, new Float32Array(quads), quads.length / 12, { alpha: 1, streamKey: 'bullet' });

    // ── the same SVG tick/read-out chrome at linear positions, orientation-resolved: ticks sit
    //    BELOW a horizontal band / RIGHT of a vertical one; the read-out anchors right / above.
    const frag: SVGElement[] = [];
    for (const t of gaugeTicks({ min: g.min, max: g.max, thresholds: g.thresholds, startDeg: 0, endDeg: trackLen, radiusPx: 180 / Math.PI, minLabelArcPx: TICK_MIN_ARC_PX, scale: g.scale })) {
      if (!t.kept) continue;
      const ta = vertical ? along0 - t.angleDeg : along0 + t.angleDeg;
      const strong = t.kind === 'threshold';
      const mark = strong ? [band0 - 3, band1 + 3] : [band1 + 2, band1 + 6];   // threshold = the target marker through the band
      frag.push(svgNode('line', vertical
        ? { x1: String(mark[0]), y1: String(ta), x2: String(mark[1]), y2: String(ta), stroke: strong ? SITE_TOKENS.text : SITE_TOKENS.muted, 'stroke-width': strong ? '1.5' : '1', opacity: strong ? '0.8' : '0.6' }
        : { x1: String(ta), y1: String(mark[0]), x2: String(ta), y2: String(mark[1]), stroke: strong ? SITE_TOKENS.text : SITE_TOKENS.muted, 'stroke-width': strong ? '1.5' : '1', opacity: strong ? '0.8' : '0.6' }));
      const tickCol = strong ? SITE_TOKENS.text : SITE_TOKENS.muted;
      if (vertical) pushText(band1 + 9, ta, fq(t.value), { kind: 'radial-tick', sizePx: 10, anchor: 'start', dyEm: 0.35, color: tickCol });
      else pushText(ta, band1 + 9, fq(t.value), { kind: 'radial-tick', sizePx: 10, anchor: 'middle', dyEm: 0.9, color: tickCol });
    }
    if (vertical) {
      const roY = 14;                                        // the reserved row ABOVE the track (bulletGeom's readH)
      pushText(w / 2 - (g.unit ? unitW / 2 : 0), roY, fq(g.value), { kind: 'radial-readout', sizePx: 16, anchor: 'middle', dyEm: 0.9, color: SITE_TOKENS.text });
      if (g.unit) pushText(w / 2 + unitW / 2 + 4, roY + 4, g.unit, { kind: 'radial-readout', sizePx: 11, anchor: 'middle', dyEm: 0.9, color: SITE_TOKENS.muted });
    } else {
      const roX = w - 14;                                    // right-anchored: digits grow LEFT, the edge holds still
      const roY = (band0 + band1) / 2;
      pushText(roX - unitW, roY, fq(g.value), { kind: 'radial-readout', sizePx: 16, anchor: 'end', dyEm: 0.35, color: SITE_TOKENS.text });
      if (g.unit) pushText(roX, roY, g.unit, { kind: 'radial-readout', sizePx: 11, anchor: 'end', dyEm: 0.35, color: SITE_TOKENS.muted });
    }
    svg.replaceChildren(...frag);
  }

  /** §6.4 funnel/pyramid: radial-stack over the (side-column-reserved) container rect → two
   *  ONE quadAA instance per stage (§6.4 — analytic-edge trapezoids) + the §3.4 label plan:
   *  inside labels at the TRUE centroid (whole text — fit IS the admission), side labels on
   *  the right column with 3-point elbow leaders (the pie's exact chrome style), hidden as
   *  last resort. All from the ONE stagesGeom snapshot. */
  function renderStages(rend: Rend, cam: Cam, w: number, h: number): void {
    const st = stageState;
    const svg = ensureChrome();
    if (!st) { stagesGrow = null; svg.replaceChildren(); return; }
    const geom = stagesGeom(st, w, h);
    if (!geom) { stagesGrow = null; svg.replaceChildren(); return; }   // degenerate container at THIS size → the defined empty state (tween DROP — see renderGauge's p1-MAJOR note)
    const { slices, cxMid, rows } = geom;
    // §9.2 stage grow: each slice's WIDTH pops from the axis on a ~40 ms cascade
    // (EASE.emphasis — the overshoot is the pop); yTop/yBot never move, so labels and hits
    // stay on FINAL geometry and only paint opacity tracks the pop. Cleared when the LAST
    // stage's clock is done.
    let growU: ((k: number) => number) | null = null;
    if (stagesGrow) {
      const sg = stagesGrow;
      const tNow = clock();
      if (staggerU(sg.t0Ms, MOTION_MS.base, STAGE_STAGGER_MS, Math.max(0, slices.length - 1), tNow).done) stagesGrow = null;
      else growU = (k) => staggerU(sg.t0Ms, MOTION_MS.base, STAGE_STAGGER_MS, k, tNow).u;
    }
    const quads: number[] = [];
    const frag: SVGElement[] = [];
    for (let k = 0; k < slices.length; k++) {
      const s = slices[k];
      const gu = growU ? EASE.emphasis(growU(k)) : 1;
      // §6.4 AA-QUAD: ONE instance per stage (yTop/yBot fixed, widths ride the grow pop).
      // Sub-visible pop-start slivers skip (the padded AA quad would ghost a ~1px hairline
      // where the old zero-area triangles rasterized nothing).
      const hwT = s.hwTop * gu, hwB = s.hwBot * gu;
      const c = hexToRgb(categoricalColor(s.index));
      if (hwT + hwB >= 0.05) {
        quads.push(cxMid - hwT, s.yTop, cxMid + hwT, s.yTop, cxMid + hwB, s.yBot, cxMid - hwB, s.yBot,
                   c.r / 255, c.g / 255, c.b / 255, 1);
      }
      const fade = growU ? Math.min(1, Math.max(0, growU(k))) : 1;   // label opacity rides the RAW u (the eased overshoot must not push alpha past 1)
      const row = rows[k];
      if (row.mode === 'inside') {
        pushText(row.textX, row.textY, row.text, {
          kind: 'radial-label', sizePx: FUNNEL_LABEL_FONT_PX, face: 'ui',
          anchor: 'middle', dyEm: 0.35, color: SITE_TOKENS.bg, opacity: 0.92 * fade,
        });
      } else if (row.mode === 'side' && row.leader) {
        frag.push(svgNode('polyline', {
          points: row.leader.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' '),
          fill: 'none', stroke: SITE_TOKENS.text, 'stroke-opacity': (LINE_ALPHA.axis * fade).toFixed(3), 'stroke-width': '1',
        }));
        pushText(row.textX, row.textY, row.text, {
          kind: 'radial-label', sizePx: FUNNEL_LABEL_FONT_PX, face: 'ui',
          anchor: 'start', dyEm: 0.35, color: SITE_TOKENS.text, opacity: 0.9 * fade,
        });
      }
    }
    if (quads.length) rend.drawQuads(cam, new Float32Array(quads), quads.length / 12, { alpha: 1, streamKey: 'stages' });
    svg.replaceChildren(...frag);
  }

  /** D14 (§6.9) polar heatmap: ONE drawPolarHeat over the shared lattice — the stream's ring
   *  storage uploads incrementally ((gridId, writes) gate), the fragment inverts px→(r,θ);
   *  the layout re-derives per render AND per hit (polarGeomOf — resize-true, one source).
   *  POLISH LOT: §9.2 sweep-in entrance (the transient sweep rides the fragment's OWN
   *  partial-sweep path — zero shader surface; EASE.standard because it is MONOTONE: the
   *  emphasis overshoot would sweep past 360° and wrap-paint over sector 0), plus the SVG
   *  chrome (domain legend, rim labels, fill-phase head line, hover outline) — see
   *  renderPolarChrome. Every empty-state return DROPS the sweep tween (the §9.2 p1-MAJOR
   *  family law: an undroppable tween re-arms the rAF loop forever). */
  function renderPolar(rend: Rend, cam: Cam, w: number, h: number): void {
    const ps = polarState, ss = polarSeriesState;
    const svg = ensureChrome();
    const hasHeat = !!(ps && ps.stream.appended > 0);
    // BOTH doors empty = the defined empty state (every clock and chrome drops with it)
    if (!hasHeat && !ss) { polarSweep = null; polarSeriesFade = null; polarChrome = null; svg.replaceChildren(); return; }
    const geom = polarDiscGeom(w, h);
    if (!(geom.rOut > 8)) { polarSweep = null; polarSeriesFade = null; polarChrome = null; svg.replaceChildren(); return; }   // container smaller than its insets: the defined empty state
    // ── the heat UNDERLAY (charter #4: series compose OVER it), its own §9.2 reveal clock.
    //    An all-missing grid draws no heat — series still render (the composed state stays honest).
    const dom = hasHeat ? (ps!.domain ?? ps!.stream.domain()) : null;
    if (hasHeat && dom) {
      const sweep = ps!.endDeg - ps!.startDeg;
      let reveal = 1;
      if (polarSweep) {
        const t = transitionU(polarSweep.t0, POLAR_SWEEP_MS, clock());
        reveal = EASE.standard(t.u);
        if (t.done) polarSweep = null;
      }
      // a near-zero transient sweep would divide the fragment's angular math by ~0 — the first
      // reveal frames simply draw nothing (visually identical to the reveal's own start)
      if (Math.abs(sweep * reveal) >= 0.5) {
        rend.drawPolarHeat?.(cam, {
          values: ps!.stream.values, W: ps!.stream.W, H: ps!.stream.H,
          gridId: ps!.stream.gridId, appended: ps!.stream.appended, writes: ps!.stream.writes, headCol: ps!.stream.headCol,
          version: ps!.stream.writes,                        // the legacy full-upload gate (unused once gridId routes incremental — belt)
          lut: POLAR_LUT, lutId: 0,
          cx: geom.cx, cy: geom.cy, rIn: geom.rIn, rOut: geom.rOut,
          startRad: ps!.startDeg * RAD, sweepRad: sweep * reveal * RAD,
          lo: dom.lo, hi: dom.hi, alpha: 1, smooth: ps!.smooth,
          // fullCircle only at the SETTLED full ring: mid-reveal the partial-sweep path feathers
          // both edges; the settle frame flips to the zero-seam bilinear wrap (sub-pixel, one frame)
          fullCircle: reveal >= 1 && Math.abs(Math.abs(sweep) - 360) < 1e-9,
        });
      }
    } else polarSweep = null;                                // nothing to reveal (no grid / all-missing)
    // ── the traced series (§6.9) OVER the heat — their own §9.2 alpha fade (independent clocks)
    if (ss) {
      let fade = 1;
      if (polarSeriesFade) {
        const t = transitionU(polarSeriesFade.t0, POLAR_SERIES_FADE_MS, clock());
        fade = EASE.standard(t.u);
        if (t.done) polarSeriesFade = null;
      }
      renderPolarSeries(rend, cam, geom, ss, fade);
    } else polarSeriesFade = null;
    // ── chrome: the heat voice (legend + rim labels + hover) and the series voice (rings +
    //    degrees) COMPOSE — each owns its nodes; neither clobbers the other (surgical removal,
    //    never a wholesale replaceChildren while the sibling voice lives)
    if (hasHeat && dom) renderPolarChrome(svg, ps!, geom, dom, w, h);
    else if (polarChrome) { polarChrome.gStatic.remove(); polarChrome.hover.remove(); polarChrome.defs.remove(); polarChrome = null; }   // p1 LOW: the gradient <defs> is a sibling — surgical teardown removes all THREE nodes
    renderPolarSeriesChrome(svg, geom, !!(hasHeat && ps!.sectorLabels), hasHeat);
  }

  /** D14-full §6.9 series chrome (SVG, ALL final-state — §9.2: chrome never rides the fade):
   *  · amplitude RINGS: circles at the radarWebScale ladder radii (the §6.9 binding semantic
   *    — CIRCULAR, vs the spider's polygonal web) + fq values on the noon spoke (the spider
   *    recipe); only when an amplitude series lives (sectors are scale-free);
   *  · DEGREE labels: 30°-step ticks, arc-room thinned (TICK_MIN_ARC_PX), quadrant-anchored
   *    at rOut+8 — suppressed when the heat's sectorLabels already voice the rim (one voice,
   *    the polish-p1 precedent);
   *  · SPOKES at the labeled angles, heat absent only (over a painted disc they cross data).
   *  Lives in its OWN prepended <g> (under the heat chrome's persistent nodes); below the
   *  family chrome floor the disc stays alone (hide-when-tiny). Rebuilt per render — ~20
   *  nodes, the spider's rebuild discipline. */
  function renderPolarSeriesChrome(svg: SVGSVGElement, geom: PolarGeom, rimVoiced: boolean, hasHeat: boolean): void {
    const ss = polarSeriesState;
    const g0 = svg.querySelector(':scope > g[data-polar-series-chrome]');
    if (!ss || geom.rOut < POLAR_CHROME_MIN_ROUT_PX) { if (g0) g0.remove(); return; }
    let g = g0 as SVGGElement | null;
    if (!g) {
      g = document.createElementNS(SVG_NS, 'g') as SVGGElement;
      g.setAttribute('data-polar-series-chrome', '');
      svg.prepend(g);
    }
    const frag: SVGElement[] = [];
    const band = geom.rOut - geom.rIn;
    const hasAmp = ss.series.some((s) => s.kind !== 'sector');
    if (hasAmp) {
      const { scaleMax, levels } = radarWebScale(polarAmpMax(ss));
      if (scaleMax > 0) {
        for (const lv of levels) {
          const rr = geom.rIn + (lv / scaleMax) * band;
          frag.push(svgNode('circle', { cx: String(geom.cx), cy: String(geom.cy), r: rr.toFixed(2), fill: 'none', stroke: SITE_TOKENS.text, 'stroke-opacity': String(LINE_ALPHA.grid), 'stroke-width': '1' }));
        }
        for (const lv of levels) {
          pushText(geom.cx + 4, geom.cy - (geom.rIn + (lv / scaleMax) * band), fq(lv), { kind: 'radial-tick', sizePx: 9, anchor: 'start', dyEm: 0.32, color: SITE_TOKENS.muted, opacity: 0.8 });
        }
      }
    }
    if (!rimVoiced) {
      // 30°-step ladder, thinned so consecutive labels keep ≥ TICK_MIN_ARC_PX of arc (s = r·θ)
      const step = 30 * Math.max(1, Math.ceil(TICK_MIN_ARC_PX / (geom.rOut * 30 * RAD)));
      for (let d = 0; d < 360; d += step) {
        const qa = quadrantAnchor(d);
        const lx = geom.cx + (geom.rOut + 8) * qa.ux, ly = geom.cy + (geom.rOut + 8) * qa.uy;
        pushText(lx, ly, `${d}°`, { kind: 'radial-tick', sizePx: 9, anchor: qa.anchor, dyEm: qa.dyEm, color: SITE_TOKENS.muted, opacity: 0.8 });
        if (!hasHeat) {
          const ca = Math.cos(d * RAD), sa = Math.sin(d * RAD);
          frag.push(svgNode('line', {
            x1: (geom.cx + geom.rIn * ca).toFixed(2), y1: (geom.cy - geom.rIn * sa).toFixed(2),
            x2: (geom.cx + geom.rOut * ca).toFixed(2), y2: (geom.cy - geom.rOut * sa).toFixed(2),
            stroke: SITE_TOKENS.text, 'stroke-opacity': String(LINE_ALPHA.grid), 'stroke-width': '1',
          }));
        }
      }
    }
    g.replaceChildren(...frag);
  }

  /** §6.9 series hit (CPU inverse, display-grade — never layout-authoritative): priority
   *  points > line VERTICES (INPUT samples authoritative; densified chord points are display
   *  fabric) > sector containment > area containment, then the caller falls through to the
   *  heat cell. Within a kind the LATER-drawn series wins ties (painter order — topmost).
   *  Discrete marks snap at RADAR_HIT_PX (the family reach); a miss is a miss. Area slices
   *  bracket in UNWRAPPED θ — the hit angle is tested at ±360 so seam-crossing slices answer. */
  function polarSeriesHitAt(hx: number, hy: number, geom: PolarGeom, ss: NonNullable<typeof polarSeriesState>): RadialHit | null {
    const { scaleMax } = radarWebScale(polarAmpMax(ss));
    const band = geom.rOut - geom.rIn;
    const rpx = (v: number): number => geom.rIn + (scaleMax > 0 ? Math.min(v, scaleMax) / scaleMax : 0) * band;
    const d2To = (thDeg: number, v: number): number => {
      const aa = thDeg * RAD, rr = rpx(v);
      const dx = hx - (geom.cx + rr * Math.cos(aa)), dy = hy - (geom.cy - rr * Math.sin(aa));
      return dx * dx + dy * dy;
    };
    const reach2 = RADAR_HIT_PX * RADAR_HIT_PX;
    for (const wantKind of ['points', 'line'] as const) {
      let best: { d2: number; i: number; k: number } | null = null;
      for (let i = 0; i < ss.series.length; i++) {
        const s = ss.series[i];
        if (s.kind !== wantKind) continue;
        for (let k = 0; k < s.theta.length; k++) {
          if (!Number.isFinite(s.theta[k]) || !Number.isFinite(s.r[k])) continue;
          const d2 = d2To(s.theta[k], s.r[k]);
          if (d2 <= reach2 && (!best || d2 < best.d2 || (d2 === best.d2 && i >= best.i))) best = { d2, i, k };
        }
      }
      if (best) {
        const s = ss.series[best.i] as Extract<PolarSeriesNorm, { kind: 'points' | 'line' }>;
        return { ring: best.i, index: best.k, label: s.label, value: s.r[best.k], series: true, tip: `${s.label} : ${fq(s.theta[best.k])}°, ${fq(s.r[best.k])}` };
      }
    }
    const hr = Math.hypot(hx - geom.cx, hy - geom.cy);
    const haDeg = Math.atan2(-(hy - geom.cy), hx - geom.cx) * (180 / Math.PI);
    for (let i = ss.series.length - 1; i >= 0; i--) {
      const s = ss.series[i];
      if (s.kind !== 'sector') continue;
      const r0 = geom.rIn + s.rInFrac * band, r1 = geom.rIn + s.rOutFrac * band;
      if (hr < r0 || hr > r1) continue;
      const sw = s.toDeg - s.fromDeg, dir = sw >= 0 ? 1 : -1, mag = Math.abs(sw);
      let rel = ((haDeg - s.fromDeg) * dir) % 360;
      if (rel < 0) rel += 360;
      if (rel <= mag) return { ring: i, index: 0, label: s.label, value: mag, series: true, tip: `${s.label} : ${fq(s.fromDeg)}° à ${fq(s.toDeg)}°` };
    }
    for (let i = ss.series.length - 1; i >= 0; i--) {
      const s = ss.series[i];
      if (s.kind !== 'area') continue;
      let prev = -1;
      for (let k = 0; k < s.theta.length; k++) {
        const ok = Number.isFinite(s.theta[k]) && Number.isFinite(s.rOut[k]) && (!s.rIn || Number.isFinite(s.rIn[k]));
        if (!ok) { prev = -1; continue; }
        if (prev >= 0 && s.theta[k] !== s.theta[prev]) {
          const lo = Math.min(s.theta[prev], s.theta[k]), hi = Math.max(s.theta[prev], s.theta[k]);
          for (const cand of [haDeg - 360, haDeg, haDeg + 360]) {
            if (!(cand >= lo && cand <= hi)) continue;
            const t = (cand - s.theta[prev]) / (s.theta[k] - s.theta[prev]);
            const ro = s.rOut[prev] + (s.rOut[k] - s.rOut[prev]) * t;
            const ri = s.rIn ? s.rIn[prev] + (s.rIn[k] - s.rIn[prev]) * t : 0;
            const pLo = rpx(Math.min(ro, ri)), pHi = rpx(Math.max(ro, ri));
            if (hr >= pLo && hr <= pHi) {
              return { ring: i, index: prev, label: s.label, value: Math.max(ro, ri), series: true, tip: `${s.label} : ${fq(cand)}°, ${fq(Math.min(ro, ri))}–${fq(Math.max(ro, ri))}` };
            }
          }
        }
        prev = k;
      }
    }
    return null;
  }

  /** D14-full §6.9 series draws — painter order = ARRAY order, every kind on an EXISTING
   *  kernel (zero new pipelines): sector = wedgeInstance/drawWedges (the gauge band idiom) ·
   *  area = ONE quadAA instance per densified slice (§6.4 analytic edges;
   *  per-sample min/max normalization ⇒ a crossing pair fills "between", never a bowtie) ·
   *  line = the LIVE lineExpand kernel (drawMainRibbon, the D15 pair contract
   *  [x0,y0,x1,y1,ds0,ds1] with ds=0, depthFactor 0 ⇒ the flat pipeline, no viewport ⇒
   *  identity ⇒ px space) · points = dotVertices billboards on drawDots. NaN in either
   *  channel is a hole: a line/area breaks its run, a point drops. `curved: true` densifies
   *  chords to ≤ POLAR_CURVE_PITCH_DEG with ONE θ subdivision for both edges (§6.4
   *  shared-boundary ⇒ C0). The §9.2 entrance fade rides the verbs' native fade/alpha
   *  params — chrome never rides it. Amplitude maps [0, scaleMax] → [rIn, rOut] (r = 0 sits
   *  on the hole edge when a holed grid composes — the apichart innerRadius reading);
   *  overflow clamps at the rim (inert under auto — scaleMax ≥ the data max by construction). */
  function renderPolarSeries(rend: Rend, cam: Cam, geom: PolarGeom, ss: NonNullable<typeof polarSeriesState>, fade: number): void {
    const { scaleMax } = radarWebScale(polarAmpMax(ss));
    const band = geom.rOut - geom.rIn;
    const rpx = (v: number): number => geom.rIn + (scaleMax > 0 ? Math.min(v, scaleMax) / scaleMax : 0) * band;
    const px = (thDeg: number, v: number, out: [number, number]): void => {
      const a = thDeg * RAD, rr = rpx(v);
      out[0] = geom.cx + rr * Math.cos(a);
      out[1] = geom.cy - rr * Math.sin(a);
    };
    const rgb01 = (hex: string): [number, number, number] => { const c = hexToRgb(hex); return [c.r / 255, c.g / 255, c.b / 255]; };
    const a: [number, number] = [0, 0], b: [number, number] = [0, 0], a2: [number, number] = [0, 0], b2: [number, number] = [0, 0];
    for (let i = 0; i < ss.series.length; i++) {
      const s = ss.series[i];
      if (s.kind === 'sector') {
        const data = wedgeInstance(geom.cx, geom.cy, geom.rIn + s.rInFrac * band, geom.rIn + s.rOutFrac * band, s.fromDeg, s.toDeg, [...rgb01(s.color), POLAR_SECTOR_ALPHA]);
        rend.drawWedges(cam, data, data.length / WEDGE_FLOATS, { alpha: fade, streamKey: 'polar-sector' });
        continue;
      }
      if (s.kind === 'points') {
        const pts: Array<{ x: number; y: number }> = [];
        for (let k = 0; k < s.theta.length; k++) {
          if (!Number.isFinite(s.theta[k]) || !Number.isFinite(s.r[k])) continue;   // a hole drops the point
          px(s.theta[k], s.r[k], a);
          pts.push({ x: a[0], y: a[1] });
        }
        if (pts.length) {
          const pack = packBatches([{ center: dotVertices(pts), color: [...rgb01(s.color), 1] }], DOT_FLOATS, DOT_FLOATS, (it) => it.center, (it) => ({ color: it.color }));
          rend.drawDots(cam, pack, s.radiusPx, fade);
        }
        continue;
      }
      if (s.kind === 'line') {
        const segs: number[] = [];
        let prev = -1;
        for (let k = 0; k < s.theta.length; k++) {
          if (!Number.isFinite(s.theta[k]) || !Number.isFinite(s.r[k])) { prev = -1; continue; }   // a hole breaks the run
          if (prev >= 0) {
            const dth = s.theta[k] - s.theta[prev], dr = s.r[k] - s.r[prev];
            const n = s.curved ? polarCurveSegments(dth) : 1;
            for (let j = 0; j < n; j++) {
              px(s.theta[prev] + dth * (j / n), s.r[prev] + dr * (j / n), a);
              px(s.theta[prev] + dth * ((j + 1) / n), s.r[prev] + dr * ((j + 1) / n), b);
              segs.push(a[0], a[1], b[0], b[1], 0, 0);     // the D15 pair contract, flat (ds 0)
            }
          }
          prev = k;
        }
        if (segs.length) rend.drawMainRibbon(cam, new Float32Array(segs), segs.length / 6, { depthFactor: 0, halfW: s.widthPx / 2, color: rgb01(s.color), lineAlpha: fade, streamKey: 'polar-line' });
        continue;
      }
      // area — annular trapezoids between rOut(θ) and rIn(θ) (absent rIn = the baseline r=0).
      // §6.4 AA-QUAD: ONE analytic-edge instance per densified slice (the drawLines soup +
      // the MSAA mitigation died); sub-visible slivers skip (the padded quad would ghost a
      // hairline arc where zero-area triangles rasterized nothing). A repeated angle (dθ=0)
      // skips too — zero area, but its RADIAL edges can beat the 0.05px sliver guard and the
      // AA pad would ghost a phantom ~1px spoke; prev still advances, so the next slice
      // starts from THIS point's radii (a stale prev would interpolate the wrong r).
      const quads: number[] = [];
      const rgbA = rgb01(s.color);
      let prev = -1;
      const riAt = (k: number): number => (s.rIn ? s.rIn[k] : 0);
      for (let k = 0; k < s.theta.length; k++) {
        if (!Number.isFinite(s.theta[k]) || !Number.isFinite(s.rOut[k]) || (s.rIn && !Number.isFinite(s.rIn[k]))) { prev = -1; continue; }
        if (prev >= 0 && s.theta[k] !== s.theta[prev]) {
          const dth = s.theta[k] - s.theta[prev], dro = s.rOut[k] - s.rOut[prev], dri = riAt(k) - riAt(prev);
          const n = s.curved ? polarCurveSegments(dth) : 1;
          for (let j = 0; j < n; j++) {
            const t0 = j / n, t1 = (j + 1) / n;
            const ro0 = s.rOut[prev] + dro * t0, ro1 = s.rOut[prev] + dro * t1;
            const ri0 = riAt(prev) + dri * t0, ri1 = riAt(prev) + dri * t1;
            px(s.theta[prev] + dth * t0, Math.max(ro0, ri0), a); px(s.theta[prev] + dth * t0, Math.min(ro0, ri0), a2);
            px(s.theta[prev] + dth * t1, Math.max(ro1, ri1), b); px(s.theta[prev] + dth * t1, Math.min(ro1, ri1), b2);
            if (Math.hypot(a[0] - a2[0], a[1] - a2[1]) < 0.05 && Math.hypot(b[0] - b2[0], b[1] - b2[1]) < 0.05) continue;
            quads.push(a2[0], a2[1], a[0], a[1], b[0], b[1], b2[0], b2[1], rgbA[0], rgbA[1], rgbA[2], AREA_FILL_ALPHA);
          }
        }
        prev = k;
      }
      if (quads.length) rend.drawQuads(cam, new Float32Array(quads), quads.length / 12, { alpha: fade, streamKey: 'polar-area' });
    }
  }

  /** The polar polish chrome — ALL of it final-state (§9.2: read-outs never ride a tween):
   *  · domain legend: a LUT gradient bar + fq(lo)/fq(hi), bottom-left (the disc is inscribed
   *    in the half-min, so the corner is free by construction);
   *  · rim sector labels: quadrantAnchor placement at rOut+8, arc-length thinned
   *    (polarLabelStep), ellipsized against the true room (the spider recipe verbatim);
   *  · hover outline: a persistent path node the pointer handler mutates (updatePolarHover)
   *    — display-only, never a hit source.
   *  Static parts rebuild ONLY when the key moves (a 30 Hz stream re-keys on domain motion
   *  alone); hover is a per-move attribute write. Below the chrome floor the disc stays
   *  alone (hide-when-tiny, the family rule). No now-cursor — see the polarChrome note. */
  function renderPolarChrome(svg: SVGSVGElement, ps: NonNullable<typeof polarState>, geom: PolarGeom, dom: { lo: number; hi: number }, w: number, h: number): void {
    if (!polarChrome || polarChrome.gStatic.ownerSVGElement !== svg || !polarChrome.gStatic.isConnected) {
      const gradId = `polar-grad-${++POLAR_GRAD_SEQ}`;
      const gStatic = document.createElementNS(SVG_NS, 'g') as SVGGElement;
      const hover = svgNode('path', { fill: 'none', stroke: SITE_TOKENS.text, 'stroke-width': '1.5', opacity: '0.9', 'pointer-events': 'none', display: 'none' });
      // polish p1 LOW: the gradient is DOMAIN-INDEPENDENT — built once here, never in the
      // key rebuild (a streaming domain tick re-renders lo/hi texts, not 8 stops)
      const defs = document.createElementNS(SVG_NS, 'defs');
      const grad = svgNode('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '1', y2: '0' });
      for (let i = 0; i <= 7; i++) {
        const c = sampleColormap(SEQUENTIAL_STOPS, i / 7);
        grad.appendChild(svgNode('stop', { offset: `${(i / 7 * 100).toFixed(1)}%`, 'stop-color': `rgb(${c.r},${c.g},${c.b})` }));
      }
      defs.appendChild(grad);
      svg.replaceChildren(defs, gStatic, hover);
      polarChrome = { key: '', gradId, gStatic, hover, defs };
    }
    const pc = polarChrome;
    if (geom.rOut <= POLAR_CHROME_MIN_ROUT_PX) {
      pc.key = '';
      pc.gStatic.replaceChildren();
      pc.hover.setAttribute('display', 'none');
      return;
    }
    const labels = ps.sectorLabels;
    const key = `${w}|${h}|${geom.rOut.toFixed(2)}|${fq(dom.lo)}|${fq(dom.hi)}|${labels ? labels.join('\u0001') : ''}`;   // p1 LOW: a DELIMITED label segment (join('') aliased distinct sets)
    const lw = Math.min(POLAR_LEGEND_W_PX, Math.floor(w * 0.3));
    if (key !== pc.key) {
      pc.key = key;
      pc.hover.setAttribute('display', 'none');              // geometry moved under the pointer — the next move re-derives
      // ── domain legend bar (the gradient itself is the build-once defs above) ──
      pc.gStatic.replaceChildren(svgNode('rect', { x: '10', y: String(h - 22), width: String(lw), height: '6', rx: '3', fill: `url(#${pc.gradId})` }));
    }
    // ③ — the LABELS emit EVERY frame, OUTSIDE the key gate. That gate exists to spare DOM
    // churn; the GPU lane has no DOM to churn and its array is rebuilt from scratch each
    // frame, so a key-gated push would drop every polar label on any frame that did not
    // re-key — i.e. almost all of them. The cost is a little trig + ellipsize per drawn
    // sector, already bounded by the arc-thinning step.
    pushText(10, h - 6, fq(dom.lo), { kind: 'radial-tick', sizePx: 10, anchor: 'start', color: SITE_TOKENS.muted });
    pushText(10 + lw, h - 6, fq(dom.hi), { kind: 'radial-tick', sizePx: 10, anchor: 'end', color: SITE_TOKENS.muted });
    // ── rim sector labels (arc-thinned, quadrant-anchored, ellipsized — the spider recipe) ──
    if (labels) {
      const sweep = ps.endDeg - ps.startDeg;
      const step = polarLabelStep(ps.stream.W, geom.rOut, sweep, POLAR_LABEL_MIN_ARC_PX);
      for (let k = 0; k < ps.stream.W; k += step) {
        const aDeg = ps.startDeg + ((k + 0.5) / ps.stream.W) * sweep;
        const qa = quadrantAnchor(aDeg);
        const lx = geom.cx + (geom.rOut + 8) * qa.ux, ly = geom.cy + (geom.rOut + 8) * qa.uy;
        const room = qa.anchor === 'start' ? w - lx - 4 : qa.anchor === 'end' ? lx - 4 : 2 * Math.min(lx, w - lx) - 8;
        const label = ellipsizeToWidth(labels[k] ?? '', room, POLAR_LABEL_FONT_PX, UI_ADVANCE_EM);
        // p1 LOW (UX), p2 MED refined, p3 LOW extracted: the visibility policy is the pure
        // polarLabelVisible (node-goldened) — truncated ≤2-cp stubs hide, fitting labels of
        // any length render (polar-only stance; the tooltip and mirror still name every
        // sector).
        if (polarLabelVisible(label)) {
          pushText(lx, ly, label, { kind: 'radial-label', sizePx: POLAR_LABEL_FONT_PX, face: 'ui', anchor: qa.anchor, dyEm: qa.dyEm, color: SITE_TOKENS.text, opacity: 0.85 });
        }
      }
    }
  }

  /** Pointer-driven hover outline (display chrome only — the tooltip + this outline both ride
   *  the SAME polarCellAt answer through hitTest; the outline is never a hit source). */
  function updatePolarHover(hit: RadialHit | null): void {
    const pc = polarChrome, ps = polarState;
    if (!pc) return;
    if (!hit || !ps || hit.series) { pc.hover.setAttribute('display', 'none'); return; }   // §6.9: a series hit carries series/sample indices — never cell coordinates
    const { w, h } = geo();
    const geom = polarGeomOf(ps, w, h);
    if (geom.rOut <= POLAR_CHROME_MIN_ROUT_PX) { pc.hover.setAttribute('display', 'none'); return; }
    pc.hover.setAttribute('d', polarCellPath(geom, ps.stream.W, ps.stream.H, hit.index, hit.ring));
    pc.hover.setAttribute('display', 'block');
  }

  /** §6.8 spider/radar: ALL series = ONE instanced drawStar (the D13 star-SDF — fill at
   *  SOFT_FILL_ALPHA + full-alpha outline + rim AA composited in ONE fragment, so the shared
   *  edge never double-blends; instance order = painter's order, largest series total FIRST
   *  so small series stay visible and hoverable on top). Polygonal web (the D13 default —
   *  straight segments through the spokes; P8 circular rings cannot produce it) + spokes +
   *  one-spoke ring labels + quadrant-anchored axis labels = SVG chrome, derived from the
   *  SAME spiderGeom/spokeAngle snapshot as the GPU stream (the one-snapshot constraint). */
  function renderSpider(rend: Rend, cam: Cam, w: number, h: number): void {
    const s = spiderState;
    const svg = ensureChrome();
    if (!s) { svg.replaceChildren(); rend.pruneRadialRings?.([]); return; }
    const N = s.axes.length;
    const { cx, cy, R } = spiderGeom(s, w, h);
    if (!(R > 8)) { svg.replaceChildren(); rend.pruneRadialRings?.([]); return; }   // container smaller than its insets: the defined empty state
    // px position of (spoke k, radius r) — display-anchored cos/sin (the family stance)
    const at = (k: number, r: number): [number, number] => {
      const a = spokeAngle(k, N) * RAD;
      return [cx + r * Math.cos(a), cy - r * Math.sin(a)];
    };

    // ── GPU: pack the DRAWABLE series in painter's order. Drawability gates the EXACT
    //    (un-floored) polygon through radarPreconditions — the §6.8 all-at-min degenerate
    //    (and any <3-distinct collapse) draws NOTHING, while still voicing in the mirror and
    //    answering hits. The radii PUSHED then floor at RADAR_MIN_R_PX: the star kernel's
    //    chord sign test needs STRICTLY positive radii (sideCentre = r_k·r_{k+1}·sin(2π/N);
    //    two exact-zero neighbours degenerate the chord to a point and flood the whole
    //    angular bucket) — a sub-AA-feather floor is visually the center and keeps the sign
    //    exact. Same CPU-side conditioning stance as wedgeInstance's mode selection (its
    //    former >180° split died with F1 — the complement mode replaced it).
    const norm = s.labels.map((_, i) => spiderNorm(s, i));
    const drawable = s.drawOrder.filter((i) =>
      radarPreconditions(s.axes.map((_, k) => {
        const [x, y] = at(k, R * norm[i][k]);                // the chrome's own vertex fn (one source)
        return { x, y };
      })).ok);
    if (drawable.length) {
      const radii = new Float32Array(drawable.length * N);
      const colors = new Float32Array(drawable.length * 4);
      for (let d = 0; d < drawable.length; d++) {
        const i = drawable[d];
        for (let k = 0; k < N; k++) radii[d * N + k] = Math.max(RADAR_MIN_R_PX, R * norm[i][k]);
        colors.set(rgbaOf(s.colors[i]), d * 4);
      }
      // startRad −π/2 ⇔ shader spoke k sits at spokeAngle(k, N) (screen atan2 angle = −family angle)
      rend.drawStar(cam, { key: 'radar', N, S: drawable.length, radii, colors, cx, cy, rMax: R, strokeW: RADAR_STROKE_PX, fillAlpha: SOFT_FILL_ALPHA, startRad: -Math.PI / 2 });
    }
    rend.pruneRadialRings?.(drawable.length ? ['star:radar'] : []);

    // ── SVG chrome off the same snapshot: web rings (grid voice) under spokes (axis voice),
    //    ring values on ONE spoke (the shared scale makes a single labeled spoke honest —
    //    radarWebScale's stated decision), then the quadrant-anchored axis labels.
    const frag: SVGElement[] = [];
    for (const lv of s.levels) {
      const r = R * (lv / s.scaleMax);                       // levels ⇒ scaleMax > 0
      const pts = s.axes.map((_, k) => at(k, r).map((v) => v.toFixed(2)).join(',')).join(' ');
      frag.push(svgNode('polygon', { points: pts, fill: 'none', stroke: SITE_TOKENS.text, 'stroke-opacity': String(LINE_ALPHA.grid), 'stroke-width': '1' }));
    }
    for (let k = 0; k < N; k++) {
      const [tx, ty] = at(k, R);
      frag.push(svgNode('line', { x1: String(cx), y1: String(cy), x2: tx.toFixed(2), y2: ty.toFixed(2), stroke: SITE_TOKENS.text, 'stroke-opacity': String(LINE_ALPHA.axis), 'stroke-width': '1' }));
    }
    for (const lv of s.levels) {
      pushText(cx + 4, cy - R * (lv / s.scaleMax), fq(lv), { kind: 'radial-tick', sizePx: 9, anchor: 'start', dyEm: 0.32, color: SITE_TOKENS.muted, opacity: 0.8 });
    }
    for (let k = 0; k < N; k++) {
      const qa = quadrantAnchor(spokeAngle(k, N));
      const lx = cx + (R + 8) * qa.ux, ly = cy + (R + 8) * qa.uy;
      // the REAL horizontal room toward the container edge is the ellipsis budget
      const room = qa.anchor === 'start' ? w - lx - 4 : qa.anchor === 'end' ? lx - 4 : 2 * Math.min(lx, w - lx) - 8;
      const label = ellipsizeToWidth(s.axes[k], room, RADAR_AXIS_FONT_PX, UI_ADVANCE_EM);
      if (label) {
        pushText(lx, ly, label, { kind: 'radial-label', sizePx: RADAR_AXIS_FONT_PX, face: 'ui', anchor: qa.anchor, dyEm: qa.dyEm, color: SITE_TOKENS.text, opacity: 0.85 });
      }
    }
    svg.replaceChildren(...frag);
  }

  /** §6.3 pie/donut: ONE partition draw — exploded slices painted TRANSPARENT in the color
   *  table (the sunburst-filler premult-zero mechanism, alpha-honored by the shader), so the
   *  partition never double-draws them and every remaining neighbor pair keeps its
   *  partition-of-unity seam — plus ONE drawWedges stream repainting the exploded slices at
   *  their offset centers (the §6.2 lowering split: the arc-SDF wedge IS the exploded form;
   *  drawRadialPartition has one center per ring, no per-slice offsets) + the D8 side labels
   *  on the SVG chrome. Everything derives from the SAME pieGeom snapshot per render — the
   *  one-snapshot constraint, and (unlike the set-time radii the pre-D8 pie kept) resize-true. */
  function renderPie(rend: Rend, cam: Cam, w: number, h: number): void {
    const ring = rings[0];
    if (!ring) {
      explodeGlide = null;                                   // tween DROP on the empty state (see renderGauge's p1-MAJOR note)
      if (chrome) chrome.replaceChildren();
      rend.pruneRadialRings?.([]);
      return;
    }
    const g = pieGeom(w, h);
    // §9.2 explode glide (function scope — the wedge pack AND the leader launch below read
    // it): the HOLE is already open (colors zeroed below at set — immediate by design); each
    // JOINING slice's wedge glides out on its own clock (EASE.emphasis pop; veterans of the
    // set have no entry and sit at 1). Finished entries purge here; the map dies when the
    // last one lands. The collapse (clearing the set) is immediate by the same design — the
    // hole mechanism is set-driven, there is no return leg to animate.
    let glideOf: ((pos: number) => number) | null = null;
    if (explodeGlide) {
      const eg = explodeGlide;
      const tNow = clock();
      for (const [pos, t0] of eg) if (transitionU(t0, MOTION_MS.base, tNow).done) eg.delete(pos);
      if (!eg.size) explodeGlide = null;
      else glideOf = (pos) => { const t0 = eg.get(pos); return t0 === undefined ? 1 : EASE.emphasis(transitionU(t0, MOTION_MS.base, tNow).u); };
    }
    let colors = ring.colors;
    if (pieExploded.size) {
      colors = ring.colors.slice();
      for (const pos of pieExploded) colors.fill(0, pos * 4, pos * 4 + 4);
    }
    rend.drawRadialPartition(cam, {
      key: ring.key, cx: g.cx, cy: g.cy, rIn: g.rIn, rOut: g.rOut,
      startRad: -Math.PI / 2, sweepRad: Math.PI * 2,         // noon start, clockwise in y-down px
      count: ring.labels.length, bounds: ring.bounds, colors, alpha: 1,
    });
    rend.pruneRadialRings?.([ring.key]);
    if (pieExploded.size) {
      const parts: Float32Array[] = [];
      for (const pos of [...pieExploded].sort((a, b) => a - b)) {   // draw order = partition order (the hit walks it in REVERSE — last drawn wins)
        const s = ring.slices[pos];
        const off = explodeOffset(s, g.explodePx * (glideOf ? glideOf(pos) : 1));
        parts.push(wedgeInstance(g.cx + off.dx, g.cy + off.dy, g.rIn, g.rOut, s.startDeg, s.endDeg,
          [ring.colors[pos * 4], ring.colors[pos * 4 + 1], ring.colors[pos * 4 + 2], ring.colors[pos * 4 + 3]]));
      }
      const data = concatF32(parts);
      rend.drawWedges(cam, data, data.length / WEDGE_FLOATS, { alpha: 1, streamKey: 'pie-explode' });
    }
    if (!pieLabelsOn) return;                                // labels 'none': no chrome node, ever — DOM byte-identical to pre-D8
    const svg = ensureChrome();
    if (!g.labeled) { svg.replaceChildren(); return; }       // hide-all-below-min-radius (the mined fallback: full radius, zero labels)
    const total = ring.values.reduce((s, v) => s + v, 0);
    const input: PieLabelSlice[] = ring.slices.map((s, pos) => ({
      midDeg: (s.startDeg + s.endDeg) / 2,
      frac: total > 0 ? s.value / total : 0,
      explodePx: pieExploded.has(pos) ? g.explodePx : 0,     // the leader launch rides the exploded slice; rows stay put
    }));
    const rows = pieLabelLayout(input, { cx: g.cx, cy: g.cy, rOut: g.rOut, wPx: w, hPx: h }, { rowHPx: PIE_ROW_H_PX });
    const frag: SVGElement[] = [];
    for (let pos = 0; pos < rows.length; pos++) {
      const row = rows[pos];
      if (row.hidden || !row.leader) continue;
      const { name, num } = pieLabelText(pos, w);
      // ellipsize the NAME against its true room (container edge ← column, minus the numeric
      // tail — the mined two-column-overflow trap, fixed); the tail is never cut.
      const numW = num.length * PIE_NUM_FONT_PX * MONO_ADVANCE_EM;
      const room = (row.side === 'R' ? w - row.textX : row.textX) - 4 - numW - 6;
      const fitted = ellipsizeToWidth(name, room, PIE_LABEL_FONT_PX, UI_ADVANCE_EM);
      // §9.2: a gliding slice's leader LAUNCH tracks its wedge along the explode ray; the
      // elbow/text row stays laid out at the FINAL explode (rows never re-sort mid-flight)
      let pts = row.leader;
      if (glideOf && pieExploded.has(pos)) {
        const e = glideOf(pos);
        if (e !== 1) {
          const launch = explodeOffset(ring.slices[pos], g.rOut + PIE_LEADER_GAP_PX + g.explodePx * e);
          pts = [[g.cx + launch.dx, g.cy + launch.dy], row.leader[1], row.leader[2]];
        }
      }
      frag.push(svgNode('polyline', {
        points: pts.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' '),
        fill: 'none', stroke: SITE_TOKENS.text, 'stroke-opacity': String(LINE_ALPHA.axis), 'stroke-width': '1',
      }));
      // ③ — the one SVG <text> that carried TWO faces (a sans name + a mono tail, laid out by
      // the browser's tspan `dx`) becomes two lane labels. Placing the second needs the FIRST's
      // real advance, so the lane's measure verb answers it — the deterministic em estimate
      // would visibly mis-space against the atlas's own shaping. On the RIGHT column the pair
      // grows rightward from textX; on the LEFT it is right-aligned AT textX, so the tail ends
      // there and the name is pushed left by the tail's own width (exactly what text-anchor:end
      // did to the two tspans together).
      const gap = fitted ? 6 : 0;
      const nameOpts = { kind: 'radial-label' as const, sizePx: PIE_LABEL_FONT_PX, face: 'ui' as const, dyEm: 0.35, color: SITE_TOKENS.text, opacity: 0.9 };
      const numOpts = { kind: 'radial-value' as const, sizePx: PIE_NUM_FONT_PX, dyEm: 0.35, color: SITE_TOKENS.muted, opacity: 0.9 };
      if (row.side === 'R') {
        if (fitted) pushText(row.textX, row.textY, fitted, { ...nameOpts, anchor: 'start' });
        const adv = fitted ? rend.measureTextLabel(fitted, PIE_LABEL_FONT_PX, 400, 'ui') : 0;
        pushText(row.textX + adv + gap, row.textY, num, { ...numOpts, anchor: 'start' });
      } else {
        pushText(row.textX, row.textY, num, { ...numOpts, anchor: 'end' });
        if (fitted) {
          const advNum = rend.measureTextLabel(num, PIE_NUM_FONT_PX, 400, 'num');
          pushText(row.textX - advNum - gap, row.textY, fitted, { ...nameOpts, anchor: 'end' });
        }
      }
    }
    svg.replaceChildren(...frag);
  }

  /** partition slices → the GPU cumulative-fraction/color tables + the ARIA/tooltip voices.
   *  rInFrac/rOutFrac are fractions of geo().rOut (the Ring contract — resize-true). */
  function ringOf(key: string, rInFrac: number, rOutFrac: number, slices: readonly PartitionSlice[], labelOf: (s: PartitionSlice) => string, valueTotal: number, colorOf: (s: PartitionSlice, i: number) => [number, number, number, number]): Ring {
    const n = slices.length;
    const bounds = new Float32Array(n + 1);
    const colors = new Float32Array(n * 4);
    const labels: string[] = [];
    const values: number[] = [];
    let acc = 0;
    for (let i = 0; i < n; i++) {
      bounds[i] = acc;
      acc += valueTotal > 0 ? slices[i].value / valueTotal : 0;
      const c = colorOf(slices[i], i);
      colors.set(c, i * 4);
      labels.push(labelOf(slices[i]));
      values.push(slices[i].value);
    }
    bounds[n] = 1;                                          // closure by assignment (the family pin)
    return { key, rInFrac, rOutFrac, slices, bounds, colors, labels, values };
  }

  /** The shared ARIA mirror writer — CAPPED at MIRROR_MAX_ROWS with an omitted-count line
   *  (the treemap's D6 DOM-bomb rule, F5: a 500-child sunburst root minted 500 DOM rows, a
   *  minSweep pie ~181). Every radial door voices through here, so the cap is universal. */
  function refreshMirror(title: string, rows: string[]): void {
    if (config.a11y === false) { mirror.textContent = ''; return; }
    const tbl = document.createElement('table');
    const cap = document.createElement('caption');
    cap.textContent = title;
    tbl.appendChild(cap);
    const omitted = rows.length > MIRROR_MAX_ROWS ? rows.length - MIRROR_MAX_ROWS : 0;
    const shown = omitted ? rows.slice(0, MIRROR_MAX_ROWS) : rows;
    if (omitted) shown.push(`… et ${omitted} autres lignes`);
    for (const r of shown) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.textContent = r;
      tr.appendChild(td); tbl.appendChild(tr);
    }
    mirror.replaceChildren(tbl);
    el.setAttribute('role', 'figure');
    el.setAttribute('aria-label', `Graphique ${title}`);
  }

  function setRows(rows: SliceRow[]): { ok: true } | { ok: false; errors: readonly PartitionError[] } {
    const res = partition(rows.map((r) => r.value), { minSweepDeg: 2 });
    if (!res.ok) return { ok: false, errors: res.errors };
    const total = rows.reduce((s, r) => s + r.value, 0);
    const hole = type === 'donut' ? (config.holeFrac ?? 0.55) : 0;
    const labelOf = (s: PartitionSlice) => (s.index < 0 ? 'autres' : rows[s.index].label);
    rings = [ringOf('r0', hole, 1, res.slices, labelOf, total,
      (s, i) => (s.index < 0 ? rgbaOf(CHART_TOKENS.textFaint) : rgbaOf(categoricalColor(s.index))))];
    // the caption's "N parts" counts the parts that EXIST post-F6 (zero rows are excluded from
    // the partition — absent, never a phantom — so they must not inflate the voiced count;
    // pass-2 LOW: "4 parts" over a 2-row table). Kept as INPUT nonzero count, not slice count:
    // the "autres" bucket aggregates real parts and must not deflate it.
    pieRowCount = rows.reduce((n, r) => n + (r.value > 0 ? 1 : 0), 0);
    pieInputRows = rows.map((r) => ({ label: r.label, value: r.value }));   // the explode door's zero-row diagnostic
    pieTotal = total;
    pieExploded = new Set();                                 // a new partition re-seeds slice positions — explode selections don't survive setData
    explodeGlide = null;                                     // polish p1 LOW: the glide clocks die WITH the set (a stale map spun the driver ~300ms and lied through anim.exploding)
    refreshPieMirror();
    void ready.then(() => schedule());
    schedule();
    return { ok: true };
  }

  /** The pie/donut ARIA voice, re-emittable (setData AND explode changes — 'tooltip/ARIA
   *  follow' is the D8 contract): the partition rows, ', détachée' on exploded slices. */
  function refreshPieMirror(): void {
    const ring = rings[0];
    if (!ring) return;
    const name = type === 'donut' ? 'anneau' : 'camembert';
    refreshMirror(
      `${name}, ${pieRowCount} parts, total ${formatQty(pieTotal)}`,
      ring.labels.map((lb, i) => `${lb} : ${formatQty(ring.values[i])} (${pieTotal > 0 ? formatQty((ring.values[i] / pieTotal) * 100) : '0'} %)${pieExploded.has(i) ? ', détachée' : ''}`),
    );
  }

  /** ONE series row voice (mirror grammar): drawable = pairs with EVERY channel finite.
   *  points/line voice their samples INLINE up to a cap (the D13 radar's per-series row —
   *  actual values for small sets, a bounded tail for big ones); an area voices ONE summary
   *  row (per-sample enumeration would drown the shared 48-row cap); a sector names its band. */
  function polarSeriesRow(s: PolarSeriesNorm): string {
    if (s.kind === 'sector') return `${s.label} : secteur ${fq(s.fromDeg)}°–${fq(s.toDeg)}°`;
    if (s.kind === 'area') {
      let n = 0, lo = Infinity, hi = -Infinity;
      for (let i = 0; i < s.rOut.length; i++) {
        if (!Number.isFinite(s.theta[i]) || !Number.isFinite(s.rOut[i]) || (s.rIn && !Number.isFinite(s.rIn[i]))) continue;
        n++;
        const a = s.rIn ? Math.min(s.rIn[i], s.rOut[i]) : 0, b = s.rIn ? Math.max(s.rIn[i], s.rOut[i]) : s.rOut[i];
        if (a < lo) lo = a;
        if (b > hi) hi = b;
      }
      return n > 0 ? `${s.label} : aire, ${n} échantillons, r ${fq(lo)}–${fq(hi)}` : `${s.label} (aire) : aucun échantillon`;
    }
    const parts: string[] = [];
    let n = 0;
    for (let i = 0; i < s.r.length; i++) {
      if (!Number.isFinite(s.theta[i]) || !Number.isFinite(s.r[i])) continue;
      n++;
      if (parts.length < 12) parts.push(`${fq(s.theta[i])}° ${fq(s.r[i])}`);
    }
    const noun = s.kind === 'points' ? 'points' : 'ligne';
    if (n === 0) return `${s.label} (${noun}) : aucun échantillon`;   // the parenthetical form — ONE grammar with the sampled rows (p3 L3)
    const tail = n > parts.length ? `, … et ${n - parts.length} autres` : '';
    return `${s.label} (${noun}) : ${parts.join(', ')}${tail}`;
  }

  /** The polar a11y voice, ONE source for BOTH doors (grid ∪ series — either alone keeps its
   *  caption; composing voices both). Grid rows read the CURRENT ring window — doors call
   *  this at set time only, appends never re-voice (the documented streaming stance: a 60 Hz
   *  live region is hostile to screen readers). */
  function refreshPolarMirror(): void {
    const ps = polarState, ss = polarSeriesState;
    const captions: string[] = [];
    const rows: string[] = [];
    if (ps && ps.stream.appended > 0) {
      const W = ps.stream.W, H = ps.stream.H;
      const dom = ps.domain ?? ps.stream.domain();
      captions.push(`grille polaire, ${W} secteurs × ${H} anneaux${dom ? `, domaine ${fq(dom.lo)}–${fq(dom.hi)}` : ', toutes cellules manquantes'}`);
      // polish p1 MED (§9.6 pr.5 — one voice): NAMED sectors are a bounded categorical layer
      // every sibling enumerates in its mirror — one row per sector, min–max across its rings.
      // Per-CELL values stay the tooltip's job (W·H rows would drown the cap); unlabeled
      // grids keep the caption-only voice (index rows are noise).
      if (ps.sectorLabels) {
        for (let k = 0; k < W; k++) {
          let lo = Infinity, hi = -Infinity;
          for (let r = 0; r < H; r++) {
            const v = ps.stream.values[r * W + physicalCol(k, ps.stream.headCol, W)];
            if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
          }
          rows.push(lo <= hi ? `${ps.sectorLabels[k]} : ${fq(lo)}–${fq(hi)}` : `${ps.sectorLabels[k]} : —`);
        }
      }
    }
    if (ss) {
      captions.push(`${ss.series.length} série${ss.series.length > 1 ? 's' : ''} tracée${ss.series.length > 1 ? 's' : ''}`);
      for (const s of ss.series) rows.push(polarSeriesRow(s));
    }
    refreshMirror(captions.length ? captions.join(' ; ') : 'polaire, vide', rows);
  }

  const api = {
    /** Plain pairs (the ergonomic door). Pie/donut only — throws elsewhere (n1: the sibling-
     *  door style; it used to silently replace a gauge/spider's ARIA mirror with the pie voice). */
    setData(rows: Array<{ label: string; value: number }>) {
      if (type !== 'pie' && type !== 'donut') throw new Error('radial: setData is the pie/donut door');
      return setRows(rows.map((r, i) => ({ id: String(i), label: r.label, value: r.value })));
    },
    /** The Table door: {label: categorical, value: numeric nonNegative} (family contract —
     *  negatives are BIND errors, never abs). Pie/donut only — throws elsewhere (n1). */
    setTable(table: Table, binding: { label: string; value: string }) {
      if (type !== 'pie' && type !== 'donut') throw new Error('radial: setTable is the pie/donut door');
      const bound = bindTable(table, RADIAL_DATA_SPEC, binding);
      if (!bound.ok) return { ok: false as const, errors: bound.errors };
      const lab = bound.bound.label as CategoricalColumn;
      const val = bound.bound.value as NumericColumn;
      const rows: SliceRow[] = [];
      for (let i = 0; i < table.rowCount; i++) {
        rows.push({ id: String(i), label: lab.dict[lab.codes[i]] ?? '—', value: val.values[i] });
      }
      return setRows(rows);
    },
    /** §6.3 explode door (pie/donut only — throws elsewhere, the sibling-door style).
     *  Declarative: a SCALAR selects exactly one exploded slice (the apichart single-
     *  explosion mode), an ARRAY the whole set (its multi mode), null/[] collapses all —
     *  both mined modes fall out of one set-valued verb. Select by input row index (−1 = the
     *  "autres" bucket) or by slice label; an unknown selector is a DATA error (never a
     *  throw). offsetFrac (default 0.08) is a fraction of rOut, clamped per render against
     *  the label ring (PIE_EXPLODE_CLAMP_PX — the mined apichart clamp) or the bare container
     *  margin; non-finite/out-of-[0,1] offsetFrac THROWS (config, not data). The single-slice
     *  partition never explodes (the mined guard — a lone slice has nowhere to detach to);
     *  dblclick anywhere collapses all (the mined keep). §9.2: the explode glide IS wired
     *  below — per-position clocks (a joiner never re-glides the veterans); the collapse
     *  stays immediate by design (the header's MOTION block). */
    setExploded(sel: number | string | Array<number | string> | null, offsetFrac?: number): { ok: true } | { ok: false; errors: readonly { code: string; message: string }[] } {
      if (type !== 'pie' && type !== 'donut') throw new Error('radial: setExploded is the pie/donut door');
      if (offsetFrac !== undefined && (!Number.isFinite(offsetFrac) || offsetFrac < 0 || offsetFrac > 1)) {
        throw new Error(`radial: offsetFrac must be in [0, 1] (got ${offsetFrac})`);
      }
      const ring = rings[0];
      if (!ring) return { ok: false, errors: [{ code: 'no-data', message: 'radial: setExploded before setData — no partition to explode' }] };
      const list = sel == null ? [] : Array.isArray(sel) ? sel : [sel];
      const next = new Set<number>();
      const errors: { code: string; message: string }[] = [];
      for (const s of list) {
        const pos = typeof s === 'number' ? ring.slices.findIndex((sl) => sl.index === s) : ring.labels.indexOf(s);
        if (pos < 0) {
          // pass-2 LOW: a ZERO row is F6-EXCLUDED (never drawn, never bucketed) — the generic
          // "autres" hint was a false trail for it. Diagnose which miss this is. By LABEL the
          // claim must hold for EVERY row wearing it (pass-3 LOW: a duplicate label mixing a
          // zero row with a positive BUCKETED row is drawn inside "autres" — the generic hint
          // is the true one there); by INDEX the exact row answers.
          const labelRows = typeof s === 'string' ? pieInputRows.filter((r) => r.label === s) : [];
          const zeroRow = typeof s === 'number'
            ? (s >= 0 && s < pieInputRows.length && pieInputRows[s].value === 0)
            : (labelRows.length > 0 && labelRows.every((r) => r.value === 0));
          errors.push({
            code: 'unknown-slice',
            message: zeroRow
              ? `radial: ${JSON.stringify(s)} is a zero-value row — excluded from the partition (never drawn, never in the "autres" bucket, nothing to explode)`
              : `radial: no slice matches ${JSON.stringify(s)} (sub-threshold rows live in the "autres" bucket — select it by label or index −1)`,
          });
        } else next.add(pos);
      }
      if (errors.length) return { ok: false, errors };
      const before = pieExploded;
      pieExploded = ring.slices.length <= 1 ? new Set() : next;   // the single-slice no-explode guard (mined; documented, never silent — this line IS the guard)
      if (offsetFrac !== undefined) pieExplodeFrac = offsetFrac;
      // §9.2 explode glide: each position JOINING the set gets its own clock; veterans keep
      // theirs (or have none and sit at 1); leavers drop. The collapse is immediate (header).
      if (motionOn) {
        const tNow = clock();
        for (const pos of pieExploded) {
          if (!before.has(pos)) (explodeGlide ??= new Map()).set(pos, tNow);
        }
        if (explodeGlide) {
          for (const pos of [...explodeGlide.keys()]) if (!pieExploded.has(pos)) explodeGlide.delete(pos);
          if (!explodeGlide.size) explodeGlide = null;
        }
      }
      refreshPieMirror();
      schedule();
      return { ok: true };
    },
    /** Sunburst: a TreemapNode tree (leaf values; parents = Σchildren — the same contract as
     *  the treemap). Rings = depths; children subdivide the parent's sweep. */
    setTree(root: TreemapNode) {
      if (type !== 'sunburst') throw new Error('radial: setTree is the sunburst door');
      // reuse treemapLayout's VALIDATION by laying out into a unit rect (values/ids/depths come
      // back flat); sweep fractions re-derive per parent below (rect x/w are not used).
      const laid = treemapLayout(root, { x: 0, y: 0, w: 1, h: 1 });
      if (!laid.ok) return { ok: false as const, errors: laid.errors };
      const byParent = new Map<string, typeof laid.cells>();
      for (const c of laid.cells) {
        if (c.parentId == null) continue;
        const a = byParent.get(c.parentId) ?? [];
        a.push(c); byParent.set(c.parentId, a);
      }
      // fractions: root children over [0,1); deeper children over the parent's span (input order)
      const span = new Map<string, { a: number; b: number; top: number; depth: number }>();
      const walk = (parentId: string, a: number, b: number, top: number, depth: number) => {
        const kids = byParent.get(parentId) ?? [];
        const total = kids.reduce((s, k) => s + k.value, 0);
        let acc = a;
        for (let i = 0; i < kids.length; i++) {
          const frac = total > 0 ? kids[i].value / total : 0;
          const kb = i === kids.length - 1 ? b : acc + frac * (b - a);
          span.set(kids[i].id, { a: acc, b: kb, top: depth === 1 ? i : top, depth });
          walk(kids[i].id, acc, kb, depth === 1 ? i : top, depth + 1);
          acc = kb;
        }
      };
      walk(root.id, 0, 1, -1, 1);
      const maxDepth = Math.max(1, ...laid.cells.map((c) => c.depth));
      // radii as FRACTIONS (the Ring contract) — no geo() here at all: setTree on a hidden /
      // pre-layout element used to freeze the 300×300 fallback px radii forever (F4)
      const holeFrac = config.holeFrac ?? 0.18;
      const thickFrac = (1 - holeFrac) / maxDepth;          // equal thickness (the default mode)
      rings = [];
      const mirrorRows: string[] = [];
      for (let d = 1; d <= maxDepth; d++) {
        const level = laid.cells.filter((c) => c.depth === d && span.has(c.id)).sort((x, y) => span.get(x.id)!.a - span.get(y.id)!.a);
        if (!level.length) continue;
        // a ring level only tiles the parents that HAVE children at this depth — every
        // uncovered span (childless branches) becomes a TRANSPARENT filler slice, or the
        // adjacent slice would smear across it (found on the first pixel proof: the last
        // leaf painted over a childless depth-1 arc).
        const segs: Array<{ a: number; b: number; cell: (typeof level)[number] | null }> = [];
        let cursor = 0;
        for (const cell of level) {
          const sp = span.get(cell.id)!;
          if (sp.a > cursor + 1e-9) segs.push({ a: cursor, b: sp.a, cell: null });
          segs.push({ a: sp.a, b: sp.b, cell });
          cursor = sp.b;
        }
        if (cursor < 1 - 1e-9) segs.push({ a: cursor, b: 1, cell: null });
        const n = segs.length;
        const bounds = new Float32Array(n + 1);
        const colors = new Float32Array(n * 4);
        const labels: Array<string | null> = [];
        const values: number[] = [];
        for (let i = 0; i < n; i++) {
          const seg = segs[i];
          bounds[i] = seg.a;
          if (seg.cell) {
            const sp = span.get(seg.cell.id)!;
            const base = seg.cell.othersIds ? rgbaOf(CHART_TOKENS.textFaint) : rgbaOf(categoricalColor(sp.top < 0 ? i : sp.top));
            colors.set(depthColor(base, d), i * 4);
            labels.push(seg.cell.id); values.push(seg.cell.value);
            if (d <= 2) mirrorRows.push(`${'· '.repeat(d - 1)}${seg.cell.id} : ${formatQty(seg.cell.value)}`);
          } else {
            colors.set([0, 0, 0, 0], i * 4);               // filler: fully transparent (premult zero)
            labels.push(null); values.push(NaN);
          }
        }
        bounds[n] = 1;
        // gaps between non-adjacent parents are impossible by construction (children tile the
        // parent span; a ring whose level doesn't cover [0,1] still colors by its own bounds —
        // uncovered arcs take the LAST slice's color... so we CLOSE rings explicitly: pad with
        // a transparent slice when the level doesn't start at 0 / end at 1 is unnecessary —
        // level sets always tile their parents, which tile [0,1] recursively.
        rings.push({ key: `ring-${d}`, rInFrac: holeFrac + (d - 1) * thickFrac, rOutFrac: holeFrac + d * thickFrac, slices: [], bounds, colors, labels: labels as string[], values });
      }
      refreshMirror(`rayons de soleil, ${laid.cells.length - 1} nœuds, ${maxDepth} niveaux`, mirrorRows);
      void ready.then(() => schedule());
      schedule();
      return { ok: true as const };
    },
    /** §6.5 gauge/bullet door: one value over [min, max] + zones/thresholds. LOUD on
     *  non-finite value/range/zone bounds (the family contract — never a silent park);
     *  min === max is the DEFINED degenerate (band + raw read-out, no scale, no needle);
     *  |sweep| clamps to 360°. §9.2: installs the needle spring (gauge) and the zone fade
     *  (gauge+bullet, same-count changes) — see the header MOTION block. */
    setGauge(spec: GaugeSpec): { ok: true } | { ok: false; errors: readonly { code: string; message: string }[] } {
      if (type !== 'gauge' && type !== 'bullet') throw new Error('radial: setGauge is the gauge/bullet door');
      const errors: { code: string; message: string }[] = [];
      if (!Number.isFinite(spec.value)) errors.push({ code: 'nan-value', message: `radial: gauge value must be finite (got ${spec.value}) — the family pins this LOUD, never a silent park` });
      if (!Number.isFinite(spec.min) || !Number.isFinite(spec.max)) errors.push({ code: 'invalid-range', message: `radial: gauge min/max must be finite (got ${spec.min}, ${spec.max})` });
      const zonesIn = spec.zones ?? [];
      zonesIn.forEach((z, i) => {
        if (!Number.isFinite(z.from) || !Number.isFinite(z.to)) errors.push({ code: 'invalid-zone', message: `radial: zone ${i} bounds must be finite (got ${z.from}, ${z.to})` });
      });
      const startDeg = spec.startDeg ?? 210;
      const endDeg0 = spec.endDeg ?? -30;
      if (!Number.isFinite(startDeg) || !Number.isFinite(endDeg0)) errors.push({ code: 'invalid-angles', message: `radial: startDeg/endDeg must be finite (got ${startDeg}, ${endDeg0})` });
      const scale = spec.scale ?? 'linear';
      if (scale !== 'linear' && scale !== 'log') throw new Error(`radial: scale must be 'linear' or 'log' (got ${String(spec.scale)})`);
      if (scale === 'log' && (!(spec.min > 0) || !(spec.max > 0))) {
        errors.push({ code: 'invalid-log-range', message: `radial: a log gauge requires min > 0 and max > 0 (got ${spec.min}, ${spec.max}) — a log interval touching zero is unusable` });
      }
      if (errors.length) return { ok: false, errors };
      const sweep = endDeg0 - startDeg;                     // §6.5 (f): sweep clamped ≤ 360°
      const endDeg = sweep > 360 ? startDeg + 360 : sweep < -360 ? startDeg - 360 : endDeg0;
      const prev = gaugeState;                              // §9.2: the pre-change state seeds the tweens below
      gaugeState = {
        value: spec.value, min: spec.min, max: spec.max,
        zones: zonesIn.map((z) => ({ from: z.from, to: z.to })),
        zoneColors: zonesIn.map((z) => z.color),
        thresholds: [...(spec.thresholds ?? [])],           // non-finite/out-of-range thresholds drop in the core (its documented policy)
        startDeg, endDeg, unit: spec.unit ?? '', scale,
      };
      // ── §9.2 tweens (DATA-change installed; motion off ⇒ nothing is ever installed) ──
      if (motionOn && type === 'gauge') {
        // needle spring in DEGREES: first data sweeps in from the sweep start (the classic
        // gauge entrance); later data C1-retargets mid-flight. A poison target (min === max)
        // kills the spring — the static path draws no needle instance, never a parked one.
        const target = valueToAngle(spec.value, { min: spec.min, max: spec.max, startDeg, endDeg, scale });
        if (!Number.isFinite(target)) needleSpring = null;
        else {
          const tNow = clock();
          if (needleSpring) needleSpring = springRetarget(needleSpring, NEEDLE_SPRING, tNow, target);
          else {
            const fromDeg = prev
              ? valueToAngle(prev.value, { min: prev.min, max: prev.max, startDeg: prev.startDeg, endDeg: prev.endDeg, scale: prev.scale })
              : startDeg;
            needleSpring = Number.isFinite(fromDeg) && fromDeg !== target ? springStart(target, fromDeg, tNow) : null;
          }
        }
      }
      if (motionOn && prev && prev.zones.length === gaugeState.zones.length && gaugeState.zones.length > 0) {
        // zone recolor fade FROM the paints the user was looking at (active flag included) —
        // same-count changes only; a re-shaped zone set snaps (no plausible correspondence)
        const oldZi = activeZone(prev.value, prev.zones);
        zoneFade = { t0Ms: clock(), from: prev.zones.map((_, i) => zoneRgba(prev, i, i === oldZi)) };
      } else {
        zoneFade = null;   // count change / first data: a LIVE fade would index a from[] of the WRONG shape (NaN paint) — snap
      }
      const zi = activeZone(spec.value, gaugeState.zones);
      refreshMirror(
        `${type === 'bullet' ? 'jauge linéaire' : 'jauge'}, valeur ${fq(spec.value)}${gaugeState.unit ? ' ' + gaugeState.unit : ''}, plage ${fq(spec.min)}–${fq(spec.max)}${zi >= 0 ? `, zone ${zi + 1}/${zonesIn.length}` : ''}`,
        gaugeState.zones.map((z, i) => `zone ${i + 1} : ${fq(z.from)} à ${fq(z.to)}${i === zi ? ' (active)' : ''}`),
      );
      void ready.then(() => schedule());
      schedule();
      return { ok: true };
    },
    /** §6.4 funnel/pyramid door: ordinal stages → the radial-stack trapezoids. Value errors
     *  (negative/NaN/zero-total) surface from the core's OWN validation (probed on a
     *  non-degenerate rect so geometry errors can't mask them); the pyramid defaults to the
     *  apex-up 'height' encoding (a width-encoded stack has no taper to orient — §6.4). */
    setStages(stages: Array<{ label: string; value: number }>, opts?: StageOpts): { ok: true } | { ok: false; errors: readonly StackError[] } {
      if (type !== 'funnel' && type !== 'pyramid') throw new Error('radial: setStages is the funnel/pyramid door');
      const values = stages.map((s) => s.value);
      const probe = stack(values, { x: 0, y: 0, w: 1000, h: 1000 }, { encoding: 'width' });
      if (!probe.ok) return { ok: false, errors: probe.errors };
      stageState = {
        labels: stages.map((s) => s.label), values,
        total: values.reduce((s, v) => s + v, 0),
        opts: {
          encoding: opts?.encoding ?? (type === 'pyramid' ? 'height' : 'width'),
          apex: opts?.apex ?? (type === 'pyramid' ? 'up' : 'down'),
          gapPx: opts?.gapPx ?? 3,
          neckWidthFrac: opts?.neckWidthFrac ?? 0,
          minHeightPx: opts?.minHeightPx ?? 0,
        },
      };
      if (motionOn) stagesGrow = { t0Ms: clock() };         // §9.2: every data set re-pops the cascade
      const total = stageState.total;
      refreshMirror(
        `${type === 'pyramid' ? 'pyramide' : 'entonnoir'}, ${stages.length} étapes, total ${fq(total)}`,
        stages.map((s) => `${s.label} : ${fq(s.value)} (${total > 0 ? fq((s.value / total) * 100) : '0'} %)`),
      );
      void ready.then(() => schedule());
      schedule();
      return { ok: true };
    },
    /** D14 (§6.9) polar-heatmap door — see PolarGridSpec. LOUD on bad dims/length, a
     *  non-finite angle, a zero sweep, rInFrac outside [0, 1), or a non-finite fixed domain
     *  (the family contract); an all-NaN grid is the DEFINED empty state (mirror voices it,
     *  nothing draws). Builds the D16 ring stream and fills it — a static grid IS a stream
     *  filled in one call (head lands on 0; one render path). */
    setPolarGrid(spec: PolarGridSpec): { ok: true } | { ok: false; errors: readonly { code: string; message: string }[] } {
      if (type !== 'polar') throw new Error('radial: setPolarGrid is the polar door');
      const errors: { code: string; message: string }[] = [];
      const W = spec.sectors, H = spec.rings;
      for (const e of validatePolarGrid(spec.values, W, H)) {
        if (e.code !== 'all-missing') errors.push({ code: e.code, message: e.message });
      }
      const startDeg = spec.startDeg ?? 90;
      const endDeg0 = spec.endDeg ?? -270;
      if (!Number.isFinite(startDeg) || !Number.isFinite(endDeg0)) errors.push({ code: 'invalid-angles', message: `radial: startDeg/endDeg must be finite (got ${startDeg}, ${endDeg0})` });
      const rInFrac = spec.rInFrac ?? 0;
      if (!(rInFrac >= 0 && rInFrac < 1)) errors.push({ code: 'invalid-rin', message: `radial: rInFrac must be in [0, 1) (got ${rInFrac})` });
      if (spec.domain && (!Number.isFinite(spec.domain.lo) || !Number.isFinite(spec.domain.hi) || !(spec.domain.hi > spec.domain.lo))) {
        errors.push({ code: 'invalid-domain', message: `radial: a fixed domain needs finite hi > lo (got ${spec.domain.lo}, ${spec.domain.hi})` });
      }
      if (spec.sectorLabels && spec.sectorLabels.length !== W) {
        errors.push({ code: 'labels-length-mismatch', message: `radial: sectorLabels carries one label per sector (${spec.sectorLabels.length} labels for ${W} sectors)` });
      }
      if (errors.length === 0) {
        const sweep0 = endDeg0 - startDeg;
        if (sweep0 === 0) errors.push({ code: 'invalid-angles', message: 'radial: a zero sweep has no sectors to place' });
      }
      if (errors.length) return { ok: false, errors };
      const sweep = endDeg0 - startDeg;
      const endDeg = sweep > 360 ? startDeg + 360 : sweep < -360 ? startDeg - 360 : endDeg0;   // §6.5 (f) clamp, gauge parity
      const stream = createLatticeStream(W, H);
      const col = new Float64Array(H);
      for (let k = 0; k < W; k++) {
        for (let r = 0; r < H; r++) col[r] = Number(spec.values[r * W + k]);
        stream.appendColumn(col);                            // head lands back on 0 (appended === W)
      }
      polarState = { stream, startDeg, endDeg, rInFrac, smooth: !!spec.smooth, domain: spec.domain ? { lo: spec.domain.lo, hi: spec.domain.hi } : null, sectorLabels: spec.sectorLabels ? [...spec.sectorLabels] : null, streamed: false };
      // §9.2 entrance: the sweep-in reveal arms at SET only (a re-set re-reveals — the
      // stage-grow precedent); reduced motion / config off never installs the tween.
      polarSweep = motionOn ? { t0: clock() } : null;
      refreshPolarMirror();   // the ONE polar voice (grid ∪ series) — at set time the ring window IS the spec (headCol 0)
      void ready.then(() => schedule());
      schedule();
      return { ok: true };
    },
    /** D16 (§6.11) streaming door: append k columns (each = `rings` values, oldest→newest).
     *  The ring scrolls once full; uploads are incremental (the (gridId, writes) gate).
     *  The mirror deliberately does NOT re-voice per append — a 60 Hz live region is hostile
     *  to screen readers; the SET voice stands (documented stance). */
    appendPolarColumns(cols: ArrayLike<number>): { ok: true } | { ok: false; errors: readonly { code: string; message: string }[] } {
      if (type !== 'polar') throw new Error('radial: appendPolarColumns is the polar door');
      const ps = polarState;
      if (!ps) return { ok: false, errors: [{ code: 'no-grid', message: 'radial: appendPolarColumns before setPolarGrid — no stream to feed' }] };
      const H = ps.stream.H;
      if (cols.length === 0 || cols.length % H !== 0) {
        return { ok: false, errors: [{ code: 'bad-columns', message: `radial: appendPolarColumns takes k×${H} values (got ${cols.length})` }] };
      }
      const col = new Float64Array(H);
      for (let k = 0; k < cols.length / H; k++) {
        for (let r = 0; r < H; r++) col[r] = Number(cols[k * H + r]);
        ps.stream.appendColumn(col);
      }
      ps.streamed = true;                                    // getState diagnostic ONLY (no internal consumer — the scroll model has no now-cursor, see the polarChrome note)
      schedule();
      return { ok: true };
    },
    /** D16 live tick: repaint the LAST column in place (never advances the ring). */
    updatePolarColumn(colIn: ArrayLike<number>): { ok: true } | { ok: false; errors: readonly { code: string; message: string }[] } {
      if (type !== 'polar') throw new Error('radial: updatePolarColumn is the polar door');
      const ps = polarState;
      if (!ps || ps.stream.appended === 0) return { ok: false, errors: [{ code: 'no-grid', message: 'radial: updatePolarColumn needs an appended column to repaint' }] };
      if (colIn.length !== ps.stream.H) return { ok: false, errors: [{ code: 'bad-columns', message: `radial: a column carries ${ps.stream.H} values (got ${colIn.length})` }] };
      ps.stream.updateLastColumn(colIn);
      schedule();
      return { ok: true };
    },
    /** D14-full (§6.9) traced-series door — see PolarSeriesSpec. LOUD per series: an unknown
     *  kind, a non-array channel, a paired-length mismatch, a NEGATIVE finite r, a malformed
     *  sector, a bad fixed domain (the family contract — never a silent park); a malformed
     *  color hex THROWS at the door (the spider stance — never mid-render). NaN θ/r are HOLES.
     *  Negative-r rows sample ≤ 8 then summarize (the D15 one-round-trip stance). An EMPTY
     *  array is the DEFINED clear. Refusal keeps state. */
    setPolarSeries(seriesIn: readonly PolarSeriesSpec[], opts?: PolarSeriesOpts): { ok: true } | { ok: false; errors: readonly { code: string; message: string }[] } {
      if (type !== 'polar') throw new Error('radial: setPolarSeries is the polar door');
      const errors: { code: string; message: string }[] = [];
      const aScale = opts?.radians ? 180 / Math.PI : 1;
      if (opts?.domain != null && !(Number.isFinite(opts.domain.max) && opts.domain.max > 0)) {
        errors.push({ code: 'invalid-domain', message: `radial: a fixed amplitude domain needs a finite max > 0 (got ${opts.domain.max}) — the 0-based family scale` });
      }
      let negSampled = 0, negTotal = 0;
      // paired-channel intake, shared by points/line (θ+r) and area (θ+rOut[+rIn]): shape,
      // paired length, the negative-r scan (FINITE negatives only — NaN is the defined hole).
      // ±∞ binds LOUD (the D15 stance: it would poison the shared-scale max), never a hole.
      const channel = (i: number, name: string, arr: ArrayLike<number> | undefined, expectLen: number | null): Float64Array | null => {
        if (arr == null || typeof arr.length !== 'number') {
          errors.push({ code: 'bad-shape', message: `radial: series ${i} — channel ${name} must be an array of numbers` });
          return null;
        }
        if (expectLen != null && arr.length !== expectLen) {
          errors.push({ code: 'length-mismatch', message: `radial: series ${i} — ${name} carries ${arr.length} values for ${expectLen} samples (paired channels)` });
          return null;
        }
        const out = new Float64Array(arr.length);
        for (let k = 0; k < arr.length; k++) {
          const v = Number(arr[k]);
          if (v === Infinity || v === -Infinity) {
            errors.push({ code: 'bad-shape', message: `radial: series ${i} — ${name}[${k}] is ±∞ (NaN is the defined hole; ±∞ is an error)` });
            return null;
          }
          if (name !== 'thetaDeg' && v < 0) {
            negTotal++;
            if (negSampled < 8) { negSampled++; errors.push({ code: 'negative-r', message: `radial: series ${i} — ${name}[${k}] = ${v} < 0 (amplitude is magnitude — never abs)` }); }
          }
          out[k] = name === 'thetaDeg' ? v * aScale : v;
        }
        return out;
      };
      const norm: PolarSeriesNorm[] = [];
      seriesIn.forEach((s, i) => {
        if (s.label != null && typeof s.label !== 'string') {
          // owner chore (p1 GIGO note, upgraded): a non-string label would stringify into
          // tips/mirror ("[object Object]") — LOUD like the size knobs (provided ⇒ typed)
          errors.push({ code: 'bad-shape', message: `radial: series ${i} — label must be a string (got ${typeof s.label})` });
          return;
        }
        const label = s.label ?? `série ${i + 1}`;
        const color = s.color ?? categoricalColor(i);
        hexToRgb(color);   // eager parse: a malformed hex throws HERE (the spider stance)
        if (s.kind === 'sector') {
          const from = s.fromDeg * aScale, to = s.toDeg * aScale;
          const rIn = s.rInFrac ?? 0, rOut = s.rOutFrac ?? 1;
          if (!Number.isFinite(from) || !Number.isFinite(to)) {
            errors.push({ code: 'bad-sector', message: `radial: series ${i} ("${label}") — fromDeg/toDeg must be finite (${s.fromDeg}, ${s.toDeg})` });
            return;
          }
          if (!(rIn >= 0 && rIn < rOut && rOut <= 1)) {
            errors.push({ code: 'bad-sector', message: `radial: series ${i} ("${label}") — needs 0 <= rInFrac < rOutFrac <= 1 (${rIn}, ${rOut})` });
            return;
          }
          const sweep = to - from;
          const toC = sweep > 360 ? from + 360 : sweep < -360 ? from - 360 : to;   // |sweep| clamps to 360 (§6.5 (f), grid-door parity)
          norm.push({ kind: 'sector', fromDeg: from, toDeg: toC, rInFrac: rIn, rOutFrac: rOut, label, color });
          return;
        }
        if (s.kind === 'points' || s.kind === 'line') {
          const theta = channel(i, 'thetaDeg', s.thetaDeg, null);
          const r = theta ? channel(i, 'r', s.r, theta.length) : null;
          if (!theta || !r) return;
          const sizeKnob = s.kind === 'points' ? s.radiusPx : s.widthPx;
          if (sizeKnob != null && !(Number.isFinite(sizeKnob) && sizeKnob > 0)) {
            // p1 LOW: a NaN/≤0 size knob flowed into the draw uniform and the series silently
            // vanished — LOUD instead (charter #7; absent keeps the themed default)
            errors.push({ code: 'bad-shape', message: `radial: series ${i} ("${label}") — ${s.kind === 'points' ? 'radiusPx' : 'widthPx'} must be finite > 0 (got ${sizeKnob})` });
            return;
          }
          if (s.kind === 'points') norm.push({ kind: 'points', theta, r, label, color, radiusPx: s.radiusPx ?? 3 });
          else norm.push({ kind: 'line', theta, r, label, color, widthPx: s.widthPx ?? 1.5, curved: !!s.curved });
          return;
        }
        if (s.kind === 'area') {
          const theta = channel(i, 'thetaDeg', s.thetaDeg, null);
          const rOut = theta ? channel(i, 'rOut', s.rOut, theta.length) : null;
          const rIn = theta && rOut && s.rIn != null ? channel(i, 'rIn', s.rIn, theta.length) : null;
          if (!theta || !rOut || (s.rIn != null && !rIn)) return;
          norm.push({ kind: 'area', theta, rOut, rIn, label, color, curved: !!s.curved });
          return;
        }
        errors.push({ code: 'unknown-kind', message: `radial: series ${i} — unknown kind "${(s as { kind?: string }).kind}" (points | line | area | sector)` });
      });
      if (negTotal > negSampled) errors.push({ code: 'negative-r', message: `radial: … and ${negTotal - negSampled} more negative r values` });
      if (errors.length) return { ok: false, errors };
      polarSeriesState = norm.length ? { series: norm, domainMax: opts?.domain ? opts.domain.max : null } : null;
      polarSeriesFade = motionOn && polarSeriesState ? { t0: clock() } : null;   // a re-set re-fades (the sweep precedent); the clear drops it
      refreshPolarMirror();
      void ready.then(() => schedule());
      schedule();
      return { ok: true };
    },
    /** §6.8 spider/radar door — see SpiderSpec. LOUD on axes < 3, missing/mismatched/
     *  non-finite/negative series values and a bad ring target (the family contract — never
     *  a silent park); a malformed color hex THROWS at the door (hexToRgb's programmer-error
     *  stance — never mid-render). The all-zero degenerate is DEFINED, not an error: no scale,
     *  no rings, polygons collapse to the center (radarWebScale + radarRadii's documented
     *  min === max behavior) and the precondition gate draws nothing. */
    setSpider(spec: SpiderSpec): { ok: true } | { ok: false; errors: readonly { code: string; message: string }[] } {
      if (type !== 'spider') throw new Error('radial: setSpider is the spider door');
      const errors: { code: string; message: string }[] = [];
      const N = spec.axes.length;
      if (N < 3) errors.push({ code: 'too-few-axes', message: `radial: a radar needs ≥ 3 axes (got ${N}) — the D13 polygon gate` });
      if (!spec.series.length) errors.push({ code: 'no-series', message: 'radial: spider needs ≥ 1 series' });
      const ringTarget = spec.rings ?? 4;
      if (!Number.isInteger(ringTarget) || ringTarget < 2 || ringTarget > 6) errors.push({ code: 'invalid-rings', message: `radial: rings must be an integer in [2, 6] (got ${spec.rings})` });
      spec.series.forEach((sr, i) => {
        if (sr.values.length !== N) { errors.push({ code: 'axes-mismatch', message: `radial: series ${i} ("${sr.label}") has ${sr.values.length} values for ${N} axes` }); return; }
        sr.values.forEach((v, k) => {
          if (!Number.isFinite(v)) errors.push({ code: 'nan-value', message: `radial: series ${i} ("${sr.label}") value ${k} must be finite (got ${v}) — the family pins this LOUD, never a silent park` });
          else if (v < 0) errors.push({ code: 'negative-value', message: `radial: series ${i} ("${sr.label}") value ${k} must be ≥ 0 (got ${v}) — the family contract, never abs` });
        });
      });
      if (errors.length) return { ok: false, errors };
      let vMax = 0;
      for (const sr of spec.series) for (const v of sr.values) if (v > vMax) vMax = v;
      const { scaleMax, levels } = radarWebScale(vMax, ringTarget);
      // painter's order: larger series total drawn FIRST (further back); ties keep input order
      const totals = spec.series.map((sr) => sr.values.reduce((a, v) => a + v, 0));
      const drawOrder = spec.series.map((_, i) => i).sort((a, b) => (totals[b] - totals[a]) || (a - b));
      spiderState = {
        axes: [...spec.axes],
        labels: spec.series.map((sr) => sr.label),
        values: spec.series.map((sr) => [...sr.values]),
        colors: spec.series.map((sr, i) => { const hex = sr.color ?? categoricalColor(i); hexToRgb(hex); return hex; }),   // eager parse: a malformed hex throws HERE
        scaleMax, levels: [...levels], drawOrder,
      };
      refreshMirror(
        `radar, ${N} axes, ${spec.series.length} séries`,
        spec.series.map((sr) => `${sr.label} : ${sr.values.map((v, k) => `${spec.axes[k]} ${fq(v)}`).join(', ')}`),
      );
      void ready.then(() => schedule());
      schedule();
      return { ok: true };
    },
    /** The CPU hit voice: the slice/zone/stage under a client point (null = miss). Gauge and
     *  bullet answer with the ZONE under the cursor (a gauge shows ONE value — the tooltip
     *  voices the zone, §6.5); the spider answers with the nearest series VERTEX on the
     *  snapped spoke (spokeSnap is ±180°-seam-safe — the apichart wrap regression); the
     *  pointer→value inverses are display-grade only. */
    hitTest(clientX: number, clientY: number): RadialHit | null {
      const rect = el.getBoundingClientRect();
      if (type === 'gauge' || type === 'bullet') {
        const g = gaugeState;
        if (!g) return null;
        const { w, h } = geo();
        let v: number;
        if (type === 'gauge') {
          const lg = gaugeGeom(g, w, h);                    // the render's own layout fn (deterministic ⇒ identical)
          const gx = clientX - rect.left - lg.cx, gy = clientY - rect.top - lg.cy;
          const rr = Math.hypot(gx, gy);
          if (rr < lg.rIn - 4 || rr > lg.rOut + 6) return null;
          const a = Math.atan2(-gy, gx) * (180 / Math.PI);   // display-grade inverse (the tooltip voice; never layout-authoritative)
          const sw = g.endDeg - g.startDeg;
          const dir = sw >= 0 ? 1 : -1;
          let rel = ((a - g.startDeg) * dir) % 360;
          if (rel < 0) rel += 360;
          const mag = sw >= 0 ? sw : -sw;
          if (rel > mag) return null;
          v = gaugeValueAt(g, mag > 0 ? rel / mag : 0);
        } else {
          const lb = bulletGeom(g, w, h);
          const px = clientX - rect.left, py = clientY - rect.top;
          const along = lb.vertical ? lb.along0 - py : px - lb.along0;   // px along the track, min end = 0 (vertical: up)
          const across = lb.vertical ? px : py;
          if (along < 0 || along > lb.trackLen || across < lb.band0 - 6 || across > lb.band1 + 6) return null;
          v = gaugeValueAt(g, lb.trackLen > 0 ? along / lb.trackLen : 0);
        }
        const zi = activeZone(v, g.zones);
        if (zi < 0) return null;
        const z = g.zones[zi];
        return { ring: 0, index: zi, label: `zone ${zi + 1}`, value: v, tip: `zone ${zi + 1} : ${fq(z.from)} à ${fq(z.to)}` };
      }
      if (type === 'funnel' || type === 'pyramid') {
        const st = stageState;
        if (!st) return null;
        const { w, h } = geo();
        const ls = stagesGeom(st, w, h);
        if (!ls) return null;
        const px = clientX - rect.left, py = clientY - rect.top;
        for (const s of ls.slices) {                        // N ≤ ~50: the linear walk IS the §6.4 CPU hit (first-match at shared boundaries)
          if (pointInTrapezoid(px, py, s, ls.cxMid)) {
            const v = st.values[s.index];
            const label = st.labels[s.index] ?? '—';
            const pct = st.total > 0 ? fq((v / st.total) * 100) : '0';
            return { ring: 0, index: s.index, label, value: v, tip: `${label} : ${fq(v)} (${pct} %)` };
          }
        }
        return null;
      }
      if (type === 'polar') {
        const ps = polarState, ss = polarSeriesState;
        const { w, h } = geo();
        const geom = polarDiscGeom(w, h);                    // the render's OWN geometry source (grid wins, labels widen — one source)
        if (!(geom.rOut > 8)) return null;                   // the render's empty state answers nothing (slices p2 LOW: keep hit ≡ paint)
        const px = clientX - rect.left, py = clientY - rect.top;
        // §6.9 series FIRST (small targets win over the painted disc); the heat cell answers under them
        if (ss) {
          const sh = polarSeriesHitAt(px, py, geom, ss);
          if (sh) return sh;
        }
        if (!ps || ps.stream.appended === 0) return null;
        const cell = polarCellAt(px, py, geom, ps.stream.W, ps.stream.H);   // the render's own inverse (deterministic ⇒ identical)
        if (!cell) return null;
        const v = ps.stream.values[cell.ring * ps.stream.W + physicalCol(cell.col, ps.stream.headCol, ps.stream.W)];
        if (!Number.isFinite(v)) return null;                // a hole doesn't answer (a miss is a miss)
        const name = ps.sectorLabels?.[cell.col] ?? `secteur ${cell.col + 1}`;
        return { ring: cell.ring, index: cell.col, label: name, value: v, tip: `${name}, anneau ${cell.ring + 1} : ${fq(v)}` };
      }
      if (type === 'spider') {
        const s = spiderState;
        if (!s) return null;
        const { w, h } = geo();
        const { cx: scx, cy: scy, R } = spiderGeom(s, w, h);   // the render's own layout fn (deterministic ⇒ identical)
        if (!(R > 8)) return null;
        const px = clientX - rect.left, py = clientY - rect.top;
        const aDeg = Math.atan2(-(py - scy), px - scx) * (180 / Math.PI);   // display-grade inverse (the tooltip voice; never layout-authoritative)
        const k = spokeSnap(aDeg, s.axes.length);           // wrap-safe nearest spoke (the ±180° seam regression)
        if (k < 0) return null;
        const a = spokeAngle(k, s.axes.length) * RAD;
        // nearest series VERTEX on that spoke within the snap reach; ties go to the series
        // drawn ON TOP (reverse painter's order + strict <) — deterministic, hover-friendly
        let best = -1, bestD2 = Infinity;
        for (let o = s.drawOrder.length - 1; o >= 0; o--) {
          const i = s.drawOrder[o];
          const t = spiderNorm(s, i)[k];
          const dx = px - (scx + R * t * Math.cos(a)), dy = py - (scy - R * t * Math.sin(a));
          const d2 = dx * dx + dy * dy;
          if (d2 < bestD2) { bestD2 = d2; best = i; }
        }
        if (best < 0 || bestD2 > RADAR_HIT_PX * RADAR_HIT_PX) return null;
        const v = s.values[best][k];
        return { ring: best, index: k, label: s.labels[best], value: v, tip: `${s.axes[k]} : ${s.labels[best]} ${fq(v)}` };
      }
      if (type === 'pie' || type === 'donut') {
        const ring = rings[0];
        if (!ring) return null;
        const { w, h } = geo();
        const g = pieGeom(w, h);                             // the render's own layout fn (deterministic ⇒ identical)
        const dx = clientX - rect.left - g.cx, dy = clientY - rect.top - g.cy;
        // exploded slices sit ON TOP (drawn after the partition): walk them first, last-drawn
        // first (descending position), on the pointer MINUS the slice's explode vector —
        // §6.3's designed exploded hit (explodeOffset documents exactly this subtraction).
        for (const pos of [...pieExploded].sort((a, b) => b - a)) {
          const off = explodeOffset(ring.slices[pos], g.explodePx);
          const ex = dx - off.dx, ey = dy - off.dy;
          const er = Math.hypot(ex, ey);
          if (er < g.rIn || er > g.rOut) continue;
          if (sliceAtPoint(ring.slices, ex, ey) === pos) {
            return { ring: 0, index: ring.slices[pos].index, label: ring.labels[pos], value: ring.values[pos] };
          }
        }
        const r = Math.hypot(dx, dy);
        if (r < g.rIn || r > g.rOut) return null;
        const at = sliceAtPoint(ring.slices, dx, dy);
        if (at < 0 || pieExploded.has(at)) return null;      // the vacated arc is a HOLE (the partition paints it transparent), not the slice
        return { ring: 0, index: ring.slices[at].index, label: ring.labels[at], value: ring.values[at] };
      }
      // sunburst: fraction-bounds rings, px radii from the CURRENT size (resize-true, F4)
      const { cx, cy, rOut } = geo();
      const dx = clientX - rect.left - cx, dy = clientY - rect.top - cy;
      const r = Math.hypot(dx, dy);
      for (let ri = 0; ri < rings.length; ri++) {
        const ring = rings[ri];
        if (r < ring.rInFrac * rOut || r > ring.rOutFrac * rOut) continue;
        // rings carry fraction bounds directly: angle → clockwise-from-noon fraction
        const frac = ((Math.atan2(dy, dx) + Math.PI / 2 + Math.PI * 4) / (Math.PI * 2)) % 1;   // display-grade inverse (the tooltip voice; never layout-authoritative)
        let lo = 0, hi = ring.bounds.length - 1;
        while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ring.bounds[m] <= frac) lo = m; else hi = m; }
        if (ring.labels[lo] != null) return { ring: ri, index: lo, label: ring.labels[lo], value: ring.values[lo] };
      }
      return null;
    },
    /** ③ — the BODY-LABEL oracle (tests/proofs): every label the last frame handed the GPU text
     *  lane, as `{text, kind, x, y, sizePx, font}`. The SVG <text> nodes these replaced carried
     *  no class at all, so the proof told a rim label from a legend value by regexing its
     *  CONTENT; `kind` is the discriminator that never existed. Display-only observability —
     *  nothing reads it to decide geometry. Empty before the first paint. */
    getTextLabels(): ReadonlyArray<{ text: string; kind?: TextLabelKind; x: number; y: number; sizePx: number; anchor?: 'start' | 'middle' | 'end'; font?: TextFace }> {
      // a COPY per call: the pool objects are rewritten in place every frame, so handing them
      // out directly would give the caller a live view that mutates under it (exactly the trap
      // the ③ e2e probe hit).
      return labelsOut.map((l) => ({ text: l.text, kind: l.kind, x: l.x, y: l.y, sizePx: l.sizePx, anchor: l.anchor, font: l.font }));
    },
    getState() {
      let pie;
      if ((type === 'pie' || type === 'donut') && rings.length) {
        const { w, h } = geo();
        const g = pieGeom(w, h);
        pie = { rIn: g.rIn, rOut: g.rOut, labeled: g.labeled, explodePx: g.explodePx, exploded: [...pieExploded].sort((a, b) => a - b) };
      }
      return {
        type, rings: rings.length, slices: rings.reduce((s, r) => s + (r.labels.length), 0),
        // GPU LIVENESS (§2b-review p2): the canvas mounts synchronously BEFORE device init and
        // a failed createDevice() degrades silently (render() early-returns) — so CPU state
        // (rings/slices) can never witness paint. renderer is assigned only when the full
        // device→surface→renderer chain came up; the perf bench drives its painted guard here.
        renderReady: renderer !== null,
        pie,
        gauge: gaugeState ? { value: gaugeState.value, min: gaugeState.min, max: gaugeState.max, zone: activeZone(gaugeState.value, gaugeState.zones), scale: gaugeState.scale } : undefined,
        stages: stageState ? stageState.values.length : undefined,
        spider: spiderState ? { axes: spiderState.axes.length, series: spiderState.labels.length, scaleMax: spiderState.scaleMax, webLevels: spiderState.levels.length } : undefined,
        polar: polarState ? { W: polarState.stream.W, H: polarState.stream.H, appended: polarState.stream.appended, headCol: polarState.stream.headCol, domain: polarState.domain ?? polarState.stream.domain(), sectorLabels: polarState.sectorLabels ?? undefined, streamed: polarState.streamed } : undefined,
        polarSeries: polarSeriesState ? { count: polarSeriesState.series.length, kinds: polarSeriesState.series.map((s) => s.kind), domainMax: polarSeriesState.domainMax ?? undefined, scaleMax: radarWebScale(polarAmpMax(polarSeriesState)).scaleMax } : undefined,
        // §9.2 tween observability (tests + proofs assert install/decay — values stay internal;
        // the DISPLAYED needle angle is deliberately not exposed: display-only means unread).
        // In a NO-GPU environment armed clocks never decay (render() bails pre-sample) — that
        // is load-bearing for the door-time tests; renderReady:false is the honest signal.
        anim: {
          motion: motionOn,
          needleActive: !!needleSpring, needleTargetDeg: needleSpring ? needleSpring.target : null,
          zoneFading: !!zoneFade, stagesGrowing: !!stagesGrow, exploding: !!(explodeGlide && explodeGlide.size),
          polarSweeping: !!polarSweep, polarSeriesFading: !!polarSeriesFade,
        },
      };
    },
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
      el.removeEventListener('dblclick', onDblClick);
      tooltip.remove(); mirror.remove();
      if (chrome) chrome.remove();
      if (renderer) renderer.dispose();
      if (surface) surface.dispose();
      if (device) { try { device.destroy(); } catch { /* already lost */ } }
      canvas.remove();
    },
  };

  function onMove(e: PointerEvent): void {
    const hit = api.hitTest(e.clientX, e.clientY);
    if (type === 'polar') updatePolarHover(hit);             // the cell outline rides the SAME hit answer as the tooltip
    if (!hit) { tooltip.style.display = 'none'; return; }
    tooltip.textContent = hit.tip ?? `${hit.label} : ${formatQty(hit.value)}`;
    const rect = el.getBoundingClientRect();
    tooltip.style.display = 'block';
    tooltip.style.transform = `translate(${(e.clientX - rect.left + 12).toFixed(0)}px, ${(e.clientY - rect.top - 10).toFixed(0)}px)`;
  }
  function onLeave(): void {
    tooltip.style.display = 'none';
    if (type === 'polar') updatePolarHover(null);
  }
  /** dblclick collapse-all — the mined apichart keep (its background dblclick handler). */
  function onDblClick(): void {
    if (!pieExploded.size) return;
    pieExploded = new Set();
    explodeGlide = null;                                     // the glide clocks die with the set here too (the setRows LOW's sibling site)
    refreshPieMirror();
    schedule();
  }
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerleave', onLeave);
  if (type === 'pie' || type === 'donut') el.addEventListener('dblclick', onDblClick);   // pie-only wiring: sealed siblings keep their listener set byte-identical
  const ro = new ResizeObserver(() => schedule());
  ro.observe(el);

  return api;
}
