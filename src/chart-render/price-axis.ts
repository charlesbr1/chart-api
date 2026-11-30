// src/chart-render/price-axis.ts — the PRICE AXIS model (DESIGN-axes §2/§3): WHICH ticks × WHERE they land.
//
// The price-side mirror of time-axis.ts. An axis factors into two concerns:
//   WHICH — which values get a candidate mark. Pure data-space math per scale mode:
//           nice-numbers (linear/percent), nice-per-decade (wide log spans). Deterministic, T0.
//   WHERE — where each mark lands on screen. The `posY` seam: the flat band affine at β=0,
//           or the 3D camera projection under tilt (price-axis-3d.ts). Per-machine pixel float.
// The two meet at THINNING: label collision-resolution runs on the POSITIONED coordinate
// (strongest-first, like timeTicks), so which labels survive under tilt depends on where they
// actually land — the receding side drops more. A non-finite posY (anchor at/behind the image
// plane) drops the tick entirely.
//
// Strength ladder (§2): log majors = the 10ⁿ decades (2·10ⁿ/5·10ⁿ = minors); linear majors =
// every nice step that lands on the next-decade grid (5·10ᵉ for a pure-10ᵉ step). Thinning keeps
// strongest-first; gridline styling by strength becomes possible without re-deriving it.
//
// Reference class (§8, ph.4): strength 2 sits ABOVE the majors — the zero baseline (auto-promoted
// when the display band strictly crosses 0) and caller-supplied `refs` (pane thresholds; they
// replace colliding ladder values, may be UNVOICED = line-only, and carry their own line class).
// `ladder:false` = the refs-only voice (fixed panes); `fmt` overrides the label voice;
// `occupiedYs` seeds thinning with another axis' kept labels (shared-gutter arbitration, 3D).
//
// Density (§7): the label-count target scales with the pane height — target = max(2,
// floor(heightPx / minLabelPx)) — instead of the historical fixed 4. heightPx absent keeps the
// legacy target so existing emitters stay byte-identical.
//
// Log WHICH (§2): a span ≥ 1 decade generates nice-per-decade candidates (1·2·5 × 10ⁿ; decades
// sampled every k-th when the span outruns the target). A sub-decade span keeps the LINEAR
// generator positioned on the log map — the historical behavior, correct at that zoom (the
// linear-in-log crowding the per-decade ladder fixes only manifests on wide spans).
//
// Percent (`percentAnchor` > 0): candidates are generated in DISPLAY %-space (linear ladder),
// labelled as signed %, and positioned at their EQUIVALENT PRICE — the exact contract
// buildPriceTicks shipped; it lives here so every consumer (flat emitter, 3D tracker) shares it.
//
// No DOM, no globals — node-tested in price-axis.test.mjs. Consumed by chart-frame.ts
// (buildPriceTicks, the flat SVG emitter) and chart-3d/price-axis-3d.ts (the projected tracker).

import { niceTicksTarget, niceTickStep, formatPrice, type ScaleMode, type PriceCtx } from './price-scale.ts';
import { priceToPercent, percentToPrice, formatPercent } from './percent-scale.ts';

/** Vertical px of pane height per label — the density divisor (§7). floor(360..449 / 90) = 4,
 *  the historical fixed target on the shipped main-chart heights, so the default density is
 *  parity-preserving there while short panes thin and tall panes densify. */
export const MIN_PRICE_LABEL_PX = 90;

/** Minimum vertical px between two KEPT labels (the WHERE thinning gap). 14 = the shipped
 *  labelThinPx voice (chart/render.ts) — flat gaps are ~90px so it never bites at β=0; under
 *  tilt it is the effective guard as projected gaps compress. */
export const PRICE_LABEL_GAP_PX = 14;

