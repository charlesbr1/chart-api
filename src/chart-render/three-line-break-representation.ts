// src/chart-render/three-line-break-representation.ts — the THREE-LINE-BREAK RepresentationDescriptor
// (DP-3 item B, the 17th type — the catalog closer; DESIGN-price-representations §1 Class B). Line Break
// re-bins the close path into contiguous variable-height LINES (boxes): a SAME-direction close beyond the
// last line's extreme appends a new line spanning from that extreme to the close; a REVERSAL requires the
// close to break beyond the opposite extreme of the LAST N LINES (default N = 3 — the "three-line break"),
// and its turnaround line spans from the last line's near edge to the close. Breaks are STRICT (a close
// exactly AT an extreme draws nothing — the breakout rule, unlike renko/kagi's touch-commits; pinned in
// the tests). One close per source bar ⇒ at most ONE line per bar ⇒ count ≤ bars + 1 intrinsically (no
// count guard needed — the kagi bound argument). Lines carry variable heights (the anti-renko: no grid,
// no quantum — real prices only).
//
// GPU: zero new surface — the lines are boxes, EXACTLY the renko silhouette: `tlbRenderPrimitive` reuses
// `renkoInstanceStreams` verbatim (the [xCenter, yA, yB] two-stream up/down split reads the generic
// column-store OHLC) under the pack key 'quad:tlb'; the mode3d quad arm, the crossfade (per-draw
// capAlpha), redrawCamera and the worker consume it unchanged. LIVE: `updateLastUnit` REFUSES (the
// Class-B contract — the display cache rebuilds per generation).
//
// Tier: T0 (chart-render). Every function PURE + deterministic (no Date/random; a pure fn of bars+params).

