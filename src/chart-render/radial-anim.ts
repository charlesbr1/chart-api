// src/chart-render/radial-anim.ts — the §9.2 radial MOTION core: a closed-form under-damped
// spring (the gauge needle's "glide with a light overshoot"). Everything else §9.2 needs rides
// the theme's existing primitives (EASE.standard/emphasis cubic-beziers for zone-fade / stage-
// grow / explode, mixOklab for perceptual color fades) — this module adds ONLY what they can't
// do: a stateful second-order response whose RETARGET is C1-continuous (position AND velocity
// carry over when the target moves mid-flight; a duration-eased curve teleports velocity).
//
// CLOSED FORM, not integration: x(t) is evaluated analytically from (x0, v0, target, t0), so
// the trajectory is frame-rate independent, deterministic for a given clock, and testable at
// arbitrary sample times. Under-damped solution (ζ ∈ (0,1)):
//   ωd = ω·√(1−ζ²) · A = x0 − T · B = (v0 + ζω·A)/ωd · e = exp(−ζω·Δt)
//   x = T + e·(A·cos ωdΔt + B·sin ωdΔt)
//   v = e·((B·ωd − A·ζω)·cos ωdΔt − (A·ωd + B·ζω)·sin ωdΔt)
// SETTLED is judged on the ENVELOPE e·√(A²+B²) (monotone in t — once settled, always settled,
// so a driver can stop its rAF loop on the flag and snap to the target), never on the
// instantaneous value (which crosses zero mid-flight).
//
// Tier T0 (chart-render): pure — the clock is INJECTED as tMs (no Date/performance here).
// Math.exp/cos/sin/sqrt are display-anchored (motion is never value-authoritative; the
// det-math gate scopes indicators/flux only). Node-tested in radial-anim.test.mjs.

export interface SpringParams {
  /** Natural angular frequency, rad/s — sets the response speed. */
  readonly omegaRad: number;
  /** Damping ratio, STRICTLY inside (0, 1) — under-damped is the contract (the §9.2 needle
   *  wants exactly one light overshoot; peak overshoot = exp(−πζ/√(1−ζ²))). */
  readonly zeta: number;
}

export interface SpringState {
  readonly target: number;
  readonly x0: number;
  readonly v0: number;
  /** Clock origin of THIS leg (caller clock, ms). */
  readonly t0Ms: number;
}

export interface SpringSample {
  readonly x: number;
  /** Units/second (the caller's value units). */
  readonly v: number;
  /** Envelope under both epsilons — the driver's stop-and-snap signal. */
  readonly settled: boolean;
}

/** The §6.5 needle response: ~9.4% single overshoot (ζ 0.6), ~600 ms visual settle on a
 *  90° step at the default epsilons. */
export const NEEDLE_SPRING: SpringParams = { omegaRad: 21, zeta: 0.6 };

/** Default settle epsilons in caller units (degrees for the needle): sub-AA position, and a
 *  velocity that could not cross epsX within one 60 Hz frame. */
export const SETTLE_EPS = { x: 0.05, v: 3 } as const;

function checkParams(p: SpringParams): void {
  if (!(p.omegaRad > 0) || !Number.isFinite(p.omegaRad)) throw new Error(`radial-anim: omegaRad must be finite > 0 (got ${p.omegaRad})`);
  if (!(p.zeta > 0 && p.zeta < 1)) throw new Error(`radial-anim: zeta must be strictly inside (0, 1) — under-damped is the contract (got ${p.zeta})`);
}

/**
 * Start a spring leg toward `target` from a resting (or explicitly moving) state.
 * Non-finite inputs THROW (family style — motion state is caller-owned, never poisoned).
 */
