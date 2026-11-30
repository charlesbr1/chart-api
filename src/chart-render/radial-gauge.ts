// src/chart-render/radial-gauge.ts — the D10 gauge's pure pieces + the D13 radar
// preconditions (DESIGN-chart-types-general §6.5 / §6.8, DESIGN-axes §13's radial WHERE
// adapter core). A gauge is a COMPOSITION; what lives here is exactly its pure, goldenable
// math:
//
//   valueToAngle — the value→angle map, LINEAR or LOG (§3.4; reversed intervals supported,
//                  clamped to the sweep, endpoint-exact; min === max / overflowing linear
//                  span / log-touching-zero → NaN BY CONTRACT — a meaningless interval must
//                  poison the needle angle, never park it somewhere plausible; apichart NaNs
//                  here by accident, we NaN by contract).
//   gaugeTicks   — the WHICH ∪ thresholds: the nice ladder (niceTicksTarget — the 1/2/2.5/5
//                  ladder reused from price-scale.ts; DECADES + 1-2-5 sub-ladder in log,
//                  logDecadeTicks) unioned with zone-boundary thresholds,
//                  deduped BY VALUE (threshold wins), thinned strongest-first on ARC LENGTH
//                  s = r·θ (px distance is wrong on an arc — the DESIGN-axes §13 radial
//                  metric): a small gauge drops nice ticks BEFORE thresholds.
//   activeZone   — value→zone (half-open [from, to), final zone closed, overlaps resolved
//                  FIRST-match-wins, out-of-range → −1) driving band recolor/glow.
//   fitGauge     — container fit from the ANALYTIC partial-arc bbox (endpoints + in-sweep
//                  axis crossings at 0/90/180/270°, never apichart's 100-sample loop),
//                  centered in the container minus label insets; optional pinned center.
//   radarRadii / radarPreconditions / spokeSnap — the D13 preconditions adopted as normative:
//                  per-axis clamp to [0,1] (below-min → center, never negative radius),
//                  missing-value policy (skip vs center), consecutive-point dedupe + the
//                  ≥3-distinct gate, and the ±180°-seam-safe spoke snap (min(|Δ|, 360−|Δ|) —
//                  the apichart wrap-bug regression).
//
// ANGLE CONVENTION: the radial-partition.ts family convention — degrees from +x, positive
// toward 12 o'clock on screen (90° = noon); a screen point at angle a lies along
// (cos a, −sin a). Radar spokes sit at 90° − i·(360°/N) (top-start, clockwise — apichart's
// π/2 − 2πi/N, and the partition's default direction).
//
// DETERMINISM (§4): no arc-tangent anywhere; squares are x*x; Math.sqrt IS correctly rounded.
// cos/sin appear ONLY in fitGauge's arc-endpoint vectors, and log/log10/pow ONLY in the §3.4
// log-scale mapping (valueToAngle log branch + logDecadeTicks) — all display-anchored (the
// same exemption class; hits stay on the containers' own walks). Sorts are
// numeric, locale-free, on target values; tick output order is sweep-position ascending,
// stable. Ticks equal in VALUE dedupe exactly (===); near-duplicates are resolved by the arc
// thinning itself (that IS the near-metric — documented).
//
// Tier T0 (chart-render): pure, no DOM, no Date/random. Node-tested in radial-gauge.test.mjs
// (fitGauge is tested against a brute-force 720-sample reference over a sweep matrix).

import { niceTicksTarget } from './price-scale.ts';

const RAD = Math.PI / 180;

// ── valueToAngle ────────────────────────────────────────────────────────────────────────────

export interface AngleInterval {
  readonly min: number;
  readonly max: number;
  readonly startDeg: number;
  readonly endDeg: number;
  /** Value→position mapping. 'log' (§3.4 polish: wide domains — latency, volume) requires
   *  min > 0 AND max > 0 (a log interval touching zero is UNUSABLE — the poison class);
   *  values ≤ 0 sit below any log scale and clamp to the small end. Default 'linear'. */
  readonly scale?: 'linear' | 'log';
}

