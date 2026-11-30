// src/layout/soft-body.ts — the perimeter mass-spring ring: fixed step + closed-form settle
// (P-LM wave 1 · T1).
//
// DESIGN-liquid-layout-engine §5.1 (contract D6 — frame-rate independence) + §9 (corner grabs)
// + §12 (throw landing). A pane's LIQUID skin is a ring of N points on its rounded-rect
// perimeter, each spring-anchored to `rest[i]` (the current target rect) plus a neighbor
// tension term. DISPLAY-ONLY physics: nothing here ever enters the store (commit-at-release,
// §12) — the §22 isolation gate pins zero imports toward layout-model/store.
//
// Contract decisions this module pins:
//  · FIXED STEP h = 1/120 s via accumulator (Fiedler). The frame dt is CLAMPED to 4h BEFORE
//    accumulating — one move implements both « max 4 sous-pas par rAF » and « le reste est
//    jeté » (a capture hitch never detonates the trajectory). Render state =
//    lerp(prev, curr, acc/h) EXCEPT pinned verts, rendered at the RAW latest pointer sample
//    (the 1:1-under-the-hand guarantee).
//  · EXACT SCHEDULE INVARIANCE: substeps sample the pointer TIMELINE at the substep's simTime
//    (CAUSAL zero-order hold over the sample ring buffer — interpolating toward a future
//    sample would re-introduce schedule dependence; the velocity regression also only reads
//    samples ≤ simTime). The simulation is a pure function of (pointer timeline, consumed
//    time) — the same events under different frame schedules produce bit-identical substepped
//    states (§22 T2), not merely similar ones.
//  · Semi-implicit (symplectic) Euler with EXPONENTIAL damping `v *= exp(−2ζω·h)` — never
//    `(1−c·h)`, which goes negative past c·h > 1. Params are ω/ζ (+ neighbor ωn), NEVER the
//    redundant k/c/m triplet; only the preset map is public. The stability envelope is
//    asserted at creation on the WORST ring eigenmode: `sqrt(ω² + 4·ωn²)·h < 0.5` (the
//    neighbor Laplacian's largest eigenvalue is 4 — asserting on ω alone would pass tables
//    that explode through the tension term).
//  · Neighbor tension is the Laplacian RELATIVE TO THE REST SHAPE — the force vanishes
//    exactly on rest[], so rest is a true equilibrium (settle can be bit-exact).
//  · HARD PINS (w = 0): a grabbed vertex sits at `pointerAt(simTime) + (rest[i] − rest[anchor])`
//    with its VELOCITY IMPOSED from the windowed regression — at release the inherited velocity
//    is real, never stale force accumulation (no drive[] term exists). A corner grab pins the
//    whole corner ARC rigidly (chord preserved by construction — §9; k=2 is the small-N case,
//    nearest-vertex fallback guarantees k ≥ 1).
//  · Per-substep displacement clamp |Δp| ≤ max(cornerRadius, 2)/2 css px on UNPINNED verts —
//    the ring cannot fold/self-intersect under a violent drag (the 2 px floor keeps sharp
//    rects mobile; the SDF band upstairs stays invertible).
//  · PHASE SPLIT (the #1 lever): the ring is only INTEGRATED while grabbed. release(t) samples
//    (p, v) and every vertex rides the CLOSED-FORM damped oscillator toward rest[i] — all
//    three branches (under/critical/over-damped) — with optional radial phase delays
//    (traveling-wave flavor, §12 dock splash). The settle duration is computed at release
//    from the envelope decay; at t ≥ duration positions are COPIED from rest[] — BIT-EXACT,
//    so the texture→DOM crossfade cannot pop. While settling, rendering is a pure function
//    of t: zero per-frame integration.
//  · Re-grab MID-SETTLE resamples the closed form into live (p, v) — continuity, no pop
//    (§2bis resource continuity is the pool's job; state continuity is this module's).
//  · setRest(rect, radius, t) retargets by mode: grabbed → new rest + recomputed pin offsets
//    (§9: a resize updates the ring's rest); settling → resample state, re-release toward the
//    new rest; rest-mode → snap (the ring does not exist visually at rest — I-LM3).
//  · ZERO ALLOCATION per step/render: SoA Float64Array state, caller-provided output buffers
//    (a Float32Array view belongs to the display sink only), no wall-clock anywhere — every
//    time is injected (the timing linter stays green, goldens stay deterministic).
//  · `excite(vx, vy, t)` — impulse from the current state into a settle: the T8 ripple seam.

// Structurally identical to port.ts Rect, declared LOCALLY so this module carries ZERO imports
// and stays webworker-clean by construction (the capture-geometry.ts pattern): the corner-2D
// campaign made skin-renderer (worker-bundled via chrome-compositor) import cornerArcIndices
// from here, and port.ts type-pulls chart-render/geometry (Element/DOMStringMap — no such
// names under tsconfig.worker's lib:webworker). TS is structural: every existing caller
// passing a port.ts Rect still typechecks unchanged.
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

