// src/chart-render/ordinal-axis.ts — the ORDINAL X voice (DESIGN-axes.md:85: "one tick per
// category / bar-index; no nice-numbering"). The categorical bar chart's axis: one label per
// category, centred under its bar by the SAME `bar + 0.5` convention every consumer already
// applies, thinned by label width when the slot pitch is too tight.
//
// Ticks are SHAPED like timeTicks' intraday rung ({ bar, label, kind: 'time' }) so BOTH
// existing consumers — the 2D els loop (render.ts buildTimeAxisEls: snap 0.5, faint minor
// grid classes) and the 3D projected axis (time-axis-3d.ts) — consume them UNCHANGED. The
// 'time' kind here means "the faint minor-grid tick shape", not calendar semantics: an
// ordinal axis has no period separators by construction (no crossKind ever).
//
// THINNING is ABSOLUTE-anchored (multiples of step from bar 0, never from viewStart — the
// polarLabelStep discipline: a pan can never make labels jump between anchor sets), and the
// step derives from the GLOBAL widest label (stable under pan/zoom of the window; a
// window-local estimate would re-pitch the axis while panning). No nice-numbering anywhere.
//
// Tier T0 (chart-render): pure, no DOM. Node-tested in ordinal-axis.test.mjs.

import { UI_ADVANCE_EM, advanceUnits } from './radial-chrome.ts';   // S-D [TextMetric]: one advance impl (the local duplicate folded)

/** Matches the timeTicks tick shape the axis consumers read ({bar, label, kind}). */
export interface OrdinalTick {
  readonly bar: number;
  readonly label: string;
  readonly kind: 'time';
}

const ORDINAL_LABEL_FONT_PX = 10;   // the .time-label rendered size (chart.css) — the width-estimate basis
const ORDINAL_LABEL_GAP_PX = 12;    // minimum clear air between neighbouring labels

/** The pan-stable thinning step: every step-th category, sized so the GLOBAL widest label
 *  plus a gap fits the pitch. Exposed for tests (the pure pitch law). ≥ 1 always. */
export function ordinalStep(categories: readonly string[], slot: number, minGapPx: number = ORDINAL_LABEL_GAP_PX): number {
  if (!(slot > 0)) return 1;
  let maxLen = 1;
  for (const c of categories) {
    const L = c ? advanceUnits(c) : 0;
    if (L > maxLen) maxLen = L;
  }
  const estPx = maxLen * ORDINAL_LABEL_FONT_PX * UI_ADVANCE_EM + minGapPx;
  return Math.max(1, Math.ceil(estPx / slot));
}

/**
 * One tick per visible category, absolute-anchored thinning. Empty-string categories emit no
 * tick (a label-less bar keeps its position; the axis never voices '').
 *
 * `projectX` (the 3D consumer's camera map, same contract as timeTicks') adds a SECOND
 * de-overlap pass ON THE PROJECTED coordinate: yaw compresses the receding side, so
 * slot-pitch spacing alone can collide labels there. All ordinal ticks are equal strength ⇒
 * the keep rule is a simple left-to-right greedy at the same width estimate. 2D passes none.
 */
export function ordinalTicks(opts: { viewStart: number; viewEnd: number; slot: number; categories: readonly string[]; minGapPx?: number; projectX?: (bar: number) => number }): OrdinalTick[] {
  const { categories, slot } = opts;
  const n = categories.length;
  if (!n || !(slot > 0)) return [];
  const s = Math.max(0, Math.ceil(opts.viewStart));
  const e = Math.min(n - 1, Math.floor(opts.viewEnd));
  if (e < s) return [];
  const step = ordinalStep(categories, slot, opts.minGapPx);
  const out: OrdinalTick[] = [];
  for (let b = Math.ceil(s / step) * step; b <= e; b += step) {
    const label = categories[b];
    if (label) out.push({ bar: b, label, kind: 'time' });
  }
  if (!opts.projectX || out.length < 2) return out;
  let maxLen = 1;
  for (const c of categories) { const L = c ? advanceUnits(c) : 0; if (L > maxLen) maxLen = L; }
  const minPx = maxLen * ORDINAL_LABEL_FONT_PX * UI_ADVANCE_EM + (opts.minGapPx ?? ORDINAL_LABEL_GAP_PX);
  const kept: OrdinalTick[] = [];
  let lastPx = -Infinity;
  for (const t of out) {
    const px = opts.projectX(t.bar);
    if (!Number.isFinite(px)) continue;                    // behind the image plane — not on screen
    if (px - lastPx >= minPx) { kept.push(t); lastPx = px; }
  }
  return kept;
}
