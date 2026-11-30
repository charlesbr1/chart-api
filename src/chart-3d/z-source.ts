// src/chart-3d/z-source.ts — PURE normalization core for the 3D candle Z-depth. Turns a per-bar
// indicator series (volume column, MACD-hist, RSI, …) into per-candle EXTRUSION LENGTHS in pixels:
// each candle box is anchored at the price plane (z=0) and grows OUT toward the viewer by an amount
// proportional to the (normalized) indicator — so a high-indicator bar is a long deep box, a low one
// is shallow (the depth IS the value, not a fixed-thickness box shifted in z). The fetching + the
// {arr,len,ok} window contract live in the integration layer (mode3d / indicators-host); this module
// is the maths, fully NaN-safe and node-tested (z-source.test.mjs).
//
// Three normalization modes, auto-picked from the registry def, overridable by the user. u is the
// LENGTH fraction of the depth budget Zspan:
//   signed   (paneScale 'auto-absmax': MACD-hist, ROC, AO) — u=clamp(v/max|v|,−1,1): SIGN KEPT, so
//             a positive value extrudes toward the viewer, a negative one BEHIND the plane (divergence
//             direction reads as front/back), neutral ⇒ flat on the plane.
//   bounded  (paneScale 'fixed' + paneRange [lo,hi]: RSI, %B) — u=clamp((v−lo)/(hi−lo),0,1): the full
//             range maps to length (lo ⇒ shallow, hi ⇒ deep).
//   unsigned (volume, ATR, anything strictly-positive / heavy-tailed) — u=sqrt((v−lo)/(hi−lo)) ∈[0,1]
//             (the sqrt tames volume's heavy tail so one spike doesn't flatten all the rest).
//
// NaN safety (design H4): every non-finite input maps to u=0 (the bar sits flat on the plane, no
// glitch); extrema skip non-finite; a degenerate spread (all-NaN / max==min / max|v|==0) yields all-0
// → a graceful tilted-but-flat plane (an explicit branch, never a divide-by-zero).

export const NORM_SIGNED = 'signed';
export const NORM_BOUNDED = 'bounded';
export const NORM_UNSIGNED = 'unsigned';

type NormMode = 'signed' | 'bounded' | 'unsigned';

/** The extrema a normalization mode needs (variant by mode; absent fields per branch). ok=false ⇒
 * degenerate (no finite data, or a zero spread) ⇒ normalize flattens to u=0. */
export interface Extrema { mode: string; absMax?: number; lo?: number; hi?: number; ok: boolean; }

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * Auto-pick a normalization mode from a registry indicator def (or null for volume / unknown).
 */
export function autoNormMode(def: { paneScale?: string, paneRange?: number[] } | null): NormMode {
  if (!def) return NORM_UNSIGNED;                                   // volume / passthrough / unknown
  if (def.paneScale === 'fixed' && Array.isArray(def.paneRange) && def.paneRange.length === 2) return NORM_BOUNDED;
  if (def.paneScale === 'auto-absmax') return NORM_SIGNED;
  return NORM_UNSIGNED;
}

/**
 * Compute the extrema a mode needs, over the FINITE values of `arr` (non-finite skipped). For
 * 'bounded', the registry paneRange wins when provided (a fixed axis), else falls back to the data.
 *   ok=false ⇒ degenerate (no finite data, or a zero spread) ⇒ callers flatten to u=0.
 */
export function computeExtrema(arr: ArrayLike<number>, mode: NormMode, paneRange?: number[] | null): Extrema {
  if (mode === NORM_BOUNDED && paneRange && paneRange.length === 2
      && Number.isFinite(paneRange[0]) && Number.isFinite(paneRange[1]) && paneRange[1] > paneRange[0]) {
    return { mode, lo: paneRange[0], hi: paneRange[1], ok: true };
  }
  let lo = Infinity, hi = -Infinity, absMax = 0, any = false;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (!Number.isFinite(v)) continue;
    any = true;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
    const a = v < 0 ? -v : v;
    if (a > absMax) absMax = a;
  }
  if (!any) return { mode, ok: false };
  if (mode === NORM_SIGNED) return { mode, absMax, ok: absMax > 0 };
  // unsigned (or bounded without a usable paneRange) → data min/max
  return { mode, lo, hi, ok: hi > lo };
}

/**
 * Normalize one value to the extrusion-length fraction u, NaN-safe and clamped. signed → [−1,1]
 * (sign kept: ± extrudes front/back of the plane); bounded/unsigned → [0,1] (a pure length, the bar
 * grows toward the viewer). A non-finite v, or a degenerate `extrema` (ok=false), returns 0 (flat).
 */
export function normalizeValue(v: number, extrema: Extrema | null): number {
  if (!extrema || !extrema.ok || !Number.isFinite(v)) return 0;
  if (extrema.mode === NORM_SIGNED) {
    return clamp(v / (extrema.absMax as number), -1, 1);              // ± length: divergence direction = front/back
  }
  const span = (extrema.hi as number) - (extrema.lo as number);
  if (!(span > 0)) return 0;
  const t = clamp((v - (extrema.lo as number)) / span, 0, 1);        // 0..1 across the range
  // bounded = linear full-range length; unsigned = sqrt-compressed (tames the heavy volume tail).
  return extrema.mode === NORM_BOUNDED ? t : Math.sqrt(t);
}

/**
 * Build the per-candle EXTRUSION LENGTH array zLen[i] = normalize(values[i]) · Zspan, in pixels
 * (signed for signed sources). Always returns a Float32Array of `values.length` (every non-finite or
 * degenerate entry → 0). The box is anchored at z=0 and extruded by zLen (instance-buffer.writeInstance).
 *   values: per-bar series, aligned to the rendered window; zspan: depth budget in pixels (depthScale · chartH)
 */
export function buildDepths(values: ArrayLike<number>, extrema: Extrema | null, zspan: number): Float32Array {
  const n = values.length;
  const out = new Float32Array(n);
  if (!extrema || !extrema.ok || !(zspan > 0)) return out;         // all-0: flat plane
  for (let i = 0; i < n; i++) out[i] = normalizeValue(values[i], extrema) * zspan;
  return out;
}