/**
 * Value→angle over [min, max] → [startDeg, endDeg], linear or LOG (iv.scale). Reversed value
 * intervals (min > max) are first-class: the same lerp formula handles them, in both scales.
 * The result is CLAMPED to the sweep (an out-of-range value pins to the nearest end — the
 * needle clamps; the read-out labels the raw value, §6.5's pinned policy split).
 * Endpoint-exact: v at min/max (or beyond) returns startDeg/endDeg bit-exactly (log included:
 * (ln max − ln min)/(ln max − ln min) = 1 exactly) — EXCEPT the sub-ulp log interval below.
 * CONTRACT: min === max (or any non-finite interval field, or v = NaN, or a LINEAR span
 * max − min that OVERFLOWS f64 — the pass-5 crash chain — or a LOG interval with
 * min ≤ 0 ∨ max ≤ 0) → NaN — a defined poison, tested; ±Infinity values clamp like any
 * out-of-range value on a USABLE interval. In log, v ≤ 0 maps through ln → −Inf → the
 * t-clamp, so it pins to the SMALL end with no dedicated branch (reversed intervals keep
 * working); the log span (ln max − ln min) lives in ~[−745, 709] and can never overflow —
 * no span guard needed on that path. It CAN however underflow to exactly 0: distinct doubles
 * with max/min − 1 ≲ 1e-15 share one Math.log image, so t = 0/0 = NaN for EVERY v including
 * the endpoints (polish p1 LOW) — the sub-ulp log interval poisons like min === max, which
 * is its honest reading (a gauge whose whole scale spans < 1 ulp of log space has no usable
 * geometry; every consumer already degrades on NaN: no needle instance, ticks dropped,
 * zoneRgba's 0.5 fallback). Deliberately NOT guarded — a magic epsilon is the family
 * anti-pattern, and the NaN path IS the defined degrade.
 */
export function valueToAngle(v: number, iv: AngleInterval): number {
  const { min, max, startDeg, endDeg } = iv;
  if (!Number.isFinite(min) || !Number.isFinite(max) || !Number.isFinite(startDeg) || !Number.isFinite(endDeg)) return NaN;
  if (min === max) return NaN;
  if (v !== v) return NaN;
  if (iv.scale === 'log') {
    if (!(min > 0) || !(max > 0)) return NaN;                // a log interval touching zero is unusable (the poison class)
    const lv = v <= 0 ? -Infinity : Math.log(v);             // below any log scale → the small end via the clamp
    const t = (lv - Math.log(min)) / (Math.log(max) - Math.log(min));
    if (t <= 0) return startDeg;
    if (t >= 1) return endDeg;
    return startDeg + (endDeg - startDeg) * t;
  }
  if (!Number.isFinite(max - min)) return NaN;               // overflowing span = an unusable interval (the min===max poison class, pass-5)
  const t = (v - min) / (max - min);
  if (t <= 0) return startDeg;
  if (t >= 1) return endDeg;
  return startDeg + (endDeg - startDeg) * t;
}

// ── gaugeTicks — the WHICH ∪ thresholds + the radial WHERE metric ──────────────────────────

/** The LOG nice ladder (§3.4): pure DECADES 10^k over [lo, hi] when ≥ 4 land in range; a
 *  short decade run adds the 2·10^k / 5·10^k sub-ladder (the 1-2-5 family voice); a SUB-decade
 *  span (no decade at all, or one) falls back to the linear ladder — a log axis is locally
 *  near-linear there and decades alone would voice 0-1 ticks. Values are computed as
 *  Math.pow(10, k) per rung (never accumulated — no drift); the k range is bounded by the
 *  f64 exponent (~±308), so the walk is total by construction. lo > 0 is the CALLER's gate. */
function logDecadeTicks(lo: number, hi: number): number[] {
  const k0 = Math.ceil(Math.log10(lo) - 1e-12);              // fp slack: a lo EXACTLY on a decade keeps it
  const k1 = Math.floor(Math.log10(hi) + 1e-12);
  const out: number[] = [];
  if (k1 - k0 + 1 >= 4) {                                    // ≥4 rungs read as a ladder; fewer are too sparse on a 240° sweep (the arc thinning prunes density DOWN, never up)
    for (let k = k0; k <= k1; k++) out.push(Math.pow(10, k));
    return out;
  }
  if (k1 >= k0) {
    for (let k = k0 - 1; k <= k1; k++) {                     // the 1-2-5 sub-ladder, range-filtered
      for (const m of [1, 2, 5]) {
        const v = m * Math.pow(10, k);
        if (v >= lo && v <= hi) out.push(v);
      }
    }
    if (out.length >= 2) return out;
  }
  return niceTicksTarget(lo, hi, 4);                         // sub-decade: locally near-linear
}