// ── Fixed step ────────────────────────────────────────────────────────────────────────────────

export const FIXED_STEP_S = 1 / 120;
export const FIXED_STEP_MS = 1000 / 120;
const MAX_SUBSTEPS = 4;

// ── Params & presets (ω/ζ only — §5.1) ────────────────────────────────────────────────────────

export interface SoftBodyParams {
  /** anchor pulsation, rad/s. */
  readonly omega: number;
  /** damping ratio (ζ < 1 under-, = 1 critically-, > 1 over-damped). */
  readonly zeta: number;
  /** neighbor-tension pulsation, rad/s (Laplacian relative to the rest shape). */
  readonly neighborOmega: number;
  /** traveling-wave settle: max per-vertex start delay, ms (0 = simultaneous). */
  readonly radialPhaseMs: number;
}

/** The public tuning surface (§5.1: « seule une preset-map par kind est publique »). */
export const SOFT_BODY_PRESETS: Readonly<Record<'default' | 'snappy' | 'gooey', SoftBodyParams>> = Object.freeze({
  default: Object.freeze({ omega: 18, zeta: 0.55, neighborOmega: 24, radialPhaseMs: 90 }),
  snappy: Object.freeze({ omega: 26, zeta: 0.9, neighborOmega: 20, radialPhaseMs: 40 }),
  gooey: Object.freeze({ omega: 12, zeta: 0.35, neighborOmega: 28, radialPhaseMs: 140 }),
});

/** The worst ring eigenmode's stability bound — exported so tests can sweep the (ω, h) grid. */
export function stabilityMargin(params: SoftBodyParams, hSeconds: number = FIXED_STEP_S): number {
  return Math.sqrt(params.omega * params.omega + 4 * params.neighborOmega * params.neighborOmega) * hSeconds;
}

// ── Rounded-rect perimeter geometry (pure) ────────────────────────────────────────────────────

export type Corner = 'nw' | 'ne' | 'se' | 'sw';

const clampRadius = (rect: Rect, r: number): number => Math.max(0, Math.min(r, rect.w / 2, rect.h / 2));

// Piecewise perimeter walk, clockwise, s = 0 at the START of the top edge (x + r, y).
// Order: top edge → NE arc → right edge → SE arc → bottom edge → SW arc → left edge → NW arc.
function perimeterPoint(rect: Rect, r: number, s: number, out: { x: number; y: number }): void {
  const w = rect.w;
  const h = rect.h;
  const edgeW = w - 2 * r;
  const edgeH = h - 2 * r;
  const arc = (Math.PI / 2) * r;
  let d = s;
  if (d < edgeW) { out.x = rect.x + r + d; out.y = rect.y; return; }
  d -= edgeW;
  if (d < arc) {
    const a = d / r;                                    // 0 → π/2, from north to east
    out.x = rect.x + w - r + Math.sin(a) * r;
    out.y = rect.y + r - Math.cos(a) * r;
    return;
  }
  d -= arc;
  if (d < edgeH) { out.x = rect.x + w; out.y = rect.y + r + d; return; }
  d -= edgeH;
  if (d < arc) {
    const a = d / r;
    out.x = rect.x + w - r + Math.cos(a) * r;
    out.y = rect.y + h - r + Math.sin(a) * r;
    return;
  }
  d -= arc;
  if (d < edgeW) { out.x = rect.x + w - r - d; out.y = rect.y + h; return; }
  d -= edgeW;
  if (d < arc) {
    const a = d / r;
    out.x = rect.x + r - Math.sin(a) * r;
    out.y = rect.y + h - r + Math.cos(a) * r;
    return;
  }
  d -= arc;
  if (d < edgeH) { out.x = rect.x; out.y = rect.y + h - r - d; return; }
  d -= edgeH;
  {
    // r = 0 only reaches here on a FULLY degenerate 0×0 rect (perimeter 0, every s = 0):
    // collapse gracefully onto the corner instead of minting 0/0 = NaN — the solver's
    // gutter-starved allocations legitimately emit zero rects (§10.1 clamp).
    const a = r > 0 ? Math.min(d, arc) / r : 0;
    out.x = rect.x + r - Math.cos(a) * r;
    out.y = rect.y + r - Math.sin(a) * r;
  }
}

/** Sample N rest positions on the rounded-rect perimeter (uniform by arc length, clockwise,
 *  starting at the top edge). Pure; writes into the caller's arrays. */
export function ringRestPositions(rect: Rect, cornerRadius: number, n: number, outX: Float64Array, outY: Float64Array): void {
  const r = clampRadius(rect, cornerRadius);
  const perimeter = 2 * (rect.w - 2 * r) + 2 * (rect.h - 2 * r) + 2 * Math.PI * r;
  const pt = { x: 0, y: 0 };
  for (let i = 0; i < n; i++) {
    perimeterPoint(rect, r, (perimeter * i) / n, pt);
    outX[i] = pt.x;
    outY[i] = pt.y;
  }
}

