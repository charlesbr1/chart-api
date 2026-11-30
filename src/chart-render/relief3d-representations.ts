// src/chart-render/relief3d-representations.ts — the P9 RELIEF leftovers (DP-5, DESIGN-chart-types
// §1/§2): SCATTER-3D (P3 points with a per-point z) and LINE-3D (the P4 slab along (x, y, z)).
// Both are Chart3D-relief series on the EXISTING camera; both take their third dimension from a
// Table `z` column (the HANDOFF-named door) normalized to t ∈ [0,1] over the column's finite
// min/max — the SAME relief depth axis the P9 surface displaces along (z_px = t · depthScale ·
// chartH · depthFactor), so a dot, a line vertex and a surface node at equal normalized depth sit
// at the same height.
//
// SCATTER-3D — one draw of camera-facing round-SDF dot billboards through the NEW dots3d kernel
// (5-float stream: centre + corner + t; z derived IN the vertex from t · zSpanPx · depthFactor).
// Depth 'less' + WRITE: a dense cloud mutually occludes through the depth buffer — no CPU painter
// sort (the reference impl re-sorts points per frame; the depth buffer is the structural answer).
// β=0 degrade: depthFactor 0 collapses z in-shader and the kernel's flat1x twin draws the SAME
// stream in the flat frame — positions byte-derived from the same scatterPoints the flat scatter
// uses. Deliberate visual delta vs the flat 'scatter' TYPE: the 3D dot is a circular SDF with
// analytic AA (§9 beat-the-finish) where the shipped DOTS kernel rasterises a plain quad.
//
// LINE-3D — the SHIPPED line-expand slab (P4 — the design's lowering for the 3D line: a
// screen-perpendicular camera-facing ribbon, constant px width at any tilt) with per-point
// ds = t baked into the segment stream; mode3d passes slabDepth = the surface's zSpanPx. Joints
// share (x, y, t) so cap heights meet exactly; the residual screen-space notch at a bend (the
// reference's "tube joint gap" trap) is closed by ROUND JOINS: one dots3d draw at the stroke
// half-width over the interior vertices, tilt-only. β=0 degrade: ds·df = 0 and the joint dots are
// skipped — the flat frame is the flat LINE's exact draw sequence (lineExpandFlat, RELIEF=0).
//
// Tier: T0 (chart-render) — pure packs, WeakMap version-keyed caches, node-tested.