export interface GaugeTicksOpts {
  readonly min: number;
  readonly max: number;
  /** Zone-boundary / semantic threshold values — the load-bearing label set (apichart's one
   *  good idea here, kept). Non-finite and out-of-[min,max]-range thresholds are dropped. */
  readonly thresholds?: readonly number[];
  readonly startDeg: number;
  readonly endDeg: number;
  readonly radiusPx: number;
  /** Minimum ARC length between kept ticks, px (s = r·θ). Default 28. */
  readonly minLabelArcPx?: number;
  /** 'log' switches the nice ladder to DECADES (+ the 2/5 sub-ladder when few decades fit;
   *  a sub-decade span falls back to the linear ladder — locally near-linear) and maps every
   *  angle through the log valueToAngle. Requires min > 0 AND max > 0 (else: no ticks — the
   *  same poison as valueToAngle's). Default 'linear'. */
  readonly scale?: 'linear' | 'log';
}

export interface GaugeTick {
  readonly value: number;
  readonly angleDeg: number;
  readonly kind: 'nice' | 'threshold';
  /** false = thinned away (arc-length collision) — still reported for diagnostics. */
  readonly kept: boolean;
}

/**
 * The gauge tick set: nice ladder ∪ thresholds, deduped BY VALUE (threshold wins; exact ===
 * — near-coincident values are handled by the thinning below, which IS the near-metric),
 * thinned strongest-first on ARC LENGTH s = radiusPx·Δθ: candidates walk thresholds first (in
 * caller order — semantic priority), then nice ticks ascending; a candidate is kept iff its
 * arc distance to EVERY already-kept tick is ≥ minLabelArcPx. A small radius therefore drops
 * nice ticks before thresholds; radius 0 keeps exactly the strongest candidate. Sweeps ≥ 360°
 * measure angular distance across the wrap (min(|Δ|, 360−|Δ|)). The ladder density target
 * scales with total arc length (⌊s_total/minLabelArcPx⌋, clamped to [2, 20] — the DESIGN-axes
 * extent-scaled density, radial form). Output is ordered by position ALONG THE SWEEP
 * (ascending t — for reversed intervals that is descending value), stable. min === max → []
 * (no scale, no ticks — the defined empty set).
 */
export function gaugeTicks(o: GaugeTicksOpts): GaugeTick[] {
  const minArc = o.minLabelArcPx ?? 28;
  if (!Number.isFinite(o.min) || !Number.isFinite(o.max)) throw new Error(`gaugeTicks: min/max must be finite (got ${o.min}, ${o.max})`);
  if (!Number.isFinite(o.startDeg) || !Number.isFinite(o.endDeg)) throw new Error(`gaugeTicks: startDeg/endDeg must be finite (got ${o.startDeg}, ${o.endDeg})`);
  if (!(o.radiusPx >= 0) || !Number.isFinite(o.radiusPx)) throw new Error(`gaugeTicks: radiusPx must be a finite number ≥ 0 (got ${o.radiusPx})`);
  if (!(minArc > 0) || !Number.isFinite(minArc)) throw new Error(`gaugeTicks: minLabelArcPx must be a finite number > 0 (got ${minArc})`);
  if (o.min === o.max) return [];

  const lo = o.min < o.max ? o.min : o.max;
  const hi = o.min < o.max ? o.max : o.min;
  const log = o.scale === 'log';
  if (log && !(lo > 0)) return [];            // a log interval touching zero: no ladder, and no threshold is placeable either (valueToAngle poisons) — the fast defined empty
  const iv: AngleInterval = { min: o.min, max: o.max, startDeg: o.startDeg, endDeg: o.endDeg, scale: o.scale };
  const sweepDeg = o.endDeg >= o.startDeg ? o.endDeg - o.startDeg : o.startDeg - o.endDeg;
  const sTotal = o.radiusPx * (sweepDeg * RAD);
  let target = Math.floor(sTotal / minArc);
  if (target < 2) target = 2; else if (target > 20) target = 20;

  // candidates, strongest first: thresholds (caller order), then the nice ladder ascending.
  interface Cand { value: number; kind: 'nice' | 'threshold'; }
  const cands: Cand[] = [];
  const seen = new Set<number>();             // dedupe BY VALUE — threshold wins (walked first)
  for (const tv of o.thresholds ?? []) {
    if (!Number.isFinite(tv) || tv < lo || tv > hi || seen.has(tv)) continue;
    seen.add(tv);
    cands.push({ value: tv, kind: 'threshold' });
  }
  for (const nv of (log ? logDecadeTicks(lo, hi) : niceTicksTarget(lo, hi, target))) {
    if (seen.has(nv)) continue;               // a nice tick equal to a threshold is the threshold
    seen.add(nv);
    cands.push({ value: nv, kind: 'nice' });
  }

  // thinning on the ARC metric, strongest-first (candidate order IS the strength order).
  // A non-finite angle is NEVER kept (kept ⇒ placeable — the pass-5 crash chain was a
  // kept:true NaN-angle threshold sailing through the NaN-blind arc comparisons into
  // quadrantAnchor's finite gate inside the render loop).
  const wrap = sweepDeg >= 360;
  const angles = cands.map((c) => valueToAngle(c.value, iv));
  const kept: boolean[] = new Array(cands.length).fill(false);
  const keptIdx: number[] = [];
  for (let i = 0; i < cands.length; i++) {
    if (!Number.isFinite(angles[i])) continue;
    let ok = true;
    for (const j of keptIdx) {
      let dDeg = angles[i] >= angles[j] ? angles[i] - angles[j] : angles[j] - angles[i];
      if (wrap && 360 - dDeg < dDeg) dDeg = 360 - dDeg;
      if (o.radiusPx * (dDeg * RAD) < minArc) { ok = false; break; }
    }
    if (ok) { kept[i] = true; keptIdx.push(i); }
  }

  // output order: position along the sweep, ascending; stable (numeric key, locale-free).
  const dirSign = o.endDeg >= o.startDeg ? 1 : -1;
  const out: GaugeTick[] = cands.map((c, i) => ({ value: c.value, angleDeg: angles[i], kind: c.kind, kept: kept[i] }));
  const pos = (t: GaugeTick): number => (t.angleDeg - o.startDeg) * dirSign;
  return out.map((t, i) => ({ t, i }))
    .sort((a, b) => (pos(a.t) - pos(b.t)) || (a.i - b.i))
    .map((x) => x.t);
}