/** A REFERENCE level — the strength-2 axis class (DESIGN-axes §8: pane thresholds like RSI
 *  30/50/70 or CCI ±100, and the pane zero baseline). A ref REPLACES a colliding ladder
 *  candidate (the ref's voice wins); a ref outside the display band is dropped. `voiced:false`
 *  emits the gridline only — keptLabel stays false and the ref never occupies label thinning
 *  (the shipped pane-zero-unlabeled stance). `cls` rides to the tick so the emitter can stamp
 *  the ref's own line class (.macd-zero / .pane-band) instead of the strength default. */
export interface PriceAxisRef {
  value: number;
  label?: string;
  cls?: string;
  voiced?: boolean;
}

/** One priced axis mark. Gridlines draw EVERY tick (the flat 2D contract); labels draw the
 *  keptLabel subset that survived collision thinning on the positioned coordinate. */
export interface PriceAxisTick {
  /** The RAW price of the mark (percent mode: the price equivalent of the % value). */
  price: number;
  /** The positioned coordinate — whatever `posY` returned (flat py, or the projected py). */
  y: number;
  /** The label string in the axis voice (formatPrice / signed percent / the fmt override). */
  label: string;
  /** 2 = reference/zero (§8 emphasized class), 1 = major (decade / next-decade-grid step),
   *  0 = minor. Thinning keeps strongest-first; gridline styling maps strength → class. */
  strength: 0 | 1 | 2;
  /** True iff the label survived strongest-first thinning at `labelGapPx`. */
  keptLabel: boolean;
  /** The ref-supplied line class (refs only — absent on ladder ticks). */
  cls?: string;
}

/** Inputs for {@link priceTicks}. lo/hi = the RAW display price range (post hint/override/
 *  compare-widen — the same pair buildPriceTicks receives). posY = the WHERE seam: flat py or
 *  the camera projection; a non-finite return drops that tick (behind the image plane).
 *  heightPx opts into density-adaptive WHICH; omitted → the legacy fixed target (byte-compat).
 *  refs/ladder/fmt/occupiedYs = the per-pane-Y additions (ph.4) — ALL absent ⇒ byte-identical:
 *  - refs: strength-2 candidates (see {@link PriceAxisRef});
 *  - ladder:false = the refs-only voice (fixed panes: RSI speaks 30/50/70, never a nice ladder);
 *  - fmt: label override for ladder ticks + label-less refs (pane voices — compact volume,
 *    plain oscillator values), receives the DISPLAY value (% in percent mode);
 *  - occupiedYs: pre-occupied label positions from OTHER axes sharing the gutter — labels must
 *    clear them too (the 3D emitter seeds panes with the main axis' kept set, main wins). */
export interface PriceTicksOpts {
  lo: number;
  hi: number;
  posY: (price: number) => number;
  mode?: ScaleMode;
  heightPx?: number;
  minLabelPx?: number;
  labelGapPx?: number;
  priceCtx?: PriceCtx;
  percentAnchor?: number | null;
  refs?: readonly PriceAxisRef[];
  ladder?: boolean;
  fmt?: (display: number) => string;
  occupiedYs?: readonly number[];
  /** The gap VOICED REFS enforce when claiming their label slot (default labelGapPx). Refs are
   *  SEMANTIC thresholds (ADX 40, CHOP 61.8) — the 2D pane emit passes 0 so closely-spaced
   *  registry refs never drop each other's label (the shipped pre-ph.4 stance: every non-zero
   *  threshold labeled); kept refs still OCCUPY the gutter, so ladder ticks yield to them at
   *  the normal gap. The 3D emitter omits it: under tilt the §3 projected de-overlap applies
   *  to refs too (compressed panes must thin — the headed-pinned behavior). */
  refLabelGapPx?: number;
}

interface Candidate { price: number; display: number; strength: 0 | 1 | 2; voiced?: boolean; label?: string; cls?: string; }

