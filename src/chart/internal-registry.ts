// src/chart/internal-registry.ts — the PRIVILEGED internal surface registry: capability-by-import (B3-c ·
// DESIGN-display §2.2 + §14 D5).
//
// The two-tier facade's second half. createChart returns the PUBLIC ChartApi (chart-api.d.ts);
// the privileged members (debug/test observables, app-chrome seams, the RendererHost port) live
// on a SEPARATE object reachable only through this registry's accessors (`internalOf`, or the
// non-throwing `internalOrNull` for null-tolerant chrome) — a WeakMap keyed by the public
// object. There is NO property path from the public surface to this handle (D5 test d: the
// reachability walk passes BY CONSTRUCTION — apichart's porosity failure was consumers binding
// raw internals reached THROUGH the public object). Holding the internal surface = having
// imported this module: the import graph, not runtime discipline, is the containment boundary.
//
// The registration side (`bindInternal`) is called exactly once per instance by createChart —
// the ONLY module that builds internals. A second bind for the same api throws (producer bug).
// The WeakMap entry lives and dies with the public object (no teardown bookkeeping, no leak:
// destroy() does not need to unbind — a destroyed api's internal members honour the same safe
// no-op contract as the public ones, pinned by the D5-c sweep's PRIVILEGED-surface pass).
//
// Tier: T3 (src/chart) — consumed laterally by chart-ui/user-annotations (T3) and downward by
// the app tiers (chart-app, editor, training, pages-boot); never by anything below T3.

import type { ChartInternal } from './chart-internal';

const INTERNALS = new WeakMap<object, ChartInternal>();

/** createChart's registration seam — one bind per instance, ever. */
export function bindInternal(api: object, internal: ChartInternal): void {
  if (INTERNALS.has(api)) throw new Error('bindInternal: this chart already has an internal surface bound');
  INTERNALS.set(api, internal);
}

/**
 * Resolve the privileged internal surface of a chart instance. Throws on an object that is not
 * a live createChart api (a foreign object, a plain clone, a mangled reference) — resolving
 * privileges must never silently yield undefined.
 */
export function internalOf(api: object): ChartInternal {
  const internal = INTERNALS.get(api);
  if (!internal) throw new Error('internalOf: not a chart api (no internal surface bound)');
  return internal;
}

/**
 * The NON-throwing probe for app-chrome handlers that must honour the null/empty/lean-api
 * NO-OP contract (a toolbar button wired to a chart-less host must click to nothing, never
 * throw — an uncaught throw inside a DOM listener escapes the test assertions and racily
 * kills the node:test process). `internalOf` above stays THE resolver for privileged paths
 * where an unbound api is a producer bug; use this one only where "no chart" is a legitimate
 * runtime state.
 */
export function internalOrNull(api: object | null | undefined): ChartInternal | null {
  return (api && INTERNALS.get(api)) || null;
}