import type {
  PrimitivePack, RepresentationDescriptor, RepresentationParams, LiveTick, LiveReduceResult, SeriesCore,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { BarStore } from './bar-store.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { renkoInstanceStreams } from './renko-representation.ts';

/** The TLB pack's representation key (kind:name — the pickRepresentation routing space). */
export const TLB_PIPELINE_KEY = 'quad:tlb';

/** Grid params — the ONE knob (it re-scopes the drawings slot AND the display cache key). */
export const TLB_GRID_PARAM_KEYS = Object.freeze(['lines'] as const);
export const TLB_DEFAULT_LINES = 3;      // the classic THREE-line break; 1..10 sane (TV offers 1..∞, 3 default)
export const TLB_MAX_LINES = 50;         // a defensive clamp — the reversal scan is O(N) per bar

/** FP tolerance for the STRICT break rule: a close must exceed the extreme by MORE than the relative
 *  tolerance to break (an exact touch — or a touch within ULP noise — draws nothing). */
const CELL_EPS = 1e-9;

export interface TlbBuild {
  bars: BarStore;            // kind:'column' — o/h/l/c = the line's box (up: o=bottom,c=top; down: mirror)
  vol: Float64Array | null;  // per-column source-volume attribution (committing-bar rule + pot)
  times: Float64Array;       // per-column break epoch (unix s) — the lossy Class-B time map
  count: number;
}

/**
 * The pure Three-Line-Break walk (close-driven — Line Break is defined on closes; no hl variant). Returns
 * the committed lines PLUS the running PROVISIONAL trailing column (anchored at the last line's
 * directional edge — or the seed — spanning to the running close; always present once seeded, the §5
 * "always a trailing unit" contract). Volume: the committing (breaking) bar's volume + the pending pot of
 * quiet bars → the breaking line (the Class-B first-print rule); the provisional carries the remainder.
 * NaN closes are holes (no walk step, no volume). Breaks are STRICT (see CELL_EPS above).
 */
export function tlbColumns(
  raw: { bars: BarStore; vol: Float64Array | null; length: number; timeAt(i: number): number },
  params: RepresentationParams | null | undefined,
): TlbBuild {
  const nLinesP = params && typeof params.lines === 'number' && Number.isFinite(params.lines) && (params.lines as number) >= 1 ? Math.floor(params.lines as number) : TLB_DEFAULT_LINES;
  const N = Math.min(nLinesP, TLB_MAX_LINES);
  const n = raw.length | 0;
  const closes = raw.bars.c;
  const vols = raw.vol;

  const o: number[] = [], h: number[] = [], l: number[] = [], c: number[] = [], t: number[] = [], v: number[] = [];
  // the rolling window of the last ≤N committed lines' extents — the reversal scan's only state
  const winLo: number[] = [], winHi: number[] = [];

  let seeded = false;
  let seedP = NaN;           // the first walkable close (the pre-line anchor)
  let dir = 0;               // 0 = no committed line yet · +1 the last line is up · −1 down
  let lastC = NaN;           // the newest processed close (the provisional's running value)
  let lastEpoch = 0;
  let pot = 0;               // pending volume of quiet (non-breaking) bars

  // the STRICT break tests (a touch does NOT break — the breakout rule)
  const above = (p: number, x: number): boolean => p > x + Math.abs(x) * CELL_EPS;
  const below = (p: number, x: number): boolean => p < x - Math.abs(x) * CELL_EPS;

  const push = (lo: number, hi: number, up: boolean, epoch: number, colVol: number): void => {
    o.push(up ? lo : hi); c.push(up ? hi : lo); l.push(lo); h.push(hi); t.push(epoch); v.push(colVol);
    winLo.push(lo); winHi.push(hi);
    if (winLo.length > N) { winLo.shift(); winHi.shift(); }
    dir = up ? 1 : -1;
  };
  // the opposite extreme of the last ≤N lines — the reversal threshold (a scan; N is small + clamped)
  const minLo = (): number => { let m = Infinity; for (const x of winLo) if (x < m) m = x; return m; };
  const maxHi = (): number => { let m = -Infinity; for (const x of winHi) if (x > m) m = x; return m; };

  for (let i = 0; i < n; i++) {
    const p = closes[i];
    if (!Number.isFinite(p)) continue;                    // a hole: no walk step, no volume
    const barVol = vols ? (Number.isFinite(vols[i]) ? vols[i] : 0) : 0;
    const epoch = raw.timeAt(i);
    lastEpoch = epoch; lastC = p;
    if (!seeded) { seeded = true; seedP = p; pot += barVol; continue; }
    if (dir === 0) {
      // no line yet — the first close strictly away from the seed draws line 1 either way
      if (above(p, seedP)) { push(seedP, p, true, epoch, pot + barVol); pot = 0; }
      else if (below(p, seedP)) { push(p, seedP, false, epoch, pot + barVol); pot = 0; }
      else pot += barVol;
      continue;
    }
    if (dir === 1) {
      const top = winHi[winHi.length - 1];
      if (above(p, top)) { push(top, p, true, epoch, pot + barVol); pot = 0; }        // same-direction break: a new up line from the last top
      else if (below(p, minLo())) { push(p, winLo[winLo.length - 1], false, epoch, pot + barVol); pot = 0; }   // REVERSAL: below the last N lines' low — the turnaround spans from the last line's bottom
      else pot += barVol;                                                             // inside the band: nothing (the TLB dead zone)
    } else {
      const bot = winLo[winLo.length - 1];
      if (below(p, bot)) { push(p, bot, false, epoch, pot + barVol); pot = 0; }
      else if (above(p, maxHi())) { push(winHi[winHi.length - 1], p, true, epoch, pot + barVol); pot = 0; }
      else pot += barVol;
    }
  }

  // the PROVISIONAL trailing column — from the last line's DIRECTIONAL edge (or the seed) to the running
  // close (zero-height at rest — the quad kernel draws a hairline; the renko provisional's exact shape)
  if (seeded) {
    const anchor = dir === 0 ? seedP : dir === 1 ? winHi[winHi.length - 1] : winLo[winLo.length - 1];
    const lo = Math.min(anchor, lastC), hi = Math.max(anchor, lastC);
    const up = lastC >= anchor;
    o.push(up ? lo : hi); c.push(up ? hi : lo); l.push(lo); h.push(hi); t.push(lastEpoch); v.push(pot);
  }

  const count = o.length;
  const bars: BarStore = {
    o: Float64Array.from(o), h: Float64Array.from(h), l: Float64Array.from(l), c: Float64Array.from(c),
    vol: null, length: count, __barStore: true, kind: 'column',
  } as BarStore;
  return { bars, vol: count ? Float64Array.from(v) : null, times: Float64Array.from(t), count };
}

/** The TLB renderPrimitive — the RENKO box silhouette verbatim (the lines ARE boxes): the two-stream
 *  [xCenter, yA, yB] up/down split over the displayed column store, under the TLB pack key. */
export function tlbRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  const { up, down } = renkoInstanceStreams(frame, scope.bars, scope.seriesLen);
  const po = frame.packOrigin, vo = frame.vOrigin;
  return {
    kind: 'quad',
    pipelineKey: TLB_PIPELINE_KEY,
    instances: up.count + down.count,
    buffers: {
      instance: { gpu: null, shadow: up.data },     // up lines — the up token
      vertex: { gpu: null, shadow: down.data },     // down lines — the down token
    },
    dirty: 'all',
    uniforms: {
      vOrigin: vo != null ? vo : 0,
      packOrigin: po != null ? po : 0,
      upCount: up.count,
      downCount: down.count,
    },
  };
}

export interface TlbPackUnit { data: Float32Array; count: number }
export interface TlbLiveState { readonly bars: BarStore }

/**
 * The TLB descriptor — Class B (the renko/kagi/range contract shape). `transform` is identity-shaped for
 * the interface only (the app routes B types through the Class-B display cache, which calls `tlbColumns`
 * and OWNS the wrapper/time-map). renderPrimitive = the renko-silhouette quad pack; updateLastUnit REFUSES
 * (full-render the tiny series — the Class-B live contract); liveReduce declares extend.
 */
export const TLB_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, TlbPackUnit, TlbLiveState, TlbLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'tlb',
  klass: 'B',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return rawSeries;   // the Class-B display cache owns the real build (wrapper-level length/timeAt/idxAt)
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: tlbRenderPrimitive,
  updateLastUnit(_unit: TlbPackUnit, _ctx: TlbLiveState): boolean { return false; },
  liveReduce(state: TlbLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: {
    seriesKind: 'column', arcade: false, persistenceScope: 'own-slot',
    gridParamKeys: TLB_GRID_PARAM_KEYS, indicatorSource: 'displayed',
  },
};