// ── activeZone ──────────────────────────────────────────────────────────────────────────────

export interface GaugeZone { readonly from: number; readonly to: number; }

/**
 * value → zone index. Each zone is half-open [from, to) IN ITS OWN DIRECTION (from-inclusive,
 * to-exclusive — reversed zones work on reversed gauges); the FINAL zone is closed at `to`.
 * Overlapping zones: FIRST match wins (scan order — the caller's list order is the
 * priority). Out-of-range (or NaN) → −1. A degenerate zone (from === to) matches exactly its
 * single value.
 */
export function activeZone(v: number, zones: readonly GaugeZone[]): number {
  for (let i = 0; i < zones.length; i++) {
    const { from, to } = zones[i];
    if (v === from) return i;
    if ((v > from && v < to) || (v < from && v > to)) return i;
    if (i === zones.length - 1 && v === to) return i;
  }
  return -1;
}

// ── fitGauge — the ANALYTIC partial-arc bbox fit ───────────────────────────────────────────

export interface FitGaugeOpts {
  readonly startDeg: number;
  readonly endDeg: number;
  /** Pin the center (BOTH or neither — one without the other throws): the radius becomes the
   *  largest that keeps the arc bbox inside the insets around that fixed center. */
  readonly cx?: number;
  readonly cy?: number;
  readonly wPx: number;
  readonly hPx: number;
  /** Reserved label band inside every container edge. Default 0. */
  readonly labelInsetPx?: number;
}
export interface GaugeFit { readonly cx: number; readonly cy: number; readonly radiusPx: number; }

/**
 * Container fit from the partial-arc ANALYTIC bbox: the unit-arc extremes are its two
 * endpoints plus every in-sweep axis crossing (0/90/180/270° — EXACT ±1/0 constants, so the
 * bbox never under-covers), never a sampling loop (apichart's recorded 100-sample
 * anti-pattern). |sweep| ≥ 360° is a full circle (bbox [−1,1]²). Result is in SCREEN
 * coordinates (y down; the unit bbox is computed in the math frame and flipped once).
 * Free mode: radius = the largest scale fitting the bbox in (w,h) minus insets, bbox center
 * mapped to the container center. Pinned mode (cx AND cy given): radius = the largest scale
 * keeping the bbox inside the insets around that center (a side the arc does not reach never
 * constrains). Degenerate cases are DEFINED: a zero-extent arc (start === end) fits as a full
 * circle of the available half-extent; a container smaller than its insets yields radius 0 —
 * never negative, never NaN.
 */
