// src/chart-render/drawings/volume-profile-core.ts — the SHARED, pure, DOM-free Volume-Profile compute.
//
// Bins each bar's volume into `rows` buckets over a coordinate, finds the POC (max-volume row) and the Value Area
// (rows around the POC, expanding ONE row at a time toward the heavier neighbour until `vaPct` of total — the
// single-row TV/StockCharts DEFAULT; the 2-row Steidlmayer/CBOT pair rule is the opt-in alternate we do NOT do).
// Consumed by the VPVR registry indicator (chart/indicators-host.ts `profileRects`) AND, from Wave 2 on, the
// Fixed-Range / Anchored / Session volume-profile DRAWING tools (DRAWING-TOOLS-SPEC §16/§50/§51). See
// docs/DESIGN-volume-profile.md.
//
// AS BUILT — the shared core is the coordinate-generic KERNEL `binProfile` below. The caller owns the price↔coordinate
// map: it passes c0Of/c1Of in whatever coordinate it bins in (the host bins in PIXEL space, py(price), to keep log/
// linear rows visually uniform), and recovers POC/VAH/VAL PRICES itself (host: yToPrice on the returned row Y's).
// `binProfile` returns ROW INDICES + per-row volume/up/dn — no pixels, no prices, no DOM. There is intentionally NO
// `volumeProfileCore(bars,a,b,opts)` wrapper and no `profileRectsFromCore` yet — those are PLANNED for Wave 2 (a
// price-space wrapper + a thin pixel mapper the drawing tools would share); today every consumer calls `binProfile`
// directly. dist:'spread' (high-low spreading) + the up/down split live IN the kernel via the band + dirOf args.

/**
 * Bin volume into `rows` buckets over a 1-D coordinate, with POC + Value Area. Pure accumulation — no DOM, no SVG,
 * no pixels of its own (the caller maps to pixels). Each bar deposits over a coordinate BAND `[c0Of(i), c1Of(i)]`:
 *   • `c0 === c1` (the caller passes the same coordinate twice — `dist:'close'`) → the whole weight lands in one row
 *     (byte-identical to the legacy single-coordinate binning).
 *   • `c0 !== c1` (`dist:'spread'` — the band = the bar's [low,high] in the binning coordinate) → the weight is spread
 *     UNIFORMLY across the rows the band touches, by each row's coordinate overlap (TV's volume-at-price proxy).
 * The optional `dirOf` enables the up/down split: each (possibly fractional) deposit goes to `up[]` or `dn[]`.
 *
 * @param a inclusive first bar index
 * @param b inclusive last bar index
 * @param rows bucket count (caller guarantees > 0)
 * @param vaPct value-area fraction in [0,1] (e.g. 0.70)
 * @param c0Of bar i → one end of the binning band (e.g. py(close), or py(high))
 * @param c1Of bar i → the other end (= c0Of for close mode, or py(low) for spread); order-free
 * @param lo domain low (the coordinate that maps to row 0's lower edge)
 * @param span domain span (caller guarantees > 0); row = floor((coord-lo)/span * rows), clamped
 * @param volOf bar i → weight (non-finite or ≤ 0 skipped)
 * @param dirOf bar i → ≥0 (up) / <0 (down); omit for no split
 * @returns vol = total volume per row · up/dn = split rows (null when no dirOf) · poc = max-volume row index (-1 if empty) ·
 *   inVa[r] = 1 iff row r is in the value area · vaLo/vaHi = inclusive value-area row bounds (= poc when empty).
 */
