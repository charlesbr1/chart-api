// src/chart-render/heatmap-representation.ts — HEATMAP (DP-5 phase 3, P5): the texture+LUT
// grid type. The data is a LATTICE (table-series gridSeries: bars = the unique x columns;
// aux.heatValues = Float64Array(W·H, row-major), aux.heatLevels = the H level prices) and the
// render is ONE data-space quad — the fragment resolves its cell (O(screen pixels), cell count
// irrelevant), so the pack carries NO per-cell geometry: instances 0, the f32 grid as the
// vertex shadow, and the grid's scalar contract in uniforms (rows/version/level map/domain).
//
// The f64→f32 conversion + the upload VERSION are memoized per aux ARRAY IDENTITY (WeakMap):
// a pan/zoom full render re-packs but re-converts nothing and the renderer re-uploads nothing
// (version unchanged) — only a real data change moves both. The normalization domain is the
// grid's finite min/max (deterministic; a fixed user domain is a typeParams knob wired with
// the style layer). Bars' l/h span the level band, so autoscale frames the whole map.

import type {
  RepresentationDescriptor, RepresentationParams, PrimitivePack, SeriesCore,
  LiveTick, LiveReduceResult,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { AUX_HEAT } from './line-family-representations.ts';
import { INTERACTIONS, formatQty, type SeriesLike } from './interaction-registry.ts';
import { ARIA_TYPE_NAMES } from './chart-aria.ts';
import { formatBarDate } from './time-axis.ts';

export const HEATMAP_PIPELINE_KEY = 'ribbon:heatmap';

const EMPTY_STROKE = new Float32Array(0);
const EMPTY_F32 = new Float32Array(0);

interface GridCache { f32: Float32Array; version: number; lo: number; hi: number }
const GRID_CACHE = new WeakMap<Float64Array, GridCache>();
let NEXT_VERSION = 1;

/** f64→f32 grid + finite domain, memoized by array identity (the upload version's source). */
export function heatGridCache(values: Float64Array): GridCache {
  let c = GRID_CACHE.get(values);
  if (!c) {
    const f32 = new Float32Array(values.length);
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      f32[i] = v;                                          // NaN survives — the missing-cell sentinel
      if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    if (!(lo < Infinity)) { lo = 0; hi = 1; }              // all-missing grid: a defined (empty) domain
    else if (lo === hi) hi = lo + 1;                       // constant grid: a defined 1-wide domain
    c = { f32, version: NEXT_VERSION++, lo, hi };
    GRID_CACHE.set(values, c);
  }
  return c;
}

export interface HeatGridSpec {
  values: Float32Array;
  W: number;
  H: number;
  version: number;
  /** D16-full stream identity (absent on the static path): the (gridId, writes) upload gate
   *  + the ring head the shader unrotates by. */
  gridId?: number;
  appended?: number;
  writes?: number;
  headCol?: number;
  yLoPrice: number;      // level band low (level0 − pitch/2)
  yHiPrice: number;
  invPitch: number;      // 1 / level pitch (price space)
  lo: number;            // normalization domain
  hi: number;
}

/** The engine-facing view of a heatmap pack — null on any other ribbon. */
export function heatGridOf(pack: PrimitivePack): HeatGridSpec | null {
  if (pack.kind !== 'ribbon' || pack.uniforms.auxKind !== AUX_HEAT) return null;
  const v = pack.buffers.vertex;
  if (!v || !(v.shadow instanceof Float32Array)) return null;
  const H = pack.uniforms.heatRows ?? 0;
  if (!(H > 0)) return null;
  const W = Math.floor(v.shadow.length / H);
  return {
    values: v.shadow, W, H,
    version: pack.uniforms.heatVersion ?? 0,
    gridId: pack.uniforms.heatGridId,
    appended: pack.uniforms.heatAppended,
    writes: pack.uniforms.heatWrites,
    headCol: pack.uniforms.heatHeadCol,
    yLoPrice: pack.uniforms.heatYLo ?? 0,
    yHiPrice: pack.uniforms.heatYHi ?? 1,
    invPitch: pack.uniforms.heatInvPitch ?? 1,
    lo: pack.uniforms.heatLo ?? 0,
    hi: pack.uniforms.heatHi ?? 1,
  };
}

interface HeatmapLiveState { bars: SeriesCore['bars'] }

export function heatmapRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const levels = scope.aux ? (scope.aux['heatLevels'] as Float64Array | undefined) : undefined;
  const H = levels ? levels.length : 0;
  const pitch = levels && H > 1 ? levels[1] - levels[0] : 1;
  const vo0 = frame.vOrigin, po0 = frame.packOrigin;
  // D16-full STREAM MODE: the ring IS the storage — values zero-copy (already f32,
  // ring-physical), uploads gated by (gridId, writes) instead of the WeakMap version (an
  // in-place ring mutation keeps array identity — the version cache would serve STALE
  // bytes), the shader unrotates via headCol. Domain = the deque window (exact, sliding);
  // a FIXED domain rides aux.heatDomain (the anti-flicker knob, setPolarGrid parity).
  const stream = scope.heatStream ?? null;
  if (stream && H > 0) {
    const fixed = scope.aux ? (scope.aux['heatDomain'] as Float64Array | undefined) : undefined;
    const dom = fixed && fixed.length === 2 ? { lo: fixed[0], hi: fixed[1] } : stream.domain();
    return {
      kind: 'ribbon',
      pipelineKey: HEATMAP_PIPELINE_KEY,
      instances: 0,
      buffers: {
        instance: { gpu: null, shadow: EMPTY_STROKE },
        vertex: { gpu: null, shadow: stream.values },
      },
      dirty: 'all',
      uniforms: {
        vOrigin: vo0 != null ? vo0 : 0,
        packOrigin: po0 != null ? po0 : 0,
        step: 1,
        capped: 0,
        auxKind: AUX_HEAT,
        markerCount: 0,
        heatRows: H,
        heatVersion: stream.writes,                        // the legacy belt (gridId routes incremental)
        heatGridId: stream.gridId,
        heatAppended: stream.appended,
        heatWrites: stream.writes,
        heatHeadCol: stream.headCol,
        heatYLo: levels && H ? levels[0] - pitch / 2 : 0,
        heatYHi: levels && H ? levels[H - 1] + pitch / 2 : 1,
        heatInvPitch: pitch !== 0 ? 1 / pitch : 1,
        heatLo: dom ? dom.lo : 0,
        heatHi: dom ? dom.hi : 1,
      },
    };
  }
  const values = scope.aux ? (scope.aux['heatValues'] as Float64Array | undefined) : undefined;
  const grid = values && H > 0 ? heatGridCache(values) : null;
  const vo = vo0, po = po0;
  return {
    kind: 'ribbon',
    pipelineKey: HEATMAP_PIPELINE_KEY,
    instances: 0,                                          // no stroke — the quad IS the series
    buffers: {
      instance: { gpu: null, shadow: EMPTY_STROKE },
      vertex: { gpu: null, shadow: grid ? grid.f32 : EMPTY_F32 },
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: 1,
      capped: 0,
      auxKind: AUX_HEAT,
      markerCount: 0,
      heatRows: grid ? H : 0,
      heatVersion: grid ? grid.version : 0,
      heatYLo: levels && H ? levels[0] - pitch / 2 : 0,
      heatYHi: levels && H ? levels[H - 1] + pitch / 2 : 1,
      heatInvPitch: pitch !== 0 ? 1 / pitch : 1,
      heatLo: grid ? grid.lo : 0,
      heatHi: grid ? grid.hi : 1,
    },
  };
}

