// src/chart-render/representations.ts — the RepresentationDescriptor REGISTRY (foundation:
// registries-not-switches). This is the ASSEMBLY POINT: each shipped descriptor is imported and
// registered EXPLICITLY here (never import-time self-registration — the F2 lesson: hidden
// side-effect wiring is how window.* grew), and `pickRepresentation` mirrors the SVG-era
// `pickSeriesRenderer` semantics exactly: unknown/absent type → the candle default — a mid-frame
// pick NEVER throws on a bad type id. DP-3 grows this file one import + one register per type.
//
// Tier: T0 (chart-render). Storage erases the per-type generics to the core-defaulted view —
// TS method bivariance admits the narrowed implementations; a consumer that needs the precise
// shapes uses the exported constant (CANDLE_REPRESENTATION) directly, never a re-cast.

import type { RepresentationDescriptor } from './representation.ts';
import { CANDLE_REPRESENTATION } from './candle-representation.ts';
import { LINE_REPRESENTATION } from './line-representation.ts';
import { AREA_REPRESENTATION } from './area-representation.ts';
import { OHLC_BAR_REPRESENTATION, HOLLOW_REPRESENTATION, HILOW_REPRESENTATION } from './ohlc-representations.ts';
import {
  STEP_LINE_REPRESENTATION, LINE_MARKERS_REPRESENTATION, BASELINE_REPRESENTATION, HLC_AREA_REPRESENTATION,
} from './line-family-representations.ts';
import { COLUMNS_REPRESENTATION, BAR_REPRESENTATION } from './columns-representation.ts';
import { BOX_REPRESENTATION } from './box-representation.ts';
import { HEIKIN_REPRESENTATION } from './heikin-representation.ts';
import { RENKO_REPRESENTATION } from './renko-representation.ts';
import { PF_REPRESENTATION } from './pf-representation.ts';
import { KAGI_REPRESENTATION } from './kagi-representation.ts';
import { RANGE_REPRESENTATION } from './range-representation.ts';
import { TLB_REPRESENTATION } from './three-line-break-representation.ts';
import { SCATTER_REPRESENTATION } from './scatter-representation.ts';
import { AREA_RANGE_REPRESENTATION } from './area-range-representation.ts';
import { BUBBLE_REPRESENTATION } from './bubble-representation.ts';
import { SPLINE_REPRESENTATION } from './spline-representation.ts';
import { HEATMAP_REPRESENTATION } from './heatmap-representation.ts';
import { SURFACE_REPRESENTATION } from './surface-representation.ts';
import { SCATTER3D_REPRESENTATION, LINE3D_REPRESENTATION } from './relief3d-representations.ts';

/** The erased-core registry view (defaults = the F5 core frame/scope). */
export type StoredRepresentation = RepresentationDescriptor;

const REGISTRY: Record<string, StoredRepresentation | undefined> = Object.create(null);

/**
 * Register a shipped descriptor. A duplicate id THROWS — a silent overwrite would make dispatch
 * order load-bearing; assembly must be explicit and single (the assertive-registry stance of
 * src/layout/slots.ts, which throws on contract misuse rather than smoothing it over).
 */
export function registerRepresentation(d: StoredRepresentation): void {
  if (REGISTRY[d.id]) throw new Error(`representation '${d.id}' already registered`);
  REGISTRY[d.id] = d;
}

/**
 * Resolve a series type to its descriptor — pickSeriesRenderer's exact semantics on the GPU side:
 * keyed dispatch, `'candle'` default, candle fallback for an unregistered id (render never throws).
 */
export function pickRepresentation(type?: string): StoredRepresentation {
  return REGISTRY[type || 'candle'] || CANDLE_REPRESENTATION;
}

/** The registered type ids (introspection/tests). */
export function listRepresentations(): readonly string[] {
  return Object.keys(REGISTRY);
}

