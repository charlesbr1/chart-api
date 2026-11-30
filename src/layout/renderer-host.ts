// src/layout/renderer-host.ts — the RendererHost PORT: the chart-host / layout ↔ GPU-renderer
// boundary (DP-2 · B3, DESIGN-display §2.2 + §14 D5 — T1).
//
// The canonical surface (§2.2 L50): `invalidate · region() · resize · destroy` — the SMALL,
// role-scoped window the chart host (and, at P-layout, the liquid-layout reconciler) gets onto
// the renderer. Deliberately NOT the rich engine handle: apichart's `_engineInternal` god-handle
// carried 16 unrelated capabilities including GPU-readback picking (D5's containment failure).
// Scheduling, region assignment, size notification, teardown — nothing else, and no member
// returns GPU-derived values (D5 test h — pinned type-level in renderer-host.api-check.ts).
//
// DEPENDENCY INVERSION (D5): the interface is declared at T1 so the layout side consumes it
// without importing chart-3d; the chart host composes it over chart-3d by injecting providers
// into `makeRendererHostGuard` — the ONE source of the revocation semantics (the port.ts
// pattern: the gate machinery lives WITH the contract, implementers inject raw ops, every
// implementation gets identical post-destroy behavior for free, node-tested without a GPU).
// The guard adds NO scheduling policy of its own: coalescing belongs to the injected
// `invalidate` (the host's rAF latch) — the guard is transparency + revocation, nothing more.
//
// Revocation model (ONE life — a renderer is never suspended, unlike the pane PORT):
//  · COMMANDS (`invalidate`, `resize`) are fire-and-forget: after destroy they degrade to
//    SILENT NO-OPS. Frame/size requests race teardown by nature (a trailing rAF callback, a
//    late ResizeObserver tick); throwing would force every caller into try/catch noise.
//  · STATE ASSIGNMENT (`region`) THROWS `RendererHostStateError` after destroy: assigning
//    layout cells to a renderer its owner already disposed is a PRODUCER BUG, never a race to
//    smooth over (the port.ts read-throw stance; F4's region() is a LAYOUT-CHANGE call, so its
//    caller is by definition the same code that owns the pane lifecycle).
//  · `destroy()` is IDEMPOTENT; the provider's destroy runs EXACTLY ONCE, and the flag flips
//    BEFORE the provider runs so a re-entrant destroy() from inside the teardown is a no-op.

import type { Rect } from './port.ts';

/** One layout cell of the F4 region assignment: an integer device-px rect, keyed by the pane id.
 *  (The renderer clamps + treats rects as authoritative — DESIGN §10.1: integers in, no re-round.) */
export interface RendererRegionCell {
  readonly id: string;
  readonly rect: Rect;
}

/**
 * The raw ops an implementation injects — FAKE spies in the node battery, the real chart-host /
 * chart-3d closures in production. `region` receives the F4 primitive's exact argument (a cell
 * list at layout change, `null` = tear the region down to the single base cell).
 */
export interface RendererHostProviders {
  invalidate(): void;
  region(list: readonly RendererRegionCell[] | null): void;
  resize(): void;
  destroy(): void;
}

/**
 * The port. `destroyed()` is introspection (tests + diagnostics), not a type-guard — callers
 * never branch on it to skip the gate (the gate IS the semantics).
 */
export interface RendererHost {
  /** request a frame — coalesced by the IMPLEMENTATION (rAF latch); silent no-op once destroyed. */
  invalidate(): void;
  /** assign the F4 layout cells (layout-change, never mid-pass); THROWS once destroyed. */
  region(list: readonly RendererRegionCell[] | null): void;
  /** size-changed notification (re-measure + schedule); silent no-op once destroyed. */
  resize(): void;
  /** tear the renderer down — idempotent; provider destroy runs exactly once. */
  destroy(): void;
  /** introspection: has destroy() run? */
  destroyed(): boolean;
}

/** The deterministic post-destroy error (state assignments only — see the revocation model). */
export class RendererHostStateError extends Error {
  readonly op: string;
  constructor(op: string) {
    super(`rendererHost.${op}: destroyed`);
    this.name = 'RendererHostStateError';
    this.op = op;
  }
}

/** Wrap raw provider ops with the canonical revocation gate (the single implementation of the
 *  port's post-destroy semantics — every real host composes THROUGH this). */
export function makeRendererHostGuard(p: RendererHostProviders): RendererHost {
  let destroyed = false;
  return {
    invalidate() { if (!destroyed) p.invalidate(); },
    region(list) {
      if (destroyed) throw new RendererHostStateError('region');
      p.region(list);
    },
    resize() { if (!destroyed) p.resize(); },
    destroy() {
      if (destroyed) return;
      destroyed = true;                 // flip FIRST: a re-entrant destroy() mid-teardown is a no-op
      p.destroy();
    },
    destroyed: () => destroyed,
  };
}
