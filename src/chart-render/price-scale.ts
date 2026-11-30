// src/chart-render/price-scale.ts — single source of truth for the Y-axis (price) scale.
//
// Pure, framework-free, node-testable. Imported directly by every consumer
// (training.ts, editor.ts, chart/*, mini-htf, …) — no window bridge; each
// caller passes this chart's / the global scale mode. Eventual home:
// src/chart/core/price-scale.js — it
// moves together with geometry.js when the chart library is relocated (Tier 2).
//
// CONSOLIDATES the previously-divergent inline copies in training.js, editor.js
// and mini-htf/render.js onto ONE implementation, keeping the MOST ADVANCED
// behavior of each:
//   • log band with PARAMETERIZED margins — main chart ±3% (training/editor) vs
//     the mini-HTF band ±0.8% — instead of a hard-coded constant per call site;
//   • the RICH price formatter (editor's): forex RATE mode, $1–$1k 2-dp,
//     sub-$1 ~3-significant-figures, and a non-finite guard. A strict SUPERSET
//     of the old simple integer-$ formatter (which silently rendered DOGE/XRP/
//     forex as "0$"/"1$"), so converging onto it is an upgrade, not a loss.
//
// Scale mode is LOG or LINEAR, selected per call via the trailing `mode` arg (default 'log' → existing
// callers unchanged). The band stores priceMin/priceMax in the ACTIVE mode's space (log values for log,
// raw price for linear); priceToY/yToPrice must be called with the SAME mode that built the band.

// Margin presets: low/high multipliers applied to the data range (before the log, in log mode).
export const MARGIN_MAIN = Object.freeze({ lo: 0.97, hi: 1.03 });   // main chart ±3%
export const MARGIN_MINI = Object.freeze({ lo: 0.992, hi: 1.008 }); // mini-HTF band ±0.8%

// Default price-formatting context: plain $-denominated asset (not forex).
export const DEFAULT_PRICE_CTX = Object.freeze({ isFx: false, decimals: 0 });
export interface PriceCtx { isFx?: boolean; decimals?: number; priceFormatter?: (v: number) => (string | number); }
// 'percent' is a DISPLAY mode layered on LINEAR arithmetic: the pack bakes a ratio (p/a₀) and the anchor +
// "%" live in the per-draw viewport affine and the axis/crosshair formatter (see percent-scale.ts), NOT in
// fwd/inv here — so every price↔value↔pixel function treats 'percent' exactly like 'linear' (identity, no
// log), and the percent-ness is added on top. This keeps the sealed fast paths and the log/linear goldens
// untouched while making 'percent' a first-class ScaleMode value across the API.
export type ScaleMode = 'log' | 'linear' | 'percent';
export interface PriceBand { priceMin: number; priceMax: number; }
export interface MarginPreset { lo: number; hi: number; }

// price ⇄ scale-space mapping for the active mode. log: ln(price) (price>0 only); linear/percent: identity
// (percent's transform is the viewport affine, not here — see the ScaleMode note above).
const fwd = (price: number, mode: ScaleMode): number => (mode === 'log' ? Math.log(price) : price);
const inv = (v: number, mode: ScaleMode): number => (mode === 'log' ? Math.exp(v) : v);

// price ⇄ SCALE-SPACE value, exposed. `value` = ln(price) in log mode, price in linear — the axis-agnostic
// vertical coordinate the band (priceMin/priceMax), makeYTransform, bandCentre, and the 3D data-space candle
// pack all speak. The 3D pack bakes `vRel = priceToValue(price, mode) − vOrigin`; exposing ONE seam keeps the
// pack, the Viewport's value band, and the price↔value round-trip on a single source instead of re-inlining
// `Math.log`/`Math.exp` per call site. (priceToY/makePriceToY keep their own inlined fwd as the hot-path form;
// these are byte-identical to it — same expression — so no behavior changes and the goldens stay stable.)
export function priceToValue(price: number, mode: ScaleMode = 'log'): number { return fwd(price, mode); }
export function valueToPrice(value: number, mode: ScaleMode = 'log'): number { return inv(value, mode); }

