// src/chart/transitions/transition-core.ts — the SHARED transition state core (DP-3 T3).
//
// The generation-guard / gate / watchdog / settle machinery that used to live as private closures inside
// `createCandleReflow` (chart/candle-reflow.ts), extracted VERBATIM so a sibling transition — `runCrossfade`
// (the A↔B / path↔path / B-param catch-all, DESIGN-price-representations §6) — can share it without reaching
// into the reflow's closures. The reflow remains the first consumer; its behaviour is BYTE-IDENTICAL (the
// extraction preserves call order exactly: begin = ++gen → stopTimers → resolve(false) → active → gate;
// teardown = stopTimers → inactive → gate-release → onEnd once per active span).
//
// One core instance = one exclusive transition SURFACE (a chart's main canvas): beginning a new transition
// SUPERSEDES the in-flight one (its generation token goes stale, its pending promise settles false, its
// rAF/watchdog die). Every async tick guards `isCurrent(myGen)` — a superseded tick self-bails.
//
// The core is DOM-free and side-effect-free by itself: the owner injects the gate side effects
// (`onGateBegin`/`onGateEnd` — e.g. beginTransition + chrome classes) and receives `onEnd` exactly once per
// active span (teardown after begin), even on abort — the "always restore hidden chrome" contract.
//
// Tier: T2 (chart/). Pure timing/state; injectable raf/timers (node-testable — the watchdog tests inject).

export interface TransitionCoreCfg {
  /** Take the surface gate (fires INSIDE begin(), after the supersede+activate). The owner puts
   *  beginTransition + its chrome classes (+ any onStart) here — the order inside is the owner's. */
  onGateBegin(): void;
  /** Release the surface gate (fires INSIDE teardown(), after deactivate). The owner puts its chrome
   *  class removals + endTransition here — the order inside is the owner's. */
  onGateEnd(): void;
  /** Fired by teardown EXACTLY ONCE per active span (begin→teardown), even on abort — restore chrome. */
  onEnd?(): void;
  raf?(cb: FrameRequestCallback): number;
  caf?(id: number): void;
  setTimer?(fn: () => void, ms: number): number;
  clearTimer?(id: number): void;
}

export interface TransitionCore {
  /** Supersede any in-flight transition and take the gate. Returns this run's generation token. */
  begin(): number;
  /** Is `myGen` still the live generation? Every async tick guards on this. */
  isCurrent(myGen: number): boolean;
  /** Release the surface to the normal render paths; fires onEnd once per active span. */
  teardown(): void;
  /** Supersede + settle the pending promise false + teardown. */
  abort(): void;
  isActive(): boolean;
  /** Register the in-flight run's promise resolver — a later begin()/abort() settles it FALSE so a
   *  superseded run's promise can never dangle. */
  installResolver(res: (v: boolean | PromiseLike<boolean>) => void): void;
  /** Detach the resolver WITHOUT settling (the owner hands settlement to another mechanism). */
  clearResolver(): void;
  /** Settle the installed resolver (if any) and detach it. */
  resolveActive(v: boolean): void;
  /** Schedule a rAF tick under the core's cancellation (stopTimers/abort/begin cancel it). */
  schedule(cb: FrameRequestCallback): void;
  /** The scheduled tick fired and will not re-arm — forget the handle (no cancel). */
  rafDone(): void;
  /** Arm the single watchdog timer (an existing one is replaced — cleared first). */
  armWatchdog(fn: () => void, ms: number): void;
  clearWatchdog(): void;
  /** Cancel the pending rAF + watchdog (begin/teardown do this; exposed for owner flows). */
  stopTimers(): void;
}

export function createTransitionCore(cfg: TransitionCoreCfg): TransitionCore {
  const raf = cfg.raf || ((cb: FrameRequestCallback) => window.requestAnimationFrame(cb));
  const caf = cfg.caf || ((id: number) => window.cancelAnimationFrame(id));
  const setTimer = cfg.setTimer || ((fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number);
  const clearTimer = cfg.clearTimer || ((id: number) => clearTimeout(id));

  let rafId = 0;
  let gen = 0;              // bumped on every begin/abort → an in-flight tick from a superseded run bails
  let active = false;
  let watchdog: ReturnType<typeof setTimeout> | number = 0;
  let activeResolve: ((v: boolean | PromiseLike<boolean>) => void) | null = null;   // the in-flight run's promise resolver — a new begin/abort settles it to false (otherwise cancelling its rAF would leave the old promise pending forever)

  function resolveActive(v: boolean) { if (activeResolve) { const r = activeResolve; activeResolve = null; r(v); } }

  function stopTimers() {
    if (rafId) { caf(rafId); rafId = 0; }
    if (watchdog) { clearTimer(watchdog as number); watchdog = 0; }
  }

  // Hard reset: the surface is released to the normal render paths and all transition state torn down.
  // Used by abort() and the settle path. Fires cfg.onEnd ONCE per span (active→inactive) so the owner
  // can always restore chrome it hid (e.g. the drawings overlay), even on abort.
  function teardown() {
    const wasActive = active;
    stopTimers();
    active = false;
    cfg.onGateEnd();
    if (wasActive && cfg.onEnd) cfg.onEnd();
  }

  function abort() { gen++; resolveActive(false); teardown(); }

  // Begin a transition: supersede any in-flight one, take the gate.
  function begin() {
    const myGen = ++gen;
    stopTimers();
    resolveActive(false);          // settle the previous run's promise (its rAF is now cancelled)
    active = true;
    cfg.onGateBegin();
    return myGen;
  }

  return {
    begin,
    isCurrent: (myGen: number) => myGen === gen,
    teardown,
    abort,
    isActive: () => active,
    installResolver: (res) => { activeResolve = res; },
    clearResolver: () => { activeResolve = null; },
    resolveActive,
    schedule: (cb) => { rafId = raf(cb); },
    rafDone: () => { rafId = 0; },
    armWatchdog: (fn, ms) => { if (watchdog) { clearTimer(watchdog as number); } watchdog = setTimer(fn, ms); },
    clearWatchdog: () => { if (watchdog) { clearTimer(watchdog as number); watchdog = 0; } },
    stopTimers,
  };
}