export const HEATMAP_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, HeatGridSpec | null, unknown, HeatmapLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'heatmap',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return rawSeries;                                      // gridSeries built the store; l/h = the level band (autoscale)
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: heatmapRenderPrimitive,
  updateLastUnit(_unit: HeatGridSpec | null, _ctx: unknown): boolean { return false; },   // live tick full-renders (v1)
  liveReduce(state: HeatmapLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A', chromeVoice: 'none' },   // c = the band mid (packing artifact) — no OHLC legend, no last-price badge
};

// ── the §8 voices, self-registered (the bubble seam pattern) ────────────────────────────────
ARIA_TYPE_NAMES['heatmap'] = 'carte de chaleur';

/** Nearest level index for a cursor price (the tooltip's row solve). −1 off-band. */
export function heatLevelAt(levels: Float64Array, price: number): number {
  const H = levels.length;
  if (!H || !Number.isFinite(price)) return -1;
  const pitch = H > 1 ? levels[1] - levels[0] : 1;
  const r = Math.floor((price - (levels[0] - pitch / 2)) / pitch);
  return r >= 0 && r < H ? r : -1;
}

/** CPU mirror of the SURFACE vertex shader's row Y placement (review F4 — the dot3dZ mirror
 *  discipline: the test drives THIS, surface.wgsl.ts copies the math and is pinned by string
 *  containment + tint). Row r's pack-space value: linear = the row's price rebased (≡ the quad
 *  lerp, since uniform levels ARE linear in r); log = ln of the row's TRUE price — never the
 *  chord between the log endpoints (that chord is what mispositioned every interior row and
 *  broke the β→0 heat-degrade identity + the heatLevelAt tooltip agreement). */
export function surfaceRowValue(r: number, lvl0Price: number, pitchPrice: number, vOrigin: number, mode: 0 | 1): number {
  const rowPrice = lvl0Price + r * pitchPrice;
  return (mode === 1 ? Math.log(Math.max(rowPrice, 1e-30)) : rowPrice) - vOrigin;
}

INTERACTIONS['heatmap'] = {
  snap: 'column',
  maxDistPx: 80,
  voice: (s: SeriesLike, i: number, _fmt: (v: number) => string, ctx?: { price?: number }) => {
    const title = (s as { categories?: readonly string[] }).categories?.[i] ?? formatBarDate(s.timeAt(i), s.st);   // D16 p2 MED-2: the streamed lattice titles by its relative category (the static table keeps real dates) — the 1970 lie died on ALL THREE voices
    const values = s.aux ? (s.aux['heatValues'] as Float64Array | undefined) : undefined;
    const levels = s.aux ? (s.aux['heatLevels'] as Float64Array | undefined) : undefined;
    // D16 ★18 post-seal chore (p4 LOW-A): the STREAM lattice deliberately omits aux.heatValues
    // (the ring is the one source) — the voice reads the ring with the SAME head remap the
    // shader/aria use (it voiced '—' for every live cell; honest but a real read-out gap).
    const stream = (s as { heatStream?: { values: Float32Array; headCol: number } }).heatStream;
    if ((!values && !stream) || !levels || !levels.length) return { title, lines: ['—'] };
    const r = ctx && ctx.price != null ? heatLevelAt(levels, ctx.price) : -1;
    if (r < 0) return { title, lines: ['—'] };
    const v = stream ? stream.values[r * s.length + (i + stream.headCol) % s.length] : (values as Float64Array)[r * s.length + i];
    return { title, lines: [`niveau ${formatQty(levels[r])}`, Number.isFinite(v) ? formatQty(v) : '—'] };
  },
};
