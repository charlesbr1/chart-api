// src/chart-render/area-representation.ts — the AREA RepresentationDescriptor (P4.3 · D8's sealed
// lowering: P6 band ON THE RIBBON FAMILY, no P2 detour). AREA = the LINE stroke (P4.2's 6-float
// pair-instance stream, unchanged) + a BAND-FILL: a footprintStrip-style triangle-list strip
// between the close-polyline and the baseline, drawn through the EXISTING `line` kernel row —
// NO new WGSL, NO new pipeline row; fill rgba+alpha ride the uniform block (the drawTriList layout);
// painter's order = draw order (fill BEFORE the stroke, same pass). Baseline = the frame's band-lo
// at pack build (data-space doctrine — re-emitted per full render; visually the pane bottom under
// close-fit autoscale). No gradient in v1 (a P5 pixel-parity knob).
//
// STRUCTURAL SHARING: the fill quads derive FROM the stroke's segment stream (one quad per pair
// instance) — identical M4 decimation and identical gap breaks BY CONSTRUCTION, at every K. The
// vert order byte-matches chart-3d/overlay-geometry `footprintStrip` (pinned by test — T0 cannot
// import T1): per pair A→B with base yL: (A.x,A.yU),(A.x,yL),(B.x,B.yU) + (B.x,B.yU),(A.x,yL),
// (B.x,B.yL→yL), z=0, 18 floats/quad. p1top rides verts 2 & 3 → y at float offsets 7 and 10 (the
// live-rewrite targets); the base y (offsets 4, 13, 16) is never rewritten.
//
// Pack transport: kind:'ribbon' — the stroke keeps `buffers.instance` (lineExpand pair instances),
// the fill rides the EXISTING `buffers.vertex` slot (it IS a plain 3-float vertex stream for the
// 'triList' kernel) + `uniforms.fillCount` (quads). Zero PackBuffers/validator churn; nothing generic
// consumes buffers.vertex on ribbon packs (ribbonPackStream reads instance only).
//
// Tier: T1 (chart-render descriptor family — imports the T1 registry + sibling descriptors)
// steady layer emits NO area series (chrome-only §2.3) — the GPU owns the visual.

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import {
  LINE_REPRESENTATION, LINE_SEGMENT_FLOATS, deriveCloseStore, lineSegments, lineSegmentStream,
} from './line-representation.ts';
import { priceToValue, makePriceToY } from './price-scale.ts';

/** Floats per fill quad: 6 verts × 3 floats (x, y, z=0) — the footprintStrip emission. */
export const AREA_FILL_QUAD_FLOATS = 18;

/** The AREA pack's representation key (kind:name — pickRepresentation routing space). */
export const AREA_PIPELINE_KEY = 'ribbon:area';

/**
 * Expand the stroke's 6-float pair-instance stream into the band-fill quads (close-polyline →
 * baseY), one quad per stroke instance — decimation/gap parity is structural, never re-derived.
 * footprintStrip vert order (byte-parity pinned in the test): A={p0.x, yU:p0.y, yL:baseY},
 * B={p1.x, yU:p1.y, yL:baseY}.
 * `outBuf` is the §7.1 alloc-reuse seam, MIRRORING lineSegmentStream's `out`: written in place when
 * big enough, else a fresh exact-size array returns — bytes identical either way (a capacity hint,
 * not state). The steady engine threads renderFull's `fillOut` scratch through scope.fillOut so a
 * pan/zoom re-pack under the AREA type stays on the zero-alloc data path.
 */
export function areaFillStream(stroke: { data: Float32Array; count: number }, baseY: number, outBuf?: Float32Array | null): { data: Float32Array; count: number } {
  const n = stroke.count;
  const need = n * AREA_FILL_QUAD_FLOATS;
  const out = (outBuf && outBuf.length >= need) ? outBuf : new Float32Array(need);
  const d = stroke.data;
  let o = 0;
  for (let i = 0; i < n; i++) {
    const s = i * LINE_SEGMENT_FLOATS;
    const ax = d[s], ay = d[s + 1], bx = d[s + 2], by = d[s + 3];
    // (A.x,A.yU) (A.x,yL) (B.x,B.yU) + (B.x,B.yU) (A.x,yL) (B.x,yL) — z=0 flat on the plane
    out[o] = ax; out[o + 1] = ay; out[o + 2] = 0;
    out[o + 3] = ax; out[o + 4] = baseY; out[o + 5] = 0;
    out[o + 6] = bx; out[o + 7] = by; out[o + 8] = 0;
    out[o + 9] = bx; out[o + 10] = by; out[o + 11] = 0;
    out[o + 12] = ax; out[o + 13] = baseY; out[o + 14] = 0;
    out[o + 15] = bx; out[o + 16] = baseY; out[o + 17] = 0;
    o += AREA_FILL_QUAD_FLOATS;
  }
  return { data: out, count: n };
}

