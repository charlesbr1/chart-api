// src/indicators/state.ts — mutable runtime holders for the precomputed indicator series.
//
// IND holds the precomputed series, keyed by instSeriesKey(instance.key, seriesName)
// (indicators/instances.js) — e.g. IND['ema#1·e20'], IND['macd#1·hist']. It is populated
// by precompute(), pruned by removeInstance()/applyLayout(), and MUTATED IN PLACE so
// consumers holding a stable IND reference always see the latest arrays. Keys are
// INSTANCE-scoped (multi-instance model) — there is no static, registry-derived key list.
//
// IND_BY_ASSET is the per-asset:tf cache of IND, cleared when an instance's cfg or the
// instance set changes (so the next render recomputes with fresh params).
//
// No imports: instances.js + precompute.js depend on this, so keeping it import-free keeps
// the graph acyclic (state ← instances ← precompute).
export const IND: Record<string, any> = {};
export const IND_BY_ASSET: Record<string, any> = {};
