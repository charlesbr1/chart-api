// src/chart/stats-worker.ts — S-STATS async bootstrap Worker. Runs the EXPENSIVE moving-block bootstrap off the
// main thread so a tool's point estimate (e.g. #96's rank) shows instantly and its precision band fills in a
// moment later — instead of a ~70 ms synchronous hitch on every drag-settle and bar close (worse at fine
// timeframes / multiple drawings). Loaded as a MODULE worker by makeDataHost (user-annotations/index.js); the
// caller transfers a COPY of the sample buffer (keeping the cached one intact) and matches results by id.
//
// Pure compute only — no DOM, no clock, no globals. The reducers it runs (winretRankBootstrap) live in their
// leaf modules so the SAME code path is used here and in the synchronous fallback (no divergence). Future
// statistics tools (#97 cone, #94 race) add their own message type here.

import { winretRankBootstrap } from '../chart-render/drawings/measure-rank.ts';
import { qfibBandsBootstrap } from '../chart-render/drawings/qfib.ts';   // #95 qfib: the off-thread retracement-quantile band
import { nulloddsBands } from '../chart-render/drawings/nullodds.ts';    // #94 nullodds: the off-thread per-share CI + the MEASURED driftless null
import { volconeBands } from '../chart-render/drawings/volcone.ts';      // #97 volcone: the off-thread SUP-T simultaneous bar-level bootstrap band + reach CI
import { timerulerBands } from '../chart-render/drawings/timeruler.ts';  // #98 timeruler: the off-thread first-passage CI (reached share + KM median) per base

// The IN protocol — a tagged message per statistics tool, the heavy sample buffer transferred as a
// COPY. Each variant carries `id` (the caller's match key) + `type` (the discriminant) + exactly the
// fields its band-bootstrap reducer reads; the field types mirror those reducers' params (single
// source of truth — measure-rank/qfib/nullodds/volcone/timeruler), so a drift there surfaces here.
interface WinretRankMessage {                              // #96 — legacy protocol (heavy array in `magSeq`)
  id: number; type: 'winret-rank';
  magSeq: Float64Array; mag: number; block: number; seed: number;
}
interface LegretraceMessage {                              // #95 — generic protocol (heavy array in `data`)
  id: number; type: 'legretrace';
  data: Float64Array; qs: number[]; block: number; seed: number;
}
interface BarrierraceMessage {                             // #94 — heavy outcome array in `data`, the OHLC slices + geometry in rest
  id: number; type: 'barrierrace';
  data: Float64Array; block: number; seed: number;
  h: Float64Array; l: Float64Array; c: Float64Array;
  side: number; sUnits: number; tUnits: number; horizon: number; atrPeriod: number;
}
interface ConeMessage {                                    // #97 — heavy close path in `data`; the prefilled Hf/Lf, the real-bar θ̂ point, the grid + reach in rest
  id: number; type: 'cone';
  data: Float64Array; Hf: Float64Array; Lf: Float64Array; last: number;
  horizons: Int32Array; qs: number[]; point: Float64Array;
  refLogDist: number; refDir: ('up' | 'down' | null); seed: number;
}
interface FirstpassMessage {                               // #98 — heavy close path in `data`; the prefilled Hf/Lf + H/up/expTheta/seed in rest
  id: number; type: 'firstpass';
  data: Float64Array; Hf: Float64Array; Lf: Float64Array; last: number;
  H: number; up: boolean; expTheta: number; seed: number;
}
type StatsWorkerInMessage =
  WinretRankMessage | LegretraceMessage | BarrierraceMessage | ConeMessage | FirstpassMessage;

self.onmessage = (e: MessageEvent) => {
  const m = e.data as (StatsWorkerInMessage | null | undefined);
  if (!m || typeof m.id !== 'number') return;
  if (m.type === 'winret-rank') {                            // #96 — legacy protocol (heavy array in m.magSeq), untouched
    let band = null;
    try { band = winretRankBootstrap(m.magSeq, m.mag, { block: m.block, seed: m.seed }); }
    catch (_) { band = null; }                              // degrade: a null band → the caller resolves to below-floor, never a fabricated number
    self.postMessage({ id: m.id, band });
  } else if (m.type === 'legretrace') {                      // #95 — generic protocol (heavy array in m.data)
    let band = null;
    try { band = qfibBandsBootstrap(m.data, m.qs, { block: m.block, seed: m.seed }); }
    catch (_) { band = null; }
    self.postMessage({ id: m.id, band });
  } else if (m.type === 'barrierrace') {                     // #94 — the per-share CI + the measured null (heavy outcome array in m.data, the OHLC slices + geometry in rest)
    let band = null;
    try { band = nulloddsBands({ catSeq: m.data, block: m.block, seed: m.seed, h: m.h, l: m.l, c: m.c, side: m.side, sUnits: m.sUnits, tUnits: m.tUnits, horizon: m.horizon, atrPeriod: m.atrPeriod }); }
    catch (_) { band = null; }                              // degrade: a null band → finalizeNullodds resolves to provisional, never a fabricated verdict
    self.postMessage({ id: m.id, band });
  } else if (m.type === 'cone') {                            // #97 — the sup-t simultaneous band (heavy close path in m.data; the prefilled Hf/Lf, the real-bar θ̂ point, the grid + reach in rest)
    let band = null;
    try { band = volconeBands({ C: m.data, Hf: m.Hf, Lf: m.Lf, last: m.last, horizons: m.horizons, qs: m.qs, point: m.point, refLogDist: m.refLogDist, refDir: m.refDir, seed: m.seed }); }
    catch (_) { band = null; }                              // degrade: a null band → finalizeVolcone resolves to provisional (cone shown, no bands), never a fabricated band
    self.postMessage({ id: m.id, band });
  } else if (m.type === 'firstpass') {                       // #98 — the first-passage CI per base via a BAR-level bootstrap (heavy close path in m.data; the prefilled Hf/Lf + H/up/expTheta/seed in rest)
    let band = null;
    try { band = timerulerBands({ C: m.data, Hf: m.Hf, Lf: m.Lf, last: m.last, H: m.H, up: m.up, expTheta: m.expTheta, seed: m.seed }); }
    catch (_) { band = null; }                              // degrade: a null band → finalizeTimeruler resolves to provisional (KM shown, no band), never a fabricated CI
    self.postMessage({ id: m.id, band });
  }
};