export function binProfile(
  a: number,
  b: number,
  rows: number,
  vaPct: number,
  c0Of: (i: number) => number,
  c1Of: (i: number) => number,
  lo: number,
  span: number,
  volOf: (i: number) => number,
  dirOf?: (i: number) => number,
): { vol: Float64Array; up: Float64Array | null; dn: Float64Array | null; total: number; poc: number; maxV: number; inVa: Uint8Array; vaLo: number; vaHi: number } {
  const vol = new Float64Array(rows);
  const up = dirOf ? new Float64Array(rows) : null;
  const dn = dirOf ? new Float64Array(rows) : null;
  const domHi = lo + span;                                 // domain = [lo, domHi]; volume outside it is NOT in this profile
  const rowAt = (c: number) => { let r = Math.floor(((c - lo) / span) * rows); return r < 0 ? 0 : (r >= rows ? rows - 1 : r); };
  let total = 0;
  for (let i = a; i <= b; i++) {
    const w = volOf(i);
    if (!Number.isFinite(w) || w <= 0) continue;
    let cA = c0Of(i), cB = c1Of(i);
    if (!Number.isFinite(cA) || !Number.isFinite(cB)) continue;
    if (cA > cB) { const t = cA; cA = cB; cB = t; }       // order the band: cA ≤ cB
    const dir = dirOf ? dirOf(i) : 0;
    if (cA === cB) {                                       // CLOSE mode (zero-width band): single deposit IF in-domain
      if (cA < lo || cA > domHi) continue;                //   close outside the price window → no contribution
      const r = rowAt(cA);
      vol[r] += w; total += w;
      if (up && dn) { if (dir >= 0) up[r] += w; else dn[r] += w; }   // up && dn ⇔ dirOf (allocated in lockstep) — narrows both
      continue;
    }
    // SPREAD: clip the bar's band to the domain and distribute its IN-WINDOW volume uniformly across the rows it
    // touches (TV's volume-at-price proxy). The off-window fraction is DROPPED (a bar trading partly outside the
    // window only contributes the part that traded inside) — bandSpan stays the FULL band so the in-window rows get
    // w·(in-window/full), never inflated. A band entirely outside the window contributes nothing (clB ≤ clA → skip).
    // For an in-domain band this is byte-identical to the legacy overlap (clA=cA, clB=cB) — VPVR's only reachable case.
    const clA = cA < lo ? lo : cA, clB = cB > domHi ? domHi : cB;
    if (!(clB > clA)) continue;                            // band entirely outside [lo, domHi]
    const bandSpan = cB - cA;
    const rA = rowAt(clA), rB = rowAt(clB);
    if (rA === rB) {                                       // clipped band inside one row → single proportional deposit
      const part = w * ((clB - clA) / bandSpan);
      vol[rA] += part; total += part;
      if (up && dn) { if (dir >= 0) up[rA] += part; else dn[rA] += part; }   // up && dn ⇔ dirOf (allocated in lockstep) — narrows both
      continue;
    }
    for (let r = rA; r <= rB; r++) {
      const rowLo = lo + (r * span) / rows, rowHi = lo + ((r + 1) * span) / rows;
      const ov = Math.min(clB, rowHi) - Math.max(clA, rowLo);  // overlap of the CLIPPED band with this row's slice
      if (!(ov > 0)) continue;
      const part = w * (ov / bandSpan);
      vol[r] += part; total += part;
      if (up && dn) { if (dir >= 0) up[r] += part; else dn[r] += part; }   // up && dn ⇔ dirOf (allocated in lockstep) — narrows both
    }
  }
  // POC = the heaviest row (first one wins on ties, like the legacy loop).
  let maxV = 0, poc = -1;
  for (let r = 0; r < rows; r++) if (vol[r] > maxV) { maxV = vol[r]; poc = r; }
  // Value Area: grow out from the POC, each step swallowing the heavier of the two neighbours, until `vaPct·total`.
  const inVa = new Uint8Array(rows);
  let vaLo = poc, vaHi = poc;
  if (poc >= 0) {
    inVa[poc] = 1;
    let acc = vol[poc], loR = poc - 1, hiR = poc + 1;
    const target = total * vaPct;
    while (acc < target && (loR >= 0 || hiR < rows)) {
      const vLo = loR >= 0 ? vol[loR] : -1, vHi = hiR < rows ? vol[hiR] : -1;
      if (vHi >= vLo) { inVa[hiR] = 1; acc += vHi; vaHi = hiR; hiR++; }
      else { inVa[loR] = 1; acc += vLo; vaLo = loR; loR--; }
    }
  }
  return { vol, up, dn, total, poc, maxV, inVa, vaLo, vaHi };
}