import type {
  RepresentationDescriptor, RepresentationParams, PrimitivePack, SeriesCore,
  LiveTick, LiveReduceResult,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { deriveCloseStore, lineSegmentStream, columnSegments } from './line-representation.ts';
import { scatterPoints } from './scatter-representation.ts';
import { AUX_MARKERS_3D, AUX_LINE_3D } from './line-family-representations.ts';
import { SERIES_DATA_SPECS, type SeriesDataSpec } from './table-series.ts';
import { INTERACTIONS, formatQty, type SeriesLike } from './interaction-registry.ts';
import { ARIA_TYPE_NAMES } from './chart-aria.ts';

export const SCATTER3D_PIPELINE_KEY = 'ribbon:scatter3d';
export const LINE3D_PIPELINE_KEY = 'ribbon:line3d';
export const DOT3D_FLOATS = 5;                   // cx, cy, cornerX, cornerY, t (normalized depth)

const EMPTY_STROKE = new Float32Array(0);

/** The Table data contract of both relief-3D types: {x, y, z}. The z column is a full AXIS
 *  (any sign — normalized by its finite min/max), unlike bubble's nonNegative magnitude. */
export const SCATTER3D_DATA_SPEC: SeriesDataSpec = {
  type: 'scatter-3d',
  channels: [
    { channel: 'x', kinds: ['numeric', 'datetime'], required: true },
    { channel: 'y', kinds: ['numeric'], required: true, storeRole: 'close' },
    { channel: 'z', kinds: ['numeric'], required: true, auxRole: 'z' },
  ],
};
export const LINE3D_DATA_SPEC: SeriesDataSpec = { ...SCATTER3D_DATA_SPEC, type: 'line-3d' };

// setTable's per-type dispatch reads the T0 registry (the bubble self-registration seam).
SERIES_DATA_SPECS['scatter-3d'] = SCATTER3D_DATA_SPEC;
SERIES_DATA_SPECS['line-3d'] = LINE3D_DATA_SPEC;

// ── the z → t normalization (deterministic, memoized per array IDENTITY — the heatGridCache
//    discipline: a pan/zoom re-pack re-normalizes nothing; only a new column moves the domain) ──

interface ZDomain { lo: number; hi: number }
const Z_DOMAIN_CACHE = new WeakMap<Float64Array, ZDomain>();

/** Finite min/max of a z column — all-missing → a defined [0,1]; constant → a 1-wide domain. */
export function zDomainOf(z: Float64Array): ZDomain {
  let d = Z_DOMAIN_CACHE.get(z);
  if (!d) {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < z.length; i++) {
      const v = z[i];
      if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    if (!(lo < Infinity)) { lo = 0; hi = 1; }
    else if (lo === hi) hi = lo + 1;
    d = { lo, hi };
    Z_DOMAIN_CACHE.set(z, d);
  }
  return d;
}

/** One z value → the normalized depth t ∈ [0,1]. NaN → 0 (the plane: the point exists, its
 *  depth is unknown — the bubble R_MIN stance; omitting it would hide the y datum). */
export function zT(v: number, d: ZDomain): number {
  if (!Number.isFinite(v)) return 0;
  const t = (v - d.lo) / (d.hi - d.lo);
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

// ── the CPU mirrors of the dots3d WGSL core (the radial-chrome oracle seam: the shader copies
//    THIS math; the test drives these, the WGSL is pinned by string containment + tint) ─────────

/** Fragment coverage of a round SDF dot: distPx = |cornerPx| − radius (signed px from the
 *  geometric edge, <0 inside), feathered over ONE DEVICE px (the B5 ramp — crisp at any DPR). */
export function dot3dCoverage(distPx: number, dpr: number): number {
  const c = 0.5 - distPx * (dpr > 1e-3 ? dpr : 1);
  return c < 0 ? 0 : c > 1 ? 1 : c;
}

/** The dot centre's world z: the normalized depth × the relief span × the β-ramp — 0 at any t
 *  when depthFactor is 0 (the β=0 collapse that makes the flat degrade positional-exact). */
export function dot3dZ(t: number, zSpanPx: number, depthFactor: number): number {
  return t * zSpanPx * depthFactor;
}

// ── the 5-float dot stream (the bubbleDotStream shape with t in the 5th slot) ─────────────────

/**
 * Expand point runs into the dots3d billboard stream — 6 verts × 5 floats per point, the dots
 * corner winding ((−,−)(−,+)(+,−) + (+,−)(−,+)(+,+)); t from the point's ROW via `tOf(xStream)`.
 * `out` is the §7.1 alloc-reuse seam.
 */
export function dot3dStream(segments: number[][], tOf: (xStream: number) => number, out?: Float32Array | null): { data: Float32Array; count: number } {
  let nPts = 0;
  for (const seg of segments) nPts += Math.floor(seg.length / 3);
  const need = nPts * 6 * DOT3D_FLOATS;
  const data = (out && out.length >= need) ? out : new Float32Array(need);
  let o = 0;
  for (const seg of segments) {
    const n = Math.floor(seg.length / 3);
    for (let p = 0; p < n; p++) {
      const cx = seg[p * 3], cy = seg[p * 3 + 1];
      const t = tOf(cx);
      const v = (ix: number, iy: number) => { data[o++] = cx; data[o++] = cy; data[o++] = ix; data[o++] = iy; data[o++] = t; };
      v(-1, -1); v(-1, 1); v(1, -1);
      v(1, -1); v(-1, 1); v(1, 1);
    }
  }
  return { data, count: nPts };
}

/**
 * The INTERIOR vertices of gap-broken polyline runs as [x, y, t] triples — the round-join dot
 * centres (a run of n points has n−2 joints; endpoints keep the flat line's butt caps). Reads t
 * from the triples themselves (line-3D bakes ds = t before calling).
 */
export function line3dJoints(segments: number[][]): number[][] {
  const joints: number[][] = [];
  let cur: number[] = [];
  for (const seg of segments) {
    const n = Math.floor(seg.length / 3);
    for (let p = 1; p + 1 < n; p++) cur.push(seg[p * 3], seg[p * 3 + 1], seg[p * 3 + 2]);
  }
  if (cur.length) joints.push(cur);
  return joints;
}

/** The engine-facing view of a relief-3D pack's dot stream (scatter dots OR line joints) —
 *  null on any other ribbon; throws on a malformed stream (producer bug, never a fallback). */
export function dots3dOf(pack: PrimitivePack): { data: Float32Array; count: number } | null {
  if (pack.kind !== 'ribbon') return null;
  const k = pack.uniforms.auxKind;
  if (k !== AUX_MARKERS_3D && k !== AUX_LINE_3D) return null;
  const v = pack.buffers.vertex;
  if (!v) return null;
  if (!(v.shadow instanceof Float32Array)) throw new Error('relief-3d pack: a Float32Array dot stream is the kernel contract');
  const count = pack.uniforms.markerCount ?? 0;
  if (v.shadow.length < count * 6 * DOT3D_FLOATS) throw new Error('relief-3d pack: markerCount exceeds the dot stream');
  return { data: v.shadow, count };
}

// ── the row inversion (the bubble idiom): stream x → data row → z[row] ────────────────────────

function tOfFactory(frame: CandleRenderFrame, z: Float64Array | null | undefined): (xStream: number) => number {
  if (!z) return () => 0;                                   // no z column (setData path): every point on the plane — a degenerate but honest flat cloud
  const d = zDomainOf(z);
  const po = frame.packOrigin;
  const rowOf = po != null
    ? (x: number) => Math.round(x + po)
    : (x: number) => Math.round((x - frame.padX) / frame.slot - 0.5 + frame.renderStart);
  return (x: number) => zT(z[rowOf(x)], d);
}

// ── SCATTER-3D ────────────────────────────────────────────────────────────────────────────────

export interface Relief3dPackUnit { data: Float32Array; count: number }
interface Relief3dLiveState { bars: SeriesCore['bars'] }

export function scatter3dRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = scatterPoints(frame, scope.bars, scope.seriesLen);
  const tOf = tOfFactory(frame, scope.aux ? (scope.aux['z'] as Float64Array | undefined) : null);
  const dots = dot3dStream(segments, tOf, scope.fillOut);   // §7.1 — the same reuse seam as the marker streams
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: SCATTER3D_PIPELINE_KEY,
    instances: 0,                                           // NO stroke — the dots are the series
    buffers: {
      instance: { gpu: null, shadow: EMPTY_STROKE },
      vertex: { gpu: null, shadow: dots.data },
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,
      capped: 0,
      auxKind: AUX_MARKERS_3D,
      markerCount: dots.count,
    },
  };
}