/** The ring indices lying on `corner`'s arc (≥ 1: nearest-vertex fallback when the radius is
 *  too small for any sample to land on the arc). The grab pins this arc RIGIDLY (§9). */
export function cornerArcIndices(rect: Rect, cornerRadius: number, n: number, corner: Corner): number[] {
  const r = clampRadius(rect, cornerRadius);
  const edgeW = rect.w - 2 * r;
  const edgeH = rect.h - 2 * r;
  const arc = (Math.PI / 2) * r;
  const perimeter = 2 * edgeW + 2 * edgeH + 2 * Math.PI * r;
  const starts: Record<Corner, number> = {
    ne: edgeW,
    se: edgeW + arc + edgeH,
    sw: edgeW + arc + edgeH + arc + edgeW,
    nw: edgeW + arc + edgeH + arc + edgeW + arc + edgeH,
  };
  const s0 = starts[corner];
  const s1 = s0 + arc;
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const s = (perimeter * i) / n;
    if (s >= s0 && s < s1) out.push(i);
  }
  if (out.length > 0) return out;
  // Fallback k = 1: the vertex nearest the corner point.
  const cx = corner === 'nw' || corner === 'sw' ? rect.x : rect.x + rect.w;
  const cy = corner === 'nw' || corner === 'ne' ? rect.y : rect.y + rect.h;
  let best = 0;
  let bestD = Infinity;
  const pt = { x: 0, y: 0 };
  for (let i = 0; i < n; i++) {
    perimeterPoint(rect, r, (perimeter * i) / n, pt);
    const d = (pt.x - cx) * (pt.x - cx) + (pt.y - cy) * (pt.y - cy);
    if (d < bestD) { bestD = d; best = i; }
  }
  return [best];
}

// ── Velocity tracker (windowed least-squares — Android model) + throw landing ────────────────

const TRACKER_CAPACITY = 32;

export interface VelocityTracker {
  addSample(x: number, y: number, tMs: number): void;
  /** LSQ velocity in px/s over samples within [tMs − windowMs, tMs] (never the last two).
   *  ⚠ returns a REUSED buffer (zero-alloc): consume before the next call, never retain. */
  velocityAt(tMs: number): { vx: number; vy: number };
  /** CAUSAL pointer position at tMs: the latest sample AT-OR-BEFORE tMs (zero-order hold —
   *  schedule invariance forbids any lookahead into samples the sim time has not reached).
   *  ⚠ returns a REUSED buffer (zero-alloc): consume before the next call, never retain. */
  positionAt(tMs: number): { x: number; y: number };
  latest(): { x: number; y: number; tMs: number } | null;
  reset(): void;
}

export function createVelocityTracker(windowMs = 100): VelocityTracker {
  const xs = new Float64Array(TRACKER_CAPACITY);
  const ys = new Float64Array(TRACKER_CAPACITY);
  const ts = new Float64Array(TRACKER_CAPACITY);
  let head = 0;                                        // next write slot
  let count = 0;
  const vOut = { vx: 0, vy: 0 };
  const pOut = { x: 0, y: 0 };

  const at = (j: number): number => (head - count + j + TRACKER_CAPACITY * 2) % TRACKER_CAPACITY;

  return {
    addSample(x, y, tMs) {
      xs[head] = x; ys[head] = y; ts[head] = tMs;
      head = (head + 1) % TRACKER_CAPACITY;
      if (count < TRACKER_CAPACITY) count += 1;
    },
    velocityAt(tMs) {
      // LSQ slope over samples in the window ending at tMs (only samples ≤ tMs — schedule
      // invariance requires the estimate to be a function of the timeline, not the caller).
      let n = 0, st = 0, sx = 0, sy = 0, stt = 0, stx = 0, sty = 0;
      for (let j = 0; j < count; j++) {
        const k = at(j);
        const t = ts[k];
        if (t > tMs || t < tMs - windowMs) continue;
        const tt = (t - tMs) / 1000;                   // seconds, centered at tMs (conditioning)
        n += 1; st += tt; sx += xs[k]; sy += ys[k];
        stt += tt * tt; stx += tt * xs[k]; sty += tt * ys[k];
      }
      const denom = n * stt - st * st;
      if (n < 2 || Math.abs(denom) < 1e-12) { vOut.vx = 0; vOut.vy = 0; return vOut; }
      vOut.vx = (n * stx - st * sx) / denom;
      vOut.vy = (n * sty - st * sy) / denom;
      return vOut;
    },
    positionAt(tMs) {
      if (count === 0) { pOut.x = 0; pOut.y = 0; return pOut; }
      const first = at(0);
      if (tMs < ts[first]) { pOut.x = xs[first]; pOut.y = ys[first]; return pOut; }
      // Causal zero-order hold: the newest sample with t ≤ tMs. Interpolating toward a FUTURE
      // sample would make the value depend on how far ahead the caller happens to have fed the
      // buffer — exactly the schedule dependence the invariance contract forbids.
      for (let j = count - 1; j >= 0; j--) {
        const k = at(j);
        if (ts[k] <= tMs) { pOut.x = xs[k]; pOut.y = ys[k]; return pOut; }
      }
      pOut.x = xs[first]; pOut.y = ys[first];
      return pOut;
    },
    latest() {
      if (count === 0) return null;
      const k = at(count - 1);
      return { x: xs[k], y: ys[k], tMs: ts[k] };
    },
    reset() { head = 0; count = 0; },
  };
}

