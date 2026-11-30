import { TOOL_TYPES, DEFAULT_DRAW_TOOL_BY_TARGET, targetFromSvgId, LADDER_FRACS, LADDER_SIZES, PEN_TOOLS, penStyleFor, LINE_PRESET, POLY_TOOLS, polyClosedFor, TRIANGLE_VERTS, MARKER_TOOLS, MARKER_TOOL_VARIANT, RANGE3_MODE } from './state.ts';
import type { AnnotationsState } from './state.ts';

/** A bar-index / price coordinate in data space (the unit the reducer composes drawings in — never
 *  pixels; the events layer maps screen↔data). Validated at runtime by isValidPoint (the events seam
 *  can pass a malformed point), so the reducer guards before trusting bar/price. */
interface Point { bar: number; price: number; }

/** A take-profit rung on a #112 posladder (one price level + its share of the size). */
interface Rung { price: number; sizePct: number; }

/**
 * The subsystem's open drawing/draft bag: a committed line, an in-progress `draft`, or a `dragging`
 * record. Loose BY DESIGN — it mirrors codec.ts's `Drawing` (= `Record<string, any>`): the per-`kind`
 * branches below narrow it at runtime via the discriminator, exactly as the codec's per-kind dispatch
 * does. `AnnotationsState.lines/draft/dragging` are `Record<string, unknown>`; this is the same open
 * record read as `any`-fielded so a kind-checked branch can compose points/anchors without a cast per
 * field. (Modelling these as a precise union would fight the codec, which mutates arbitrary fields onto
 * a drawing during decode — there is deliberately no closed line type in this subsystem.)
 */
type DrawBag = Record<string, any>;

/**
 * An annotations-store state transition, discriminated on `type` (mirrors chart/reducer.ts's ChartAction).
 * Field types describe the dispatch contract the events layer (user-annotations/events.ts) emits: `point`
 * /`p1`/`p2` are data-space coordinates, `idx` a line index, `part` a hover/handle key. UNTRUSTED fields
 * are still range-/type-checked in the reducer (isValidPoint, isValidIdx, isHoverPart, Array.isArray) — the
 * type documents intent, the guards enforce safety at the events seam. `text` (ADD_TEXT) and `lines` (LOAD)
 * are open drawing bags the caller builds (the live text object / a decoded set), so they ride as DrawBag.
 */
export type AnnotationsAction =
  | { type: 'SET_TOOL'; tool: string }
  | { type: 'ADD_DRAFT_POINT'; point: Point }
  | { type: 'ADD_TEXT'; text: DrawBag }
  | { type: 'UPDATE_DRAFT_PREVIEW'; point: Point }
  | { type: 'START_PEN'; point: Point }
  | { type: 'APPEND_PEN_POINTS'; points: Point[] }
  | { type: 'COMMIT_PEN' }
  | { type: 'COMMIT_POLY'; points: Point[]; closed: boolean }
  | { type: 'MOVE_DRAG_PATH'; points: Point[] }
  | { type: 'CANCEL_DRAFT' }
  | { type: 'SET_HOVER'; idx: number; part: string | null }
  | { type: 'CLEAR_HOVER' }
  | { type: 'SELECT_LINE'; idx: number }
  | { type: 'CLEAR_SELECT' }
  | { type: 'REMOVE_LINE'; idx: number }
  | { type: 'START_DRAG'; idx: number; part: string; startX: number; startY: number; miniId?: string | null }
  | { type: 'MOVE_DRAG'; point: Point }
  | { type: 'MOVE_DRAG_LINE'; p1: Point; p2: Point }
  | { type: 'SET_HIDDEN'; idx: number; hidden: boolean }
  | { type: 'SET_SENTINEL'; idx: number; sentinel: boolean; armEpoch?: number; armRole?: string; armRoleB?: string }
  | { type: 'END_DRAG' }
  | { type: 'CLICK_CONSUMED' }
  | { type: 'CLEAR_ALL' }
  | { type: 'LOAD'; lines: DrawBag[] }
  | { type: 'RESET_TO_DEFAULT' };

const HOVER_PARTS = ['p1', 'p2', 'line', 'width', 'path', 'chip', 'stop'];   // 'width' = channel far edge · 'path' = pen stroke · 'chip' = a loupe's chip (CLICK-only) · 'stop' = a position/ladder stop line
const RUNG_RE = /^tp\d+$/;   // #112 posladder rung price-handles: DYNAMIC part keys (tp0, tp1, …), one per take-profit
const VERT_RE = /^v\d+$/;    // poly vertex handles: DYNAMIC part keys (v0, v1, …), one per vertex
const isHoverPart = (part: unknown) => HOVER_PARTS.includes(part as string) || (typeof part === 'string' && (RUNG_RE.test(part) || VERT_RE.test(part)));   // LADDER_FRACS/SIZES (the default ladder shape) live in state.js — shared with render.js's draft preview