// ── the assembly (one line per shipped type — DP-3 appends here) ──────────────────────────────
registerRepresentation(CANDLE_REPRESENTATION);
registerRepresentation(LINE_REPRESENTATION);
registerRepresentation(AREA_REPRESENTATION);
// DP-3 T1 — the remaining A1 candle-node types (pure GPU draw-style swaps on the candle prism pack).
registerRepresentation(OHLC_BAR_REPRESENTATION);
registerRepresentation(HOLLOW_REPRESENTATION);
registerRepresentation(HILOW_REPRESENTATION);
// DP-3 T2.1 — the remaining A2 line-family types (derived close-store; ribbon/path variants).
registerRepresentation(STEP_LINE_REPRESENTATION);
registerRepresentation(LINE_MARKERS_REPRESENTATION);   // line + fixed-px dot markers (buffers.vertex = dot billboards)
registerRepresentation(BASELINE_REPRESENTATION);       // two-colour band spanning close↔refLevel (split fill)
registerRepresentation(HLC_AREA_REPRESENTATION);       // real high-low band + close line (h/l-fit, not close-fit)
// DP-3 T2.2 — columns/histogram (kind:'quad'): two-colour P2 columns from a baseline (o=baseline, c=value).
registerRepresentation(COLUMNS_REPRESENTATION);
// DP-3 T2.3 — Heikin-Ashi (A2 value transform on the prism candle pack): the recursive HA-OHLC smoothing.
registerRepresentation(HEIKIN_REPRESENTATION);
// DP-3 T3-E — Renko (the Class-B pathfinder): price-event re-binned bricks on the P2 quad kernel.
registerRepresentation(RENKO_REPRESENTATION);
// DP-3 T4 — Point & Figure (the flagship): the level-walk column reducer; quad silhouette in P2,
// X/O glyph instancing in P3 (this registration line never changes).
registerRepresentation(PF_REPRESENTATION);
// DP-3 Kagi — the variable-width polyline (yin/yang latch); lowers onto the shipped line-expand SLAB kernel
// as two thin/thick streams — zero new GPU surface.
registerRepresentation(KAGI_REPRESENTATION);
registerRepresentation(RANGE_REPRESENTATION);   // DP-3 item A — Class B fixed-price-range candles (the candle prism pack, key-rewritten)
registerRepresentation(TLB_REPRESENTATION);     // DP-3 item B — Class B Three-Line-Break (the renko box silhouette; the 17/17 catalog closer)
// DP-5 phase 1 — the general catalog's cartesian openers (Table-fed via table-series.ts).
registerRepresentation(SCATTER_REPRESENTATION); // dots-only P3 markers (the line-markers billboard stream, no stroke)
registerRepresentation(AREA_RANGE_REPRESENTATION); // P6 band between two value series + both edge strokes (the HLC band, close line → edge pair)
registerRepresentation(BUBBLE_REPRESENTATION);     // per-point-radius P3 (the dotsSized kernel; area-true √ scale off the Table size channel)
registerRepresentation(SPLINE_REPRESENTATION);     // Catmull-Rom curve-preprocess on the close polyline (P1 ribbon — zero new GPU surface)
registerRepresentation(HEATMAP_REPRESENTATION);    // P5 texture+LUT grid (one data-space quad; the lattice rides aux.heatValues/heatLevels)
registerRepresentation(BAR_REPRESENTATION);        // DP-5 burndown — categorical bar: the columns P2 clone; the ordinal X voice lives on the series (categories), not here
registerRepresentation(BOX_REPRESENTATION);        // D15 box plot — body columns (q1→q3) + the AUX_SEGMENTS chrome (median/stems/caps)
registerRepresentation(SURFACE_REPRESENTATION);    // P9 relief mesh over the SAME lattice (flat degrades to the heatmap quad)
// DP-5 P9 leftovers — the relief-3D pair (Table z column → the surface's depth axis).
registerRepresentation(SCATTER3D_REPRESENTATION);  // P3 round-SDF dots at (x, y, z) on the dots3d kernel (flat degrades to the plane cloud)
registerRepresentation(LINE3D_REPRESENTATION);     // P4 slab along (x, y, z) — per-point ds on the shipped line-expand + dots3d round joins
