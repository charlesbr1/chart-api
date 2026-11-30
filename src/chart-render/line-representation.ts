// src/chart-render/line-representation.ts — the LINE RepresentationDescriptor (P4.2 · DP-3's first
// non-candle type). A2 per DESIGN-price-representations §1: the DISPLAYED store is a DERIVED
// same-length close-store (o=h=l=c=close) so the whole band/LOD/live machinery follows the closes
// with ZERO band-code changes; indicators keep feeding the RAW series (D3 — the derived store is
// render-only). The GPU primitive is a RIBBON: one 6-float instance per consecutive close pair,
// byte-compatible with the shipped `line-expand` slab kernel (chart-3d/overlay-geometry
// `slabInstances` — the format is re-emitted HERE because chart-render (T0) cannot import chart-3d
// (T1); the byte-parity is pinned by line-representation.test.mjs against the real slabInstances).
//
// LOD at K>1 is TRUE M4 (DESIGN-display §14 D1): first → min/max INDEX-ORDERED → last per
// absolute-anchored bucket (the m4-buckets sidecar caches the SELECTED INDICES; values are read
// fresh at pack time — the live tail mutates in place). The 2-value h/l envelope and the pane-line
// representative read are both explicitly NOT this.
//
// Tier: T0 (chart-render) — imports ONLY T0 siblings. Every hook is PURE (frame = frozen snapshot,
// scope = data). Node-tested; the SVG steady layer emits NO line series (chrome-only, §2.3) — the
// GPU owns the visual.

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { m4Level, gapBreaks, lowerBound } from './m4-buckets.ts';
import { priceToValue, makePriceToY } from './price-scale.ts';

// ── the derived close-store (the A2 transform, pure) ──────────────────────────────────────────

/**
 * Derive the same-length close-store: o=h=l=c ALIAS the RAW close column DIRECTLY (zero copy).
 * Aliasing is load-bearing, not a shortcut: the live layer mutates the raw close column in place
 * (live.ts combine, same-shape branch), so the derived store's tail follows AUTOMATICALLY — no
 * region-mirror sync, no double-mutation ordering, no staleness window. Freshness detectors that
 * stamp VALUES (lod-cache last-bar stamp, m4-buckets lastC) see the move; consumers that key on
 * IDENTITY (render.ts _lastGeom, the lod-cache WeakMap) get a stable object per raw-store identity
 * (shape changes mint a NEW raw store upstream → the app cache mints a new derived one).
 * The raw store's private live stamps (__liveGen/__committedSrc/__committedN) are deliberately NOT
 * forwarded — they belong to the indicators host's RAW feeding contract (D3).
 */
export function deriveCloseStore(bars: BarStore): BarStore {
  return { o: bars.c, h: bars.c, l: bars.c, c: bars.c, vol: bars.vol, length: bars.length, __barStore: true };
}

// ── the ribbon segment stream (byte-compatible with chart-3d slabInstances) ───────────────────

/** Per segment-pair instance: p0.x, p0.y, p1.x, p1.y, ds0, ds1 — the line-expand kernel contract. */
export const LINE_SEGMENT_FLOATS = 6;

/**
 * Expand [x,y,ds]-triple polylines into the 6-float pair-instance stream. Same emission as
 * chart-3d/overlay-geometry `slabInstances` (byte-parity pinned in the test — T0 cannot import it).
 * `out` is the §7.1 alloc-reuse seam: written in place when big enough, else a grown array returns.
 */
export function lineSegmentStream(segments: number[][], out?: Float32Array | null): { data: Float32Array; count: number } {
  let pairs = 0;
  for (const seg of segments) { const n = Math.floor(seg.length / 3); if (n >= 2) pairs += n - 1; }
  const need = pairs * LINE_SEGMENT_FLOATS;
  const data = (out && out.length >= need) ? out : new Float32Array(need);
  let o = 0;
  for (const seg of segments) {
    const n = Math.floor(seg.length / 3);
    for (let p = 0; p + 1 < n; p++) {
      data[o] = seg[p * 3]; data[o + 1] = seg[p * 3 + 1];
      data[o + 2] = seg[(p + 1) * 3]; data[o + 3] = seg[(p + 1) * 3 + 1];
      data[o + 4] = seg[p * 3 + 2]; data[o + 5] = seg[(p + 1) * 3 + 2];
      o += LINE_SEGMENT_FLOATS;
    }
  }
  return { data, count: pairs };
}

