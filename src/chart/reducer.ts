// src/chart/reducer.ts — pure transitions for the chart instance state (see chart/state.ts).
//
// Contract: reduce(state, action) returns the SAME reference for a no-op (so the caller can
// skip renders/events on identity), a NEW frozen state otherwise. Stale async loads are
// rejected HERE (seriesLoaded carries the asset:tf it loaded; a mismatch with the current
// selection is ignored) so a slow ensure() resolving after the user switched away can never
// clobber the fresh series' view.

import { EMPTY_VIEW, EMPTY_TYPE_PARAMS, MIN_VIEW_BARS, defaultView } from './state.ts';
import type { ChartState, TypeParams, ViewRange } from './state.ts';

/**
 * A chart-state transition. `seriesLoaded.anchor`: the previous visible era mapped onto the NEW
 * series' bar indices (timestamp re-anchoring — a timeframe switch keeps the same dates on screen
 * instead of snapping to the default window). Clamped like any view; a degenerate anchor falls
 * back to the default window. `setType.seriesType` (the payload field can't be `type` — that's
 * the action discriminant): the representation registry id; the HOST validates it against the
 * registry BEFORE dispatching (the reducer stays registry-blind — pure state).
 */
export type ChartAction =
  | { type: 'setAsset'; asset: string }
  | { type: 'setTf'; tf: string }
  | { type: 'seriesLoaded'; asset: string; tf: string; length: number; anchor?: { start: number; end: number } }
  | { type: 'setVisibleRange'; start: number; end: number }
  | { type: 'liveExtended'; length: number }
  | { type: 'setType'; seriesType: string; typeParams?: TypeParams }
  | { type: 'displayLenChanged'; length: number };

/** Shallow scalar equality of two TypeParams bags (serializable scalars only, by contract).
 *  NaN-aware: two NaN values compare EQUAL here — else an (out-of-contract but representable)
 *  NaN param would make every setType a spurious transition (render + event per call). */
function sameParams(a: TypeParams, b: TypeParams): boolean {
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    const av = a[k], bv = b[k];
    if (av !== bv && !(typeof av === 'number' && typeof bv === 'number' && Number.isNaN(av) && Number.isNaN(bv))) return false;
  }
  return true;
}

/**
 * Clamp an arbitrary requested window onto [0..len-1] keeping spans in
 * [MIN_VIEW_BARS..len]: round to integers, order the pair, grow a too-small span
 * rightward, shrink a too-large one to the whole series, then shift back inside
 * the data. Non-finite input → null (caller keeps the current view).
 * @param start @param end @param len
 */
export function clampView(start: number, end: number, len: number): ViewRange | null {
  if (len <= 0 || !Number.isFinite(start) || !Number.isFinite(end)) return null;
  let s = Math.round(Math.min(start, end));
  let e = Math.round(Math.max(start, end));
  const minSpan = Math.min(MIN_VIEW_BARS, len);
  if (e - s + 1 < minSpan) e = s + minSpan - 1;
  if (e - s + 1 > len) { s = 0; e = len - 1; }
  if (s < 0) { e -= s; s = 0; }
  if (e > len - 1) { s -= e - (len - 1); e = len - 1; }
  if (s < 0) s = 0; // both clamps fired (span === len)
  return Object.freeze({ start: s, end: e });
}

export function reduce(state: ChartState, action: ChartAction): ChartState {
  switch (action.type) {
    case 'setAsset': {
      if (!action.asset || action.asset === state.asset) return state;
      // selection changed → the loaded series is no longer ours; empty until seriesLoaded
      return Object.freeze({ ...state, asset: action.asset, seriesLen: 0, view: EMPTY_VIEW });
    }
    case 'setTf': {
      if (!action.tf || action.tf === state.tf) return state;
      return Object.freeze({ ...state, tf: action.tf, seriesLen: 0, view: EMPTY_VIEW });
    }
    case 'seriesLoaded': {
      if (action.asset !== state.asset || action.tf !== state.tf) return state; // stale load
      const len = Math.max(0, action.length | 0);
      const anchored = action.anchor ? clampView(action.anchor.start, action.anchor.end, len) : null;
      return Object.freeze({ ...state, seriesLen: len, view: anchored || defaultView(len) });
    }
    case 'liveExtended': {
      // The live tail appended/reshaped bars: track the new total, and FOLLOW the right
      // edge iff the user was pinned there (TradingView behavior — a panned-back view
      // stays put while the feed grows off-screen).
      if (state.seriesLen === 0) return state;
      const len = Math.max(0, action.length | 0);
      if (len === state.seriesLen) return state;
      const pinned = state.view.end >= state.seriesLen - 1;
      const span = state.view.end - state.view.start;
      const view = pinned
        ? clampView(len - 1 - span, len - 1, len)            // span-preserving slide to the new edge
        : clampView(state.view.start, state.view.end, len);  // panned-back: hold position
      return Object.freeze({ ...state, seriesLen: len, view: view || defaultView(len) });
    }
    case 'setVisibleRange': {
      const view = clampView(action.start, action.end, state.seriesLen);
      if (!view) return state;
      if (view.start === state.view.start && view.end === state.view.end) return state;
      return Object.freeze({ ...state, view });
    }
    case 'displayLenChanged': {
      // DP-3 T3-E: the DISPLAYED length moved without a data reload — a Class-B type switch (raw bars →
      // columns), a B live rebuild (extension/reversal appends), or the switch back to an A type. The
      // view state is DISPLAY-UNIT space (the engine treats a column as a "bar"), so re-fit it here with
      // liveExtended's EXACT semantics (review T3 pass-1 MEDIUM): pinned to the right edge → follow it,
      // span-preserving; panned back → HOLD position (clamped) — a live renko tick must never yank a
      // panned-back user to the edge. A-types always no-op (displayed length == seriesLen — the caller
      // compares before dispatching).
      const len = Math.max(0, action.length | 0);
      if (!len || len === state.seriesLen) return state;
      const pinned = state.view.end >= state.seriesLen - 1;
      const span = Math.max(0, state.view.end - state.view.start);
      const view = pinned
        ? clampView(len - 1 - span, len - 1, len)            // span-preserving slide to the new edge
        : clampView(state.view.start, state.view.end, len);  // panned-back: hold position
      return Object.freeze({ ...state, seriesLen: len, view: view || defaultView(len) });
    }
    case 'setType': {
      // A representation swap over the SAME series: field-only update — NO seriesLen/view reset
      // (shared-A: identical time map; copying setAsset's reset would blank the chart). Same
      // id + same params → same reference (the setType('candle') idempotence gate rides this).
      if (!action.seriesType) return state;
      const params: TypeParams = action.typeParams ? Object.freeze({ ...action.typeParams }) : EMPTY_TYPE_PARAMS;
      if (action.seriesType === state.type && sameParams(params, state.typeParams)) return state;
      return Object.freeze({ ...state, type: action.seriesType, typeParams: params });
    }
    default:
      return state;
  }
}