// Pen stroke hard cap: bounds memory, the 60Hz drag-translate cost and the codec record size. With the
// events-layer ~1.25px min-step filter a maximally dense scribble on a wide chart stays well under this;
// beyond it APPEND silently stops adding detail (the stroke keeps following the pointer via later points
// being dropped — acceptable degradation, never a throw).
const PEN_MAX_POINTS = 4000;

// Channel width = the price offset of a point from the base line (p1→p2) at the point's bar. Pure (no
// pixels): the same formula serves the 3rd placement click and a far-edge drag. Degenerate vertical base
// (equal bars, rejected upstream) → offset from p1.price.
function channelWidthAt(p1: Point, p2: Point, pt: Point) {
  const span = p2.bar - p1.bar;
  const baseAt = span !== 0 ? p1.price + (p2.price - p1.price) * (pt.bar - p1.bar) / span : p1.price;
  return pt.price - baseAt;
}

function patch(state: AnnotationsState, ...partials: Array<Partial<AnnotationsState> | Record<string, unknown>>): AnnotationsState {
  return Object.assign({}, state, ...partials);
}

function patchDraft(state: AnnotationsState, partial: Record<string, unknown>) {
  return patch(state, { draft: Object.assign({}, state.draft, partial) });
}

function isValidPoint(p: unknown) {
  return p && Number.isFinite((p as Point).bar) && Number.isFinite((p as Point).price);
}

function isValidIdx(idx: number, len: number) {
  return Number.isInteger(idx) && idx >= 0 && idx < len;
}

function replaceLine(lines: ReadonlyArray<DrawBag>, idx: number, newLine: DrawBag) {
  const out = lines.slice();
  out[idx] = newLine;
  return out;
}

function removeAt(lines: ReadonlyArray<DrawBag>, idx: number) {
  const out = lines.slice();
  out.splice(idx, 1);
  return out;
}

function reduceHoverAfterRemove(state: AnnotationsState, removedIdx: number) {
  if (state.hoverIdx === removedIdx) return { hoverIdx: -1, hoverPart: null };
  if (state.hoverIdx > removedIdx) return { hoverIdx: state.hoverIdx - 1, hoverPart: state.hoverPart };
  return null;
}

// the persistent selection follows the same index-shift rules as the hover when a line is removed
function reduceSelectAfterRemove(selIdx: number, removedIdx: number) {
  const s = selIdx == null ? -1 : selIdx;
  if (s === removedIdx) return -1;
  if (s > removedIdx) return s - 1;
  return s;
}

function reduceDraggingAfterRemove(dragging: DrawBag | null, removedIdx: number) {
  if (!dragging) return null;
  if (dragging.idx === removedIdx) return { dragging: null };
  if (dragging.idx > removedIdx) return { dragging: Object.assign({}, dragging, { idx: dragging.idx - 1 }) };
  return null;
}

// #88: drop a sentinel's FROZEN roles + « depuis votre absence » baselines on BOTH edges. Called when the
// watched geometry changes (a drag re-places/re-shapes the level) → roles re-freeze + baselines reseed on
// the next stamp. Mutates the (already-cloned) newLine. Fields absent on 1-edge kinds are simply no-ops.
function clearSentinelFreeze(newLine: DrawBag) {
  delete newLine.armRole; delete newLine.armRoleB;
  delete newLine.seenState; delete newLine.seenSettled;
  delete newLine.seenStateB; delete newLine.seenSettledB;
}
// #79: drop the stamped self-grade so a stale verdict never shows on the new geometry/state — re-stamped next ensure().
function dropSelfgrade(newLine: DrawBag) {
  delete newLine._selfgrade; delete newLine._selfgradeKey;
  delete newLine._selfgradeH; delete newLine._selfgradeHKey;
}