export function springStart(target: number, x0: number, t0Ms: number, v0 = 0): SpringState {
  if (!Number.isFinite(target) || !Number.isFinite(x0) || !Number.isFinite(t0Ms) || !Number.isFinite(v0)) {
    throw new Error(`radial-anim: springStart needs finite target/x0/t0Ms/v0 (got ${target}, ${x0}, ${t0Ms}, ${v0})`);
  }
  return { target, x0, v0, t0Ms };
}

/**
 * Sample the spring at caller-clock `tMs`. tMs ≤ t0Ms returns the initial state (never
 * extrapolates backward). `eps` overrides the settle thresholds in caller units.
 */
export function springAt(s: SpringState, p: SpringParams, tMs: number, eps: { x: number; v: number } = SETTLE_EPS): SpringSample {
  checkParams(p);
  if (!Number.isFinite(tMs)) throw new Error(`radial-anim: tMs must be finite (got ${tMs})`);
  const w = p.omegaRad;
  const zw = p.zeta * w;
  const wd = w * Math.sqrt(1 - p.zeta * p.zeta);
  const A = s.x0 - s.target;
  const B = (s.v0 + zw * A) / wd;
  const dt = Math.max(0, (tMs - s.t0Ms) / 1000);
  const e = Math.exp(-zw * dt);
  const env = e * Math.hypot(A, B);                          // amplitude envelope (monotone ↓)
  if (env <= eps.x && env * w <= eps.v) {
    return { x: s.target, v: 0, settled: true };             // settled ⇒ the exact target (the driver's snap is built in)
  }
  const c = Math.cos(wd * dt), sn = Math.sin(wd * dt);
  return {
    x: s.target + e * (A * c + B * sn),
    v: e * ((B * wd - A * zw) * c - (A * wd + B * zw) * sn),
    settled: false,
  };
}

/**
 * Move the target MID-FLIGHT with C1 continuity: the new leg starts at the CURRENT position
 * AND velocity (sampled at tMs), so the needle never snaps or kinks when values stream in
 * faster than it settles.
 */
export function springRetarget(s: SpringState, p: SpringParams, tMs: number, newTarget: number): SpringState {
  if (!Number.isFinite(newTarget)) throw new Error(`radial-anim: newTarget must be finite (got ${newTarget})`);
  const at = springAt(s, p, tMs, { x: 0, v: 0 });            // exact sample — never the settled snap
  return { target: newTarget, x0: at.x, v0: at.v, t0Ms: tMs };
}

/**
 * A duration-based transition clock: progress u ∈ [0, 1] for a leg started at t0Ms with
 * durMs (the zone-fade / stage-grow / explode legs — pair with the theme's EASE curves).
 * durMs ≤ 0 (reduced motion) is INSTANT: u = 1 from the start. done ⟺ u === 1.
 */
export function transitionU(t0Ms: number, durMs: number, tMs: number): { u: number; done: boolean } {
  if (!Number.isFinite(t0Ms) || !Number.isFinite(durMs) || !Number.isFinite(tMs)) {
    throw new Error(`radial-anim: transitionU needs finite t0Ms/durMs/tMs (got ${t0Ms}, ${durMs}, ${tMs})`);
  }
  if (durMs <= 0) return { u: 1, done: true };
  const u = Math.min(1, Math.max(0, (tMs - t0Ms) / durMs));
  return { u, done: u === 1 };
}

/**
 * Per-item stagger for the funnel stage-grow: item i's transition clock starts at
 * t0Ms + i·stepMs. Returns the item's u/done at tMs (same reduced-motion contract).
 */
export function staggerU(t0Ms: number, durMs: number, stepMs: number, i: number, tMs: number): { u: number; done: boolean } {
  if (!(i >= 0) || !Number.isInteger(i)) throw new Error(`radial-anim: stagger index must be an integer ≥ 0 (got ${i})`);
  if (!Number.isFinite(stepMs) || stepMs < 0) throw new Error(`radial-anim: stepMs must be finite ≥ 0 (got ${stepMs})`);
  return transitionU(t0Ms + i * stepMs, durMs, tMs);
}
