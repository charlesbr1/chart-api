// src/layout/port.ts — the PORT contract: the LM ↔ pane-content boundary (F5 · foundation, T1).
//
// The canonical surface (DESIGN-liquid-layout-engine §4 L183-184, identical in §15.1/§2bis):
// `rect · onResize · onVisible · requestFocus · geometry (= the per-cell frame-snapshot coords,
// CHART_GEOMETRY_FIELDS ⊕ paneH ⊕ scaleMode — §10.2/§15) · safeArea (per-edge insets, §15.1) ·
// obstacles · onLayoutChange · notifyPaint · mount/suspend/resume/dispose · serialize/hydrate ·
// migrateSubstrate · onStateChange`. `setDepth`/`pin` are NOT on the generic port — they are
// facade ops on `SpatialPane`/`FloatingPane` (§2bis).
//
// Revocation model (§2bis L93-98 — the 2026-07-06 rewrite SUPERSEDES the older handoff §3.1):
//  · RUNTIME GENERATION-CHECK IS PRIMARY. TS has no move semantics and the LM PREEMPTS
//    (cull/stash/migrate): a held reference can silently go stale, so every gated call checks
//    the live state/generation and a GEOMETRY read (rect/geometry/safeArea/obstacles) on a
//    suspended/disposed port throws a DETERMINISTIC `PortStateError` — only the stash pair
//    (serialize/hydrate) and onStateChange also work suspended, see the Port interface gates.
//    Subscriptions are detached at revocation (suspend keeps ONLY `onStateChange` — the
//    channel that announces resume; dispose severs everything).
//  · The revocation is a GENERATION COUNTER, not a statechart: every transition (mount/suspend/
//    resume/dispose/substrate-migration/pane-kind change) bumps `generation`; facades capture
//    the generation at vend time and every facade method re-checks it.
//  · Compile-time type-state is NARROWED to the builder (`portBuilder()` — required steps
//    before `.build()`, pinned by @ts-expect-error in port.api-check.ts) and LM-internal
//    single-writer transitions (`PortController` — invalid transitions throw: an LM bug, not a
//    contributor state). The pre-mount port exists ONLY LM-side (the contributor receives the
//    port via `mount(port)` — it can never hold a pre-mount reference).
//  · Facades are EPHEMERAL: validity window = the synchronous handler; never stored, never held
//    across an `await` (a transition in between → deterministic throw). NO standalone public
//    type-guards (`isSpatial` would mint stale narrowings under async transitions);
//    `match(pane, {solid,liquid,floating,spatial})` is the UNIQUE bridge. (`isDetached()` reads
//    the STORE placement — store-side, P-layout, not this contract.) Binding note: §2bis writes
//    the free form `match(pane, arms)`; this harness binds the pane and exposes
//    `harness.match(arms)` — same semantics, one pane per harness (the doc's names are
//    illustrative, §4). `match` itself is answerable while SUSPENDED (the kind is still
//    meaningful data — §2bis puts only the geometry READS behind the mounted gate); the vended
//    facade's OPS still gate on mounted + generation, so nothing acts on a suspended pane.
//
// F5 scope: the TYPE surface + the revocation machinery over INJECTED providers (pure,
// node-tested by the revocation matrix). The LIVE port — geometry() aliasing a real frame
// snapshot, rect/safeArea/obstacles bound to real substrates, mount/suspend driving a WASM
// instance lifecycle — is the P-layout pillar.

import type { PortGeometry } from '../chart-render/geometry.ts';

// ── Geometry data ─────────────────────────────────────────────────────────────────────────────