// Linear strength: a step m·10ᵉ promotes the ticks that land on the coarser grid — 5·10ᵉ for a
// pure 10ᵉ step (every 5th), 10ᵉ⁺¹ otherwise (every 5th/4th/2nd for m=2/2.5/5). Nice values are
// short decimals, so the float error on v/period is ≪ the 1e-4 near-integer tolerance.
function linearStrength(v: number, step: number): 0 | 1 {
  const e = Math.floor(Math.log10(step) + 1e-9);
  const pow = Math.pow(10, e);
  const isPureDecadeStep = Math.abs(step / pow - 1) < 1e-9;
  const period = isPureDecadeStep ? 5 * pow : 10 * pow;
  const m = v / period;
  return Math.abs(m - Math.round(m)) < 1e-4 ? 1 : 0;
}

// WHICH, linear ladder (also the percent ladder and the sub-decade log fallback): nice values
// across the display range at the density target, each classified major/minor.
function linearCandidates(dLo: number, dHi: number, target: number, toPrice: (d: number) => number): Candidate[] {
  const values = niceTicksTarget(dLo, dHi, target);
  const step = niceTickStep(dLo, dHi, target);
  const out: Candidate[] = [];
  for (const v of values) out.push({ price: toPrice(v), display: v, strength: linearStrength(v, step) });
  return out;
}

// WHICH, nice-per-decade (wide log spans): 10ⁿ majors across the in-range decades — sampled
// every k-th decade (anchored n ≡ 0 mod k, the absolute-decade phase) when the span outruns the
// target — plus the 2·10ⁿ / 5·10ⁿ minors when every decade is kept. The walk starts ONE decade
// below the first in-range major and filters each candidate individually: a decade whose major
// sits below `lo` can still land its minors inside the range (e.g. [4441, 64866] holds 5·10³
// while 10³ itself is out) — skipping the whole decade would silently drop them.
function perDecadeCandidates(lo: number, hi: number, target: number): Candidate[] {
  const nLo = Math.ceil(Math.log10(lo) - 1e-9);
  const nHi = Math.floor(Math.log10(hi) + 1e-9);
  const decades = nHi - nLo + 1;                       // in-range MAJOR count — the k divisor
  const k = Math.max(1, Math.ceil(decades / target));
  const out: Candidate[] = [];
  for (let n = nLo - 1; n <= nHi; n++) {
    if (k > 1 && ((n % k) + k) % k !== 0) continue;   // sampled phase: keep n ≡ 0 (mod k), negative-n safe
    const major = Math.pow(10, n);
    if (major >= lo && major <= hi) out.push({ price: major, display: major, strength: 1 });
    if (k === 1) {
      const m2 = 2 * major, m5 = 5 * major;
      if (m2 >= lo && m2 <= hi) out.push({ price: m2, display: m2, strength: 0 });
      if (m5 >= lo && m5 <= hi) out.push({ price: m5, display: m5, strength: 0 });
    }
  }
  return out.sort((a, b) => a.display - b.display);
}

/**
 * Build the priced axis marks for a display range — ascending by value, every candidate
 * positioned through `posY` (non-finite → dropped), labels thinned strongest-first to
 * `labelGapPx` on the positioned coordinate (§2 thinning — the price mirror of timeTicks).
 */
