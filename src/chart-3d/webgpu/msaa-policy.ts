// src/chart-3d/webgpu/msaa-policy.ts — the F-c3 LAZY-MSAA policy (DESIGN-b2-fc §4), shared by BOTH trading-surface
// owners (mode3d local + render-worker-core — ONE implementation, two instantiations; the surface owns the MECHANISM
// (ensure/release/hasMsaa), the producer owns THIS policy, the renderer never decides). It moves the 4× lifecycle off
// β-immediate:
//   · ALLOC at tilt-INTENT — `intent()` fires from the orientation rising edge (mode3d posts the worker `msaaIntent`
//     message / calls it locally) BEFORE the first relief frame renders, so the ~106 MB pair (B3-f measured) is
//     prepaid off the frame path. It also grants a ONE-frame GRACE: the flat frame already IN FLIGHT at the
//     engagement (the animated entry's pre-ramp render) does not open a release window the ramp's first relief
//     frame would immediately cancel. The per-frame `frame(df>0)` ensure REMAINS the correctness fallback (a
//     programmatic orientation with no gesture window still allocates in-frame, F-c2's hitch-incurring path).
//   · RELEASE with HYSTERESIS — a df=0 frame never releases inline (the F-c2 behaviour this supersedes): it ARMS a
//     one-shot timer (armed ONCE per settle — later flat frames do not extend it), and a relief frame / intent /
//     forced (morph) within the window CANCELS it, so a micro-tilt or overshoot-back cannot thrash the ~106 MB
//     alloc/free. When the timer fires the surface drops to msaa:1 — the switch is seamless (test:aa proved BOTH
//     renders ≥ SVG; everything keys on hasMsaa, §1, so no re-plumbing).
// The hysteresis window (β=0, 4× still held) renders through the MAIN msaa:4 set with the RELIEF family order — the
// pre-flip flat render, pixel-equal to F-c1's (df=0 ⇒ wz=0) — which is WHY §1 keys the attachment/pick/painter order
// on hasMsaa and never on β.
// PURE + scheduler-injected (node tests drive a fake scheduler — the zero-flaky rule; production defaults to the
// environment's setTimeout, present on both the main thread and the worker).

export const MSAA_RELEASE_HYSTERESIS_MS = 400;   // the settle window: long enough to absorb an overshoot-back/micro-tilt, short enough that a flat chart drops its 106 MB promptly

/** The slice of Surface the policy drives (surface.ts / the worker's per-chart surface / test mocks). */
export interface MsaaSurfaceLike { ensureMsaa(): void; releaseMsaa(): void; hasMsaa(): boolean; }

/** MUST return a NON-NULLISH handle — `pending == null` is the armed-state discriminant (arm-once + cancel both
 *  key on it; a scheduler returning undefined would break them). Both real schedulers comply (setTimeout → a
 *  number/Timeout object; the test fake → a record). Review NIT-2 pin. */
export type MsaaSchedule = (fn: () => void, ms: number) => unknown;
export type MsaaCancel = (handle: unknown) => void;

export interface MsaaPolicy {
  /** A steady frame/redraw with its depthFactor — the per-frame policy (df>0 hold · df=0 arm-once). */
  frame(df: number): void;
  /** The tilt-INTENT prefetch (gesture/orientation rising edge) — allocates NOW, defuses a pending release, and
   *  GRANTS a one-shot grace (the next flat frame — the one already in flight at the engagement — does not arm). */
  intent(): void;
  /** An always-4× frame (the morph carve-out) — allocates NOW + defuses a pending release (a fire mid-morph would
   *  free/realloc the pair between ticks). Unlike intent it CONSUMES any live grace and never grants one: the
   *  post-morph settle frame must arm normally, even when an intent fired just before the morph. */
  forced(): void;
  /** Deep rest (3D deactivated / chart hidden): cancel + release IMMEDIATELY — no hysteresis, nothing to thrash. */
  rest(): void;
  /** Owner teardown (unregister/dispose/device-loss): cancel the pending timer. Does NOT release — the surface's
   *  own dispose owns the textures (and after a device loss they are already gone). */
  dispose(): void;
}

export function makeMsaaPolicy(
  surface: MsaaSurfaceLike,
  schedule: MsaaSchedule = (fn, ms) => setTimeout(fn, ms),
  cancel: MsaaCancel = (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
): MsaaPolicy {
  let pending: unknown = null;   // the armed release timer handle (null = no window open)
  let graced = false;            // an intent declared an IMMINENT relief engagement — ONE in-flight flat frame gets a pass
  const cancelPending = () => { if (pending != null) { cancel(pending); pending = null; } };
  const hold = () => { cancelPending(); surface.ensureMsaa(); };
  return {
    frame(df) {
      if (df > 0) { graced = false; hold(); return; }
      // df=0: arm ONCE per settle (never extend — streaming flat frames still release on schedule); nothing to do
      // when already flat. The release runs BETWEEN messages/frames (a JS task), never mid-pass.
      // INTENT GRACE: the one flat frame already IN FLIGHT when the engagement fired (the animated entry's
      // pre-ramp render — betaShown is still 0 for one rAF) must not open a window the ramp's first relief
      // frame would immediately cancel (a pointless timer arm/disarm per entry). Consumed on first use: a
      // WASTED intent (no relief ever follows) still self-heals one frame later.
      const skip = graced; graced = false;
      if (!skip && surface.hasMsaa() && pending == null) {
        pending = schedule(() => { pending = null; surface.releaseMsaa(); }, MSAA_RELEASE_HYSTERESIS_MS);
      }
    },
    intent() { graced = true; hold(); },
    forced() { graced = false; hold(); },   // morph ticks CONSUME any grace and never grant one — the post-morph settle must arm normally even when an intent fired JUST before the morph (the delta-seal race: a lingering grace would defer that arm by one frame)
    rest() { graced = false; cancelPending(); surface.releaseMsaa(); },
    dispose() { cancelPending(); },
  };
}