/**
 * The close-polyline points for [renderStart..renderEnd] as [x, y, ds=0] triples, gap-broken on
 * non-finite closes AT EVERY K (D1 test j — the K>1 path re-injects holes via the gapBreaks
 * sidecar, since the M4 selection is finite-only and cannot carry them; test d's no-pop follows).
 * K=1: one point per bar. K>1: the TRUE M4 selection (m4-buckets), the emit range snapped OUT to
 * absolute bucket edges (pan-stable, the candle pack's own discipline); a sidecar miss (over
 * budget) degrades to the raw per-bar emission — more instances, same image.
 * x/y are DATA-space (bar − packOrigin, value − vOrigin) or the pixel fallback, per the frame.
 */
export function lineSegments(frame: CandleRenderFrame, bars: BarStore, seriesLen: number): number[][] {
  return columnSegments(frame, bars, seriesLen, bars.c);
}

/**
 * The general column-polyline builder — `lineSegments` for an ARBITRARY value column (`col`), with the
 * gap/M4 TOPOLOGY still driven by the canonical CLOSE (`bars.c`): a high/low poly therefore shares the
 * close poly's EXACT points (same breaks, same M4-selected indices) → the HLC-area band zips pair-for-pair,
 * byte-aligned with the close stroke. `col === bars.c` reproduces `lineSegments` verbatim (the finite branch
 * reads `col[i] === c[i]`). Used by HLC area (high-poly + low-poly). x/y = data-space or the pixel fallback.
 */
export function columnSegments(frame: CandleRenderFrame, bars: BarStore, seriesLen: number, col: ArrayLike<number>): number[][] {
  const po = frame.packOrigin, vo = frame.vOrigin;
  const dataSpace = po != null && vo != null;
  const yOf = dataSpace
    ? (p: number) => priceToValue(p, frame.scaleMode) - (vo as number)
    : makePriceToY(frame.priceMin, frame.priceMax, frame.padT, frame.chartH, frame.scaleMode);
  const xOf = dataSpace
    ? (i: number) => i - (po as number)
    : (i: number) => frame.padX + (i - frame.renderStart + 0.5) * frame.slot;
  const c = bars.c;   // the canonical CLOSE — drives gap breaks + the M4 idx for EVERY column (band/stroke alignment)
  const segments: number[][] = [];
  let cur: number[] = [];
  const flush = () => { if (cur.length >= 6) segments.push(cur); cur = []; };
  const push = (i: number) => {
    const cv = c[i];   // topology on CLOSE; a NaN close breaks the run (so band + stroke break together)
    if (Number.isFinite(cv)) cur.push(xOf(i), yOf(Number.isFinite(col[i]) ? col[i] : cv), 0);
    else flush();
  };
  const K = frame.lodK > 1 ? Math.floor(frame.lodK) : 1;
  if (K < 2) {
    const s = Math.max(0, frame.renderStart), e = Math.min(seriesLen - 1, frame.renderEnd);
    for (let i = s; i <= e; i++) push(i);
  } else {
    const level = m4Level(bars, K);
    const lo = Math.max(0, Math.floor(frame.renderStart / K) * K);
    const hi = Math.min(seriesLen - 1, (Math.floor(frame.renderEnd / K) + 1) * K - 1);
    if (!level) {
      for (let i = lo; i <= hi; i++) push(i);          // sidecar over budget → uncached degrade (same image, denser)
    } else {
      const { idx } = level;
      // Selected indices are ALL finite (scanBucket filters), so the hole is re-injected here:
      // flush when a cached break falls strictly between two consecutive selected indices — the
      // exact K=1 run topology, valid because the emission is INDEX-ORDERED (D1). One binary
      // search seeds the monotone break pointer at the window edge.
      const breaks = gapBreaks(bars);
      let bp = lowerBound(breaks, lo);
      let prev = -1;
      let a = 0, b = idx.length;                        // binary-search the ascending index array to [lo..hi]
      while (a < b) { const m = (a + b) >> 1; if (idx[m] < lo) a = m + 1; else b = m; }
      for (let k = a; k < idx.length && idx[k] <= hi; k++) {
        const i = idx[k];
        if (prev >= 0) {
          while (bp < breaks.length && breaks[bp] <= prev) bp++;
          if (bp < breaks.length && breaks[bp] < i) flush();
        }
        push(i);
        prev = i;
      }
    }
  }
  flush();
  return segments;
}

// ── the descriptor ─────────────────────────────────────────────────────────────────────────────

/** The LINE pack's representation key (kind:name — pickRepresentation routing space). */
export const LINE_PIPELINE_KEY = 'ribbon:line';

export function lineRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const segments = lineSegments(frame, scope.bars, scope.seriesLen);
  const r = lineSegmentStream(segments, scope.out);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'ribbon',
    pipelineKey: LINE_PIPELINE_KEY,
    instances: r.count,
    buffers: { instance: { gpu: null, shadow: r.data } },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      step: frame.lodK > 1 ? Math.floor(frame.lodK) : 1,   // the renderLive step>1 guard reads this (K>1 live ticks full-render, candle parity)
      capped: 0,
    },
  };
}