export function priceTicks({ lo, hi, posY, mode = 'log', heightPx, minLabelPx = MIN_PRICE_LABEL_PX, labelGapPx = PRICE_LABEL_GAP_PX, priceCtx, percentAnchor, refs, ladder, fmt, occupiedYs, refLabelGapPx }: PriceTicksOpts): PriceAxisTick[] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo)) return [];
  const target = heightPx != null && heightPx > 0 ? Math.max(2, Math.floor(heightPx / minLabelPx)) : 4;
  const wantLadder = ladder !== false;

  const pct = percentAnchor != null && Number.isFinite(percentAnchor) && percentAnchor > 0;
  let cand: Candidate[];
  let label: (c: Candidate) => string;
  let dLo: number, dHi: number;                     // the DISPLAY-space band (refs + zero live there)
  let toPrice: (d: number) => number;
  if (pct) {
    const a = percentAnchor as number;
    dLo = priceToPercent(lo, a); dHi = priceToPercent(hi, a);
    toPrice = (d) => percentToPrice(d, a);
    cand = wantLadder ? linearCandidates(dLo, dHi, target, toPrice) : [];
    label = (c) => c.label ?? (fmt ? fmt(c.display) : formatPercent(c.display));
  } else {
    const wideLog = mode === 'log' && lo > 0 && Math.log10(hi / lo) >= 1;
    dLo = lo; dHi = hi;
    toPrice = (d) => d;
    cand = wantLadder ? (wideLog ? perDecadeCandidates(lo, hi, target) : linearCandidates(lo, hi, target, toPrice)) : [];
    label = (c) => c.label ?? (fmt ? fmt(c.display) : formatPrice(c.display, priceCtx));
  }

  // ZERO BASELINE (§8): a display band STRICTLY crossing 0 promotes its 0 ladder tick to the
  // reference class (voiced — the main-axis zero keeps its label; percent's 0% row, a linear
  // band with negatives). A band with 0 AT the boundary (the bar zeroAnchor: lo=0) keeps its
  // ladder strength — the baseline sits on the axis edge there, not inside the plot. Log bands
  // never cross (lo>0 guards the per-decade walk; the ≤0 fallback IS the linear ladder).
  if (dLo < 0 && dHi > 0) {
    const z = cand.find((c) => c.display === 0);
    if (z) z.strength = 2;
  }

  // REFS (§8 strength-2): in-band refs REPLACE any colliding ladder candidate (the ref's
  // voice/class win — e.g. the pane zero ref flips the promoted ladder 0 to line-only);
  // out-of-band or non-finite refs are dropped. Nice values and thresholds are short
  // decimals — the collision test tolerates only float noise.
  if (refs) {
    for (const r of refs) {
      const v = r.value;
      if (!Number.isFinite(v) || v < dLo || v > dHi) continue;
      const eps = 1e-9 * Math.max(1, Math.abs(v));
      cand = cand.filter((c) => Math.abs(c.display - v) > eps);
      cand.push({ price: toPrice(v), display: v, strength: 2, voiced: r.voiced !== false, label: r.label, cls: r.cls });
    }
    cand.sort((a, b) => a.display - b.display);
  }

  // WHERE — position every candidate; a non-finite y (behind the image plane under tilt, or a
  // log-invalid price) is not drawable at all (no gridline either).
  const placed: Array<Candidate & { y: number }> = [];
  for (const c of cand) {
    const y = posY(c.price);
    if (Number.isFinite(y)) placed.push({ ...c, y });
  }

  // Label thinning — strongest first (refs > majors > minors), then ascending value for a
  // deterministic tie order; keep a label only if ≥ labelGapPx from every already-kept one on
  // the POSITIONED coordinate. Flat gaps (~90px) never bite at the shipped gap (14px), so the
  // β=0 kept set matches the historical sequential walk; under tilt the compressed side thins.
  // UNVOICED refs never enter (keptLabel stays false and they occupy no label slot); occupiedYs
  // seeds the kept set with OTHER axes' labels — a cross-axis collision drops THIS axis' label.
  const order = placed.map((_, i) => i).filter((i) => placed[i].voiced !== false).sort((ia, ib) =>
    placed[ib].strength - placed[ia].strength || placed[ia].display - placed[ib].display);
  const keptYs: number[] = occupiedYs ? [...occupiedYs] : [];
  const keptIdx = new Set<number>();
  for (const i of order) {
    const y = placed[i].y;
    const gap = placed[i].strength === 2 && refLabelGapPx != null ? refLabelGapPx : labelGapPx;
    if (keptYs.every((k) => Math.abs(k - y) >= gap)) { keptYs.push(y); keptIdx.add(i); }
  }

  return placed.map((c, i) => ({ price: c.price, y: c.y, label: label(c), strength: c.strength, keptLabel: keptIdx.has(i), ...(c.cls != null ? { cls: c.cls } : {}) }));
}
