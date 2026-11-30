// src/chart/representation-scope.ts — the ONE place a representation's DRAWINGS-SLOT scope is derived
// (DP-3 T3, Break #2). shared-A types (candle + every A1/A2 — persistenceScope 'shared-A') live in the
// LEGACY per-(asset,tf) slot: scope null ⇒ `drawingsKey` emits the pre-T3 key byte-identically (zero
// migration). An own-slot (Class B) type gets its own typed slot, re-scoped by the GRID-affecting params
// its descriptor names (capabilities.gridParamKeys → a stable fnv1a hash of their canonical fingerprint) —
// a box/brick-grid change opens a fresh slot, cosmetic params never re-scope. Consumed by chart/index
// (the drawings-host getKey + the setType slot-switch restore) AND chart-app/chart-boot (the #88
// cross-symbol scan's current-slot exclusion) — one source, the two can never disagree on a key.
//
// Tier: T2 (chart/) importing T0 (chart-render) + the pure persist leaf — legal directions.

import { pickRepresentation } from '../chart-render/representations.ts';
import { paramsKey } from './representation-a2.ts';
import { gridHashOf, type DrawingsScope } from '../user-annotations/persist.ts';

export function drawingsScopeOf(type: string, typeParams: Readonly<Record<string, number | string | boolean>> | null | undefined): DrawingsScope {
  const rep = pickRepresentation(type);
  if (rep.capabilities.persistenceScope !== 'own-slot') return null;   // shared-A — the legacy slot
  const gp = rep.capabilities.gridParamKeys;
  if (!gp || !gp.length) return { type: rep.id };
  const picked: Record<string, number | string | boolean> = {};
  for (const k of gp) { const v = typeParams ? typeParams[k] : undefined; if (v !== undefined) picked[k] = v; }
  const fp = paramsKey(picked);
  return fp ? { type: rep.id, gridHash: gridHashOf(fp) } : { type: rep.id };   // all grid params at defaults ⇒ the unhashed base slot
}