export function fitGauge(o: FitGaugeOpts): GaugeFit {
  if (!Number.isFinite(o.startDeg) || !Number.isFinite(o.endDeg)) throw new Error(`fitGauge: startDeg/endDeg must be finite (got ${o.startDeg}, ${o.endDeg})`);
  if (!Number.isFinite(o.wPx) || !Number.isFinite(o.hPx)) throw new Error(`fitGauge: wPx/hPx must be finite (got ${o.wPx}, ${o.hPx})`);
  const inset = o.labelInsetPx ?? 0;
  if (!(inset >= 0) || !Number.isFinite(inset)) throw new Error(`fitGauge: labelInsetPx must be a finite number ≥ 0 (got ${inset})`);
  const hasCx = o.cx !== undefined, hasCy = o.cy !== undefined;
  if (hasCx !== hasCy) throw new Error('fitGauge: pin BOTH cx and cy or neither');

  // unit-space bbox (math frame, y up)
  const a0 = o.startDeg, a1 = o.endDeg;
  const sweep = a1 >= a0 ? a1 - a0 : a0 - a1;
  const s = a1 >= a0 ? 1 : -1;
  const full = sweep >= 360;
  let x0: number, x1: number, y0: number, y1: number;
  if (full) { x0 = -1; x1 = 1; y0 = -1; y1 = 1; }
  else {
    const ex0 = Math.cos(a0 * RAD), ey0 = Math.sin(a0 * RAD);
    const ex1 = Math.cos(a1 * RAD), ey1 = Math.sin(a1 * RAD);
    x0 = ex0 < ex1 ? ex0 : ex1; x1 = ex0 < ex1 ? ex1 : ex0;
    y0 = ey0 < ey1 ? ey0 : ey1; y1 = ey0 < ey1 ? ey1 : ey0;
    // in-sweep axis crossings — the four EXACT extremes
    const CROSS: readonly (readonly [number, number, number])[] = [[0, 1, 0], [90, 0, 1], [180, -1, 0], [270, 0, -1]];
    for (const [deg, cxu, cyu] of CROSS) {
      let d = ((deg - a0) * s) % 360;
      if (d < 0) d += 360;
      if (d <= sweep) {
        if (cxu < x0) x0 = cxu; if (cxu > x1) x1 = cxu;
        if (cyu < y0) y0 = cyu; if (cyu > y1) y1 = cyu;
      }
    }
  }

  const availW = o.wPx - 2 * inset, availH = o.hPx - 2 * inset;
  if (hasCx && hasCy) {
    const cx = o.cx as number, cy = o.cy as number;
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) throw new Error(`fitGauge: pinned cx/cy must be finite (got ${cx}, ${cy})`);
    let r = Infinity;
    // screen mapping: +x unit → right, +y unit → UP → screen −y. Each reached side constrains.
    if (x1 > 0) r = Math.min(r, (o.wPx - inset - cx) / x1);
    if (x0 < 0) r = Math.min(r, (cx - inset) / -x0);
    if (y1 > 0) r = Math.min(r, (cy - inset) / y1);
    if (y0 < 0) r = Math.min(r, (o.hPx - inset - cy) / -y0);
    if (r === Infinity) r = (availW < availH ? availW : availH) / 2;   // zero-extent arc: circle fit
    return { cx, cy, radiusPx: r > 0 ? r : 0 };
  }
  const bw = x1 - x0, bh = y1 - y0;
  let r: number;
  if (bw > 0 && bh > 0) r = Math.min(availW / bw, availH / bh);
  else if (bw > 0) r = availW / bw;
  else if (bh > 0) r = availH / bh;
  else r = (availW < availH ? availW : availH) / 2;                    // zero-extent arc: circle fit
  if (!(r > 0)) r = 0;                                                 // insets ≥ container → empty
  const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  return { cx: o.wPx / 2 - r * mx, cy: o.hPx / 2 + r * my, radiusPx: r };
}

// ── radar (D13) preconditions ───────────────────────────────────────────────────────────────

export interface RadarAxisSpec { readonly min: number; readonly max: number; readonly value: number; }
export interface RadarRadiiResult {
  readonly ok: boolean;
  /** Normalized [0, 1] per axis — 0 = center. Skipped axes hold 0 (a defined, buffer-safe
   *  number — never NaN into buffers); consumers drop them via `skipped`. */
  readonly radii: Float64Array;
  readonly skipped: readonly number[];
}

