// src/chart-render/pane-axis.ts — the PER-PANE Y AXIS voice (DESIGN-axes §8, ph.4).
//
// A sub-pane (RSI / MACD / volume-family oscillator) speaks through the SAME WHICH×WHERE
// generator as the price axis (price-axis.ts priceTicks — never a parallel implementation):
// this module only RESOLVES what each pane kind feeds it, from the registry contract the
// host already renders ({paneScale, refLines} — indicators/registry.ts, and the flux
// indicator defs which share the same shape):
//   fixed        → the REFS ARE the voice (RSI speaks 30/50/70, stoch 20/80 — the owner-ruled
//                  §8 semantics; a nice ladder on a fixed band would just shout 0/50/100 over
//                  them), ladder OFF;
//   auto-absmax  → zero-centred band: the nice ladder + the refs, the value-0 refLine riding
//                  UNVOICED (the shipped zero-unlabeled stance — its line class .macd-zero/
//                  .pane-zero is the §8 "emphasized zero baseline");
//   auto-minmax  → data band: the nice ladder + any refs (ATR/OBV/kdj — refs usually absent);
//   ribbon/none  → categorical, NO axis (vMin/vMax null in PaneRenderInfo).
//
// The label voice (fmtPaneValue) composes the two SHIPPED voices: the refline label
// (integers plain, else 2-decimals trimmed — indicators-host's historical emit) and the
// compact volume voice (fmtVolCompact "1,2 M") for magnitudes ≥ 10⁴ (OBV/volume-scale
// ladders would overflow the 8px gutter as plain digits), plus adaptive decimals under
// 0.01 (an FX-pair MACD ladder tick ~0.003 must not read "0").
//
// Pure, no DOM — node-tested in pane-axis.test.mjs. Consumed by chart/indicators-host.ts
// (the 2D pane emit, S3) and chart-3d/price-axis-3d.ts via PaneRenderInfo.axis (S4).

import type { PriceAxisRef } from './price-axis.ts';
import { fmtVolCompact } from './drawings/types.ts';

/** The pane density divisor (§7 minLabelPx, PANE voice). The main axis' 90px targets 4 labels
 *  on a 360px plot; a 50-80px pane through that divisor lands target 2, and on a SYMMETRIC
 *  absmax band the 1-2-5 rounding then collapses the ladder to the lone 0 tick (span/2 → the
 *  next rung up) — the pane would voice nothing but its muted zero. 24 gives an 80px pane
 *  (72 inset) target 3 → ±half-band ticks; the 50px floor degrades to zero-only by design. */
export const PANE_MIN_LABEL_PX = 24;

/** What a pane feeds priceTicks — resolved once per pane render from the registry def. */
export interface PaneAxisSpec {
  /** false = the refs-only voice (fixed panes). */
  ladder: boolean;
  /** The registry refLines as strength-2 refs (value 0 unvoiced, others voiced + labeled). */
  refs: PriceAxisRef[];
  /** The pane label voice (ladder ticks; refs carry their own shipped label). */
  fmt: (v: number) => string;
  /** The §7 density divisor for the pane's inset height (PANE_MIN_LABEL_PX). */
  minLabelPx: number;
}

/** The pane gutter label voice — the shipped refline voice, compact ≥ 10⁴, adaptive < 0.01. */
export function fmtPaneValue(v: number): string {
  if (!Number.isFinite(v)) return '';
  const a = Math.abs(v);
  if (a >= 1e4) return fmtVolCompact(v);
  if (a === 0) return '0';
  if (Number.isInteger(v)) return String(v);
  if (a >= 0.01) return String(+v.toFixed(2));
  const dp = Math.min(8, 2 - Math.floor(Math.log10(a)));
  return String(+v.toFixed(dp));
}

/** The shipped refline-label voice (indicators-host historical emit) — refs keep it verbatim
 *  so the RSI 30/70 / cci ±100 labels stay byte-identical through the unified emit. */
function refLabel(v: number): string {
  return Number.isInteger(v) ? String(v) : String(+v.toFixed(2));
}

/**
 * Resolve a pane's axis spec from its registry contract, or null = no axis (ribbon /
 * unknown scale). `refLines` may be absent (minmax panes). The value-0 refLine maps to an
 * UNVOICED ref (line-only, its own class); every other threshold is voiced with the
 * shipped label voice.
 */
export function paneAxisFor(paneScale: string | undefined, refLines?: ReadonlyArray<{ value: number; cssClass: string }>): PaneAxisSpec | null {
  if (paneScale !== 'fixed' && paneScale !== 'auto-absmax' && paneScale !== 'auto-minmax') return null;
  const refs: PriceAxisRef[] = [];
  for (const rl of refLines || []) {
    if (!Number.isFinite(rl.value)) continue;
    refs.push(rl.value === 0
      ? { value: 0, cls: rl.cssClass, voiced: false }
      : { value: rl.value, cls: rl.cssClass, label: refLabel(rl.value) });
  }
  return { ladder: paneScale !== 'fixed', refs, fmt: fmtPaneValue, minLabelPx: PANE_MIN_LABEL_PX };
}