function cloneLine(line: DrawBag): DrawBag {
  if (line.kind === 'hline') return { kind: 'hline', price: line.price };
  if (line.kind === 'vline') { const o: DrawBag = { kind: 'vline', bar: line.bar }; if (line.call) { o.call = line.call; if (line.confidence) o.confidence = line.confidence; } return o; }   // single anchor (bar only — full-height); #102 carry the conviction call/confidence
  if (line.kind === 'text') return Object.assign({}, line);   // single anchor + flat cosmetic fields
  if (line.kind === 'channel') return { kind: 'channel', p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2), width: line.width };
  if (line.kind === 'pen') { const o: DrawBag = { kind: 'pen', points: line.points.map((p: Point) => ({ bar: p.bar, price: p.price })) }; if (line.style) o.style = line.style; return o; }   // DEEP copy — the drag translates from the original points (style rides along)
  if (line.kind === 'poly') return { kind: 'poly', closed: !!line.closed, points: line.points.map((p: Point) => ({ bar: p.bar, price: p.price })) };   // DEEP copy the vertex array (a vertex drag / translate must not alias)
  if (line.kind === 'marker') { const o: DrawBag = { kind: 'marker', variant: line.variant, bar: line.bar, price: line.price }; if (line.text != null) o.text = line.text; return o; }   // single anchor + variant (+ note text)
  if (line.kind === 'loupe') { const o: DrawBag = { kind: 'loupe', p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2) }; if (line.tf) o.tf = line.tf; return o; }
  if (line.kind === 'position') { const o: DrawBag = { kind: 'position', side: line.side, p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2), stop: line.stop }; if (line.acct != null) o.acct = line.acct; if (line.riskPct != null) o.riskPct = line.riskPct; return o; }
  if (line.kind === 'nullodds') return { kind: 'nullodds', p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2), stop: line.stop };   // #94: entry/target/stop, side inferred (no side field)
  if (line.kind === 'posladder') { const o: DrawBag = { kind: 'posladder', side: line.side, p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2), stop: line.stop, tps: (line.tps || []).map((t: Rung) => ({ price: t.price, sizePct: t.sizePct })) }; if (line.acct != null) o.acct = line.acct; if (line.riskPct != null) o.riskPct = line.riskPct; return o; }   // #112: deep-clone the rung array so a clone/translate can't alias it
  if (line.kind === 'trendline') { const o: DrawBag = { kind: 'trendline', p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2) }; for (const k of ['extendLeft', 'extendRight', 'arrowStart', 'arrowEnd']) if (line[k]) o[k] = true; return o; }   // line family: a true deep copy carries the extend/arrow params (mirrors the pen-style clone)
  if (line.kind === 'rect') { const o: DrawBag = { kind: 'rect', p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2) }; if (line.shape) o.shape = line.shape; return o; }   // box family: carry the ellipse shape
  if (line.kind === 'callout') { const o: DrawBag = { kind: 'callout', p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2) }; if (line.text != null) o.text = line.text; return o; }   // #annotations: 2 anchors (cible/bulle) + the bubble text (mirror marker)
  if (line.kind === 'range3') return { kind: 'range3', mode: line.mode, p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2) };   // #49: carry the projection mode (the generic clone would drop it); _stats re-stamps at drag-settle
  // DP-3 P5: carry the GRID ordinals + the variant (the generic clone would drop them — the drag baseline is
  // read for geometry only today, so this is a landmine defused, not a live bug: any future consumer of
  // `dragging.original` would otherwise see a pf drawing with no variant and no column identity).
  if (line.kind === 'pfcount') { const o: DrawBag = { kind: 'pfcount', variant: line.variant, p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2) }; for (const k of ['col0', 'col1', 'level', 'reversal']) if (line[k] !== undefined) o[k] = line[k]; return o; }
  if (line.kind === 'pftrend') { const o: DrawBag = { kind: 'pftrend', p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2) }; for (const k of ['col0', 'level0', 'dir', 'span']) if (line[k] !== undefined) o[k] = line[k]; return o; }
  return { kind: line.kind, p1: Object.assign({}, line.p1), p2: Object.assign({}, line.p2) };
}