/**
 * Per-axis normalized radii: t = (value − min)/(max − min), HARD-clamped to [0, 1] — a
 * below-min value lands at the CENTER, never at negative radius; above-max pins the rim
 * (apichart's one robust pipeline, adopted as normative). Reversed axes (min > max) work via
 * the same formula. Missing = NaN value, or a non-finite axis min/max: policy 'skip' → radius
 * 0 + listed in `skipped` (the polygon drops the vertex); 'center' → radius 0, not skipped
 * (the vertex collapses to the center). ±Infinity VALUES on a finite axis are not missing —
 * they clamp (0 or 1). A degenerate finite axis (min === max) cannot discriminate: radius 0,
 * not skipped (documented). ok ⟺ the axes count AND the non-skipped count are both ≥ 3 (a
 * radar needs a polygon).
 */
export function radarRadii(axes: readonly RadarAxisSpec[], opts: { readonly missing: 'skip' | 'center' }): RadarRadiiResult {
  const n = axes.length;
  const radii = new Float64Array(n);
  const skipped: number[] = [];
  for (let i = 0; i < n; i++) {
    const { min, max, value } = axes[i];
    if (value !== value || !Number.isFinite(min) || !Number.isFinite(max)) {
      radii[i] = 0;
      if (opts.missing === 'skip') skipped.push(i);
      continue;
    }
    if (min === max) { radii[i] = 0; continue; }
    // overflowing span (pass-7): (value−min)/(max−min) = ±Inf/Inf = NaN slips the t-clamp
    // (NaN fails both comparisons) — the valueToAngle sibling guard; an axis that cannot
    // discriminate is the buffer-safe 0, NEVER NaN (the header contract).
    if (!Number.isFinite(max - min)) { radii[i] = 0; continue; }
    const t = (value - min) / (max - min);
    radii[i] = t <= 0 ? 0 : t >= 1 ? 1 : t;
  }
  return { ok: n >= 3 && n - skipped.length >= 3, radii, skipped };
}

export interface RadarPoint { readonly x: number; readonly y: number; }
export interface RadarPreconditionsResult {
  readonly ok: boolean;
  readonly points: readonly RadarPoint[];
  readonly droppedNaN: number;
  readonly droppedDupe: number;
}

/**
 * The star-convexity robustness pipeline (normative, mined from apichart): drop non-finite
 * points (its NaN leaked into earcut — ours never reaches a buffer), dedupe CONSECUTIVE equal
 * points (exact x/y equality; adjacency judged AFTER the NaN drop) INCLUDING the closed-loop
 * wrap pair (trailing points equal to the first are trimmed), then require ≥ 3 remaining
 * points. Order is preserved; the gate is on the deduped count (apichart's "≥3 distinct
 * points" gate, verbatim semantics).
 */
export function radarPreconditions(points: readonly RadarPoint[]): RadarPreconditionsResult {
  let droppedNaN = 0, droppedDupe = 0;
  const out: RadarPoint[] = [];
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) { droppedNaN++; continue; }
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.x === p.x && prev.y === p.y) { droppedDupe++; continue; }
    out.push(p);
  }
  while (out.length >= 2 && out[out.length - 1].x === out[0].x && out[out.length - 1].y === out[0].y) {
    out.pop(); droppedDupe++;                 // closed-loop wraparound dupe
  }
  return { ok: out.length >= 3, points: out, droppedNaN, droppedDupe };
}

/**
 * Nearest spoke index for a cursor angle, N spokes at 90° − i·(360°/N) (top-start, clockwise
 * — apichart's π/2 − 2πi/N and the family default direction). Distance is the WRAPPED angular
 * distance min(|Δ|, 360 − |Δ|) — the apichart ±180°-seam regression (its unwrapped |Δ| picks
 * a spoke ~360° "away" across the seam). Exact ties round toward the clockwise-next spoke
 * (round-half-up on the spoke coordinate — deterministic, documented). Non-finite angle or
 * N < 1 → −1.
 */
export function spokeSnap(angleDeg: number, N: number): number {
  if (!Number.isFinite(angleDeg) || !Number.isInteger(N) || N < 1) return -1;
  const step = 360 / N;
  let u = (90 - angleDeg) % 360;              // clockwise spoke coordinate — fmod is exact
  if (u < 0) u += 360;
  return Math.round(u / step) % N;
}

/** Spoke i's angle in family convention degrees: 90° − i·(360°/N). Display/test helper. */
export function spokeAngle(i: number, N: number): number {
  return 90 - i * (360 / N);
}