/** The §12 throw landing, closed form: p_land = p0 + clamp(v0/λ, maxGlide) — the glide vector's
 *  NORM is capped at maxGlide px. λ in s⁻¹ (≈ 2, UIScrollView class); pure, palier-2's input. */
export function glideLanding(
  p0: { x: number; y: number }, v0: { vx: number; vy: number }, lambda: number, maxGlide: number,
): { x: number; y: number } {
  let gx = v0.vx / lambda;
  let gy = v0.vy / lambda;
  const norm = Math.hypot(gx, gy);
  if (norm > maxGlide && norm > 0) {
    const k = maxGlide / norm;
    gx *= k;
    gy *= k;
  }
  return { x: p0.x + gx, y: p0.y + gy };
}

// ── The ring ──────────────────────────────────────────────────────────────────────────────────

export type SoftBodyMode = 'rest' | 'grabbed' | 'settling';

export interface SoftBodyOptions {
  readonly rect: Rect;
  readonly cornerRadius: number;
  /** ring size (16-32 by design; default 32). */
  readonly pointCount?: number;
  readonly params?: SoftBodyParams;
}

export interface SoftBodyRing {
  readonly pointCount: number;
  mode(): SoftBodyMode;
  /** pin `indices` rigidly (offsets from `anchorIndex`'s rest) to the pointer; starts the sim.
   *  Re-grabbing mid-settle resamples the closed form — continuity, no pop. */
  grab(indices: readonly number[], anchorIndex: number, x: number, y: number, tMs: number): void;
  /** feed a pointer sample (position timeline + velocity window). */
  movePointer(x: number, y: number, tMs: number): void;
  /** advance the fixed-step sim by a frame's dt (grabbed mode only; no-op otherwise). */
  step(frameDtMs: number): void;
  /** release the grab: sample (p, v), ride the closed form toward rest — returns the settle
   *  duration in ms (0 when already at rest). */
  release(tMs: number): number;
  /** impulse from the CURRENT state into a settle (the T8 ripple seam). `waveOriginIndex`
   *  recenters the radial traveling wave; omitted, the origin is STICKY — the last one set
   *  (a grab's anchor, a prior excite's origin, or vertex 0 initially). */
  excite(vx: readonly number[] | Float64Array, vy: readonly number[] | Float64Array, tMs: number, waveOriginIndex?: number): number;
  /** retarget the ring (resize §9): grabbed = new rest + offsets; settling = resample and
   *  re-release toward the new rest; rest = snap. */
  setRest(rect: Rect, cornerRadius: number, tMs: number): void;
  /** P6 S1 — the live-drag LAG BUDGET: pull every FREE vertex to ≤ maxLag css px of its rest
   *  (pins ride the raw pointer 1:1 and are never corrected). A REAL drag re-targets the rest
   *  by hundreds of px in a few frames (the fixture's 30 Hz replay never does) and the free
   *  ring then spring-chases the WHOLE distance — a transient |δ| ≈ drag length that sits far
   *  outside the sealed field envelope (corner-2d ≤ ~140 dev px) and detaches the band from
   *  its DOM box (§5.4 law: the pane follows the hand 1:1, only the SKIN breathes). The cap
   *  is DORMANT while the lag stays under budget — the sealed slow-drag goldens are
   *  byte-identical — and hard-caps the trail on fast drags. `px` AND `prev` are clamped
   *  INDEPENDENTLY onto the shell (the render path lerps prev→px — a convex combination of
   *  two in-shell points is in-shell, so the PACKED δ is bounded strictly); `vx/vy` stay
   *  untouched and the springs keep closing the residual. Called by the session at its tick
   *  site (post-step, pre-pack). Grabbed-mode only. */
  capLag(maxLag: number): void;
  /** interleaved [x0, y0, x1, y1, …] render positions at tMs — lerp(prev, curr, acc/h) for
   *  free verts, RAW latest pointer for pinned ones, closed form while settling, rest at rest.
   *  Writes 2·pointCount numbers into `out` (f64 or the display sink's f32). */
  writeRenderPositions(out: Float64Array | Float32Array, tMs: number): void;
  /** PURE completion query: true at rest, or once a settle passed its duration (the ring is
   *  then inert — rendering writes rest[] bit-exact; the effect layer releases it). */
  isSettled(tMs: number): boolean;
  settleDurationMs(): number;
  pinnedIndices(): number[];
  /** diagnostics/tests: raw substepped state (no interpolation). */
  readState(px: Float64Array, py: Float64Array, vx: Float64Array, vy: Float64Array): void;
  readRest(outX: Float64Array, outY: Float64Array): void;
}