export function reducer(state: AnnotationsState, action: AnnotationsAction): AnnotationsState {
  switch (action.type) {
    case 'SET_TOOL': {
      if (!TOOL_TYPES.includes(action.tool)) return state;
      const next = action.tool === state.tool ? null : action.tool;
      // arming a tool deselects (you're drawing, not editing); disarming → select mode keeps the selection
      return patch(state, { tool: next, draft: null, selIdx: next ? -1 : (state.selIdx == null ? -1 : state.selIdx) });
    }

    case 'ADD_DRAFT_POINT': {
      if (!state.tool || state.tool === 'erase') return state;
      if (PEN_TOOLS.has(state.tool)) return state;   // pen/highlighter are a pointer STREAM (START_PEN/APPEND/COMMIT), never click-placed
      if (state.dragging) return state;
      if (!isValidPoint(action.point)) return state;
      // poly family (polyline/triangle): accumulate vertices on the draft.points array. A triangle auto-commits
      // (closed) at TRIANGLE_VERTS; a polyline keeps drafting until a double-click (COMMIT_POLY) or a click on
      // its first vertex (events → COMMIT_POLY closed). The draft.kind stays the preset id (so the preview knows).
      if (POLY_TOOLS.has(state.tool)) {
        const prev: Point[] = (state.draft && state.draft.kind === state.tool) ? state.draft.points as Point[] : [];
        const points = prev.concat([action.point]);
        if (polyClosedFor(state.tool) && points.length >= TRIANGLE_VERTS) {
          const line = { kind: 'poly', closed: true, points: points.slice(0, TRIANGLE_VERTS) };
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        return patch(state, { draft: { kind: state.tool, points, preview: null } });
      }
      // marker family (marqueur/drapeau/étiquette/note): 1-click → commit kind:'marker' + the preset's glyph
      // variant. note's text is filled by the TextSettings popup the events layer opens after placement.
      if (MARKER_TOOLS.has(state.tool)) {
        const line = { kind: 'marker', variant: MARKER_TOOL_VARIANT[state.tool as keyof typeof MARKER_TOOL_VARIANT], bar: action.point.bar, price: action.point.price };
        const lines = state.lines.concat([line]);
        return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
      }
      if (state.tool === 'hline') {
        const line = { kind: 'hline', price: action.point.price };
        const lines = state.lines.concat([line]);
        return patch(state, { lines, draft: null });
      }
      if (state.tool === 'pfcountv') {   // DP-3 P5 vertical count: 1-click on a column — the app stamp pass
        // snaps the ordinal, derives the pole (base/top) + the projected target from the ACTIVE pf grid.
        const line = { kind: 'pfcount', variant: 'v', p1: Object.assign({}, action.point), p2: Object.assign({}, action.point) };
        const lines = state.lines.concat([line]);
        return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
      }
      if (state.tool === 'vline') {   // 1-click, bar only (the price half of the point is ignored)
        const line = { kind: 'vline', bar: action.point.bar };
        const lines = state.lines.concat([line]);
        return patch(state, { lines, draft: null });
      }
      if (state.draft && state.draft.p1) {
        // channel = 3-click: base line (p1→p2), then a width click. Until p2 is set, the 2nd click stores
        // it and keeps drafting; the 3rd click computes the parallel offset and commits.
        if (state.draft.kind === 'channel') {
          if (!state.draft.p2) return patchDraft(state, { p2: action.point, preview: null });
          const width = channelWidthAt(state.draft.p1 as Point, state.draft.p2 as Point, action.point);
          const line = { kind: 'channel', p1: state.draft.p1, p2: state.draft.p2, width };
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        // position (#13/#14): 2-click = entry (p1) → target (p2). The stop auto-mirrors the target across
        // the entry (an initial 1:1 R:R); the user then drags the stop line to set the real risk.
        if (state.draft.kind === 'poslong' || state.draft.kind === 'posshort') {
          const entry = state.draft.p1 as Point;
          const line = { kind: 'position', side: state.draft.kind === 'posshort' ? 'short' : 'long', p1: entry, p2: action.point, stop: 2 * entry.price - action.point.price };
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        // échelle de sorties (#112): 2-click = entrée (p1) → cible la plus lointaine. Auto-génère 3 paliers
        // régulièrement espacés entrée→cible (tailles 40/30/30) ; p2 = (barre de fin, prix=entrée miroir) ;
        // stop auto-miroir = R:R 1:1 initial sur la cible lointaine. L'utilisateur glisse paliers + stop ensuite.
        if (state.draft.kind === 'ladderlong' || state.draft.kind === 'laddershort') {
          const entry = state.draft.p1 as Point, far = action.point;
          const tps = LADDER_FRACS.map((f, i) => ({ price: entry.price + (far.price - entry.price) * f, sizePct: LADDER_SIZES[i] }));
          const line = { kind: 'posladder', side: state.draft.kind === 'laddershort' ? 'short' : 'long', p1: entry, p2: { bar: far.bar, price: entry.price }, stop: 2 * entry.price - far.price, tps };
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        // Cote nulle (#94): 2-click = entry (p1) → target (p2), the stop auto-mirrors to an initial 1:1 R:R (the
        // user drags the stop after); side is INFERRED from sign(target−entry) in the leaf (one tool, no side field).
        if (state.draft.kind === 'nullodds') {
          const entry = state.draft.p1 as Point;
          const line = { kind: 'nullodds', p1: entry, p2: action.point, stop: 2 * entry.price - action.point.price };
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        // line family (ray/xline/arrow): 2-click like a trendline; commits as kind:'trendline' + preset params.
        if (LINE_PRESET[state.draft.kind as keyof typeof LINE_PRESET]) {
          const line = Object.assign({ kind: 'trendline', p1: state.draft.p1, p2: action.point }, LINE_PRESET[state.draft.kind as keyof typeof LINE_PRESET]);
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        // range3 family (#49 Price/Date/Date&Price range): DRAG like the ruler; commits kind:'range3' + the preset's mode.
        if (RANGE3_MODE[state.draft.kind as keyof typeof RANGE3_MODE]) {
          const line = { kind: 'range3', mode: RANGE3_MODE[state.draft.kind as keyof typeof RANGE3_MODE], p1: state.draft.p1, p2: action.point };
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        // DP-3 P5 horizontal count / 45°: 2-click; the app stamp pass snaps the ordinals onto the pf grid
        // (count line level from p1, column run from the two clicks; the 45° direction from the 2nd click's side).
        if (state.draft.kind === 'pfcounth') {
          const line = { kind: 'pfcount', variant: 'h', p1: state.draft.p1, p2: action.point };
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        if (state.draft.kind === 'pftrend45') {
          const line = { kind: 'pftrend', p1: state.draft.p1, p2: action.point };
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        // box family (ellipse): 2-click like a rect; commits as kind:'rect' + shape:'ellipse' (ONE kind).
        if (state.draft.kind === 'ellipse') {
          const line = { kind: 'rect', shape: 'ellipse', p1: state.draft.p1, p2: action.point };
          const lines = state.lines.concat([line]);
          return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
        }
        const line = { kind: state.draft.kind, p1: state.draft.p1, p2: action.point };
        const lines = state.lines.concat([line]);
        return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
      }
      return patch(state, { draft: { kind: state.tool, p1: action.point, preview: null } });
    }

    case 'ADD_TEXT': {
      // 1-click placement, but the caller builds the full text object (it needs the live candle pitch
      // for anchorPitch / default fontPx — render-time data the pure reducer doesn't have). We clone it
      // and force kind:'text' so the stored line can't be mutated through the caller's ref by surprise.
      if (state.dragging) return state;
      const t = action.text;
      if (!t || !Number.isFinite(t.bar) || !Number.isFinite(t.price)) return state;
      const line = Object.assign({}, t, { kind: 'text' });
      const lines = state.lines.concat([line]);
      return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
    }

    case 'UPDATE_DRAFT_PREVIEW': {
      if (!isValidPoint(action.point)) return state;
      if (state.draft && state.draft.kind === 'pen') return state;   // a pen stroke has no rubber-band preview — points stream in via APPEND_PEN_POINTS
      if (state.draft) return patchDraft(state, { preview: action.point });
      if (state.tool === 'hline') return patch(state, { draft: { kind: 'hline', preview: action.point } });
      return state;
    }

    // ── pen / crayon — a pointer STREAM, not N clicks. START on pointerdown, APPEND (batched per rAF,
    // coalesced events included) during the move, COMMIT on pointerup. The in-progress stroke lives in
    // draft as { kind:'pen', points:[…] }; the events layer owns the screen-px concerns (min-step filter,
    // plot-area clamp, degenerate-stroke cancel) so the reducer stays pure data-space. ──────────────────
    case 'START_PEN': {
      if (state.tool == null || !PEN_TOOLS.has(state.tool)) return state;
      if (state.dragging || state.draft) return state;
      if (!isValidPoint(action.point)) return state;
      const draft: DrawBag = { kind: 'pen', points: [action.point] };   // the draft kind stays 'pen' for both; the surligneur carries style
      const style = penStyleFor(state.tool);
      if (style) draft.style = style;
      return patch(state, { draft });
    }

    case 'APPEND_PEN_POINTS': {
      const d = state.draft as DrawBag | null;
      if (!d || d.kind !== 'pen') return state;
      if (!Array.isArray(action.points) || action.points.length === 0) return state;
      if (d.points.length >= PEN_MAX_POINTS) return state;
      const valid = action.points.filter(isValidPoint);
      if (!valid.length) return state;
      const points = d.points.concat(valid);
      return patchDraft(state, { points: points.length > PEN_MAX_POINTS ? points.slice(0, PEN_MAX_POINTS) : points });
    }

    case 'COMMIT_PEN': {
      const d = state.draft as DrawBag | null;
      if (!d || d.kind !== 'pen') return state;
      // < 2 points = a click without a stroke → cancel (the events layer additionally cancels sub-6px
      // jiggles BEFORE committing — it owns screen px; this is the structural floor).
      if (d.points.length < 2) return patch(state, { draft: null });
      const line: DrawBag = { kind: 'pen', points: d.points };
      if (d.style) line.style = d.style;   // surligneur (thick translucent) — the style persists via the codec
      const lines = state.lines.concat([line]);
      // wasInteracting consumes the browser click that follows the pointerup (same mechanism as END_DRAG).
      return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'path', wasInteracting: true });
    }

    case 'COMMIT_POLY': {
      // Finish a poly draft (events: a double-click → open; a click on the first vertex → closed). The events
      // layer owns the screen-px concerns (it collapses the trailing double-click duplicate + the close
      // detection) and passes the FINAL vertex array + the closed flag; this is the structural floor.
      const d = state.draft as DrawBag | null;
      if (!d || !POLY_TOOLS.has(d.kind)) return state;
      if (!Array.isArray(action.points)) return state;
      const pts = action.points.filter(isValidPoint);
      const closed = !!action.closed;
      if (pts.length < (closed ? 3 : 2)) return patch(state, { draft: null });   // too few → cancel the draft
      const line = { kind: 'poly', closed, points: pts };
      const lines = state.lines.concat([line]);
      // NO wasInteracting: a poly commits on a click / double-click (not a pointerup), so there is no synthetic
      // follow-up click to swallow — setting it would eat the user's NEXT intentional click.
      return patch(state, { lines, draft: null, hoverIdx: lines.length - 1, hoverPart: 'line' });
    }

    case 'MOVE_DRAG_PATH': {
      if (!state.dragging) return state;
      const dp = state.dragging.part;
      const old = state.lines[state.dragging.idx as number] as DrawBag;
      if (!old) return state;
      // pen TRANSLATE = part 'path'; poly TRANSLATE = part 'line' (the whole-poly move). Both replace the points
      // array wholesale (the events layer computes the shifted points; a translate preserves the count).
      if (!((old.kind === 'pen' && dp === 'path') || (old.kind === 'poly' && dp === 'line'))) return state;
      const pts = action.points;
      if (!Array.isArray(pts) || !old.points || pts.length !== old.points.length) return state;
      for (let i = 0; i < pts.length; i++) if (!isValidPoint(pts[i])) return state;
      return patch(state, { lines: replaceLine(state.lines, state.dragging.idx as number, Object.assign({}, old, { points: pts })) });
    }

    case 'CANCEL_DRAFT': {
      if (!state.draft) return state;
      return patch(state, { draft: null });
    }

    case 'SET_HOVER': {
      const { idx, part } = action;
      if (!Number.isInteger(idx) || idx < -1) return state;
      if (idx >= state.lines.length) return state;
      if (idx >= 0 && !isHoverPart(part)) return state;
      if (idx === -1 && part !== null) return state;
      if (state.hoverIdx === idx && state.hoverPart === part) return state;
      return patch(state, { hoverIdx: idx, hoverPart: part });
    }

    case 'CLEAR_HOVER': {
      if (state.hoverIdx === -1 && state.hoverPart === null) return state;
      return patch(state, { hoverIdx: -1, hoverPart: null });
    }

    case 'SELECT_LINE': {   // PERSISTENT selection (a press in select mode) — survives pointer-move, unlike hover
      const { idx } = action;
      if (!isValidIdx(idx, state.lines.length)) return state;
      if (state.selIdx === idx) return state;
      return patch(state, { selIdx: idx });
    }

    case 'CLEAR_SELECT': {
      if ((state.selIdx == null ? -1 : state.selIdx) === -1) return state;
      return patch(state, { selIdx: -1 });
    }

    case 'REMOVE_LINE': {
      const { idx } = action;
      if (!isValidIdx(idx, state.lines.length)) return state;
      const lines = removeAt(state.lines, idx);
      const hoverPatch = reduceHoverAfterRemove(state, idx) || {};
      const dragPatch = reduceDraggingAfterRemove(state.dragging, idx) || {};
      return patch(state, { lines }, hoverPatch, dragPatch, { selIdx: reduceSelectAfterRemove(state.selIdx, idx) });
    }

    case 'START_DRAG': {
      const { idx, part, startX, startY, miniId } = action;
      if (!isValidIdx(idx, state.lines.length)) return state;
      if (!isHoverPart(part)) return state;
      if (part === 'chip') return state;   // the loupe chip is a click target (tf cycle), not a drag handle
      if (!Number.isFinite(startX) || !Number.isFinite(startY)) return state;
      if (state.draft && state.draft.p1) return state;
      if (state.draft && state.draft.kind === 'pen') return state;   // a streaming stroke owns the pointer — no drag can start mid-stroke
      if (state.draft && POLY_TOOLS.has(state.draft.kind as string)) return state;   // a poly is mid-placement — no drag of an existing drawing can start (defense; events also guards pointerdown)
      const original = cloneLine(state.lines[idx]);
      const dragging = miniId == null
        ? { idx, part, startX, startY, original }
        : { idx, part, startX, startY, original, miniId };
      return patch(state, { dragging, wasInteracting: false });
    }

    case 'MOVE_DRAG': {
      if (!state.dragging) return state;
      if (!isValidPoint(action.point)) return state;
      const { idx, part } = state.dragging as { idx: number; part: string };
      const old = state.lines[idx] as DrawBag;
      if (!old) return state;
      let newLine: DrawBag;
      if (part === 'p1') newLine = Object.assign({}, old, { p1: action.point });
      else if (part === 'p2') newLine = Object.assign({}, old, { p2: action.point });
      else if (part === 'width' && old.kind === 'channel') newLine = Object.assign({}, old, { width: channelWidthAt(old.p1, old.p2, action.point) });
      else if (part === 'line' && old.kind === 'hline') newLine = Object.assign({}, old, { price: action.point.price });
      else if (part === 'line' && old.kind === 'vline') newLine = Object.assign({}, old, { bar: action.point.bar });   // x-only translate (price half ignored)
      else if (part === 'line' && old.kind === 'text') newLine = Object.assign({}, old, { bar: action.point.bar, price: action.point.price });
      else if (part === 'line' && old.kind === 'marker') newLine = Object.assign({}, old, { bar: action.point.bar, price: action.point.price });   // single-anchor marker translate
      else if (part === 'stop' && (old.kind === 'position' || old.kind === 'posladder' || old.kind === 'nullodds')) newLine = Object.assign({}, old, { stop: action.point.price });   // position/ladder/nullodds stop line → price only
      else if (VERT_RE.test(part) && old.kind === 'poly') {   // poly vertex handle → move that vertex (bar+price)
        const i = +part.slice(1);
        if (!(i >= 0 && i < (old.points || []).length)) return state;
        const points = old.points.slice(); points[i] = { bar: action.point.bar, price: action.point.price };
        newLine = Object.assign({}, old, { points });
      }
      else if (RUNG_RE.test(part) && old.kind === 'posladder') {   // #112 rung price-handle → price only (bar half ignored)
        const i = +part.slice(2);
        if (!(i >= 0 && i < (old.tps || []).length)) return state;
        const tps = old.tps.slice(); tps[i] = { price: action.point.price, sizePct: tps[i].sizePct };
        newLine = Object.assign({}, old, { tps });
      }
      else return state;
      // #88: ANY geometry change to an armed level (hline price, trendline/rect/channel anchors, channel
      // width) re-shapes the watched edge(s) → drop the frozen roles + baselines (re-frozen/reseeded next stamp).
      if (old.sentinel) clearSentinelFreeze(newLine);
      dropSelfgrade(newLine);   // #79: a geometry drag invalidates the rides/touches → drop the stale grade (re-stamped at drag-settle)
      // DP-3 P5 (review pass-1 MEDIUM): a p1/p2 HANDLE drag on a pf kind must invalidate the grid
      // ordinals like the whole-line move does — else the settle stamp re-derives p1/p2 from the
      // SURVIVING ordinals and the handle snaps back (a visibly draggable but dead handle). dir
      // survives on pftrend (the drag re-picks anchor/span, never the diagonal's direction).
      if ((old.kind === 'pfcount' || old.kind === 'pftrend') && (part === 'p1' || part === 'p2')) {
        delete newLine._pfcKey; delete newLine.col0; delete newLine.col1; delete newLine.level; delete newLine.level0; delete newLine.span;
        // DP-3 P5 (review pass-5): a VERTICAL count is a SINGLE-COLUMN tool — its two anchors are the pole's
        // base and top, both DERIVED from one column. The settle stamp reads the column off p1, so a drag of
        // the pole-TOP handle must re-target p1's column too (else that handle drags, snaps back, and still
        // banks an undo entry + a save + a peer broadcast for a no-op). Either handle now re-targets.
        if (old.kind === 'pfcount' && old.variant === 'v' && part === 'p2') newLine.p1 = { bar: action.point.bar, price: old.p1.price };
        // …and the same asymmetry on the HORIZONTAL count's price axis: the stamp reads the count-line LEVEL
        // off p1, so a p2 drag moved the column end but silently discarded the price the user dragged to
        // (it snapped back — and still banked an undo entry + a save + a peer broadcast). Either handle now
        // sets the level; each keeps setting its own column end.
        if (old.kind === 'pfcount' && old.variant === 'h' && part === 'p2') newLine.p1 = { bar: old.p1.bar, price: action.point.price };
        // …and the third cell of the same matrix (review pass-7): the 45°'s FAR handle IS the 2nd-click
        // gesture — the one that PICKS the direction. Freezing dir there (the pass-2 rule, which exists so
        // that dragging the ANCHOR past the far end cannot flip a persisted slope) left it half-dead: it
        // could change the length, never the side. A pure-vertical p2 drag was a 100% no-op — and correcting
        // a 45° drawn on the wrong side (the most natural edit on this tool) was impossible. Drop dir HERE
        // only: the stamp then re-picks it from the dragged price exactly as it does at pose.
        if (old.kind === 'pftrend' && part === 'p2') delete newLine.dir;
      }
      return patch(state, { lines: replaceLine(state.lines, idx, newLine) });
    }

    case 'MOVE_DRAG_LINE': {
      if (!state.dragging) return state;
      if (state.dragging.part !== 'line') return state;
      if (!isValidPoint(action.p1) || !isValidPoint(action.p2)) return state;
      const { idx } = state.dragging as { idx: number };
      const old = state.lines[idx] as DrawBag;
      if (!old) return state;
      if (old.kind !== 'trendline' && old.kind !== 'fib' && old.kind !== 'rect' && old.kind !== 'channel' && old.kind !== 'loupe' && old.kind !== 'measure' && old.kind !== 'range3' && old.kind !== 'position' && old.kind !== 'posladder' && old.kind !== 'qfib' && old.kind !== 'nullodds' && old.kind !== 'volcone' && old.kind !== 'timeruler' && old.kind !== 'levelaudit' && old.kind !== 'callout' && old.kind !== 'pfcount' && old.kind !== 'pftrend') return state;   // 2-anchor moves: rect/loupe/measure/range3 as a box, channel as a band, position/ladder/nullodds as the multi-level box, qfib (#95) + volcone (#97) + timeruler (#98) + levelaudit (#92, the band edges) + callout (#annotations, cible+bulle) translate both anchors (the generic p1/p2 path; _qfib/_nullodds/_volcone/_timeruler/_levelaudit/_stats re-stamp at drag-settle)
      const newLine: DrawBag = Object.assign({}, old, { p1: action.p1, p2: action.p2 });
      // position: the stop is a 3rd level — shift it by the same price delta as the entry (rigid translate).
      if (old.kind === 'position' || old.kind === 'nullodds') newLine.stop = old.stop + (action.p1.price - old.p1.price);   // the stop is a 3rd level → rigid translate with the entry
      // posladder: shift the stop AND every rung price by the entry's price delta (rigid translate of the whole ladder).
      if (old.kind === 'posladder') { const dP = action.p1.price - old.p1.price; newLine.stop = old.stop + dP; newLine.tps = (old.tps || []).map((t: Rung) => ({ price: t.price + dP, sizePct: t.sizePct })); }
      if (old.sentinel) clearSentinelFreeze(newLine);   // #88: a whole-object move re-places the level → reset roles + digest baselines (both edges)
      dropSelfgrade(newLine);   // #79: a whole-line drag invalidates the grade → drop the stale stamp (re-stamped at settle)
      if (old.kind === 'pfcount' || old.kind === 'pftrend') { delete newLine._pfcKey; delete newLine.col0; delete newLine.col1; delete newLine.level; delete newLine.level0; delete newLine.span; }   // DP-3 P5: a move re-derives the ordinals from the settled p1/p2 (the stamp pass re-snaps onto the grid; dir survives on pftrend)
      return patch(state, { lines: replaceLine(state.lines, idx, newLine) });
    }

    case 'SET_HIDDEN': {   // #122 drawing manager: per-drawing visibility (immutable → new array ref → re-render)
      const old = state.lines[action.idx] as DrawBag;
      if (!old) return state;
      const hidden = !!action.hidden;
      if (!!old.hidden === hidden) return state;             // no-op → keep the ref (no churn)
      const newLine: DrawBag = Object.assign({}, old, { hidden });
      if (!hidden) delete newLine.hidden;                    // visible = absence of the flag (codec/clean object)
      return patch(state, { lines: replaceLine(state.lines, action.idx, newLine) });
    }

    case 'SET_SENTINEL': {   // #88 Sentinelle: arm/disarm a level into the S-LIFE lifecycle (the host stamps _life)
      const old = state.lines[action.idx] as DrawBag;
      if (!old) return state;
      const on = !!action.sentinel;
      if (!!old.sentinel === on && (!on || old.armEpoch === action.armEpoch)) return state;   // no-op → keep ref
      const newLine: DrawBag = Object.assign({}, old);
      if (on) {   // (re-)arm = a fresh lifecycle → set the just-computed frozen roles, reseed the baselines next stamp
        newLine.sentinel = true; newLine.armEpoch = action.armEpoch;
        if (action.armRole) newLine.armRole = action.armRole; else delete newLine.armRole;
        if (action.armRoleB) newLine.armRoleB = action.armRoleB; else delete newLine.armRoleB;   // edge 1 (rect bottom / channel far)
        delete newLine.seenState; delete newLine.seenSettled; delete newLine.seenStateB; delete newLine.seenSettledB;
        dropSelfgrade(newLine);   // #79: arming switches to the Sentinelle lifecycle → drop any stale self-grade (symmetry with disarm; the render also gates on !sentinel)
      } else { delete newLine.sentinel; delete newLine.armEpoch; clearSentinelFreeze(newLine); delete newLine._life; delete newLine._lifeB; delete newLine._lifeKey; delete newLine._plan; delete newLine._planKey; }   // disarm clears state + both baselines + both stamps (+ the #89 plan resolution)
      return patch(state, { lines: replaceLine(state.lines, action.idx, newLine) });
    }

    case 'END_DRAG': {
      if (!state.dragging) return state;
      return patch(state, { dragging: null, wasInteracting: true });
    }

    case 'CLICK_CONSUMED': {
      if (!state.wasInteracting) return state;
      return patch(state, { wasInteracting: false });
    }

    case 'CLEAR_ALL': {
      const clean =
        state.lines.length === 0 &&
        state.draft === null &&
        state.hoverIdx === -1 &&
        state.hoverPart === null &&
        (state.selIdx == null || state.selIdx === -1) &&
        state.dragging === null &&
        state.wasInteracting === false;
      if (clean) return state;
      return patch(state, {
        lines: [],
        draft: null,
        hoverIdx: -1,
        hoverPart: null,
        selIdx: -1,
        dragging: null,
        wasInteracting: false,
      });
    }

    case 'LOAD': {
      // Replace the whole line set in one shot — used by undo/redo (apply a history snapshot) and by
      // persistence restore (apply a decoded set). Resets interaction state: no stale draft/hover/drag
      // can outlive a wholesale swap. The array is taken by reference (history keeps the prior refs; the
      // reducer never mutates lines in place, so aliasing is safe and preserves the undo no-op check).
      if (!Array.isArray(action.lines)) return state;
      return patch(state, { lines: action.lines, draft: null, hoverIdx: -1, hoverPart: null, selIdx: -1, dragging: null, wasInteracting: false });
    }

    case 'RESET_TO_DEFAULT': {
      const target = targetFromSvgId(state.svgId);
      const defaultTool = DEFAULT_DRAW_TOOL_BY_TARGET[target as keyof typeof DEFAULT_DRAW_TOOL_BY_TARGET] || null;
      if (state.tool === defaultTool) return state;
      return patch(state, { tool: defaultTool });
    }

    default:
      return state;
  }
}
