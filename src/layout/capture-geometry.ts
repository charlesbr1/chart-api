// src/layout/capture-geometry.ts — the DOM-FREE core of the capture contract: the geometry
// types (CaptureRect, MeasuredBox) + the §16 pool-policy arithmetic, extracted VERBATIM from
// the sealed capture-replay.ts (L2 review-1 rider, mechanical — capture-replay re-exports the
// whole surface so every existing consumer is untouched).
//
// WHY THIS FILE EXISTS: the palier-3 GPU flank runs part of the capture pipeline INSIDE the
// chart render worker (substrate-texture station, chrome compositor — checked under
// tsconfig.worker.json, lib:webworker, NO dom). capture-replay.ts itself is main-thread-shaped:
// its paint half types against CanvasRenderingContext2D/CanvasImageSource and its controller
// pulls effect-runtime → port → chart-render/geometry (Element/DOMStringMap) — none of which
// exist under lib:webworker. Any worker-side module importing capture-replay for a mere
// `bucketBytes` would drag that whole DOM-typed graph into the worker program and break
// `npm run typecheck:worker`. This file is the shared floor both sides import: ZERO imports,
// ZERO ambient types — webworker-clean by construction.

// ── Geometry (device px) ───────────────────────────────────────────────────────────────────────

export interface CaptureRect {
  readonly x: number; readonly y: number;
  readonly w: number; readonly h: number;
}

/** One §5.2 rigid content box of a snapshot (top-level content, capture-origin-relative). */
export interface MeasuredBox {
  readonly id: string;
  readonly rectDev: CaptureRect;
  readonly anchorDev: { readonly x: number; readonly y: number };
}

// ── Pool policy (§16 — pure arithmetic; the controller applies it) ────────────────────────────

export const POOL_GRAIN = 64;
export const DEFAULT_MAX_CAPTURE_SIDE = 2048;
export const DEFAULT_MAX_ENTRIES = 6;
export const DEFAULT_MAX_BYTES = 64 << 20;
/** B2-measured (results/b2-cadence.json): full recapture cycle p50 3.6 ms / p95 5.2 ms on a
 *  648×528 pane — 30 Hz holds with ×6 headroom for cap-sized panes; per-pane 60 Hz stays a
 *  consumer call (minRecaptureMs + budget) on measured small panes. Was 1000/15 pre-evidence. */
export const DEFAULT_MIN_RECAPTURE_MS = 1000 / 30;
export const DEFAULT_RELEASE_AFTER_MS = 250;

/** Ceil to the 64-px grain (never pow2 — §16). Throws on a non-positive/non-finite size. */
export function poolBucket(px: number): number {
  if (!Number.isFinite(px) || px <= 0) throw new Error(`capture-geometry: poolBucket(${px})`);
  return Math.max(POOL_GRAIN, Math.ceil(px / POOL_GRAIN) * POOL_GRAIN);
}

/** Pool key: per-pane (capture continuity) × per-bucket (a resize to a new bucket is a new
 *  resource; the old one dies by its own release timer). */
export function poolKey(paneId: string, bw: number, bh: number): string {
  return `capture:${paneId}:${bw}x${bh}`;
}

/** UV subrect of the payload inside its bucket texture (top-left anchored). */
export function uvRect(w: number, h: number, bw: number, bh: number):
{ readonly u0: number; readonly v0: number; readonly u1: number; readonly v1: number } {
  if (w <= 0 || h <= 0 || w > bw || h > bh) throw new Error(`capture-geometry: uvRect(${w},${h},${bw},${bh})`);
  return { u0: 0, v0: 0, u1: w / bw, v1: h / bh };
}

/** §16 long-side cap: the uniform downscale (≤ 1) applied at capture time. */
export function captureScale(wDev: number, hDev: number, maxSide: number): number {
  const long = Math.max(wDev, hDev);
  return long <= maxSide ? 1 : maxSide / long;
}

export function bucketBytes(bw: number, bh: number): number { return bw * bh * 4; }
