// src/indicators/precompute.ts — column views (Lot F F1/F2) + precomputeIndicators(bars).
// Iterates the multi-instance state (indicators/instances.js): each VISIBLE instance's
// def.compute(cols, instance.cfg) is written into state.IND under its INSTANCE-scoped key
// instSeriesKey(instance.key, name) — e.g. IND['ema#1·e20']. IND is mutated in place so
// consumers holding a stable reference see the new arrays without rebinding.

import { IND, IND_BY_ASSET } from './state.ts';
import { instances, getInstance, instSeriesKey } from './instances.ts';
import { INDICATOR_REGISTRY } from './registry.ts';
import { clampCfg } from './param-bounds.ts';

// EMA = faithful Rust port (lib/ma.js): f64 recurrence carry. Re-exported to keep the
// public API (window.Indicators.ema + tests) one-stop.
export { ema } from './lib/ma.ts';

const EMPTY_F64 = new Float64Array(0);
const EMPTY_F32 = new Float32Array(0);

// Column views { open, high, low, close, volume, timeAt } passed to compute(cols, cfg) —
// the contract declared atop registry.js, completed here (Lot F F1/F2):
// - open/high/low/volume : zero-copy f64 ALIASES of the SoA store columns
//   (chart-render/bar-store.js : { o,h,l,c: Float64Array, vol: Float64Array|null }) — no
//   copy, no precision loss ; volume keeps the store column's STABLE ref and is null when
//   the series carries no volume.
// - close : an f32 extraction (a Float32Array copy) PRESERVED so EMA/MACD stay byte-
//   identical to the historic render (bars.c f64 → f32 round, as before Tier 1.4).
// - timeAt(i) → epoch SECONDS (the series' index→time map) ; OPTIONAL — threaded to
//   session-anchored indicators (pivots) as cols.timeAt, null = bar-block fallback.
// - 0-length store (boot) → well-formed empty typed columns (volume null) so a compute can
//   never dereference undefined.
export function buildCols(bars: any, timeAt?: (i: number) => number) {
  const t = typeof timeAt === 'function' ? timeAt : null;
  const n = bars.length;
  if (!n) return { open: EMPTY_F64, high: EMPTY_F64, low: EMPTY_F64, close: EMPTY_F32, volume: null, timeAt: t };
  const C = bars.c;
  const closes = new Float32Array(n);
  for (let i = 0; i < n; i++) closes[i] = C[i];
  return { open: bars.o, high: bars.h, low: bars.l, close: closes, volume: bars.vol ?? null, timeAt: t };
}

// Compute ONE instance into IND : def.compute(cols, instance.cfg) → each series written
// under instSeriesKey(instance.key, name). Passthrough (vol) is never stored — the host
// renders it straight from the source column.
function computeInstance(inst: any, cols: any) {
  const def = INDICATOR_REGISTRY[inst.type];
  if (!def || def.passthrough) return;
  // clampCfg amont = source UNIQUE des bornes (def.params) : le compute reçoit toujours un cfg borné,
  // ce qui permet de retirer les clamp() inline du registre (legend/pane/popup lisent les mêmes bornes).
  const series = def.compute(cols, clampCfg(def, inst.cfg));
  for (const name in series) IND[instSeriesKey(inst.key, name)] = series[name];
}

// Recompute the precomputed series for the given bars (SoA store, Tier 1.4).
//
// Without `dirtyKeys` : every VISIBLE instance (boot / asset-switch / store-change). A
// hidden instance isn't computed — at ~95 indicators only the shown ones pay. With
// `dirtyKeys` (an array of INSTANCE keys) : only those instances, BYPASSING the visible
// filter (the caller's explicit intent — e.g. a targeted recompute on cfg-change or on
// show). An unknown key THROWS (a typo must be LOUD, not silent staleness). The other
// instances keep their IND refs (a cfg edit pays only its own instance).
export function precomputeIndicators(bars: any, dirtyKeys?: string[], timeAt?: (i: number) => number) {
  const cols = buildCols(bars, timeAt);
  if (dirtyKeys) {
    for (const key of dirtyKeys) {
      const inst = getInstance(key);
      if (!inst) throw new Error(`precomputeIndicators: instance inconnue « ${key} »`);
      computeInstance(inst, cols);
    }
  } else {
    for (const inst of instances) if (inst.visible) computeInstance(inst, cols);
  }
}

// Call AFTER an instance's visibility was flipped (the games' pills, the chart's add):
// on becoming VISIBLE it recomputes that instance (from the RENDERED bars — preview-aware
// on the chart) and purges the per-asset snapshots (taken WITHOUT it → would restore
// stale). On hidden / passthrough (vol, never in IND) : nothing. Returns the visibility.
// Persistence is the host's concern (the games persist their pills in localStorage).
export function onInstanceToggled(key: string, bars: any, timeAt?: (i: number) => number) {
  const inst = getInstance(key);
  if (inst && inst.visible) {
    const def = INDICATOR_REGISTRY[inst.type];
    if (def && !def.passthrough) {
      for (const a in IND_BY_ASSET) delete IND_BY_ASSET[a];
      if (bars && bars.length) precomputeIndicators(bars, [key], timeAt);
    }
  }
  return inst ? inst.visible : false;
}