// Price band for [lo, hi] with the given margins → { priceMin, priceMax } in the mode's space.
// (Name kept for back-compat across call sites; `mode` extends it to linear behind the same signature.)
export function logBand(lo: number, hi: number, margin: MarginPreset = MARGIN_MAIN, mode: ScaleMode = 'log'): PriceBand {
  return { priceMin: fwd(lo * margin.lo, mode), priceMax: fwd(hi * margin.hi, mode) };
}

// price → y pixel. The axis points down: lo→bottom, hi→top. LOG mode guards non-positive / non-finite
// price → NaN (a corrupt level, price ≤ 0/NaN, must never draw a misplaced line; ≤0 is undefined for log).
// LINEAR mode only requires a finite price (≤0 is well-defined on a linear axis).
export function priceToY(price: number, priceMin: number, priceMax: number, padT: number, chartH: number, mode: ScaleMode = 'log'): number {
  if (mode !== 'log') { if (!Number.isFinite(price)) return NaN; }   // linear + percent: finite guard
  else if (!(price > 0)) return NaN;                                 // log: >0 guard
  return padT + (1 - (fwd(price, mode) - priceMin) / (priceMax - priceMin)) * chartH;
}

// y pixel → price (exact inverse of priceToY for the same mode).
export function yToPrice(y: number, priceMin: number, priceMax: number, padT: number, chartH: number, mode: ScaleMode = 'log'): number {
  const t = 1 - (y - padT) / chartH;
  return inv(priceMin + t * (priceMax - priceMin), mode);
}

// HOT-PATH scale factory. Build ONCE per render (from the band + geometry) and call the returned closure
// per point — the inner-loop form of priceToY. It hoists every loop-invariant the JS engine can't: the
// mode branch is resolved HERE (not per point → no misprediction), `fwd` is inlined (no per-point call),
// `span` is precomputed once, and the closure captures the resolved mode so the per-point BRIDGE
// indirection is gone. It deliberately keeps the SAME arithmetic shape as priceToY (the `/span` division
// is NOT turned into a precomputed-reciprocal multiply) so its output is **byte-identical** to
// priceToY(...,mode) — not merely close. That bit-identity is the contract that lets the chart's
// full-precision arcade-data snapshot (renderchart-golden) stay stable while we still shed the call /
// indirection / branch overhead that dominates this loop in JS. Proven by the exact-equality test.
export function makePriceToY(priceMin: number, priceMax: number, padT: number, chartH: number, mode: ScaleMode = 'log'): (price: number) => number {
  const span = priceMax - priceMin;   // byte-stable: (X-priceMin)/span === priceToY's inline /(priceMax-priceMin)
  return mode !== 'log'   // linear + percent share the identity (finite-guarded) hot path
    ? (price: number) => (Number.isFinite(price) ? padT + (1 - (price - priceMin) / span) * chartH : NaN)
    : (price: number) => (price > 0 ? padT + (1 - (Math.log(price) - priceMin) / span) * chartH : NaN);
}

// The "nice" step for [lo, hi] at a label-count target: a 1/2/2.5/5/10 × 10^n ladder.
// Exposed for the axis model (price-axis.ts), which derives the major/minor strength
// from the step's decade. target=4 reproduces the historical niceTicks step byte-for-byte.
export function niceTickStep(lo: number, hi: number, target = 4): number {
  const span = hi - lo;
  const rough = span / target;
  const exp = Math.floor(Math.log10(rough));
  const base = Math.pow(10, exp);
  const candidates = [1, 2, 2.5, 5, 10];
  let step = base;
  for (const m of candidates) {
    const s = m * base;
    if (s >= rough * 0.7) { step = s; break; }
  }
  return step;
}