export function createSoftBody(opts: SoftBodyOptions): SoftBodyRing {
  const n = opts.pointCount ?? 32;
  if (!Number.isInteger(n) || n < 8 || n > 64) throw new Error(`soft-body: pointCount ${n} out of [8, 64]`);
  const params = opts.params ?? SOFT_BODY_PRESETS.default;
  const margin = stabilityMargin(params);
  if (!(margin < 0.5)) {
    throw new Error(`soft-body: unstable params — sqrt(ω² + 4ωn²)·h = ${margin.toFixed(3)} ≥ 0.5`);
  }
  if (!(params.zeta > 0) || !Number.isFinite(params.zeta)) throw new Error(`soft-body: invalid zeta ${params.zeta}`);
  if (!(params.omega > 0) || !Number.isFinite(params.omega)) throw new Error(`soft-body: invalid omega ${params.omega}`);
  if (!(params.neighborOmega >= 0) || !Number.isFinite(params.neighborOmega)) throw new Error(`soft-body: invalid neighborOmega ${params.neighborOmega}`);
  if (!(params.radialPhaseMs >= 0) || !Number.isFinite(params.radialPhaseMs)) throw new Error(`soft-body: invalid radialPhaseMs ${params.radialPhaseMs}`);

  const h = FIXED_STEP_S;
  const omega2 = params.omega * params.omega;
  const nOmega2 = params.neighborOmega * params.neighborOmega;
  const dampFactor = Math.exp(-2 * params.zeta * params.omega * h);

  // SoA state (all preallocated — zero alloc per step/render).
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const vx = new Float64Array(n);
  const vy = new Float64Array(n);
  const prevX = new Float64Array(n);
  const prevY = new Float64Array(n);
  const restX = new Float64Array(n);
  const restY = new Float64Array(n);
  const accX = new Float64Array(n);
  const accY = new Float64Array(n);
  const pinned = new Uint8Array(n);
  const pinOffX = new Float64Array(n);
  const pinOffY = new Float64Array(n);
  // Closed-form settle coefficients (per vertex, per axis) + traveling-wave delays.
  const setAX = new Float64Array(n);
  const setAY = new Float64Array(n);
  const setBX = new Float64Array(n);
  const setBY = new Float64Array(n);
  const delayMs = new Float64Array(n);

  let mode: SoftBodyMode = 'rest';
  let clampStep = 0;
  let accS = 0;                                        // fixed-step accumulator, seconds
  let simTimeMs = 0;                                   // the sim clock (pointer-timeline domain)
  let anchor = 0;
  let waveOrigin = 0;                                  // radial-wave origin (anchor, or excite's)
  let releaseT0 = 0;
  let settleDuration = 0;
  // Raw latest pointer, mirrored locally: the render hot path must not allocate (tracker
  // .latest() returns a fresh object — fine per release, banned per frame).
  let lastPtrX = 0;
  let lastPtrY = 0;
  let hasPointer = false;
  const tracker = createVelocityTracker(100);

  const applyRest = (rect: Rect, cornerRadius: number): void => {
    ringRestPositions(rect, cornerRadius, n, restX, restY);
    clampStep = Math.max(clampRadius(rect, cornerRadius), 2) / 2;
  };
  applyRest(opts.rect, opts.cornerRadius);
  px.set(restX); py.set(restY);
  prevX.set(restX); prevY.set(restY);

  // ── closed-form oscillator (all three damping branches) ────────────────────────────────────
  const zeta = params.zeta;
  const w0 = params.omega;
  const isCritical = Math.abs(zeta - 1) < 1e-6;
  const wd = zeta < 1 ? w0 * Math.sqrt(1 - zeta * zeta) : 0;
  const sOver = zeta > 1 ? Math.sqrt(zeta * zeta - 1) : 0;
  const r1 = -w0 * (zeta - sOver);                     // slow pole (overdamped)
  const r2 = -w0 * (zeta + sOver);

  /** u(t) for one axis, from coefficients A (=u0) and B (branch-specific second coefficient). */
  const settleU = (a: number, b: number, t: number): number => {
    if (isCritical) return (a + b * t) * Math.exp(-w0 * t);
    if (zeta < 1) return Math.exp(-zeta * w0 * t) * (a * Math.cos(wd * t) + b * Math.sin(wd * t));
    const c1 = b;                                      // overdamped: b holds C1, a holds u0
    const c2 = a - c1;
    return c1 * Math.exp(r1 * t) + c2 * Math.exp(r2 * t);
  };
  /** store per-axis coefficients from (u0, v0) into (A, B) per the active branch. */
  const settleCoef = (u0: number, v0: number): number => {
    if (isCritical) return v0 + w0 * u0;               // B = C
    if (zeta < 1) return (v0 + zeta * w0 * u0) / wd;   // B
    return (v0 - r2 * u0) / (r1 - r2);                 // B = C1
  };

  // The settle switch must be INVISIBLE: at t = duration the render swaps to rest[] verbatim,
  // so the residual there has to sit under EPS. The bound is derived from the ACTUAL closed-
  // form coefficients per branch (a loose « |u| + |v|/ω » heuristic under-estimated critical
  // and near-critical releases by an order of magnitude — review-caught):
  //  · under-damped:  |u(t)| ≤ e^(−ζωt)·√(Ax²+Bx²+Ay²+By²)            → exact ln crossing
  //  · critical:      |u(t)| ≤ (|A| + |C|t)·e^(−ωt)                    → no closed form
  //    (Lambert W) — deterministic bisection past the envelope's peak
  //  · over-damped:   |u(t)| ≤ (|C1| + |C2|)·e^(r1·t)  (r1 = slow pole) → exact ln crossing
  const EPS_PX = 0.05;
  const envelopeTimeS = (ax: number, bx: number, ay: number, by: number): number => {
    if (zeta < 1) {
      const r = Math.hypot(ax, bx, ay, by);
      return r <= EPS_PX ? 0 : Math.log(r / EPS_PX) / (zeta * w0);
    }
    if (isCritical) {
      const ra = Math.hypot(ax, ay);
      const rc = Math.hypot(bx, by);                   // B holds C in this branch
      const env = (t: number): number => (ra + rc * t) * Math.exp(-w0 * t);
      const tPeak = rc > 0 ? Math.max(0, 1 / w0 - ra / rc) : 0;
      if (env(tPeak) <= EPS_PX) return 0;              // never exceeds EPS anywhere
      let hi = Math.max(tPeak, 1 / w0);
      while (env(hi) > EPS_PX && hi < 600) hi *= 2;
      let lo = tPeak;
      for (let k = 0; k < 60; k++) {
        const mid = (lo + hi) / 2;
        if (env(mid) > EPS_PX) lo = mid; else hi = mid;
      }
      return hi;
    }
    const rc1 = Math.hypot(bx, by);                    // B holds C1
    const rc2 = Math.hypot(ax - bx, ay - by);          // C2 = A − C1, per axis
    const r = rc1 + rc2;
    return r <= EPS_PX ? 0 : Math.log(r / EPS_PX) / (w0 * (zeta - sOver));
  };

  const beginSettle = (tMs: number): number => {
    releaseT0 = tMs;
    // Traveling wave: delay grows with rest-distance from the wave origin's rest position.
    let maxDist = 0;
    if (params.radialPhaseMs > 0) {
      for (let i = 0; i < n; i++) {
        const d = Math.hypot(restX[i] - restX[waveOrigin], restY[i] - restY[waveOrigin]);
        delayMs[i] = d;
        if (d > maxDist) maxDist = d;
      }
    }
    let maxEndS = 0;
    for (let i = 0; i < n; i++) {
      const ux = px[i] - restX[i];
      const uy = py[i] - restY[i];
      setAX[i] = ux;
      setAY[i] = uy;
      setBX[i] = settleCoef(ux, vx[i]);
      setBY[i] = settleCoef(uy, vy[i]);
      delayMs[i] = params.radialPhaseMs > 0 && maxDist > 0 ? (delayMs[i] / maxDist) * params.radialPhaseMs : 0;
      const e = envelopeTimeS(setAX[i], setBX[i], setAY[i], setBY[i]);
      const endS = e > 0 ? e + delayMs[i] / 1000 : 0;  // a still vertex contributes no wave delay
      if (endS > maxEndS) maxEndS = endS;
    }
    if (maxEndS <= 0) {
      mode = 'rest';
      px.set(restX); py.set(restY);
      vx.fill(0); vy.fill(0);
      settleDuration = 0;
      return 0;
    }
    settleDuration = maxEndS * 1000;
    mode = 'settling';
    return settleDuration;
  };

  const sampleSettleInto = (tMs: number): void => {
    // Resample the closed form into live (p, v) — used by re-grab and setRest-while-settling.
    const dt = 1e-4;                                   // forward-difference velocity, seconds (u(t+dt)−u(t))/dt
    for (let i = 0; i < n; i++) {
      const t = Math.max(0, (tMs - releaseT0 - delayMs[i]) / 1000);
      const uX = settleU(setAX[i], setBX[i], t);
      const uY = settleU(setAY[i], setBY[i], t);
      const uX2 = settleU(setAX[i], setBX[i], t + dt);
      const uY2 = settleU(setAY[i], setBY[i], t + dt);
      px[i] = restX[i] + uX;
      py[i] = restY[i] + uY;
      vx[i] = (uX2 - uX) / dt;
      vy[i] = (uY2 - uY) / dt;
    }
    prevX.set(px); prevY.set(py);
  };

  const substep = (): void => {
    simTimeMs += FIXED_STEP_MS;
    prevX.set(px); prevY.set(py);
    // forces on free verts: anchor spring + neighbor Laplacian relative to the rest shape.
    for (let i = 0; i < n; i++) {
      const iPrev = i === 0 ? n - 1 : i - 1;
      const iNext = i === n - 1 ? 0 : i + 1;
      const lapX = (px[iPrev] + px[iNext] - 2 * px[i]) - (restX[iPrev] + restX[iNext] - 2 * restX[i]);
      const lapY = (py[iPrev] + py[iNext] - 2 * py[i]) - (restY[iPrev] + restY[iNext] - 2 * restY[i]);
      accX[i] = omega2 * (restX[i] - px[i]) + nOmega2 * lapX;
      accY[i] = omega2 * (restY[i] - py[i]) + nOmega2 * lapY;
    }
    const pointer = tracker.positionAt(simTimeMs);
    const pointerV = tracker.velocityAt(simTimeMs);
    for (let i = 0; i < n; i++) {
      if (pinned[i] === 1) {
        px[i] = pointer.x + pinOffX[i];
        py[i] = pointer.y + pinOffY[i];
        vx[i] = pointerV.vx;
        vy[i] = pointerV.vy;
        continue;
      }
      vx[i] = (vx[i] + accX[i] * h) * dampFactor;
      vy[i] = (vy[i] + accY[i] * h) * dampFactor;
      let dx = vx[i] * h;
      let dy = vy[i] * h;
      const d = Math.hypot(dx, dy);
      if (d > clampStep) {
        const k = clampStep / d;
        dx *= k;
        dy *= k;
        vx[i] = dx / h;                                // the clamp is physical: velocity follows
        vy[i] = dy / h;
      }
      px[i] += dx;
      py[i] += dy;
    }
  };

  return {
    pointCount: n,
    mode: () => mode,

    grab(indices, anchorIndex, x, y, tMs) {
      if (indices.length === 0) throw new Error('soft-body: grab with no indices');
      if (!indices.includes(anchorIndex)) throw new Error('soft-body: anchorIndex must be one of the grabbed indices');
      for (const i of indices) {
        if (!Number.isInteger(i) || i < 0 || i >= n) throw new Error(`soft-body: grab index ${i} out of range`);
      }
      if (mode === 'settling') sampleSettleInto(tMs);  // continuity: resume from the animated state
      if (mode === 'rest') { px.set(restX); py.set(restY); vx.fill(0); vy.fill(0); prevX.set(px); prevY.set(py); }
      mode = 'grabbed';
      anchor = anchorIndex;
      waveOrigin = anchorIndex;
      pinned.fill(0);
      for (const i of indices) {
        pinned[i] = 1;
        pinOffX[i] = restX[i] - restX[anchorIndex];
        pinOffY[i] = restY[i] - restY[anchorIndex];
      }
      tracker.reset();
      tracker.addSample(x, y, tMs);
      lastPtrX = x;
      lastPtrY = y;
      hasPointer = true;
      simTimeMs = tMs;
      accS = 0;
    },

    movePointer(x, y, tMs) {
      tracker.addSample(x, y, tMs);
      lastPtrX = x;
      lastPtrY = y;
      hasPointer = true;
    },

    step(frameDtMs) {
      if (mode !== 'grabbed') return;
      if (!(frameDtMs >= 0) || !Number.isFinite(frameDtMs)) throw new Error(`soft-body: invalid frame dt ${frameDtMs}`);
      // dt clamped to 4h BEFORE accumulating — max 4 substeps, the rest is DROPPED (D6).
      accS += Math.min(frameDtMs / 1000, MAX_SUBSTEPS * h);
      while (accS >= h) {
        substep();
        accS -= h;
      }
    },

    release(tMs) {
      if (mode !== 'grabbed') return 0;
      const v = tracker.velocityAt(tMs);
      // Snap the sim to the RENDERED state before sampling the settle: free verts were shown
      // at lerp(prev, curr, acc/h) — settling from the un-lerped substep state would pop by up
      // to one clamp step. The crossfade contract (§5.4) forbids exactly that pop.
      const alpha = Math.min(1, accS / h);
      for (let i = 0; i < n; i++) {
        if (pinned[i] === 1) {
          const bx = hasPointer ? lastPtrX : px[i] - pinOffX[i];
          const by = hasPointer ? lastPtrY : py[i] - pinOffY[i];
          px[i] = bx + pinOffX[i];
          py[i] = by + pinOffY[i];
          vx[i] = v.vx;
          vy[i] = v.vy;
        } else {
          px[i] = prevX[i] + (px[i] - prevX[i]) * alpha;
          py[i] = prevY[i] + (py[i] - prevY[i]) * alpha;
        }
      }
      accS = 0;
      pinned.fill(0);
      return beginSettle(tMs);
    },

    excite(exVx, exVy, tMs, waveOriginIndex) {
      if (exVx.length !== n || exVy.length !== n) throw new Error(`soft-body: excite expects ${n} velocities`);
      if (mode === 'grabbed') throw new Error('soft-body: excite while grabbed (the pin is the only drive)');
      if (waveOriginIndex !== undefined) {
        if (!Number.isInteger(waveOriginIndex) || waveOriginIndex < 0 || waveOriginIndex >= n) {
          throw new Error(`soft-body: excite waveOriginIndex ${waveOriginIndex} out of range`);
        }
        waveOrigin = waveOriginIndex;                  // the ripple names its own wave origin (T8)
      }
      if (mode === 'settling') sampleSettleInto(tMs);
      for (let i = 0; i < n; i++) {
        vx[i] += exVx[i];
        vy[i] += exVy[i];
      }
      return beginSettle(tMs);
    },

    setRest(rect, cornerRadius, tMs) {
      if (mode === 'settling') sampleSettleInto(tMs);
      applyRest(rect, cornerRadius);
      if (mode === 'rest') {
        px.set(restX); py.set(restY);
        prevX.set(restX); prevY.set(restY);
        return;
      }
      if (mode === 'grabbed') {
        for (let i = 0; i < n; i++) {
          if (pinned[i] === 1) {
            pinOffX[i] = restX[i] - restX[anchor];
            pinOffY[i] = restY[i] - restY[anchor];
          }
        }
        return;
      }
      beginSettle(tMs);                                // settling: re-release toward the new rest
    },

    capLag(maxLag) {
      if (mode !== 'grabbed' || !(maxLag > 0) || !Number.isFinite(maxLag)) return;
      // px AND prev are clamped INDEPENDENTLY onto the maxLag shell: the render path lerps
      // prev→px, and a merely-shifted prev could sit outside the CURRENT rest's shell after
      // a re-target — the lerp (a convex combination of two in-shell points) is then bounded
      // by construction, so what gets packed never exceeds the budget, strictly.
      for (let i = 0; i < n; i++) {
        if (pinned[i] === 1) continue;                 // pins sit at pointer + offset — 1:1 under the hand
        const dx = px[i] - restX[i], dy = py[i] - restY[i];
        const d = Math.hypot(dx, dy);
        if (d > maxLag) {
          const s = maxLag / d;
          px[i] = restX[i] + dx * s; py[i] = restY[i] + dy * s;
        }
        const ex = prevX[i] - restX[i], ey = prevY[i] - restY[i];
        const e = Math.hypot(ex, ey);
        if (e > maxLag) {
          const s = maxLag / e;
          prevX[i] = restX[i] + ex * s; prevY[i] = restY[i] + ey * s;
        }
      }
    },

    writeRenderPositions(out, tMs) {
      if (mode === 'rest') {
        for (let i = 0; i < n; i++) { out[2 * i] = restX[i]; out[2 * i + 1] = restY[i]; }
        return;
      }
      if (mode === 'grabbed') {
        const alpha = Math.min(1, accS / h);
        for (let i = 0; i < n; i++) {
          if (pinned[i] === 1 && hasPointer) {
            out[2 * i] = lastPtrX + pinOffX[i];        // RAW pointer — 1:1 under the hand
            out[2 * i + 1] = lastPtrY + pinOffY[i];    // (ring-local mirror: zero alloc here)
          } else {
            out[2 * i] = prevX[i] + (px[i] - prevX[i]) * alpha;
            out[2 * i + 1] = prevY[i] + (py[i] - prevY[i]) * alpha;
          }
        }
        return;
      }
      const since = tMs - releaseT0;
      // 1e-6 ms slack: (t0 + duration) − t0 can undershoot duration by one ulp (float
      // associativity) — the caller-facing contract « settled at t0 + settleDurationMs() »
      // must hold exactly.
      if (since >= settleDuration - 1e-6) {
        for (let i = 0; i < n; i++) { out[2 * i] = restX[i]; out[2 * i + 1] = restY[i]; }
        return;                                        // BIT-EXACT rest — the crossfade cannot pop
      }
      for (let i = 0; i < n; i++) {
        const t = Math.max(0, (since - delayMs[i]) / 1000);
        out[2 * i] = restX[i] + settleU(setAX[i], setBX[i], t);
        out[2 * i + 1] = restY[i] + settleU(setAY[i], setBY[i], t);
      }
    },

    // PURE query — no state commit. Past the duration the ring stays in an INERT 'settling'
    // (rendering writes rest[] bit-exact, nothing integrates); grab/setRest/excite resample
    // cleanly from it. The effect layer releases the ring to the pool on this signal.
    isSettled(tMs) {
      if (mode === 'rest') return true;
      return mode === 'settling' && tMs - releaseT0 >= settleDuration - 1e-6;   // same ulp slack
    },

    settleDurationMs: () => settleDuration,
    pinnedIndices: () => {
      const out: number[] = [];
      for (let i = 0; i < n; i++) if (pinned[i] === 1) out.push(i);
      return out;
    },
    readState(outPx, outPy, outVx, outVy) {
      outPx.set(px); outPy.set(py); outVx.set(vx); outVy.set(vy);
    },
    readRest(outX, outY) {
      outX.set(restX); outY.set(restY);
    },
  };
}
