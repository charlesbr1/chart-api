// Relative-path polyline encoder with ERROR DIFFUSION (L5) — chart-v1's N-series renderer.
//
// WHY. An absolute-coordinate polyline (`M x y L x y …`, 1-decimal) spends most of its bytes
// re-stating large absolute coordinates. Relative commands (`l dx dy`) shrink the string by
// ~35-45% — build, parse and GC shrink proportionally. The TRAP is naïve per-delta rounding:
// the renderer accumulates position = x0 + Σdx, so independent rounding errors RANDOM-WALK
// (√N × 0.05px ≈ 2px expected drift over 1400 points, far worse worst-case) — the line would
// visibly peel away from its candles toward the path's end.
//
// THE FIX (this module's contract): emit each delta AGAINST THE RUNNING EMITTED POSITION —
// dx_n = round(trueX_n − emittedX_{n−1}) — so the error never accumulates: EVERY emitted point
// sits within ½ quantum (±0.05px at 1dp) of its true position, the exact same guarantee as
// absolute encoding. Property-tested over long random walks (see path-encode.test.mjs).
//
// SCOPE. chart-v1 ONLY (the legacy engine's goldens pin absolute 1dp strings — re-encoding
// them would re-record every fixture for ~nothing at 4-7 series). The harness's overlay arm
// measures the byte/build delta at N-series scale.
//
// NUMBERS. Quantum = 0.1px (matches the engine's toFixed(1) discipline). Deltas are emitted
// via an integer-tenths accumulator — exact integer arithmetic, no float drift in the encoder
// itself — then printed divided by 10. `l 0 0` segments are still emitted (a point per bucket
// keeps consumer indexing aligned 1:1 with the input; SVG renders zero-length segments as
// nothing at butt caps, and line joins are unaffected on a polyline).

// Round HALF-UP in integer tenths — Math.round semantics, matching toFixed(1) for the
// magnitudes charts emit (toFixed uses the f64 decimal representation; for chart-scale values
// the two agree — pinned by the equivalence property test; measured: 0 disagreements over 2M
// chart-scale values).
// CALLER CONTRACT (review L5): |v| < ~1e14 px — integer tenths stay f64-exact below 2^53
// (chart coords are < 1e6); beyond that the ±0.05 bound degrades. Non-finite v is UB here
// (emits 'NaN'/'Infinity' literals) — encodeMultiRel is the gap-safe entry point.
function tenths(v: number): number {
  return Math.round(v * 10);
}

/**
 * Encode one polyline as a relative SVG path (`M x y l dx dy l dx dy …`, 1-decimal quanta).
 * `xs`/`ys` are parallel arrays of FINITE coordinates (the caller filters NaN gaps and decides
 * subpath breaks — a gap = a new encodePolylineRel call, or use encodeMultiRel below; a
 * non-finite value here is UB and serializes as a 'NaN'/'Infinity' literal). `len` must be
 * ≤ both array lengths. Returns '' for empty input.
 */
export function encodePolylineRel(xs: ArrayLike<number>, ys: ArrayLike<number>, len: number = xs.length): string {
  if (!len) return '';
  // running EMITTED position in integer tenths — the error-diffusion accumulator
  let ex = tenths(xs[0]), ey = tenths(ys[0]);
  let d = 'M' + ex / 10 + ' ' + ey / 10;
  for (let i = 1; i < len; i++) {
    const tx = tenths(xs[i]), ty = tenths(ys[i]);
    const dx = tx - ex, dy = ty - ey;       // delta against EMITTED, not against true previous
    d += 'l' + dx / 10 + ' ' + dy / 10;
    ex = tx; ey = ty;                        // emitted position is exactly the rounded true one
  }
  return d;
}

/**
 * Encode a series with NaN gaps as one multi-subpath relative `d` (each finite run = one
 * `M … l …` subpath — the overlay line shape where warm-up and holes split the line).
 * `pick(i)` returns the value to plot at slot i (NaN/±Infinity = gap), `xOf(i)` its x.
 */
export function encodeMultiRel(count: number, xOf: (i: number) => number, pick: (i: number) => number): string {
  let d = '', ex = 0, ey = 0, open = false;
  for (let i = 0; i < count; i++) {
    const v = pick(i);
    if (!Number.isFinite(v)) { open = false; continue; }
    const tx = tenths(xOf(i)), ty = tenths(v);
    if (!open) {
      d += 'M' + tx / 10 + ' ' + ty / 10;
      open = true;
    } else {
      d += 'l' + (tx - ex) / 10 + ' ' + (ty - ey) / 10;
    }
    ex = tx; ey = ty;
  }
  return d;
}

// Decode helper (tests + tooling, not a hot path): replay a relative `d` back to absolute
// 1-decimal coordinate pairs, the way a renderer accumulates them.
export function decodeRelToPoints(d: string): number[][] {
  const out: number[][] = [];
  let x = 0, y = 0;
  const re = /([Ml])(-?[\d.]+)[ ,](-?[\d.]+)/g;
  let m;
  while ((m = re.exec(d))) {
    const a = parseFloat(m[2]), b = parseFloat(m[3]);
    if (m[1] === 'M') { x = a; y = b; } else { x = +(x + a).toFixed(1); y = +(y + b).toFixed(1); }
    out.push([x, y]);
  }
  return out;
}