// "Nice" axis tick values across [lo, hi] at a label-count target, bounded to the
// (slightly slack) data range. The density-adaptive form of the historical niceTicks —
// price-axis.ts derives `target` from the pane height (DESIGN-axes §2/§7).
// A domain whose SLACK arithmetic overflows f64 (an endpoint within 0.1% of ±MAX_VALUE, or
// a span that overflows) has no usable ladder and returns NO ticks — the defined poison
// (radial pass-6 MED: hi·1.001 = Infinity made the walk's bound infinite while v += step
// overflowed to Infinity too, so `Infinity <= Infinity` never exited and the array ran away
// to the 2^32 RangeError — a multi-GB freeze inside the render loop, reached through
// setGauge max ≈ MAX_VALUE). Healthy domains are arithmetically UNTOUCHED (bit-identical
// ticks — the cross-machine pin).
export function niceTicksTarget(lo: number, hi: number, target: number): number[] {
  if (!Number.isFinite(hi * 1.001) || !Number.isFinite(lo * 1.001) || !Number.isFinite(hi - lo)) return [];
  const step = niceTickStep(lo, hi, target);
  const out = [];
  const start = Math.ceil(lo / step) * step;
  for (let v = start; v <= hi * 1.001; v += step) {
    if (v >= lo * 0.999) out.push(v);
  }
  return out;
}

// "Nice" axis tick values across [lo, hi]: a 1/2/2.5/5/10 × 10^n step ladder
// aiming for ~4 ticks, bounded to the (slightly slack) data range.
// (Kept as the fixed-density compatibility voice — byte-identical to niceTicksTarget(lo, hi, 4).)
export function niceTicks(lo: number, hi: number): number[] {
  return niceTicksTarget(lo, hi, 4);
}

// Rich price label.
//   ctx.isFx        → forex RATE: no "$", native pip precision (ctx.decimals).
//   ≥ $1000         → compact "k$" (BTC/ETH/gold…), negatives preserved.
//   $1 – $1000      → up to 2 decimals, trailing zeros trimmed (SOL/silver…).
//   0               → "0$".
//   sub-$1          → ~3 significant figures, so a low-value asset is never "0$".
//   non-finite      → "—" (corrupt level data must never throw on .toFixed).
export function formatPrice(v: number, ctx: PriceCtx = DEFAULT_PRICE_CTX): string {
  if (!Number.isFinite(v)) return '—';
  // localization seam (B3-F): an embedder-supplied priceFormatter overrides BOTH voices (compact axis +
  // full read-out). Omitted → the native formatting below (the default path is byte-identical → goldens stable).
  if (ctx.priceFormatter) return String(ctx.priceFormatter(v));
  if (ctx.isFx) return v.toFixed(ctx.decimals);
  const a = Math.abs(v);
  if (a >= 1000) {
    const k = v / 1000;
    return (k >= 100 ? k.toFixed(0) : k.toFixed(k >= 10 ? 0 : 1)).replace(/\.0$/, '') + 'k$';
  }
  if (a >= 1) return v.toFixed(2).replace(/\.?0+$/, '') + '$';
  if (a === 0) return '0$';
  const dp = Math.min(8, 2 - Math.floor(Math.log10(a)));
  return v.toFixed(dp).replace(/0+$/, '').replace(/\.$/, '') + '$';
}

// FULL-precision price label — the VALUE READ-OUT voice (#11: OHLCV legend, crosshair price
// pill), distinct from the axis-gutter voice above: the axis compacts (a BTC tick label is
// fine as « 87k$ », ~2k$ granularity) but a read-out quoting a precise bar/cursor value must
// carry the asset's NATIVE precision (ctx.decimals = the stored price scale, log10(sc)) —
// « 86 637$ », never two different bars collapsing onto the same label.
//   ctx.isFx     → forex RATE at pip precision (identical to the axis — already full).
//   otherwise    → native decimals + thin-space thousands grouping (French voice) + '$'.
//   non-finite   → '—' (corrupt data never throws on .toFixed).
export function formatPriceFull(v: number, ctx: PriceCtx = DEFAULT_PRICE_CTX): string {
  if (!Number.isFinite(v)) return '—';
  if (ctx.priceFormatter) return String(ctx.priceFormatter(v));   // localization seam (B3-F); see formatPrice
  if (ctx.isFx) return v.toFixed(ctx.decimals);
  const s = v.toFixed(ctx.decimals);
  const dot = s.indexOf('.');
  const end = dot === -1 ? s.length : dot;
  return s.slice(0, end).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202F') + s.slice(end) + '$';
}
