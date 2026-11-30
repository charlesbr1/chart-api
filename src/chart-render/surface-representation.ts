// src/chart-render/surface-representation.ts — SURFACE (DP-5 phase 2, P9): the 3D relief view
// of the SAME lattice the heatmap draws. One data model, two projections: at β=0 the
// heightfield projects injectively → the type DEGRADES to the P5 heatmap quad (draw-frame
// picks per frame — same texture, same version, zero extra upload); under tilt the P9 indexed
// mesh displaces the plane by the normalized intensity (renderer.drawSurface; in-shader
// central-difference normals — the §6.7 dossier). The pack is the heatmap pack under its own
// pipeline key; mode3d builds BOTH draw specs from it.

import type {
  RepresentationDescriptor, RepresentationParams, PrimitivePack, SeriesCore,
  LiveTick, LiveReduceResult,
} from './representation.ts';
import { reduceOhlcColumnar } from './representation.ts';
import type { CandleRenderFrame, CandleRenderScope } from './candle-representation.ts';
import { heatmapRenderPrimitive } from './heatmap-representation.ts';
import { INTERACTIONS } from './interaction-registry.ts';
import { ARIA_TYPE_NAMES } from './chart-aria.ts';
import { SERIES_DATA_SPECS, HEATMAP_DATA_SPEC, MAX_SURFACE_CELLS, type SeriesDataSpec } from './table-series.ts';

export const SURFACE_PIPELINE_KEY = 'ribbon:surface';

// The same lattice contract as the heatmap (x × y → value cells) PLUS the mesh-cell budget
// (review F5): the surface builds a (W−1)(H−1)·6 u32 index buffer, so its door caps the cell
// count where the heatmap (one quad — no mesh) needs only the texture ceiling. Over-cap binds
// error LOUDLY at setTable, naming the flat-only alternative.
export const SURFACE_DATA_SPEC: SeriesDataSpec = { ...HEATMAP_DATA_SPEC, type: 'surface-grid', maxCells: MAX_SURFACE_CELLS };
SERIES_DATA_SPECS['surface'] = SURFACE_DATA_SPEC;

export function surfaceRenderPrimitive(frame: CandleRenderFrame, scope: CandleRenderScope): PrimitivePack {
  return { ...heatmapRenderPrimitive(frame, scope), pipelineKey: SURFACE_PIPELINE_KEY };
}

interface SurfaceLiveState { bars: SeriesCore['bars'] }

export const SURFACE_REPRESENTATION: RepresentationDescriptor<
  SeriesCore, null, unknown, SurfaceLiveState, CandleRenderFrame, CandleRenderScope
> = {
  id: 'surface',
  klass: 'A2',
  transform(rawSeries: SeriesCore, _params: RepresentationParams): SeriesCore {
    return rawSeries;                                      // gridSeries built the store (the level band)
  },
  reduce: reduceOhlcColumnar,
  renderPrimitive: surfaceRenderPrimitive,
  updateLastUnit(_unit: null, _ctx: unknown): boolean { return false; },
  liveReduce(state: SurfaceLiveState, _tick: LiveTick): LiveReduceResult {
    return { kind: 'extend', store: state.bars };
  },
  capabilities: { seriesKind: 'ohlc', arcade: false, persistenceScope: 'shared-A', chromeVoice: 'none' },
};

// the §8/ARIA voices are the heatmap's (same lattice, same read-out semantics)
ARIA_TYPE_NAMES['surface'] = 'surface en relief';
INTERACTIONS['surface'] = INTERACTIONS['heatmap'];