/** A pane-local rectangle (CSS px unless a consumer states otherwise). */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/** Per-edge safe-area insets (CSS px, integer-rounded — §15.1; the 1-D `bottom-inset` generalized). */
export interface SafeArea {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/**
 * What `geometry()` returns: the per-cell frame-snapshot coords (§10.2 D1) — the inherited
 * `CHART_GEOMETRY_FIELDS` set (every field PRESENT in a snapshot cell, hence Required) extended
 * with `paneH` + `scaleMode` (§15). Re-projected OFF-DOM so crosshair/drawings survive the
 * texture/3D substrates. P6 S4: the CANONICAL type moved to chart-render/geometry.ts (beside its
 * producer, `portGeometryOf` — one source of truth); re-exported here so the port surface is
 * unchanged.
 */
export type { PortGeometry };

/** The substrate kinds a pane content can be carried by (§1: DOM ↔ texture ↔ quad-3D). */
export type SubstrateKind = 'dom' | 'texture' | 'quad-3d';

// ── Lifecycle + revocation ────────────────────────────────────────────────────────────────────

/** Contributor-visible port states ('created' exists only LM-side, pre-mount). */
export type PortState = 'mounted' | 'suspended' | 'disposed';

/** Why a gated call was refused — a state, the LM-internal pre-mount phase, or a stale facade. */
export type PortDenial = PortState | 'created' | 'stale-facade';

/**
 * The deterministic revocation error (§2bis: reads on a suspended/disposed port, ops on a stale
 * facade). Carries the op + the denial so handlers can branch without parsing messages.
 */
export class PortStateError extends Error {
  readonly op: string;
  readonly denial: PortDenial;
  constructor(op: string, denial: PortDenial) {
    super(`port.${op}: ${denial}`);
    this.name = 'PortStateError';
    this.op = op;
    this.denial = denial;
  }
}

export type Unsubscribe = () => void;

// ── The pane-kind union (plain data at the centre — §2bis anti-friction rule) ────────────────

export type PaneKind = 'solid' | 'liquid' | 'floating' | 'spatial';

/**
 * The store-side discriminated union — plain serializable data, the shape the machine + store
 * reason over. The generic-`Pane<S>` threading style is REJECTED by design (§2bis L97).
 */
export type PaneState =
  | { readonly kind: 'solid' }
  | { readonly kind: 'liquid' }
  | { readonly kind: 'floating'; readonly pinned: boolean }
  | { readonly kind: 'spatial'; readonly depth: number };

// ── The canonical PORT (contributor surface) ──────────────────────────────────────────────────

/**
 * The content's window into layout (§4 canonical set). Every member is generation/state-gated:
 * reads + subscriptions require `mounted`; `serialize`/`hydrate` also work `suspended` (the
 * stash path); everything throws `PortStateError` on `disposed`. `onStateChange` is the one
 * channel that SURVIVES suspend (it announces resume) and dies only at dispose.
 */
export interface Port {
  rect(): Rect;
  onResize(cb: (rect: Rect) => void): Unsubscribe;
  onVisible(cb: (visible: boolean) => void): Unsubscribe;
  requestFocus(): void;
  /** the per-cell frame snapshot coords (§10.2/§15) — pure data, never a live engine handle. */
  geometry(): PortGeometry;
  safeArea(): SafeArea;
  obstacles(): readonly Rect[];
  onLayoutChange(cb: () => void): Unsubscribe;
  /** the opaque substrate signals “I repainted” — the re-capture detector (§5.4). */
  notifyPaint(): void;
  /**
   * push the content's persistable state to the LM (the §14 stash/multi-window store). §4 L184
   * writes `serialize()/hydrate()` without pinning arity/direction — this contract pins the
   * PUSH/PULL pair: the CONTENT assembles its payload and pushes (serialize), the LM hands the
   * persisted one back at (re)mount (hydrate). The pillar's live impl keeps these signatures.
   */
  serialize(payload: unknown): void;
  /** pull the persisted state back at (re)mount (null when none) — see serialize. */
  hydrate(): unknown;
  /** ask the LM to carry this content on another substrate (§1: dom ↔ texture ↔ quad-3d). */
  migrateSubstrate(kind: SubstrateKind): void;
  /** lifecycle channel — fires 'mounted' (mount + every resume), 'suspended', 'disposed'. */
  onStateChange(cb: (state: PortState) => void): Unsubscribe;
}

// ── Facades (ephemeral, §2bis) + the match() bridge ───────────────────────────────────────────

export interface SolidPane { readonly kind: 'solid' }
export interface LiquidPane { readonly kind: 'liquid' }
export interface FloatingPane {
  readonly kind: 'floating';
  /** pin the float (stays above, chart dodges — §7). Floating-ONLY by type. */
  pin(): void;
}
export interface SpatialPane {
  readonly kind: 'spatial';
  /** set the 3D depth rank (§9). Spatial-ONLY by type. */
  setDepth(z: number): void;
}

/**
 * The handle a contributor holds ACROSS time (kind re-read per use; facades never stored).
 * `paneKind()` returns the kind as a plain STRING read — it is NOT an `isSpatial`-class
 * type-guard (§2bis L96 rejects those: a guard would mint a compile-time narrowing that can go
 * stale under async transitions; a string read narrows nothing — `match()` stays the unique
 * bridge to kind-typed ops). `generation()` is a diagnostic (LM telemetry + tests).
 */
export interface PaneHandle {
  /** the CURRENT pane kind (throws PortStateError once disposed). */
  paneKind(): PaneKind;
  /** the live revocation generation (diagnostic — monotonic, bumps on every transition). */
  generation(): number;
}

export interface MatchArms<T> {
  solid(pane: SolidPane): T;
  liquid(pane: LiquidPane): T;
  floating(pane: FloatingPane): T;
  spatial(pane: SpatialPane): T;
}

// ── LM-internal writer + providers (the F5 harness the pillar's live impl replaces) ──────────

/** The injected data/effect sources the port routes to — FAKE in tests, real substrates later. */
export interface PortProviders {
  rect(): Rect;
  geometry(): PortGeometry;
  safeArea(): SafeArea;
  obstacles(): readonly Rect[];
  requestFocus(): void;
  notifyPaint(): void;
  serialize(payload: unknown): void;
  hydrate(): unknown;
  migrateSubstrate(kind: SubstrateKind): void;
  /** facade effect hooks (layout-store commands at P-layout; spies in the F5 tests). */
  pin(): void;
  setDepth(z: number): void;
}

/**
 * The LM-internal SINGLE-WRITER (§2bis: compile-time type-state stays at this edge; the
 * contributor never sees it). Transitions are strict — an invalid one throws (an LM bug is
 * never smoothed over): created→mounted · mounted→suspended · suspended→mounted(resume) ·
 * {created,mounted,suspended}→disposed. Every transition bumps the generation; so do
 * `setPaneState` and a successful `migrateSubstrate`.
 */
export interface PortController {
  mount(): void;
  suspend(): void;
  resume(): void;
  dispose(): void;
  /** store-driven pane-kind/data change (float→dock, pin commit…) — revokes vended facades. */
  setPaneState(next: PaneState): void;
  /**
   * LM-DRIVEN substrate migration — the PRIMARY path (§1 L57: dom ↔ texture ↔ quad-3D, « le
   * contenu ne le sait pas » — a lift-to-spatial migrates without the content asking). The
   * Port-side `migrateSubstrate` stays the content's REQUEST channel (§4 L184); both revoke
   * vended facades (generation bump).
   */
  migrateSubstrate(kind: SubstrateKind): void;
  /** LM-side event feeds (the live impl wires substrates/solver here; tests drive them). */
  emitResize(rect: Rect): void;
  emitVisible(visible: boolean): void;
  emitLayoutChange(): void;
  /** introspection (tests + LM diagnostics). */
  state(): PortState | 'created';
  generation(): number;
  paneState(): PaneState;
}

export interface PortHarness {
  port: Port;
  pane: PaneHandle;
  /** narrow-once-at-the-edge bridge — the ONLY way to reach kind-specific ops (§2bis). */
  match<T>(arms: MatchArms<T>): T;
  controller: PortController;
}

// ── Implementation (pure over the injected providers) ─────────────────────────────────────────

interface Cell {
  state: PortState | 'created';
  gen: number;
  pane: PaneState;
  resizeSubs: Set<(r: Rect) => void>;
  visibleSubs: Set<(v: boolean) => void>;
  layoutSubs: Set<() => void>;
  stateSubs: Set<(s: PortState) => void>;
}

/** Create the revocation harness over injected providers (LM-internal; see PortController). */
export function createPort(providers: PortProviders, initialPane: PaneState): PortHarness {
  const cell: Cell = {
    state: 'created', gen: 0, pane: initialPane,
    resizeSubs: new Set(), visibleSubs: new Set(), layoutSubs: new Set(), stateSubs: new Set(),
  };

  // The one gate every port/facade member funnels through (deterministic PortStateError).
  const need = (op: string, allowed: readonly (PortState | 'created')[]): void => {
    if (!allowed.includes(cell.state)) throw new PortStateError(op, cell.state);
  };
  const subscribe = <F>(op: string, set: Set<F>, cb: F, allowed: readonly (PortState | 'created')[]): Unsubscribe => {
    need(op, allowed);
    set.add(cb);
    return () => { set.delete(cb); };
  };
  const MOUNTED: readonly (PortState | 'created')[] = ['mounted'];
  const STASHABLE: readonly (PortState | 'created')[] = ['mounted', 'suspended'];

  const port: Port = {
    rect: () => { need('rect', MOUNTED); return providers.rect(); },
    geometry: () => { need('geometry', MOUNTED); return providers.geometry(); },
    safeArea: () => { need('safeArea', MOUNTED); return providers.safeArea(); },
    obstacles: () => { need('obstacles', MOUNTED); return providers.obstacles(); },
    requestFocus: () => { need('requestFocus', MOUNTED); providers.requestFocus(); },
    notifyPaint: () => { need('notifyPaint', MOUNTED); providers.notifyPaint(); },
    serialize: (payload) => { need('serialize', STASHABLE); providers.serialize(payload); },
    hydrate: () => { need('hydrate', STASHABLE); return providers.hydrate(); },
    migrateSubstrate: (kind) => { need('migrateSubstrate', MOUNTED); providers.migrateSubstrate(kind); cell.gen++; },
    onResize: (cb) => subscribe('onResize', cell.resizeSubs, cb, MOUNTED),
    onVisible: (cb) => subscribe('onVisible', cell.visibleSubs, cb, MOUNTED),
    onLayoutChange: (cb) => subscribe('onLayoutChange', cell.layoutSubs, cb, MOUNTED),
    onStateChange: (cb) => subscribe('onStateChange', cell.stateSubs, cb, STASHABLE),
  };

  const pane: PaneHandle = {
    paneKind: () => { need('paneKind', ['created', 'mounted', 'suspended']); return cell.pane.kind; },
    generation: () => cell.gen,
  };

  // Facade ops re-check the vend-time generation THEN the mounted state — a transition between
  // vend and call (the across-`await` hazard) is a deterministic throw, never a stale effect.
  const facadeGate = (op: string, vendGen: number): void => {
    if (cell.gen !== vendGen) throw new PortStateError(op, 'stale-facade');
    need(op, MOUNTED);
  };
  function match<T>(arms: MatchArms<T>): T {
    need('match', ['mounted', 'suspended']);   // kind is still meaningful suspended; ops gate harder
    const vendGen = cell.gen;
    const k = cell.pane.kind;
    switch (k) {
      case 'solid': return arms.solid({ kind: 'solid' });
      case 'liquid': return arms.liquid({ kind: 'liquid' });
      case 'floating': return arms.floating({
        kind: 'floating',
        pin: () => { facadeGate('pin', vendGen); providers.pin(); },
      });
      case 'spatial': return arms.spatial({
        kind: 'spatial',
        setDepth: (z: number) => { facadeGate('setDepth', vendGen); providers.setDepth(z); },
      });
      default: { const never: never = k; return never; }
    }
  }

  const detachRevocable = (): void => { cell.resizeSubs.clear(); cell.visibleSubs.clear(); cell.layoutSubs.clear(); };
  // State announcements re-check per delivery too: a re-entrant transition inside a callback
  // (e.g. dispose during the 'suspended' batch) stops the now-stale announcement mid-batch —
  // the re-entrant transition's own emit takes over.
  const emitState = (s: PortState): void => {
    for (const cb of [...cell.stateSubs]) {
      if (cell.state !== s) break;
      cb(s);
    }
  };
  const transition = (op: string, from: readonly (PortState | 'created')[], to: PortState): void => {
    if (!from.includes(cell.state)) throw new Error(`PortController.${op}: invalid transition from '${cell.state}'`);
    cell.state = to;
    cell.gen++;
  };

  // Emit over a COPY (a callback may (un)subscribe mid-batch) and re-check the state per
  // delivery (belt: a re-entrant LM transition inside a callback must not leak the rest of the
  // batch to now-revoked subscribers — unreachable for contributors, defense for LM code).
  const deliver = <F>(set: Set<F>, call: (cb: F) => void, whileState: PortState): void => {
    for (const cb of [...set]) {
      if (cell.state !== whileState) break;
      call(cb);
    }
  };
  const controller: PortController = {
    mount: () => { transition('mount', ['created'], 'mounted'); emitState('mounted'); },
    // §2bis: suspension DETACHES the revocable subscriptions (deterministic quiescence — no
    // callbacks while suspended); onStateChange survives, announces the resume, and the content
    // re-subscribes then. A merely-OCCLUDED pane keeps its module — that is onVisible's job.
    suspend: () => { transition('suspend', ['mounted'], 'suspended'); detachRevocable(); emitState('suspended'); },
    resume: () => { transition('resume', ['suspended'], 'mounted'); emitState('mounted'); },
    dispose: () => {
      transition('dispose', ['created', 'mounted', 'suspended'], 'disposed');
      detachRevocable();
      emitState('disposed');
      cell.stateSubs.clear();
    },
    setPaneState: (next) => { cell.pane = next; cell.gen++; },
    migrateSubstrate: (kind) => {
      if (cell.state !== 'mounted') throw new Error(`PortController.migrateSubstrate: invalid in '${cell.state}'`);
      providers.migrateSubstrate(kind);
      cell.gen++;
    },
    emitResize: (r) => deliver(cell.resizeSubs, (cb) => cb(r), 'mounted'),
    emitVisible: (v) => deliver(cell.visibleSubs, (cb) => cb(v), 'mounted'),
    emitLayoutChange: () => deliver(cell.layoutSubs, (cb) => cb(), 'mounted'),
    state: () => cell.state,
    generation: () => cell.gen,
    paneState: () => cell.pane,
  };

  return { port, pane, match, controller };
}

// ── Builder (compile-time type-state — §2bis: reserved for builders) ─────────────────────────

/**
 * Required-steps-before-build, enforced at COMPILE time (`build` is `never` until both steps
 * ran — pinned by @ts-expect-error in port.api-check.ts) AND at runtime (belt + braces, the
 * handoff's rule: type-state is never the only guard).
 */
export interface PortBuilder<HasProviders extends boolean, HasPane extends boolean> {
  withProviders(p: PortProviders): PortBuilder<true, HasPane>;
  withPane(pane: PaneState): PortBuilder<HasProviders, true>;
  build: HasProviders extends true ? (HasPane extends true ? () => PortHarness : never) : never;
}

/** Start a type-state port build (LM-internal). */
export function portBuilder(): PortBuilder<false, false> {
  const make = (providers: PortProviders | null, pane: PaneState | null): unknown => ({
    withProviders: (p: PortProviders) => make(p, pane),
    withPane: (pn: PaneState) => make(providers, pn),
    build: () => {
      // runtime belt to the compile-time braces — reachable only by defeating the types.
      if (!providers || !pane) throw new Error('portBuilder.build: providers and pane are required');
      return createPort(providers, pane);
    },
  });
  // The one type-state boundary cast: the runtime accumulator is shape-honest at every step;
  // the phantom flags exist only in the type layer (same class as slotEntryUid's cast point).
  return make(null, null) as PortBuilder<false, false>;
}
