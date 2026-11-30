// src/chart/state.ts — the chart instance's PURE state model (Tier 2 createChart).
//
// One immutable state object per chart instance + a tiny per-instance event emitter.
// No DOM, no globals, node-testable. The store/dispatch loop lives in chart/index.js;
// transitions live in chart/reducer.js. House model: audio/state.js + audio/reducer.js.
//
// `view` is an INCLUSIVE integer bar-index window [start..end] over the active series —
// the exact viewStart/viewEnd contract buildChartFrame consumes (chart-render/chart-frame.js).
// An EMPTY view is {start:0, end:-1} (nBars 0): the render loop blanks the svg on it, and it
// is the only view shape allowed while seriesLen === 0.

/** Smallest visible window (bars) — zoom clamps here, so a candle stays readable. */
export const MIN_VIEW_BARS = 10;
/** Boot/default window (bars): the most recent slice of the series, TradingView-style. */
export const DEFAULT_VIEW_BARS = 240;

export interface ViewRange { start: number; end: number; }
/** Per-type user params (serializable scalars only — they enter cache keys/persistence hashes,
 *  DESIGN-price-representations §4; the representation contract types them the same way). */
export type TypeParams = Readonly<Record<string, number | string | boolean>>;
/** The chart instance's immutable state model. */
export interface ChartState {
  asset: string;      // active asset id (manifest key, e.g. 'btc')
  tf: string;         // active timeframe token (asset-series.js grammar, e.g. '1d', '1h30')
  seriesLen: number;  // bar count of the LOADED series (0 = nothing loaded for asset:tf yet)
  view: ViewRange;    // inclusive visible bar window; empty ({0,-1}) iff seriesLen === 0
  type: string;       // main-series representation id (registry key, DP-3; 'candle' default) — survives asset/tf switches (a chart-level display mode, TV semantics)
  typeParams: TypeParams;   // per-type params (empty for candle/line/area v1; HA smoothing etc. later)
}

export const EMPTY_VIEW = Object.freeze({ start: 0, end: -1 });
export const EMPTY_TYPE_PARAMS: TypeParams = Object.freeze({});

/**
 * Initial state for a new chart instance (nothing loaded yet).
 * @param cfg
 */
export function initialState(cfg: { asset: string; tf: string; type?: string; typeParams?: TypeParams }): ChartState {
  return Object.freeze({
    asset: cfg.asset, tf: cfg.tf, seriesLen: 0, view: EMPTY_VIEW,
    type: cfg.type || 'candle',
    typeParams: cfg.typeParams ? Object.freeze({ ...cfg.typeParams }) : EMPTY_TYPE_PARAMS,
  });
}

/**
 * The default window onto a freshly loaded series: the last DEFAULT_VIEW_BARS bars.
 * @param length
 */
export function defaultView(length: number): ViewRange {
  if (length <= 0) return EMPTY_VIEW;
  return Object.freeze({ start: Math.max(0, length - DEFAULT_VIEW_BARS), end: length - 1 });
}

/**
 * Per-instance event bus (NOT app-wide — each createChart owns one).
 * on() returns the unsubscribe; emit() tolerates a listener throwing (one bad
 * subscriber must not starve the others or break the render loop).
 */
export function createEmitter() {
  const subs = new Map<string, Set<Function>>();
  return {
    on(event: string, cb: Function): () => void {
      let set = subs.get(event);
      if (!set) { set = new Set(); subs.set(event, set); }
      set.add(cb);
      return () => { set.delete(cb); };
    },
    emit(event: string, payload?: any) {
      const set = subs.get(event);
      if (!set) return;
      for (const cb of [...set]) {
        try { cb(payload); } catch (e) { console.error('[chart] listener', event, e); }
      }
    },
    /** Is anything subscribed to `event`? (lets the legend fall back to the popup when no inline editor consumes a selection) */
    hasListeners(event: string) { const set = subs.get(event); return !!(set && set.size); },
    clear() { subs.clear(); },
  };
}