export const SCATTER3D_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, Relief3dPackUnit, unknown, Relief3dLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'scatter-3d',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };   // the spread carries series.aux (z) through
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: scatter3dRenderPrimitive,
  updateLastUnit(_unit: Relief3dPackUnit, _ctx: unknown): boolean { return false; },   // live tick full-renders (the scatter v1 rule)
  liveReduce(state: Relief3dLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};

// ── LINE-3D ───────────────────────────────────────────────────────────────────────────────────

export function line3dRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = columnSegments(frame, scope.bars, scope.seriesLen, scope.bars.c);
  const tOf = tOfFactory(frame, scope.aux ? (scope.aux['z'] as Float64Array | undefined) : null);
  // bake ds = t into the triples: the line-expand kernel lifts each endpoint to ds·slabDepth·df
  // (mode3d passes slabDepth = the surface's zSpanPx). Gap/M4 topology untouched — at K>1 the
  // M4-selected x inverts back to ITS row, so the decimated vertex reads its own z.
  for (const seg of segments) {
    const n = Math.floor(seg.length / 3);
    for (let p = 0; p < n; p++) seg[p * 3 + 2] = tOf(seg[p * 3]);
  }
  const r = lineSegmentStream(segments, scope.out);
  // round joins: the interior vertices carry their baked t in the triples — jointDotStream reads
  // it directly (dot3dStream's tOf-by-x is the scatter path's row inversion; joints already know t).
  const jointStream = jointDotStream(line3dJoints(segments), scope.fillOut);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: LINE3D_PIPELINE_KEY,
    instances: r.count,
    buffers: {
      instance: { gpu: null, shadow: r.data },
      vertex: { gpu: null, shadow: jointStream.data },
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,
      capped: 0,
      auxKind: AUX_LINE_3D,
      markerCount: jointStream.count,
    },
  };
}

/** The joint triples ([x, y, t]) → the 5-float dot stream (t read from the triple itself). */
export function jointDotStream(joints: number[][], out?: Float32Array | null): { data: Float32Array; count: number } {
  let nPts = 0;
  for (const seg of joints) nPts += Math.floor(seg.length / 3);
  const need = nPts * 6 * DOT3D_FLOATS;
  const data = (out && out.length >= need) ? out : new Float32Array(need);
  let o = 0;
  for (const seg of joints) {
    const n = Math.floor(seg.length / 3);
    for (let p = 0; p < n; p++) {
      const cx = seg[p * 3], cy = seg[p * 3 + 1], t = seg[p * 3 + 2];
      const v = (ix: number, iy: number) => { data[o++] = cx; data[o++] = cy; data[o++] = ix; data[o++] = iy; data[o++] = t; };
      v(-1, -1); v(-1, 1); v(1, -1);
      v(1, -1); v(-1, 1); v(1, 1);
    }
  }
  return { data, count: nPts };
}

export const LINE3D_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, Relief3dPackUnit, unknown, Relief3dLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'line-3d',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: line3dRenderPrimitive,
  updateLastUnit(_unit: Relief3dPackUnit, _ctx: unknown): boolean { return false; },
  liveReduce(state: Relief3dLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A' },
};

// ── the §8/ARIA voices (self-registered — the bubble seam pattern) ────────────────────────────

ARIA_TYPE_NAMES['scatter-3d'] = 'nuage de points 3D';
ARIA_TYPE_NAMES['line-3d'] = 'ligne 3D';

function zVoice(snap: 'point' | 'column', maxDistPx: number) {
  return {
    snap,
    maxDistPx,
    voice: (s: SeriesLike, i: number, fmt: (v: number) => string) => {
      const z = s.aux ? s.aux['z'] : undefined;
      const base = INTERACTIONS['scatter'].voice(s, i, fmt);
      return { title: base.title, lines: [fmt(s.bars.c[i]), `z ${formatQty(z ? z[i] : NaN)}`] };
    },
  };
}
INTERACTIONS['scatter-3d'] = zVoice('point', 24);
INTERACTIONS['line-3d'] = zVoice('column', 80);
