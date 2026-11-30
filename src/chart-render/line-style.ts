// src/chart-render/line-style.ts — the LINE-STYLE surface (V2-1): the user-facing solid/dashed/dotted
// styles for the ribbon-rendered main series, resolved from the series typeParams. The GPU mechanism is
// item C's analytic arc dash (drawMainRibbonArc u.dash — period/duty in screen px, fwidth-feathered,
// relief-correct); THIS module owns only the taxonomy + presets so the producer (mode3d), the toolbar
// picker and the tests share one source. `lineStyle` is a pure STYLE param — deliberately NOT in any
// gridParamKeys (it never changes the walk, the displayed store, or the drawings slot).
//
// Tier: T0 (chart-render). Pure data + two pure resolvers.

export const LINE_STYLES = Object.freeze(['solid', 'dashed', 'dotted'] as const);
export type LineStyle = (typeof LINE_STYLES)[number];

/** The dash descriptors per non-solid style — screen-px period + on-duty (the item-C shader contract). */
export const LINE_DASH_PRESETS: Readonly<Record<Exclude<LineStyle, 'solid'>, { periodPx: number; duty: number }>> = Object.freeze({
  dashed: Object.freeze({ periodPx: 12, duty: 0.5 }),
  dotted: Object.freeze({ periodPx: 5, duty: 0.32 }),
});

/** Resolve a typeParams bag to a LineStyle ('solid' for absent/unknown — the byte-identical default). */
export function lineStyleOf(params: Readonly<Record<string, unknown>> | null | undefined): LineStyle {
  const v = params && params.lineStyle;
  return v === 'dashed' || v === 'dotted' ? v : 'solid';
}

/** The dash descriptor for a typeParams bag, or undefined when solid (the caller keeps the plain draw). */
export function dashOf(params: Readonly<Record<string, unknown>> | null | undefined): { periodPx: number; duty: number } | undefined {
  const s = lineStyleOf(params);
  return s === 'solid' ? undefined : LINE_DASH_PRESETS[s];
}
