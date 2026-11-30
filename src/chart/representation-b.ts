// src/chart/representation-b.ts — the APP-LAYER display cache for CLASS-B (price-event re-binned) series
// (DP-3 T3-E; the sibling of representation-a2.ts). A Class-B display store differs from A2 in every axis
// the A2 cache's contracts assume away: its LENGTH differs from the raw store's (columns ≪ bars) and MOVES
// on live progress (an extension/reversal appends), and its TIME MAP is its own (per-column commit epochs,
// gapped idxAt) — so the wrapper overrides length/timeAt/idxAt rather than spreading the raw series.
//
// Cache discipline: WeakMap keyed on the RAW BarStore (the representation-a2 idiom — store identity is the
// rebuild signal, GC frees dropped assets, instances can't evict each other), an inner LRU per (type:params)
// variant, and a REBUILD (never in-place refresh) whenever the raw store's live generation or length moved —
// a B walk over thousands of bars is trivial arithmetic and the output is tiny, so per-tick rebuilds are
// the simple CORRECT live path (the O(1) extend-from-last-pivot reducer is a dense-feed seam, not needed
// here). The wrapper identity therefore CHANGES on every live progress step — exactly what the engine's
// identity-keyed fast paths expect of a Class-B append (`lg.series !== series` bails to a full render of
// the tiny series).
//
// Tier: T2 (chart/) importing T0 (chart-render) — the legal direction. Renko is the first consumer; P&F
// (T4) registers its builder alongside.

import type { SeriesCore } from '../chart-render/representation.ts';
import type { BarStore } from '../chart-render/bar-store.ts';
import { paramsKey } from './representation-a2.ts';
import { renkoColumns, renkoIdxAt } from '../chart-render/renko-representation.ts';
import { pfColumns } from '../chart-render/pf-representation.ts';
import { kagiColumns } from '../chart-render/kagi-representation.ts';
import { rangeColumns } from '../chart-render/range-representation.ts';
import { tlbColumns } from '../chart-render/three-line-break-representation.ts';

/** One cached Class-B display wrapper + the raw-store coordinates it was built at. */
interface CachedB { series: SeriesCore; gen: number; rawLen: number; committedN: number | undefined; }

let weak = new WeakMap<object, Map<string, CachedB>>();
const B_VARIANTS_CAP = 8;   // the defensive per-store variant ceiling (the representation-a2 discipline)

type LiveStamped = { __liveGen?: number; __committedSrc?: unknown; __committedN?: number };
const liveGenOf = (bars: object): number => { const g = (bars as LiveStamped).__liveGen; return g !== undefined ? g : -1; };
const committedNOf = (bars: object): number | undefined => (bars as LiveStamped).__committedN;

/** Forward the host's live-recompute stamps onto a freshly-built displayed store (the heikin Q4
 *  discipline: a 'displayed'-feeding store carries __liveGen/__committedN + a fresh per-build identity
 *  token). Type-generic — every B builder's output passes through here (was renko-local in T3). */
function stampBLive(colBars: BarStore, rawBars: BarStore): void {
  const rb = rawBars as BarStore & LiveStamped, cb = colBars as BarStore & LiveStamped;
  cb.__liveGen = rb.__liveGen;
  if (rb.__committedN !== undefined) { cb.__committedN = colBars.length; cb.__committedSrc = {}; }
}

/** The per-type Class-B builders (T3: Renko; T4: P&F). Each returns the column store + its time map;
 *  the cache owns the SeriesCore wrapper. */
const B_BUILDERS: Record<string, (raw: SeriesCore & { asset?: string; tf?: string }, params: Readonly<Record<string, number | string | boolean>>) => { bars: SeriesCore['bars']; vol: Float64Array | null; times: Float64Array; count: number }> = Object.create(null);
B_BUILDERS['renko'] = (raw, params) => renkoColumns(raw as unknown as Parameters<typeof renkoColumns>[0], params);
B_BUILDERS['pf'] = (raw, params) => pfColumns(raw as unknown as Parameters<typeof pfColumns>[0], params);
B_BUILDERS['kagi'] = (raw, params) => kagiColumns(raw as unknown as Parameters<typeof kagiColumns>[0], params);
B_BUILDERS['range'] = (raw, params) => rangeColumns(raw as unknown as Parameters<typeof rangeColumns>[0], params);
B_BUILDERS['tlb'] = (raw, params) => tlbColumns(raw as unknown as Parameters<typeof tlbColumns>[0], params);

export function isBType(type: string): boolean { return !!B_BUILDERS[type]; }

/**
 * The Class-B displayed series for `raw` under `type` — cached per (raw store, type:params), REBUILT when
 * the raw store's live generation or length moved. The wrapper carries the COLUMN time map (timeAt/idxAt
 * over the per-column commit epochs — binary search, gapped) and forwards the host live stamps (the
 * 'displayed' indicator feed needs them — the heikin Q4 discipline, minted per rebuild).
 */
export function bDisplaySeries<S extends SeriesCore & { asset?: string; tf?: string }>(
  raw: S, type: string, typeParams: Readonly<Record<string, number | string | boolean>>,
): S {
  const build = B_BUILDERS[type];
  if (!build) return raw;                                     // not a B type — the caller routes A1/A2 elsewhere
  let variants = weak.get(raw.bars as object);
  if (!variants) { variants = new Map(); weak.set(raw.bars as object, variants); }
  const k = `${type}:${paramsKey(typeParams || {})}`;
  const gen = liveGenOf(raw.bars as object);
  const cn = committedNOf(raw.bars as object);
  const hit = variants.get(k);
  if (hit && hit.gen === gen && hit.rawLen === raw.length && hit.committedN === cn) {
    variants.delete(k); variants.set(k, hit);                 // LRU touch
    return hit.series as S;
  }
  const { bars, vol, times } = build(raw, typeParams || {});
  stampBLive(bars, raw.bars);                                 // forward __liveGen/__committedN (+ a fresh identity token)
  const series = {
    ...raw,                                                   // asset/tf/priceDecimals… ride along
    bars, vol,
    length: bars.length,
    timeAt: (i: number) => times[Math.max(0, Math.min(times.length - 1, i | 0))],
    idxAt: (sec: number) => renkoIdxAt(times, sec),   // the gapped rightmost-≤ search (T0, unit-pinned)
  } as S;
  variants.set(k, { series, gen, rawLen: raw.length, committedN: cn });
  while (variants.size > B_VARIANTS_CAP) { const oldest = variants.keys().next().value as string; variants.delete(oldest); }
  return series;
}


/** Test seam: drop every cached wrapper (the representation-a2 reset idiom). */
export function resetBDisplayCache(): void { weak = new WeakMap(); }