/**
 * The baseline in the pack's own value space — the SAME mapping the stroke's yOf produces for the
 * band floor (data-space: priceToValue(priceMin)−vOrigin; pixel fallback: makePriceToY(priceMin)).
 * One recipe, band-lo by construction in both modes (D8: "the frame's band-lo at pack build").
 */
export function areaBaseY(frame: CandleRenderFrame): number {
  const po = frame.packOrigin, vo = frame.vOrigin;
  if (po != null && vo != null) return priceToValue(frame.priceMin, frame.scaleMode) - (vo as number);
  return makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode)(frame.priceMin);
}

export function areaRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = lineSegments(frame, scope.bars, scope.seriesLen);
  const stroke = lineSegmentStream(segments, scope.out);
  const fill = areaFillStream(stroke, areaBaseY(frame), scope.fillOut);   // §7.1 — the fill's own reuse seam (scope.out is the stroke's; both live in one pack)
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: AREA_PIPELINE_KEY,
    instances: stroke.count,
    buffers: {
      instance: { gpu: null, shadow: stroke.data },     // the STROKE — lineExpand pair instances (ribbonPackStream's view)
      vertex: { gpu: null, shadow: fill.data },         // the FILL — 3-float verts for the 'triList' kernel (areaFillOf's view)
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,
      capped: 0,
      fillCount: fill.count,                            // quads (verts = ×6, floats = ×18)
    },
  };
}

/** The engine-facing view of an AREA pack's FILL — null on a fill-less ribbon (the LINE pack), so
 *  the mode3d ribbon arm is shared; throws only on a malformed fill (producer bug). */
export function areaFillOf(pack: PrimitivePack): { data: Float32Array; count: number } | null {
  if (pack.kind !== 'ribbon') return null;
  const fill = pack.buffers.vertex;
  if (!fill) return null;
  if (!(fill.shadow instanceof Float32Array)) throw new Error('area pack: a Float32Array fill vertex stream is the kernel contract');
  const count = pack.uniforms.fillCount ?? 0;
  if (fill.shadow.length < count * AREA_FILL_QUAD_FLOATS) throw new Error('area pack: fillCount exceeds the fill stream');
  return { data: fill.shadow, count };
}

/** The trailing-unit live context — the LINE ctx shape + the fill view (the engine passes the
 *  cached fill next to the stroke; §7.1 both partial-upload ranges derive from the booleans). */
export interface AreaLiveCtx {
  readonly bars: BarStore;
  readonly barIdx: number;
  readonly viewStart: number;
  readonly viewEnd: number;
  readonly padX: number;
  readonly slot: number;
  readonly yOf: (price: number) => number;
  readonly packOrigin?: number | null;
}

export interface AreaPackUnit { data: Float32Array; count: number; fill?: { data: Float32Array; count: number } }

const AREA_ID = 'area';

export interface AreaLiveState { readonly bars: BarStore; }

/**
 * The AREA descriptor — the LINE descriptor + the band fill (DESIGN §1: "the line family shares
 * one transform"): transform/reduce/liveReduce delegate to the line's recipe; renderPrimitive
 * emits stroke + fill; updateLastUnit runs the LINE guard chain (incl. the p1.x identity check)
 * then mirrors the landed y onto the trailing fill quad's p1top verts (offsets +7/+10 — the base
 * never moves intra-bar; a band-escaping close full-renders upstream, same as line/candle).
 */
export const AREA_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, AreaPackUnit, AreaLiveCtx, AreaLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: AREA_ID,
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: areaRenderPrimitive,
  updateLastUnit(unit: AreaPackUnit, ctx: AreaLiveCtx): boolean {
    // Delegate the complete guard chain + the stroke rewrite to the LINE descriptor (same stream,
    // same refusals — count/off-view/NaN/p1.x-identity). Refused ⇒ nothing was written anywhere.
    const landed = LINE_REPRESENTATION.updateLastUnit({ data: unit.data, count: unit.count }, ctx);
    if (!landed) return false;
    const fill = unit.fill;
    if (fill && fill.count >= 1) {
      const y = unit.data[(unit.count - 1) * LINE_SEGMENT_FLOATS + 3];   // the stroke's landed p1.y — ONE source, never recomputed
      const base = (fill.count - 1) * AREA_FILL_QUAD_FLOATS;
      fill.data[base + 7] = y;                        // vert 2 (B.yU)
      fill.data[base + 10] = y;                       // vert 3 (B.yU dup)
    }
    return true;
  },
  liveReduce(state: AreaLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: {
    seriesKind: 'ohlc',
    arcade: false,                                     // D5: arcade and non-candle never co-occur
    persistenceScope: 'shared-A',                      // drawings share the candle slot (same time map, DESIGN §3)
  },
};
