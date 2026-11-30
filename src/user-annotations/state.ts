export const TOOL_TYPES = ['trendline', 'ray', 'xline', 'arrow', 'hline', 'vline', 'fib', 'text', 'rect', 'ellipse', 'polyline', 'triangle', 'channel', 'pen', 'highlighter', 'loupe', 'measure', 'priceRange', 'dateRange', 'dprRange', 'marker', 'markerdown', 'flag', 'plabel', 'note', 'callout', 'poslong', 'posshort', 'ladderlong', 'laddershort', 'qfib', 'nullodds', 'volcone', 'timeruler', 'levelaudit', 'pfcounth', 'pfcountv', 'pftrend45', 'erase'];   // ray/xline/arrow (line family) → kind:'trendline' + params (extendRight / extendLeft+extendRight / arrowEnd) — ONE kind, the codec/drag/grader are unchanged ; poslong/posshort (#13/#14) → kind:'position' ; ladderlong/laddershort (#112) → kind:'posladder' (both by d.side) ; qfib (#95) → kind:'qfib' ; nullodds (#94 Cote nulle) → kind:'nullodds' (1:1, 2-click, side inferred) ; volcone (#97 Cône de volatilité) → kind:'volcone' (1:1, 2-click, p2.price = reference level) ; timeruler (#98 Règle des délais) → kind:'timeruler' (1:1, 2-click, p2.price = target level, dir inferred) ; levelaudit (#92 Mémoire de niveau) → kind:'levelaudit' (1:1, 2-click = the two band edges, full-width, bars vestigial) ; callout (#annotations Légende) → kind:'callout' (2-click = cible → bulle, text via TextSettings)

// Kinds placed by a DRAG gesture (pointerdown opens the draft, the move pipeline rubber-bands, pointerup
// commits at the last preview point; a moveless click cancels). Shared by events.js placement + preview.
// NB: these are TOOL ids (= draft.kind during the gesture) — the range3 presets resolve to kind:'range3' on commit.
export const DRAG_CREATE_KINDS = new Set(['loupe', 'measure', 'priceRange', 'dateRange', 'dprRange']);

// #49 Projection de plage: Price / Date / Date&Price range — ONE kind 'range3' posed by the preset's mode.
// Same DRAG gesture as the measure ruler (DRAG_CREATE_KINDS); the reducer commits kind:'range3' + this mode.
export const RANGE3_MODE = { priceRange: 'price', dateRange: 'date', dprRange: 'both' };

// Pen family: tools placed by a pointer STREAM (START_PEN / APPEND_PEN_POINTS / COMMIT_PEN), NOT clicks or
// the DRAG_CREATE draft. 'highlighter' is the same kind:'pen' with style:'highlighter' (thick translucent).
// Shared by the reducer (stream gates) + events.js (pointerdown/click/cursor) so the two can't drift.
export const PEN_TOOLS = new Set(['pen', 'highlighter']);
export const penStyleFor = (tool: string) => (tool === 'highlighter' ? 'highlighter' : null);

// Poly family: multi-click vertex tools committing as kind:'poly'. polyline = open (N-click, end on a
// double-click or a click on the first vertex); triangle = closed, auto-commits on the 3rd vertex. Shared by
// the reducer (accumulation + auto-close) and events.js (placement / dblclick-commit / close-on-first).
export const POLY_TOOLS = new Set(['polyline', 'triangle']);
export const polyClosedFor = (tool: string) => tool === 'triangle';
export const TRIANGLE_VERTS = 3;   // a triangle auto-commits at this many vertices

// Marker family: single-anchor 1-click tools committing as kind:'marker' with a glyph variant. The preset
// tool id selects the variant (marker = the up arrow, markerdown = the down arrow). note carries optional
// hover text (the TextSettings popup). Shared by the reducer (placement) + events (1-click + note text).
export const MARKER_TOOLS = new Set(['marker', 'markerdown', 'flag', 'plabel', 'note']);

// DP-3 P5 — the GRID tools: 2-click, ordinal-anchored (pfcountv is 1-click and needs no draft). Like every
// other 2-click tool they must dispatch UPDATE_DRAFT_PREVIEW on pointermove — without it the placement is
// BLIND (no rubber band at all between the clicks). Their preview is GRID-LOCKED (render.ts derives it
// through the live lattice, running the commit's own math), so what the user aims along is what commits.
export const PF_GRID_TOOLS = new Set(['pfcounth', 'pftrend45']);
export const MARKER_TOOL_VARIANT = { marker: 'arrowUp', markerdown: 'arrowDown', flag: 'flag', plabel: 'plabel', note: 'note' };

// Line family: ray/xline/arrow are the SAME kind as a trendline, posed with extend/arrow params. Single
// source for the placement defaults — the reducer commits with these, render.js's draft preview reads them
// (shared like LADDER_FRACS so the preview and the committed line can't drift).
export const LINE_PRESET = { ray: { extendRight: true }, xline: { extendLeft: true, extendRight: true }, arrow: { arrowEnd: true } };

// #112 Échelle de sorties default ladder: 3 rungs evenly spaced entry→furthest target, front-loaded sizes
// summing 100. Shared by the reducer (placement) AND render.js (the live draft preview) so they can't drift.
export const LADDER_FRACS = [1 / 3, 2 / 3, 1];
export const LADDER_SIZES = [40, 30, 30];

export const DEFAULT_DRAW_TOOL_BY_TARGET = {
  trendline: 'trendline',
  fib: 'fib',
};

export function targetFromSvgId(svgId: string | null) {
  // Strip the chart svg-id prefix → the draw-toolbar TARGET (which keys the default tool). 'chart-trendline' →
  // 'trendline'; 'g-trendline' → 'trendline' (P3: a migrated game's createChart instance uses a 'g-<target>'
  // svgId — no 'chart-' prefix per the annotation-overlay pairing caveat — and must still arm its default tool).
  return typeof svgId === 'string' ? svgId.replace(/^(?:chart|g)-/, '') : '';
}

/**
 * The annotations subsystem's canonical state shape (the object initialState() returns and the reducer
 * threads). draft / dragging / lines[] are open property bags the reducer composes structurally (a draft
 * is a partial kind:'…' drawing; lines are committed drawings of any kind) — modelled as open records,
 * matching the subsystem's own treatment (codec's Drawing = Record<string, …>).
 */
export interface AnnotationsState {
  svgId: string | null;
  tool: string | null;       // a ToolType id once armed (see TOOL_TYPES); modelled as string — every consumer treats it as one (Set.has / === literal)
  lines: ReadonlyArray<Record<string, unknown>>;
  draft: Record<string, unknown> | null;
  hoverIdx: number;
  hoverPart: string | null;
  selIdx: number;            // PERSISTENT selection (a clicked drawing stays selected, unlike the transient hoverIdx)
  dragging: Record<string, unknown> | null;
  wasInteracting: boolean;
}

export function initialState(svgId: string): AnnotationsState {
  const target = targetFromSvgId(svgId);
  return Object.freeze({
    svgId: svgId || null,
    tool: DEFAULT_DRAW_TOOL_BY_TARGET[target as keyof typeof DEFAULT_DRAW_TOOL_BY_TARGET] || null,
    lines: Object.freeze([]),
    draft: null,
    hoverIdx: -1,
    hoverPart: null,
    selIdx: -1,            // PERSISTENT selection (a clicked drawing stays selected, unlike the transient hoverIdx)
    dragging: null,
    wasInteracting: false,
  });
}