/** The engine-facing view of a RIBBON pack — the per-kind twin of candlePackStream (throws on a
 *  mis-kinded/malformed pack: producer bug, never a render fallback). */
export function ribbonPackStream(pack: PrimitivePack): { data: Float32Array; count: number; step: number } {
  if (pack.kind !== 'ribbon') throw new Error(`ribbon pack: kind 'ribbon' is the kernel contract (got '${pack.kind}')`);
  const inst = pack.buffers.instance;
  if (!inst || !(inst.shadow instanceof Float32Array)) throw new Error('ribbon pack: a Float32Array instance stream is the kernel contract');
  return { data: inst.shadow, count: pack.instances, step: pack.uniforms.step ?? 1 };
}

/** The trailing-segment live context (§7.1): the SAME value mapping the full pack used. */
export interface LineLiveCtx {
  readonly bars: BarStore;          // the DERIVED close-store (o=h=l=c alias)
  readonly barIdx: number;
  readonly viewStart: number;
  readonly viewEnd: number;
  readonly padX: number;
  readonly slot: number;
  readonly yOf: (price: number) => number;
  readonly packOrigin?: number | null;
}

export interface LinePackUnit { data: Float32Array; count: number; }

const LINE_ID = 'line';

export interface LineLiveState { readonly bars: BarStore; }

/**
 * The LINE descriptor — A2 (derived same-length close-store): transform = deriveCloseStore wrap,
 * reduce = the pinned canonical mip builder VERBATIM (the close-fit band consumes it; M4 lives in
 * the sidecar, never retro-fitted into ColumnarBars), renderPrimitive = the ribbon pack above,
 * updateLastUnit = the O(1) trailing-SEGMENT p1 rewrite, liveReduce = extend (the raw mutation
 * happens upstream; the aliased close column follows by construction).
 */
export const LINE_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, LinePackUnit, LineLiveCtx, LineLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: LINE_ID,
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    // the PURE recipe (registry purity); the app layer caches the wrapper per (asset:tf:line) with
    // identity discipline (chart/representation-a2.ts) — hooks and methods ride the spread.
    return { ...rawSeries, bars: deriveCloseStore(rawSeries.bars), vol: rawSeries.vol };
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: lineRenderPrimitive,
  updateLastUnit(unit: LinePackUnit, ctx: LineLiveCtx): boolean {
    // Rewrite the LAST instance's p1 endpoint to the forming bar's close. Valid ONLY when the
    // trailing instance's p1 IS the forming bar's point — and unlike the prism (one instance per
    // bar ⇒ count−1 is structurally the forming bar), the ribbon stream is VARIABLE-LENGTH
    // (gap-broken, single-point islands dropped), so that identity must be CHECKED, not assumed:
    // a pack whose tail predates a NaN hole would otherwise get a hole-bridging, vertex-eating
    // chord shipped as an O(1) partial upload (review pass-A finding 1). The check is f32-exact —
    // the pack wrote fround(x) from this very formula (data-space x is a small integer; the pixel
    // fallback is the same deterministic expression on the same inputs). A landed rewrite is
    // ALWAYS at (count−1)·LINE_SEGMENT_FLOATS (§7.1: the boolean + count determine the
    // partial-upload range at the kind's stride); a refusal converges via the caller's full render.
    if (unit.count < 1) return false;
    if (ctx.barIdx !== ctx.viewEnd || ctx.barIdx >= ctx.bars.length) return false;
    const v = ctx.bars.c[ctx.barIdx];
    if (!Number.isFinite(v)) return false;             // a NaN forming close would need a gap re-break → full render
    const off = (unit.count - 1) * LINE_SEGMENT_FLOATS;
    const x = ctx.packOrigin != null
      ? ctx.barIdx - ctx.packOrigin
      : ctx.padX + (ctx.barIdx - ctx.viewStart + 0.5) * ctx.slot;
    if (unit.data[off + 2] !== Math.fround(x)) return false;   // the pack's trailing point is NOT the forming bar (a hole sits between them, or the forming bar was NaN at pack time)
    unit.data[off + 3] = ctx.yOf(v);                   // p1.y — the tick's close in the pack's value space (p1.x already IS x — checked above)
    return true;
  },
  liveReduce(state: LineLiveState, _tick: LiveTick): LiveReduceResult {
    // A2: the feed reconciler mutated the RAW trailing bar in place; the derived store's aliased
    // close column already reflects it — identity unchanged, the fast path stays warm.
    return { kind: 'extend', store: state.bars };
  },
  capabilities: {
    seriesKind: 'ohlc',
    arcade: false,                                     // D5: arcade and non-candle never co-occur
    persistenceScope: 'shared-A',                      // drawings share the candle slot (same time map, DESIGN §3)
  },
};
