/**
 * User-annotations DOM event layer. Dispatches reducer actions in response
 * to pointer + keyboard events, owns AbortController-based lifecycle.
 *
 * Bind via init({main, drawHooks, rerenderMiniHTFs, dataHost}) — once per drawing-enabled chart. The
 * active context (main + hitHelpers + dataHost) is registered per-svgId off the drawHooks keys, so two
 * createCharts coexist; the module-level slots are the last-init fallback (single-instance is identical).
 * main must expose: chartCoords, barToX, priceToY, pixelToData, svgPointFromEvent, FIB_AUX_LEVELS.
 * drawHooks is per-svgId {canEdit?, snap?, onLinesChanged?, lineExtraClass?} — extraClass MUST include
 * a leading space when non-empty. detachChart(svgId) releases a chart's context on destroy.
 *
 * attachChart(svgId, {clickable}): clickable:true binds full event surface (the createChart instances
 * cmp-a/cmp-b/g-trendline/g-single/g-bbb, which self-attach via their drawings host). clickable:false binds
 * pointerdown+leave only (hover/erase state on charts whose click handlers live elsewhere: the g-events/g-fib/
 * g-mm instances — their draw hosts register clickable:false so training's own placement handlers own clicks).
 */

import { reducer } from './reducer.ts';
import { initialState, DRAG_CREATE_KINDS, PEN_TOOLS, POLY_TOOLS, polyClosedFor, MARKER_TOOLS, PF_GRID_TOOLS } from './state.ts';
import type { AnnotationsState } from './state.ts';
import { createHistory } from './history.ts';
import type { History } from './history.ts';
import { render, bind as bindRender, bindOne as bindRenderOne, unbind as unbindRender, reindex } from './render.ts';
import { hitTestLine, eraseHitTest } from './hit-test.ts';
import type { AnnotationsAction } from './reducer.ts';
import type { ChartCoords } from '../chart-render/chart-coords.ts';   // the FULL per-call snapshot — the value `main.chartCoords()` returns; forwarded to hit-test/render which dereference the wider set (viewStart/priceMin/…)

// ── Domain types (the annotations subsystem's open-bag treatment — a Line/Draft/Dragging is a structural
// record the reducer composes; well-known fields are typed, the index signature carries the rest, exactly
// like state.ts's Record<string, unknown> and the codec's Drawing). DataPoint = a data-space {bar, price}
// the projections (barToX/priceToY/pixelToData) speak; Pt = a screen-px point. tool ids stay `string`
// (state.ts models tool as string — every consumer treats it as one via Set.has / === literal). ──────────
type Pt = { x: number; y: number };
type DataPoint = { bar: number; price: number; snapped?: boolean };
interface FibLevelDef { ratio: number; label: string; cls: string; key?: boolean }   // mirrors render.ts's FIB_AUX_LEVELS element (kept local — not exported there)
/** A committed drawing OR a draft fragment — an open record the reducer threads (see state.ts). */
interface Line {
  kind: string;
  bar?: number;
  price?: number;
  p1?: DataPoint;
  p2?: DataPoint;
  points?: DataPoint[];
  preview?: DataPoint | null;
  text?: string;
  variant?: string;
  [k: string]: unknown;
}
interface Dragging {
  idx: number;
  part: string;
  startX: number;
  startY: number;
  original: Line;
  miniId?: unknown;
  [k: string]: unknown;   // open bag (matches state.ts's dragging: Record<string, unknown>) so AppState threads cleanly to/from the reducer
}
/** The subsystem state shape THIS layer threads (AnnotationsState with the Line/draft/dragging bags typed). */
interface AppState {
  svgId: string | null;
  tool: string | null;
  lines: Line[];
  draft: Line | null;
  hoverIdx: number;
  hoverPart: string | null;
  selIdx: number;
  dragging: Dragging | null;
  wasInteracting: boolean;
}

// ── Host-supplied adapters. `main` = the chart's coordinate bridge. chartCoords() RETURNS the full
// ChartCoords (the value events forwards to hit-test/render, which read the wider set); the projection METHODS
// take `Coords` — the interface-segregated subset (the fields events itself touches), so this Main stays
// assignable to render.ts's bind()/bindOne() Main (render's own Coords is a superset of these → contravariantly
// fine). hooks = per-svgId placement/edit policy; dataHost = the commit-time loupe/measure stamping seam;
// hitHelpers = the projections the geometry needs. ───────────────────────────────────────────────────────────
/** The projection-argument subset of the per-call snapshot (svg + plot insets) — segregated so Main is bind()-compatible. */
interface Coords {
  svg: SVGSVGElement;
  padX: number;
  padR: number;
  padT: number;
  chartH: number;
}
export interface Main {   // window-drop: exported so training can cast its PARTIAL boot-fallback main to it (see the init() call site)
  chartCoords(svgId: string): ChartCoords | null;
  barToX(c: Coords, bar: number): number;
  priceToY(c: Coords, price: number): number;
  makePriceToY(c: Coords): (price: number) => number;
  pixelToData(c: Coords, x: number, y: number): DataPoint;
  svgPointFromEvent(svg: SVGSVGElement, e: { clientX: number; clientY: number }): Pt;
  formatPrice(v: number): string;
  FIB_AUX_LEVELS: FibLevelDef[];
}
interface HitHelpers {
  barToX: Main['barToX'];
  priceToY: Main['priceToY'];
  fibLevels: FibLevelDef[];
  fmt: Main['formatPrice'];
}
interface DrawHooks {
  canEdit?: () => boolean;
  snap?: (c: Coords, local: Pt) => DataPoint | null;
  dragSnap?: (c: Coords, p: Pt) => DataPoint | null;
  onLinesChanged?: () => void;
  onSelectionChange?: (svgId: string, idx: number) => void;
  lineExtraClass?: () => string;
}
interface DataHost {
  ensure: (svgId: string) => void;
  cycleTf: (svgId: string, line: Line) => void;
  /** DP-3 P5: the ACTIVE P&F grid (null off the pf type) — the DRAFT preview derives through the very same
   *  lattice the commit snaps to (a grid-locked tool must not be aimed along a slope it will not honour). */
  pfGrid?: (svgId: string) => { stamp: any; len: number } | null;
  /** DP-3 P5: the narrow LIVE re-stamp (the chart's per-tick seam) — declared so the host type is complete. */
  ensurePf?: (svgId: string) => boolean;
}
/** Keydown opts (per-svgId): the host's modal/tool-reset/delete/undo-scope policy. */
interface KeydownOpts {
  svgId?: string;
  isModalOpen?: () => boolean;
  onToolReset?: (svgId: string) => void;
  onEscapeFallback?: (e: KeyboardEvent) => void;
  deleteTarget?: () => { svgId: string; onDeleted?: () => void } | null | undefined;
  liveDrawTargets?: () => string[] | null | undefined;
}
interface AttachOpts { clickable?: boolean }
/** A screen-projection: a draft vertex (bar/price) → its screen {x, y} (passed to the pure poly helpers). */
type Project = (p: DataPoint) => Pt;

const HLINE_PREVIEW_EPSILON = 0.001;
const POLY_CLOSE_SLOP_PX = 10;   // poly: a click within this of the first vertex closes the polygon; trailing double-click duplicates within this collapse
const _NOTIFY_ACTIONS = new Set(['REMOVE_LINE', 'CLEAR_ALL', 'END_DRAG', 'COMMIT_PEN', 'SET_HIDDEN', 'SET_SENTINEL']);
// Pen stream tuning. MIN_STEP filters near-coincident pointer samples at capture (the engine render
// additionally collapses sub-0.75px on screen); MIN_STROKE cancels a stroke whose total path length is a
// click-jiggle (the reducer's own floor is ≥2 points — this is the screen-px half of that contract).
const PEN_MIN_STEP_PX = 1.25;
const PEN_MIN_STROKE_PX = 6;
const PEN_BUF_CAP = 2048;       // pathological-rAF-stall backstop; 60fps drains 4-8 coalesced events/frame
// Default text-label cosmetics at placement (overridable in TextSettings). A readable light fill so the
// label is visible immediately on a dark chart without depending on CSS; fontPx in px AT the placement
// candle pitch (anchorPitch) so it then scales with zoom.
const TEXT_DEFAULT_COLOR = 'rgba(230,237,243,0.95)';
const TEXT_DEFAULT_FONT_PX = 14;
const TEXT_PLACEHOLDER = 'Texte';

// Active draw-context. Per-svgId (keyed off the init drawHooks svgIds) so two drawing-enabled
// createCharts coexist without the second's main/hooks/dataHost clobbering the first's. The
// module-level _main/_hitHelpers/_dataHost stay as the LAST-init FALLBACK, so a single-instance
// page (chart-boot, training, editor) — where every read resolves to the one context — is
// byte-identical. _drawHooks is already svgId-keyed; init now MERGES it (was: wholesale replace).
const _mains: Record<string, Main> = {};              // svgId -> main adapter
const _hitHelpersById: Record<string, HitHelpers> = {};     // svgId -> { barToX, priceToY, fibLevels, fmt }
const _dataHostsById: Record<string, DataHost | null> = {};      // svgId -> commit-time data host ({ ensure(svgId), cycleTf(svgId, line) })
let _main: Main | null = null;               // fallback (last init) — read only when no per-svgId entry exists
let _hitHelpers: HitHelpers | null = null;     // fallback
let _drawHooks: Record<string, DrawHooks> = {};            // svgId-keyed hook table (merged across inits, never replaced)
let _drawHooksSource: Record<string, DrawHooks> | null = null;    // fallback (last-init's LIVE drawHooks object) — training fills DRAW_HOOKS lazily via per-mode attach() AFTER its one boot init, so the per-svgId merge never captures those keys; resolve them live off the source, exactly like _main/_hitHelpers/_dataHost
let _rerenderMiniHTFs: (() => void) | null = null;   // shared: the chart host passes none (null); training shares one — no cross-talk either way
let _dataHost: DataHost | null = null;           // fallback
// The text/note/callout settings popup, host-injected (was window.TextSettings — a T4 popup this T3 layer can't
// import). A SINGLETON, so a single module var (not per-svgId): set via init (training's boot) or
// registerDrawContext (chart-boot's per-instance). Null off the chart/training pages (editor) → no auto-open.
let _textSettings: { open(line: unknown, opts: unknown): void } | null = null;
const _mainFor = (svgId: string) => (svgId != null && _mains[svgId]) || _main;
const _hitHelpersFor = (svgId: string) => (svgId != null && _hitHelpersById[svgId]) || _hitHelpers;
const _dataHostFor = (svgId: string) => (svgId != null && _dataHostsById[svgId]) || _dataHost;
const _drawHookFor = (svgId: string) => (svgId != null && _drawHooks[svgId]) || (_drawHooksSource && _drawHooksSource[svgId]) || null;
const _states: Record<string, AppState> = {};
const _history: Record<string, History<Line[]>> = {};            // per-svgId undo/redo ring (lines snapshots; structural sharing → cheap)
let _applyingHistory = false;   // true while an undo/redo LOAD is applied → don't re-record it
let _lastEditedSvgId: string | null = null;    // chart whose lines last changed → the target for keyboard undo/redo
const _disposers: Record<string, AbortController> = {};
let _globalDisposer: AbortController | null = null;
let _globalOpts: KeydownOpts = {};           // fallback keydown opts (last setupGlobalListeners) — single-instance byte-identical
const _globalOptsById: Record<string, KeydownOpts> = {};     // svgId -> keydown opts; handleKeydown resolves by _lastEditedSvgId so two charts don't share one opts slot
const _moveRaf: Record<string, number> = {};
const _moveEvt: Record<string, PointerEvent | MouseEvent> = {};
const _penBuf: Record<string, (PointerEvent | MouseEvent)[]> = {};             // svgId -> PointerEvent[] (raw + coalesced), drained once per rAF into APPEND_PEN_POINTS
const _penTrack: Record<string, { x: number; y: number; len: number; pointerId?: number | null }> = {};   // svgId -> { x, y, len } last APPENDED screen point + accumulated stroke length (px)

function clearPenBuffers(svgId: string) { delete _penBuf[svgId]; delete _penTrack[svgId]; }

function dispatch(svgId: string, action: Record<string, unknown>) {
  const prev = getState(svgId);
  // action bag → the reducer's discriminated union; result open-bag state → events' typed AppState view. The
  // reducer validates every action at runtime (unknown types hit its `default: return state`) and threads the
  // SAME open-bag line/draft/dragging shapes events models — these two casts are the bag↔typed-view seam.
  const next = reducer(prev, action as AnnotationsAction) as AppState;
  if (next === prev) return false;
  _states[svgId] = next;
  // PERSISTENT-selection change → notify the host (chart emits 'selectionChanged'); single chokepoint so
  // every path (press-select, empty/Escape clear, remove-shift, tool-arm, load) reports exactly once.
  const pSel = prev.selIdx == null ? -1 : prev.selIdx, nSel = next.selIdx == null ? -1 : next.selIdx;
  if (pSel !== nSel) _drawHookFor(svgId)?.onSelectionChange?.(svgId, nSel);
  // Emit line-replaced for every action that swaps an existing line's ref
  // (MOVE_DRAG / MOVE_DRAG_LINE — these do Object.assign and replace
  // state.lines[idx] with a new ref). Same-length sanity-checks the loop;
  // length-changing actions (ADD, REMOVE) are handled by other call sites.
  // Note: this fires at ~60 Hz during a drag. External listeners must
  // keep their handlers O(1) — line-settings does that via
  // rebindIfMatches' single-ref equality check.
  if (prev.lines !== next.lines
      && prev.lines.length === next.lines.length
      && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
    for (let i = 0; i < next.lines.length; i++) {
      if (prev.lines[i] === next.lines[i]) continue;
      window.dispatchEvent(new CustomEvent('user-annotations:line-replaced', {
        detail: { svgId, idx: i, oldLine: prev.lines[i], newLine: next.lines[i] },
      }));
    }
  }
  return true;
}

function doRender(svgId: string) {
  const extraClass = _drawHookFor(svgId)?.lineExtraClass?.() || '';
  const dh = _dataHostFor(svgId);
  render(svgId, _states[svgId], { extraClass, pfGrid: (dh && dh.pfGrid) ? dh.pfGrid(svgId) : null });   // DP-3 P5: the draft preview reads the live lattice (null off pf — every other kind ignores it)
}

function notifyLinesChanged(svgId: string) {
  // The ONE commit-time data seam runs FIRST: every content-settle (add / erase / END_DRAG / undo-redo
  // LOAD / mirror replay) re-stamps any data-derived drawing BEFORE the host persists+broadcasts.
  // Order is LOAD-BEARING for the P&F count kinds (DP-3 P5 review pass-1 HIGH): their persisted source
  // of truth is the STAMPED integer ordinals — saving first encoded a just-posed drawing's undefined
  // ordinals as zeros (a peer pane / crash-restore then rendered the count at column 0). Every other
  // kind is order-indifferent (their stamps are runtime-only fields the codec never writes).
  const dh = _dataHostFor(svgId); if (dh) dh.ensure(svgId);
  _drawHookFor(svgId)?.onLinesChanged?.();
  // Record an undo step at EXACTLY the content-settle points (every notify site: add / remove / clear /
  // END_DRAG) — and only there, so a drag coalesces to one step (MOVE_DRAG never notifies). Skipped while
  // applying an undo/redo (the LOAD itself must not become a new history entry).
  if (!_applyingHistory) recordHistory(svgId);
}

function recordHistory(svgId: string) {
  const h = _history[svgId];
  if (h) { h.record(_states[svgId].lines); _lastEditedSvgId = svgId; }
}

// Apply a history snapshot (undo/redo result) as a wholesale LOAD. Notifies external hooks (the grader/UI)
// but the _applyingHistory guard stops notifyLinesChanged from re-recording it.
function applyHistory(svgId: string, lines: Line[] | null) {
  if (lines == null) return false;
  _applyingHistory = true;
  let ok = false;
  try {
    if (dispatch(svgId, { type: 'LOAD', lines })) {
      clearPenBuffers(svgId);   // ⌘Z mid-stroke: LOAD dropped the pen draft — drop its stream buffers too
      doRender(svgId);
      rerenderMini();
      notifyLinesChanged(svgId);
      ok = true;
    }
  } finally { _applyingHistory = false; }
  // Close popups AFTER the guard clears: a TextSettings onClose can remove a blanked label (dispatch
  // REMOVE_LINE) — letting that run OUTSIDE the guard records it as a normal, separate step instead of
  // silently mutating state mid-LOAD (which would desync _states from the ring's current snapshot).
  if (ok && typeof window !== 'undefined') {
    // Line/Text/PositionSettings all self-close on this event (chart-page-only T4 popups; this T3 layer can't
    // reach up to them). No `forLine` ⇒ close unconditionally (an undo/redo reset).
    // `?.` on dispatchEvent: the node unit-test window shim has no dispatchEvent.
    window.dispatchEvent?.(new CustomEvent('user-annotations:close-settings-popups'));
  }
  return ok;
}
export function canEditChart(svgId: string) { const c = _drawHookFor(svgId); return !c || !c.canEdit || c.canEdit(); }   // never undo/redo a locked (submitted/graded) drawing; exported as UA.canEdit so an EXTERNAL driver (training's mini-HTF line drag) honours the SAME per-svgId canEdit the engine does — incl. a game instance whose hooks live via registerDrawContext, not DRAW_HOOKS
function undoFor(svgId: string | null) { const h = svgId && _history[svgId]; return (h && h.canUndo() && canEditChart(svgId!)) ? applyHistory(svgId!, h.undo()) : false; }   // ! ×2: reached only when h (= svgId && _history[svgId]) is truthy ⟹ svgId is a non-empty string; the && chain doesn't back-propagate that to svgId
function redoFor(svgId: string | null) { const h = svgId && _history[svgId]; return (h && h.canRedo() && canEditChart(svgId!)) ? applyHistory(svgId!, h.redo()) : false; }   // ! ×2: see undoFor — svgId is non-null wherever h is truthy

function rerenderMini() {
  if (_rerenderMiniHTFs) _rerenderMiniHTFs();
}

// Auto-remove a text label closed with blank content (à la TradingView). Targets the CURRENT bound
// object (post-drag rebind) by identity in the live lines, so a placed-then-cleared label doesn't leave
// an invisible-but-clickable ghost.
function removeBlankText(svgId: string, line: Line | null | undefined) {
  if (!line || line.kind !== 'text' || (line.text && line.text.trim())) return;
  const st = getState(svgId);
  const idx = st && st.lines ? st.lines.indexOf(line) : -1;
  if (idx >= 0 && dispatch(svgId, { type: 'REMOVE_LINE', idx })) { doRender(svgId); rerenderMini(); notifyLinesChanged(svgId); }
}

function handleClick(svgId: string, e: MouseEvent) {
  const _main = _mainFor(svgId), _hitHelpers = _hitHelpersFor(svgId);   // per-svgId active context (shadows the module fallback)
  if (!_main) return false;
  const state = getState(svgId);

  if (state.wasInteracting) {
    dispatch(svgId, { type: 'CLICK_CONSUMED' });
    return true;
  }
  if (state.dragging) return true;

  const hooks = _drawHookFor(svgId);
  // Loupe chip: a click target that works with OR without an armed tool — it cycles the loupe's child
  // timeframe to the next finer valid rung (wraps). Checked before the !tool early-return for that
  // reason — but NEVER while erasing (the chip is part of the loupe's erase surface, and the red tint
  // promises a delete, not a cycle).
  if (state.tool !== 'erase' && state.hoverIdx >= 0 && state.hoverPart === 'chip') {
    const ln = state.lines[state.hoverIdx];
    if (ln && ln.kind === 'loupe') {
      if (hooks?.canEdit && !hooks.canEdit()) return false;
      const dh = _dataHostFor(svgId); if (dh) dh.cycleTf(svgId, ln);
      return true;
    }
  }
  if (!state.tool) return false;
  if (hooks?.canEdit && !hooks.canEdit()) return false;
  // Pen + the drag-create kinds (loupe/measure/…) place via the pointer gesture (down/move/up) — consume
  // the click, never click-place. AFTER the canEdit gate so a locked chart keeps its click-through.
  if (PEN_TOOLS.has(state.tool) || DRAG_CREATE_KINDS.has(state.tool)) return true;

  const c = _main.chartCoords(svgId);
  if (!c) return false;

  const local = _main.svgPointFromEvent(c.svg, e);
  if (local.x < c.padX || local.x > c.svg.clientWidth - c.padR) return false;
  if (local.y < c.padT || local.y > c.padT + c.chartH) return false;

  const snap = hooks?.snap?.(c, local);
  const data = snap
    ? { bar: snap.bar, price: snap.price, snapped: true }
    : _main.pixelToData(c, local.x, local.y);

  if (state.tool === 'erase') {
    for (let i = state.lines.length - 1; i >= 0; i--) {
      if (eraseHitTest(c, state.lines[i], local.x, local.y, _hitHelpers!)) {   // ! : _hitHelpers is set in lockstep with _main (init/registerDrawContext) — non-null wherever _main passed the early-return
        // Capture line ref before REMOVE_LINE so closeIfMatches sees the same
        // object the LineSettings popup may have open.
        const erased = state.lines[i];
        if (dispatch(svgId, { type: 'REMOVE_LINE', idx: i })) {
          doRender(svgId);
          rerenderMini();
          notifyLinesChanged(svgId);
          if (typeof window !== 'undefined') {
            // Line/Text/PositionSettings self-close if showing the erased line (event-decoupled — see close above).
            window.dispatchEvent?.(new CustomEvent('user-annotations:close-settings-popups', { detail: { forLine: erased } }));
          }
        }
        return true;
      }
    }
    return true;
  }

  if (state.tool === 'text') {
    // 1-click placement: build the full label here (we have the live candle pitch for anchorPitch),
    // dispatch ADD_TEXT, then open the settings popup focused on it (when loaded) so the user types
    // immediately — TradingView-style. Placeholder text keeps it visible if the popup isn't up yet.
    // A label anchors EXACTLY where clicked (ignore the pivot-snap the trendline games apply to data).
    const tp = _main.pixelToData(c, local.x, local.y);
    const pitch = _main.barToX(c, 1) - _main.barToX(c, 0);
    const textObj = {
      kind: 'text', bar: tp.bar, price: tp.price, text: TEXT_PLACEHOLDER,
      fontPx: TEXT_DEFAULT_FONT_PX, anchorPitch: pitch > 0 ? pitch : 1, scaleLock: false,
      align: 'left', color: TEXT_DEFAULT_COLOR, bold: false, italic: false, bg: null,
    };
    const prevLineCount = state.lines.length;
    if (dispatch(svgId, { type: 'ADD_TEXT', text: textObj })) {
      doRender(svgId);
      rerenderMini();
      if (_states[svgId].lines.length > prevLineCount) notifyLinesChanged(svgId);
      const created = _states[svgId].lines[_states[svgId].lines.length - 1];
      if (_textSettings && created && created.kind === 'text') {
        _textSettings.open(created, {
          svgId,
          anchor: { x: e.clientX, y: e.clientY },
          isOwnerEvent: () => { const dd = _states[svgId]; return !!(dd && dd.hoverIdx >= 0 && dd.lines[dd.hoverIdx] === created); },
          onChange: (line: Line) => { reindex(svgId, line); doRender(svgId); rerenderMini(); },   // a text edit changes the box → re-index before the cull re-renders
          onClose: (line: Line) => removeBlankText(svgId, line),
          getPitch: () => { const cc = _main.chartCoords(svgId); return cc ? (_main.barToX(cc, 1) - _main.barToX(cc, 0)) : 0; },
        });
      }
    }
    return true;
  }

  // poly family (polyline/triangle): each click appends a vertex (ADD_DRAFT_POINT; the reducer auto-commits a
  // triangle at the 3rd). A click within POLY_CLOSE_SLOP_PX of the FIRST vertex (with >= 3 placed) closes the
  // polygon. The polyline's OTHER end gesture (a double-click) is handled by handlePolyDblclick.
  if (POLY_TOOLS.has(state.tool)) {
    const dft = state.draft;
    if (dft && dft.kind === state.tool && polyShouldClose(dft.points, { x: local.x, y: local.y }, (p) => ({ x: _main.barToX(c, p.bar), y: _main.priceToY(c, p.price) }))) {
      if (dispatch(svgId, { type: 'COMMIT_POLY', points: dft.points, closed: true })) { doRender(svgId); rerenderMini(); notifyLinesChanged(svgId); }
      return true;
    }
    // triangle (closed poly) degeneracy reject: a vertex coincident (< slop) with an already-placed one would
    // auto-commit a 0-area triangle (screenSize 0 → LOD-dropped, an invisible no-op). Mirror the 2-anchor
    // <10px reject for the other kinds. Polylines are exempt (they collapse trailing dupes on end via
    // polyDedupTrailing + COMMIT_POLY cancels a <2-vertex result), so a mid-path near-click stays a kink.
    if (polyClosedFor(state.tool) && dft && dft.kind === state.tool && Array.isArray(dft.points)) {
      for (const p of dft.points) {
        if (Math.hypot(local.x - _main.barToX(c, p.bar), local.y - _main.priceToY(c, p.price)) < 10) return true;
      }
    }
    const prevLineCount = state.lines.length;
    if (dispatch(svgId, { type: 'ADD_DRAFT_POINT', point: data })) {
      doRender(svgId); rerenderMini();
      if (_states[svgId].lines.length > prevLineCount) notifyLinesChanged(svgId);   // a triangle auto-committed at the 3rd vertex
    }
    return true;
  }

  // marker family (marqueur/drapeau/étiquette/note): 1-click → commit (reducer). A NOTE then opens the text
  // popup so the user types its HOVER text immediately (the note shows the text on hover via a native <title>,
  // never a permanent label). The other variants are pure glyphs — no popup.
  if (MARKER_TOOLS.has(state.tool)) {
    const prevLineCount = state.lines.length;
    if (dispatch(svgId, { type: 'ADD_DRAFT_POINT', point: data })) {
      doRender(svgId); rerenderMini();
      if (_states[svgId].lines.length > prevLineCount) notifyLinesChanged(svgId);
      const created = _states[svgId].lines[_states[svgId].lines.length - 1];
      if (created && created.kind === 'marker' && created.variant === 'note' && _textSettings) {
        _textSettings.open(created, {
          svgId, anchor: { x: e.clientX, y: e.clientY }, glyphText: true,   // note glyph renders only its hover text (+ color/glow/blink) → hide size/style/bg/lock
          isOwnerEvent: () => { const dd = _states[svgId]; return !!(dd && dd.hoverIdx >= 0 && dd.lines[dd.hoverIdx] === created); },
          onChange: (line: Line) => { reindex(svgId, line); doRender(svgId); rerenderMini(); },
        });
      }
    }
    return true;
  }

  // Reject a degenerate 2-anchor placement: a trendline/rect 2nd click — or a channel's base-line 2nd
  // click (before its width click) — landing <10px from the first anchor → an unusable line / 0-area box.
  if (state.draft && state.draft.p1 && !(state.draft.kind === 'channel' && state.draft.p2)
      && (state.draft.kind === 'trendline' || state.draft.kind === 'ray' || state.draft.kind === 'xline' || state.draft.kind === 'arrow'
        || state.draft.kind === 'rect' || state.draft.kind === 'ellipse' || state.draft.kind === 'channel'
        || state.draft.kind === 'poslong' || state.draft.kind === 'posshort'
        || state.draft.kind === 'ladderlong' || state.draft.kind === 'laddershort'
        || state.draft.kind === 'callout')) {   // a 0-length-leader callout (bubble on its target) is unusable → reject like a 0-length line
    const px1 = _main.barToX(c, state.draft.p1.bar);
    const py1 = _main.priceToY(c, state.draft.p1.price);
    const px2 = _main.barToX(c, data.bar);
    const py2 = _main.priceToY(c, data.price);
    if (Math.hypot(px2 - px1, py2 - py1) < 10) return true;
  }
  // Reject a degenerate channel WIDTH click (3rd click on/near the base line → a zero-thickness channel).
  // Vertical gap to the base line at the click's x (the projected base edge is a straight screen line).
  if (state.draft && state.draft.kind === 'channel' && state.draft.p2) {
    const ax = _main.barToX(c, state.draft.p1!.bar), ay = _main.priceToY(c, state.draft.p1!.price);   // ! : a channel draft holding p2 necessarily already has p1 (the reducer sets p1 on click 1, p2 on click 2) — the guard tests p2, not p1
    const bx = _main.barToX(c, state.draft.p2.bar), by = _main.priceToY(c, state.draft.p2.price);
    const cx = _main.barToX(c, data.bar), cy = _main.priceToY(c, data.price);
    const baseY = ay + (by - ay) * ((cx - ax) / ((bx - ax) || 1));
    if (Math.abs(cy - baseY) < 6) return true;
  }

  const prevLineCount = state.lines.length;
  if (dispatch(svgId, { type: 'ADD_DRAFT_POINT', point: data })) {
    doRender(svgId);
    rerenderMini();
    if (_states[svgId].lines.length > prevLineCount) notifyLinesChanged(svgId);
    // callout: the 2nd click commits via the generic 2-anchor path (kind:'callout', p1=cible, p2=bulle); open the
    // text popup so the user types the bubble text immediately (mirrors text/note — onChange persists; NO onClose,
    // a blank bubble is a valid placeholder the user can fill later via double-click).
    if (_states[svgId].lines.length > prevLineCount && _textSettings) {
      const created = _states[svgId].lines[_states[svgId].lines.length - 1];
      if (created && created.kind === 'callout') {
        _textSettings.open(created, {
          svgId, anchor: { x: e.clientX, y: e.clientY }, glyphText: true, hideColor: true,   // the bubble is CSS-themed + fixed-font → only text (+ glow/blink) apply
          isOwnerEvent: () => { const dd = _states[svgId]; return !!(dd && dd.hoverIdx >= 0 && dd.lines[dd.hoverIdx] === created); },
          onChange: (line: Line) => { reindex(svgId, line); doRender(svgId); rerenderMini(); },
        });
      }
    }
  }
  return true;
}

// Collapse trailing screen-near-coincident vertices: a double-click that ends a polyline fired AFTER its two
// clicks each appended a vertex (≈ the same spot), so the placed list ends with one or two duplicates of the
// last DISTINCT vertex. Pop them (down to possibly one) so the committed polyline ends cleanly; COMMIT_POLY
// then cancels a < 2-vertex result. PURE (the caller passes the screen projection) → unit-tested.
export function polyDedupTrailing(points: DataPoint[], project: Project, slopPx = POLY_CLOSE_SLOP_PX) {
  const out = points.slice();
  while (out.length > 1) {
    const a = project(out[out.length - 1]), b = project(out[out.length - 2]);
    if (Math.hypot(a.x - b.x, a.y - b.y) >= slopPx) break;
    out.pop();
  }
  return out;
}

// Should an in-progress poly CLOSE on this click? True iff >= 3 vertices are placed AND the cursor is within
// slopPx (SCREEN space) of the FIRST vertex — the click-on-first-vertex close gesture (the other end gesture is
// a double-click → open). PURE (the caller passes the screen projection + cursor) → unit-tested; events calls it.
export function polyShouldClose(points: DataPoint[] | null | undefined, cursor: Pt, project: Project, slopPx = POLY_CLOSE_SLOP_PX) {
  if (!Array.isArray(points) || points.length < 3) return false;
  const f = project(points[0]);
  return Math.hypot(cursor.x - f.x, cursor.y - f.y) <= slopPx;
}

// A double-click finishes an OPEN polyline (the other end gesture is a click on the first vertex → closed).
// Triangles auto-commit at 3 vertices, so a poly draft reaching the dblclick is always a polyline.
function handlePolyDblclick(svgId: string, e: MouseEvent) {
  const _main = _mainFor(svgId);   // per-svgId active context (shadows the module fallback)
  if (!_main) return false;
  const state = getState(svgId);
  const d = state.draft;
  if (!d || !POLY_TOOLS.has(d.kind) || !Array.isArray(d.points)) return false;
  const hooks = _drawHookFor(svgId);
  if (hooks?.canEdit && !hooks.canEdit()) return false;
  const c = _main.chartCoords(svgId);
  if (!c) return false;
  const pts = polyDedupTrailing(d.points, (p) => ({ x: _main.barToX(c, p.bar), y: _main.priceToY(c, p.price) }));
  if (dispatch(svgId, { type: 'COMMIT_POLY', points: pts, closed: false })) {
    doRender(svgId); rerenderMini(); notifyLinesChanged(svgId);
  }
  return true;
}

function handlePointerDown(svgId: string, e: PointerEvent) {
  const _main = _mainFor(svgId);   // per-svgId active context (shadows the module fallback)
  if (!_main) return false;
  if (e.pointerType === 'touch' && !e.isPrimary) return false;

  let state = getState(svgId);
  if (state.dragging) return false;
  if (state.wasInteracting) {
    dispatch(svgId, { type: 'CLICK_CONSUMED' });
    state = _states[svgId];
  }
  if (state.draft && state.draft.p1) return false;
  if (state.draft && state.draft.kind === 'pen') return false;   // a stroke is already streaming (multi-touch / re-entry)
  if (state.draft && POLY_TOOLS.has(state.draft.kind)) return false;   // a poly draft is mid-placement → the click appends a vertex, never a drag of a hovered drawing
  if (state.tool === 'erase') return false;

  const hooks = _drawHookFor(svgId);
  if (hooks?.canEdit && !hooks.canEdit()) return false;
  // The hover this DOWN is about to trust may be STALE in either direction: hover updates ride the
  // move-rAF throttle, and a real click sequence delivers move→down in microseconds (trackpad tap,
  // driver, e2e mouse) — the down can land before the pending move's hit-test ran. Stale-POSITIVE is
  // systematic after a click2 commit (the commit hovers the fresh line by design — the pointer rests
  // on its endpoint): the next fast click far away grabbed the line (a zero-px ghost drag), END_DRAG
  // set wasInteracting and consumed the click — and during the ghost drag the move-rAF takes the
  // dragging branch and never re-tests, so the stale hover survives and EVERY later click is eaten
  // (the multi-draw board goes inert). Stale-NEGATIVE is the mirror: a press ON a line whose hover
  // the rAF has not stamped yet misses the grab (the SL-line drag). The down is the one gesture
  // whose decision must be right: hit-test synchronously at the down's own position and correct the
  // state before the branches below read it. The move path keeps its rAF throttle untouched.
  if (state.lines.length) {
    const cd = _main.chartCoords(svgId);
    const hh = _hitHelpersFor(svgId);
    if (cd && hh) {
      const ld = _main.svgPointFromEvent(cd.svg, e);
      let idx = -1, part: string | null = null;
      for (let i = state.lines.length - 1; i >= 0; i--) {
        const p = hitTestLine(cd, state.lines[i], ld.x, ld.y, hh);
        if (p) { idx = i; part = p; break; }
      }
      if (idx !== state.hoverIdx || part !== state.hoverPart) {
        if (dispatch(svgId, idx === -1 ? { type: 'CLEAR_HOVER' } : { type: 'SET_HOVER', idx, part })) doRender(svgId);
        state = _states[svgId];
      }
    }
  }
  if (state.hoverIdx < 0) {
    if (dispatch(svgId, { type: 'CLEAR_SELECT' })) doRender(svgId);   // a press on empty space deselects (tools clear it on arm anyway → no-op there)
    // Pen/highlighter: pointerdown on empty chart STARTS the stroke (hovering an existing drawing still wins → drag).
    if ((PEN_TOOLS as ReadonlySet<string | null>).has(state.tool) && !state.draft) {   // state.tool may be null (no tool armed) — the Set lookup tolerates it (→false); cast keeps that, no false non-null claim
      const c = _main.chartCoords(svgId);
      return c ? startPenStroke(svgId, e, c) : false;
    }
    // Drag-create kinds (loupe/measure/…): a DRAG gesture mapped onto the 2-click draft machinery —
    // pointerdown opens the draft, the move pipeline rubber-bands (UPDATE_DRAFT_PREVIEW), pointerup
    // commits. No pivot snap (a loupe snaps to whole bars; a measure wants the exact press point).
    if ((DRAG_CREATE_KINDS as ReadonlySet<string | null>).has(state.tool) && !state.draft) {   // see PEN_TOOLS above — nullable tool, Set lookup tolerates null
      const c = _main.chartCoords(svgId);
      if (!c) return false;
      const local = _main.svgPointFromEvent(c.svg, e);
      if (local.x < c.padX || local.x > c.svg.clientWidth - c.padR) return false;
      if (local.y < c.padT || local.y > c.padT + c.chartH) return false;
      const data = _main.pixelToData(c, local.x, local.y);
      if (dispatch(svgId, { type: 'ADD_DRAFT_POINT', point: { bar: data.bar, price: data.price } })) doRender(svgId);
      return true;
    }
    return false;
  }

  const c = _main.chartCoords(svgId);
  if (!c) return false;

  const local = _main.svgPointFromEvent(c.svg, e);

  // pressing a drawing SELECTS it (persists past the drag) — ONLY for a host that opted into selection (registered
  // onSelectionChange, i.e. the chart). Games/editor never set selIdx → no persistent post-press highlight leaks to them.
  const _selHook = _drawHookFor(svgId);
  if (_selHook && _selHook.onSelectionChange) dispatch(svgId, { type: 'SELECT_LINE', idx: state.hoverIdx });
  if (dispatch(svgId, {
    type: 'START_DRAG',
    idx: state.hoverIdx,
    part: state.hoverPart,
    startX: local.x,
    startY: local.y,
  })) {
    doRender(svgId);
  }
  return true;
}

// Start a pen stroke at the pointerdown position. Freehand ignores the pivot-snap hook (like text — you
// draw exactly where the hand goes). Pointer capture keeps the move stream flowing when the pointer
// wanders off the svg mid-stroke (appendPenBuffered clamps the points back into the plot area).
function startPenStroke(svgId: string, e: PointerEvent, c: ChartCoords) {
  const _main = _mainFor(svgId)!;   // per-svgId active context (shadows the module fallback); non-null — only ever called after handlePointerDown's _mainFor truthy-check for this svgId
  const local = _main.svgPointFromEvent(c.svg, e);
  if (local.x < c.padX || local.x > c.svg.clientWidth - c.padR) return false;
  if (local.y < c.padT || local.y > c.padT + c.chartH) return false;
  const data = _main.pixelToData(c, local.x, local.y);
  if (!dispatch(svgId, { type: 'START_PEN', point: { bar: data.bar, price: data.price } })) return false;
  _penBuf[svgId] = [];
  // pointerId pins the stroke to ITS pointer (a second touch must not feed this stroke); null = an
  // id-less source (mouse events routed via training.js forwarders) → accept everything, no multi-touch there.
  _penTrack[svgId] = { x: local.x, y: local.y, len: 0, pointerId: e.pointerId != null ? e.pointerId : null };
  try { c.svg.setPointerCapture(e.pointerId); } catch (err) { /* capture is best-effort (synthetic events have no pointerId) */ }
  doRender(svgId);
  return true;
}

// Drain the buffered pointer samples into ONE APPEND_PEN_POINTS batch (called per rAF + at pointerup).
// Clamps to the plot area, filters sub-MIN_STEP jitter, accumulates the stroke length for the
// degenerate-stroke cancel. Zero dispatch when every sample filtered out.
function appendPenBuffered(svgId: string, c: ChartCoords) {
  const _main = _mainFor(svgId)!;   // per-svgId active context (shadows the module fallback); non-null — callers (handleMove / pointerup pen-branch) reach here only after resolving this svgId's main
  const buf = _penBuf[svgId], track = _penTrack[svgId];
  if (!buf || !track) return;
  if (!buf.length) return;
  const xMin = c.padX, xMax = c.svg.clientWidth - c.padR, yMin = c.padT, yMax = c.padT + c.chartH;
  const pts = [];
  for (let i = 0; i < buf.length; i++) {
    const lp = _main.svgPointFromEvent(c.svg, buf[i]);
    const x = lp.x < xMin ? xMin : lp.x > xMax ? xMax : lp.x;
    const y = lp.y < yMin ? yMin : lp.y > yMax ? yMax : lp.y;
    const step = Math.hypot(x - track.x, y - track.y);
    if (step < PEN_MIN_STEP_PX) continue;
    const dp = _main.pixelToData(c, x, y);
    pts.push({ bar: dp.bar, price: dp.price });
    track.len += step; track.x = x; track.y = y;
  }
  buf.length = 0;
  if (pts.length && dispatch(svgId, { type: 'APPEND_PEN_POINTS', points: pts })) {
    doRender(svgId);   // no rerenderMini: a pen never renders on the mini-HTFs — the commit refreshes them once
  }
}

function handleMove(svgId: string, e: PointerEvent | MouseEvent) {
  const _main = _mainFor(svgId), _hitHelpers = _hitHelpersFor(svgId);   // per-svgId active context (shadows the module fallback); captured by the rAF closure below
  if (!_main) return;
  // Pen stroke in progress: accumulate EVERY pointer sample (coalesced events included — the rAF-throttled
  // path below only keeps the LAST event, which would cut corners on fast strokes).
  const stPen = _states[svgId];
  if (stPen && stPen.draft && stPen.draft.kind === 'pen') {
    const track = _penTrack[svgId];
    // Only the stroke's OWN pointer feeds it: a second finger (different pointerId) is ignored. An
    // id-less event (mousemove duplicate / forwarded MouseEvent) passes — min-step dedups it anyway.
    if (!(track && track.pointerId != null && (e as PointerEvent).pointerId != null && (e as PointerEvent).pointerId !== track.pointerId)) {   // pointerId / getCoalescedEvents are pointer-only — a forwarded MouseEvent lacks both at runtime (guarded); inline cast erases (byte-identical)
      const buf = _penBuf[svgId] || (_penBuf[svgId] = []);
      if (buf.length < PEN_BUF_CAP) {
        const ce = typeof (e as PointerEvent).getCoalescedEvents === 'function' ? (e as PointerEvent).getCoalescedEvents() : null;
        if (ce && ce.length) { for (let i = 0; i < ce.length; i++) buf.push(ce[i]); } else buf.push(e);
      }
    }
  }
  _moveEvt[svgId] = e;
  if (_moveRaf[svgId]) return;
  _moveRaf[svgId] = requestAnimationFrame(() => {
    _moveRaf[svgId] = 0;
    if (!_main) return;
    const ev = _moveEvt[svgId];
    if (!ev) return;
    let state = getState(svgId);
    const c = _main.chartCoords(svgId);
    if (!c) return;

    const local = _main.svgPointFromEvent(c.svg, ev);
    const hooks = _drawHookFor(svgId);   // hoisted: the drag branch (dragSnap) AND the placement-preview path both read it

    if (state.draft && state.draft.kind === 'pen') {
      appendPenBuffered(svgId, c);   // the stroke owns the pointer — no hover scan / draft preview / cursor churn
      return;
    }

    if (state.dragging) {
      if (state.dragging.miniId) return;
      const part = state.dragging.part;
      const orig = state.dragging.original;
      const dx = local.x - state.dragging.startX;
      const dy = local.y - state.dragging.startY;

      if (orig.kind === 'pen') {                  // whole-stroke translate: every point shifted by the drag delta
        const pts = new Array(orig.points!.length);
        for (let i = 0; i < orig.points!.length; i++) {
          const op = orig.points![i];
          const np = _main.pixelToData(c, _main.barToX(c, op.bar) + dx, _main.priceToY(c, op.price) + dy);
          pts[i] = { bar: np.bar, price: np.price };
        }
        if (dispatch(svgId, { type: 'MOVE_DRAG_PATH', points: pts })) {
          doRender(svgId);
          rerenderMini();
        }
        return;
      }
      if (orig.kind === 'poly') {                 // poly invariant: points[] always present (reducer COMMIT_POLY); ! grouped over this branch
        if (part === 'line') {                    // whole-poly translate: shift every vertex by the drag delta
          const pts = new Array(orig.points!.length);
          for (let i = 0; i < orig.points!.length; i++) { const op = orig.points![i]; const np = _main.pixelToData(c, _main.barToX(c, op.bar) + dx, _main.priceToY(c, op.price) + dy); pts[i] = { bar: np.bar, price: np.price }; }
          if (dispatch(svgId, { type: 'MOVE_DRAG_PATH', points: pts })) { doRender(svgId); rerenderMini(); }
        } else if (typeof part === 'string' && /^v\d+$/.test(part)) {   // move one vertex (with the magnet snap)
          const i = +part.slice(1), op = orig.points![i];
          if (op) {
            const dragX = _main.barToX(c, op.bar) + dx, dragY = _main.priceToY(c, op.price) + dy;
            const snap = hooks?.dragSnap?.(c, { x: dragX, y: dragY });
            const np = snap || _main.pixelToData(c, dragX, dragY);
            if (dispatch(svgId, { type: 'MOVE_DRAG', point: { bar: np.bar, price: np.price } })) { doRender(svgId); rerenderMini(); }
          }
        }
        return;
      }
      if (orig.kind === 'hline') {                // hline invariant: price present; ! over this branch
        const newY = _main.priceToY(c, orig.price!) + dy;
        // dragSnap (chart magnet #2): re-dragging an existing anchor snaps too. A SEPARATE
        // hook from placement `snap` — only the chart registers it, so training/editor
        // re-drags stay free (no graded-game behavior change). null = magnet off / out of range.
        const snap = hooks?.dragSnap?.(c, { x: local.x, y: newY });
        const newP = snap || _main.pixelToData(c, 0, newY);
        if (dispatch(svgId, { type: 'MOVE_DRAG', point: { bar: 0, price: newP.price } })) {
          doRender(svgId);
          rerenderMini();
        }
        return;
      }
      if (orig.kind === 'text') {                 // single-anchor: shift bar/price by the drag delta (bar/price present; ! over this branch)
        const np = _main.pixelToData(c, _main.barToX(c, orig.bar!) + dx, _main.priceToY(c, orig.price!) + dy);
        if (dispatch(svgId, { type: 'MOVE_DRAG', point: { bar: np.bar, price: np.price } })) {
          doRender(svgId);
          rerenderMini();
        }
        return;
      }
      if (orig.kind === 'marker') {                // #annotations: single-anchor glyph translate. Without this the
        // generic part==='line' branch below reads orig.p1 (which a marker lacks) → TypeError. The OHLC magnet
        // applies (like an anchor re-drag) since a marker points AT a price level; the reducer keeps bar+price.
        const dragX = _main.barToX(c, orig.bar!) + dx, dragY = _main.priceToY(c, orig.price!) + dy;   // marker invariant: bar/price present; ! over this branch
        const snap = hooks?.dragSnap?.(c, { x: dragX, y: dragY });
        const np = snap || _main.pixelToData(c, dragX, dragY);
        if (dispatch(svgId, { type: 'MOVE_DRAG', point: snap ? { bar: snap.bar, price: snap.price, snapped: true } : { bar: np.bar, price: np.price } })) {
          doRender(svgId);
          rerenderMini();
        }
        return;
      }
      if (orig.kind === 'vline') {                 // x-only translate (full-height marker); no OHLC magnet (it's price-gated, meaningless for a pure-bar marker) — bar present; ! over this branch
        const np = _main.pixelToData(c, _main.barToX(c, orig.bar!) + dx, local.y);   // price half satisfies isValidPoint; reducer keeps only bar
        if (dispatch(svgId, { type: 'MOVE_DRAG', point: { bar: np.bar, price: np.price } })) {
          doRender(svgId);
          rerenderMini();
        }
        return;
      }
      if (part === 'width') {                     // channel far edge → the offset follows the cursor (absolute)
        const np = _main.pixelToData(c, local.x, local.y);
        if (dispatch(svgId, { type: 'MOVE_DRAG', point: { bar: np.bar, price: np.price } })) {
          doRender(svgId);
          rerenderMini();
        }
        return;
      }
      if (part === 'stop' || (typeof part === 'string' && part.startsWith('tp'))) {   // position/ladder stop OR a ladder rung (#112) → follows the cursor PRICE (bar half ignored by the reducer)
        const snap = hooks?.dragSnap?.(c, { x: local.x, y: local.y });
        const np = snap || _main.pixelToData(c, local.x, local.y);
        if (dispatch(svgId, { type: 'MOVE_DRAG', point: { bar: np.bar, price: np.price } })) {
          doRender(svgId);
          rerenderMini();
        }
        return;
      }
      if (part === 'p1' || part === 'p2') {
        const op = orig[part]!;                   // a p1/p2 drag handle exists only on a 2-anchor line → that anchor is present; ! over this branch
        const dragX = _main.barToX(c, op.bar) + dx, dragY = _main.priceToY(c, op.price) + dy;
        // dragSnap (chart magnet #2, see the hline branch): a snapped re-drag carries the flag
        // so the amber anchor halo lights up (the reducer replaces p1/p2 wholesale).
        const snap = hooks?.dragSnap?.(c, { x: dragX, y: dragY });
        const np = snap || _main.pixelToData(c, dragX, dragY);
        if (dispatch(svgId, { type: 'MOVE_DRAG', point: snap ? { bar: snap.bar, price: snap.price, snapped: true } : { bar: np.bar, price: np.price } })) {
          doRender(svgId);
          rerenderMini();
        }
        return;
      }
      if (part === 'line') {                      // the generic 2-anchor translate: reached only for kinds that carry p1/p2 (single-anchor kinds returned above) → ! over this branch
        const np1 = _main.pixelToData(
          c,
          _main.barToX(c, orig.p1!.bar) + dx,
          _main.priceToY(c, orig.p1!.price) + dy,
        );
        const np2 = _main.pixelToData(
          c,
          _main.barToX(c, orig.p2!.bar) + dx,
          _main.priceToY(c, orig.p2!.price) + dy,
        );
        if (dispatch(svgId, {
          type: 'MOVE_DRAG_LINE',
          p1: { bar: np1.bar, price: np1.price },
          p2: { bar: np2.bar, price: np2.price },
        })) {
          doRender(svgId);
          rerenderMini();
        }
      }
      return;
    }

    const canEdit = !hooks?.canEdit || hooks.canEdit();
    if (!canEdit) {
      if (state.hoverIdx >= 0 || state.hoverPart) {
        if (dispatch(svgId, { type: 'CLEAR_HOVER' })) doRender(svgId);
      }
      c.svg.style.cursor = '';
      return;
    }

    // poly placement (no draft.p1 — the draft holds `points`): rubber-band the cursor as the next vertex.
    if (state.draft && POLY_TOOLS.has(state.draft.kind) && Array.isArray(state.draft.points) && state.draft.points.length) {
      const snap = hooks?.snap?.(c, local);
      const point = snap ? { bar: snap.bar, price: snap.price, snapped: true } : _main.pixelToData(c, local.x, local.y);
      if (dispatch(svgId, { type: 'UPDATE_DRAFT_PREVIEW', point })) { doRender(svgId); rerenderMini(); }
      return;
    }

    if (state.draft && state.draft.p1) {
      if (state.tool === 'trendline' || state.tool === 'ray' || state.tool === 'xline' || state.tool === 'arrow' || state.tool === 'fib' || state.tool === 'rect' || state.tool === 'ellipse' || state.tool === 'channel' || state.tool === 'poslong' || state.tool === 'posshort' || state.tool === 'ladderlong' || state.tool === 'laddershort' || state.tool === 'levelaudit' || state.tool === 'callout' || (PF_GRID_TOOLS as ReadonlySet<string | null>).has(state.tool) || (DRAG_CREATE_KINDS as ReadonlySet<string | null>).has(state.tool)) {   // nullable tool → Set lookup tolerates null (→false). DP-3 P5: the grid tools rubber-band like every other 2-click tool (their preview is lattice-locked — render.ts)
        const snap = (DRAG_CREATE_KINDS as ReadonlySet<string | null>).has(state.tool) ? null : hooks?.snap?.(c, local);   // drag-create kinds never pivot-snap (loupe = whole bars; measure = the exact press point)
        const point = snap
          ? { bar: snap.bar, price: snap.price, snapped: true }
          : _main.pixelToData(c, local.x, local.y);
        if (dispatch(svgId, { type: 'UPDATE_DRAFT_PREVIEW', point })) {
          doRender(svgId);
          rerenderMini();
        }
      }
      return;
    }

    let hoverIdx = -1, hoverPart = null;
    for (let i = state.lines.length - 1; i >= 0; i--) {
      const part = hitTestLine(c, state.lines[i], local.x, local.y, _hitHelpers!);   // ! : _hitHelpers set in lockstep with _main (see handleClick) — non-null past the outer _main early-return
      if (part) { hoverIdx = i; hoverPart = part; break; }
    }
    let changed = false;
    if (hoverIdx !== state.hoverIdx || hoverPart !== state.hoverPart) {
      const action = hoverIdx === -1
        ? { type: 'CLEAR_HOVER' }
        : { type: 'SET_HOVER', idx: hoverIdx, part: hoverPart };
      if (dispatch(svgId, action)) changed = true;
    }
    state = _states[svgId];

    if (state.tool === 'hline' && hoverIdx < 0) {
      const pd = _main.pixelToData(c, local.x, local.y);
      const draft = state.draft;
      const shouldUpdate = !draft
        || draft.kind !== 'hline'
        || !draft.preview
        || Math.abs(draft.preview.price - pd.price) > HLINE_PREVIEW_EPSILON;
      if (shouldUpdate) {
        if (dispatch(svgId, { type: 'UPDATE_DRAFT_PREVIEW', point: pd })) changed = true;
      }
    } else if (state.draft && state.draft.kind === 'hline') {
      if (dispatch(svgId, { type: 'CANCEL_DRAFT' })) changed = true;
    }

    if (changed) {
      doRender(svgId);
      rerenderMini();
    }

    if (state.tool !== 'erase') {
      c.svg.style.cursor = hoverPart
        ? ((hoverPart === 'line' || hoverPart === 'path') ? 'move' : 'pointer')
        : ((PEN_TOOLS as ReadonlySet<string | null>).has(state.tool) ? 'crosshair' : '');   // nullable tool → Set lookup tolerates null
    }
  });
}

function clearMoveBuffer(svgId: string) {
  if (_moveRaf[svgId]) {
    cancelAnimationFrame(_moveRaf[svgId]);
    _moveRaf[svgId] = 0;
  }
  delete _moveEvt[svgId];
}

function handlePointerLeave(svgId: string) {
  const _main = _mainFor(svgId);   // per-svgId active context (shadows the module fallback)
  if (!_main) return;
  // Mid-stroke: the pointer is captured, so a leave is either suppressed or spurious — keep the stream
  // (and its pending rAF flush) alive; the stroke ends only at pointerup/cancel or Escape.
  const stPen = _states[svgId];
  if (stPen && stPen.draft && stPen.draft.kind === 'pen') return;
  clearMoveBuffer(svgId);
  const state = getState(svgId);
  const hadHover = state.hoverIdx >= 0 || state.hoverPart !== null;
  const hadHlinePrev = state.draft !== null && state.draft.kind === 'hline';
  let changed = false;
  if (hadHover) {
    if (dispatch(svgId, { type: 'CLEAR_HOVER' })) changed = true;
  }
  if (hadHlinePrev) {
    if (dispatch(svgId, { type: 'CANCEL_DRAFT' })) changed = true;
  }
  if (changed) {
    doRender(svgId);
    rerenderMini();
  }
}

function handlePointerUpGlobal() {
  if (!_main) return;
  for (const svgId of Object.keys(_states)) {
    const state = _states[svgId];
    if (state.draft && DRAG_CREATE_KINDS.has(state.draft.kind) && state.draft.p1) {
      // End of a drag-create: commit at the last rubber-band point; a moveless click (no preview)
      // cancels — the gesture is a DRAG (a 1-bar micro-loupe needs only a tiny one).
      const pt = state.draft.preview;
      const prevCount = state.lines.length;
      if (pt) {
        if (dispatch(svgId, { type: 'ADD_DRAFT_POINT', point: pt })) {
          doRender(svgId);
          rerenderMini();
          if (_states[svgId].lines.length > prevCount) notifyLinesChanged(svgId);   // → _dataHost.ensure stamps the kids/stats
        }
      } else if (dispatch(svgId, { type: 'CANCEL_DRAFT' })) {
        doRender(svgId);
      }
      continue;
    }
    if (state.draft && state.draft.kind === 'pen') {
      // End of the stroke: flush the stream's tail, then commit — or cancel a click-jiggle (< MIN_STROKE px
      // of total path). The commit is a content-settle point (history step + grader notify), like END_DRAG.
      const c = _mainFor(svgId)!.chartCoords(svgId);   // per-svgId: this svg's drag was driven by its own main — ! : a streaming pen draft for this svgId implies its main is registered (startPenStroke ran through it)
      if (c) appendPenBuffered(svgId, c);
      const track = _penTrack[svgId];
      const degenerate = !track || track.len < PEN_MIN_STROKE_PX;
      clearPenBuffers(svgId);
      if (dispatch(svgId, { type: degenerate ? 'CANCEL_DRAFT' : 'COMMIT_PEN' })) {
        doRender(svgId);
        rerenderMini();
        if (!degenerate) notifyLinesChanged(svgId);
      }
      continue;   // a streaming stroke and a drag are mutually exclusive on one chart
    }
    if (state.dragging) {
      // Capture BEFORE dispatching END_DRAG: dragging.original is the pre-drag
      // line snapshot (set on START_DRAG); state.lines[idx] is the live mutated
      // line object after the drag. They have the SAME idx but DIFFERENT
      // identity (reducer's MOVE_DRAG does Object.assign({}, old, ...)).
      // Anyone holding the pre-drag ref (LineSettings popup currentTarget)
      // needs to know to re-bind. Emit a window event so LineSettings can
      // closeIfMatches(oldLine) → re-open with newLine, or rebind in place.
      const dragIdx = state.dragging.idx;
      const oldLine = state.dragging.original;
      if (dispatch(svgId, { type: 'END_DRAG' })) {
        doRender(svgId);
        rerenderMini();
        notifyLinesChanged(svgId);
        const newLine = _states[svgId].lines[dragIdx];
        if (oldLine && newLine && oldLine !== newLine
          && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
          window.dispatchEvent(new CustomEvent('user-annotations:line-replaced', {
            detail: { svgId, idx: dragIdx, oldLine, newLine },
          }));
        }
      }
    }
  }
}

function handleKeydown(e: KeyboardEvent) {
  if (!_main) return;
  // Resolve the keydown opts for the chart the keystroke targets (the last-edited one) so two
  // drawing-enabled charts don't share one opts slot. Single-instance: _globalOptsById has the one
  // svgId (or is empty for training) → falls back to _globalOpts ≡ the one opts (byte-identical).
  const opts = (_lastEditedSvgId != null && _globalOptsById[_lastEditedSvgId]) || _globalOpts;
  if (opts.isModalOpen && opts.isModalOpen()) return;

  if (e.key === 'Escape') {
    const tag = ((e.target as HTMLElement).tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    let acted = false;
    for (const svgId of Object.keys(_states)) {
      const state = _states[svgId];
      if (state.tool) {
        if (dispatch(svgId, { type: 'SET_TOOL', tool: state.tool })) {
          clearPenBuffers(svgId);   // Escape mid-stroke: the draft died with the tool — drop the stream buffers too
          doRender(svgId);
          (_globalOptsById[svgId] || opts).onToolReset?.(svgId);   // notify THIS chart's host (Escape resets every chart's tool, but each owns its onToolReset)
          acted = true;
        }
      } else if ((state.selIdx == null ? -1 : state.selIdx) >= 0) {
        if (dispatch(svgId, { type: 'CLEAR_SELECT' })) { doRender(svgId); acted = true; }   // no tool armed → Escape deselects
      }
    }
    if (acted) { e.preventDefault(); return; }
    opts.onEscapeFallback?.(e);
    return;
  }

  if (e.key === 'Delete' || e.key === 'Backspace') {
    const tag = ((e.target as HTMLElement).tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea') return;
    const target = opts.deleteTarget?.();
    if (!target) return;
    const state = _states[target.svgId];
    if (state && state.hoverIdx >= 0) {
      if (dispatch(target.svgId, { type: 'REMOVE_LINE', idx: state.hoverIdx })) {
        doRender(target.svgId);
        rerenderMini();
        notifyLinesChanged(target.svgId);
        target.onDeleted?.();
        e.preventDefault();
      }
    }
    return;
  }

  // Undo / redo: Ctrl/⌘+Z, Ctrl/⌘+Shift+Z (or Ctrl+Y) → the last-edited chart's ring. Don't hijack while
  // typing in a field (e.g. the TextSettings textarea).
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const tag = ((e.target as HTMLElement).tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || (e.target as HTMLElement).isContentEditable) return;
    const k = (e.key || '').toLowerCase();
    if (k !== 'z' && k !== 'y') return;
    // Target the last-edited chart, but only if it's a CURRENTLY-LIVE draw target — so a stale id left from a
    // previous mode can't undo a hidden chart (which would swallow the keystroke + close the visible popup).
    const live = opts.liveDrawTargets ? opts.liveDrawTargets() : null;
    const target = (_lastEditedSvgId && (!live || live.includes(_lastEditedSvgId))) ? _lastEditedSvgId : null;
    if (!target) return;
    let acted = false;
    if (k === 'z' && !e.shiftKey) acted = undoFor(target);
    else if (k === 'y' || (k === 'z' && e.shiftKey)) acted = redoFor(target);
    if (acted) e.preventDefault();
  }
}

export function init({ main, drawHooks, rerenderMiniHTFs, dataHost, textSettings }: { main?: Main; drawHooks?: Record<string, DrawHooks>; rerenderMiniHTFs?: (() => void) | null; dataHost?: DataHost | null; textSettings?: { open(line: unknown, opts: unknown): void } | null } = {}) {
  if (textSettings) _textSettings = textSettings;   // host-injected text popup (set before the main guard: training passes it at boot)
  if (!main) return;
  _main = main;
  // fmt: the measure readout-box WIDTH depends on the formatted text — the bridge must use the SAME
  // price formatter as the render or the box's hover/erase target drifts from its pixels.
  _hitHelpers = { barToX: main.barToX, priceToY: main.priceToY, fibLevels: main.FIB_AUX_LEVELS, fmt: main.formatPrice };
  _rerenderMiniHTFs = rerenderMiniHTFs || null;
  _dataHost = dataHost || null;
  const hooks = drawHooks || {};
  _drawHooksSource = hooks;   // live fallback so keys added to this object AFTER init (training's lazy per-mode attach) still resolve
  // Register the per-svgId active context for every svgId this main owns (the drawHooks keys), and
  // MERGE the hook table instead of replacing it — so a second drawing-enabled createChart adds its
  // own svgId without dropping the first chart's. Training calls init ONCE with a multi-svgId
  // drawHooks against one shared main, so its maps collapse to today's single-context behavior.
  for (const svgId in hooks) {
    _mains[svgId] = main;
    _hitHelpersById[svgId] = _hitHelpers;
    _dataHostsById[svgId] = dataHost || null;
    _drawHooks[svgId] = hooks[svgId];
  }
  bindRender(main, hooks);
}

// Register a SINGLE svgId's draw-context (its own main + hooks + hit-helpers + dataHost) WITHOUT touching the
// module-level last-init fallbacks (_main/_hitHelpers/_dataHost/_drawHooksSource). This is the seam for a drawing
// context that must COEXIST with a page that already called init() — e.g. a game's createChart drawing INSTANCE
// on training.html (svgId 'g-trendline'): the per-svgId maps resolve THIS svgId to its own main/hooks, while the
// page's OTHER UA resolution (the rev-* review-reveal charts + the mini-HTF line-drag canEdit) keeps falling back
// to training's boot-init context untouched. (init() would clobber _main → that page-level resolution would
// mis-resolve.) hitHelpers/dataHost default
// from the main, like init. Paired with detachChart(svgId) for teardown (it deletes all four per-svgId maps +
// unbinds render). Idempotent: re-registering an svgId overwrites its slot.
// NB: pass an explicit `dataHost` if THIS instance offers loupe/measure tools — when omitted, _dataHostFor
// falls through to the PAGE's last-init dataHost (e.g. training's puzzle asset/tf), which would mis-stamp the
// instance's loupe/measure children on commit. A drawing-only game (trendline: no loupe/measure) is unaffected.
export function registerDrawContext(svgId: string, { main, hooks, hitHelpers, dataHost, textSettings }: { main?: Main; hooks?: DrawHooks; hitHelpers?: HitHelpers; dataHost?: DataHost | null; textSettings?: { open(line: unknown, opts: unknown): void } | null } = {}) {
  if (textSettings) _textSettings = textSettings;   // host-injected text popup (chart-boot passes it per createChart instance)
  if (svgId == null || !main) return;
  _mains[svgId] = main;
  _hitHelpersById[svgId] = hitHelpers || { barToX: main.barToX, priceToY: main.priceToY, fibLevels: main.FIB_AUX_LEVELS, fmt: main.formatPrice };
  _dataHostsById[svgId] = dataHost || null;
  if (hooks) _drawHooks[svgId] = hooks;
  bindRenderOne(svgId, main);   // per-svgId render main only — must NOT clobber render.js's bind() fallback (else a not-migrated chart's RENDER routes through this instance's main)
}

export function attachChart(svgId: string, opts: AttachOpts = {}) {
  const el = document.getElementById(svgId);
  if (!el) return;
  if (_disposers[svgId]) {
    _disposers[svgId].abort();
    clearMoveBuffer(svgId);
    clearPenBuffers(svgId);
  }
  const ac = new AbortController();
  _disposers[svgId] = ac;
  const sig = { signal: ac.signal };

  el.addEventListener('pointerdown', e => handlePointerDown(svgId, e), sig);
  el.addEventListener('pointerleave', () => handlePointerLeave(svgId), sig);

  if (opts.clickable) {
    el.addEventListener('click', e => {
      if (handleClick(svgId, e)) e.stopPropagation();
    }, sig);
    // double-click finishes an open polyline. COMMIT_POLY flips hoverIdx to the new poly, so the host's OWN
    // dblclick→settings listener (on the SAME svg element) would then open LineSettings on it. stopPropagation
    // does NOT stop a same-element listener — use stopImmediatePropagation. Order is safe: attachChart binds
    // this BEFORE the host adds onDblClick, so the immediate-stop reaches it. When there's no poly draft,
    // handlePolyDblclick returns false → we do nothing → a normal dblclick still opens settings.
    el.addEventListener('dblclick', e => {
      if (handlePolyDblclick(svgId, e)) { e.preventDefault(); e.stopImmediatePropagation(); }
    }, sig);
    el.addEventListener('mousemove', e => handleMove(svgId, e), sig);
    el.addEventListener('pointermove', e => {
      if (e.pointerType === 'touch' && !e.isPrimary) return;
      handleMove(svgId, e);
    }, sig);
  }
}

export function setupGlobalListeners(opts: KeydownOpts = {}) {
  // Register the keydown opts (per-svgId when the host passes its svgId) so two drawing-enabled charts
  // don't share one opts slot; handleKeydown resolves the right one per the last-edited chart. The
  // document listeners themselves stay legitimately global (one keyboard / one document) — the re-arm
  // (abort prev + reinstall) is kept so a single-instance page is byte-identical; the reinstalled set is
  // stateless module fns, so it serves every mounted chart regardless of which call installed it.
  _globalOpts = opts;
  if (opts.svgId != null) _globalOptsById[opts.svgId] = opts;
  if (_globalDisposer) _globalDisposer.abort();
  const ac = new AbortController();
  _globalDisposer = ac;
  const sig = { signal: ac.signal };

  document.addEventListener('pointerup', handlePointerUpGlobal, sig);
  document.addEventListener('pointercancel', handlePointerUpGlobal, sig);
  document.addEventListener('keydown', e => handleKeydown(e), sig);
}

// Release ALL of a chart's per-svgId state on destroy — complete teardown, no leak. createChart mints
// MONOTONIC svgIds ('wosc-N', never reused), so a destroyed pane's entries can never be addressed again;
// leaving them in these plain-object maps would grow unbounded under the splits' dock/undock churn. A
// remount under a FIXED id (editor/chart-boot) rebuilds everything (restore from localStorage + reducer
// LOAD + resetHistory), so nothing here needs to survive a destroy.
export function detachChart(svgId: string) {
  if (svgId == null) return;
  // active draw-context (paired with init's registration) + the keydown opts (so a destroyed chart can't
  // arbitrate a survivor's undo via _lastEditedSvgId)
  delete _mains[svgId];
  delete _hitHelpersById[svgId];
  delete _dataHostsById[svgId];
  delete _drawHooks[svgId];
  delete _globalOptsById[svgId];
  unbindRender(svgId);   // render.js's per-svgId main + pane (scene + pooled DOM), paired with bind/ensurePane
  // per-svgId reducer state, undo ring, pointer disposer, and stream/scratch buffers
  if (_disposers[svgId]) { _disposers[svgId].abort(); delete _disposers[svgId]; }
  clearMoveBuffer(svgId); delete _moveRaf[svgId];
  clearPenBuffers(svgId);
  delete _states[svgId];
  delete _history[svgId];
  if (_lastEditedSvgId === svgId) _lastEditedSvgId = null;
}

export function setDrawTool(svgId: string, tool: string | null) {
  if (dispatch(svgId, { type: 'SET_TOOL', tool })) {
    clearPenBuffers(svgId);   // a tool switch mid-stroke killed the draft — drop the stream buffers too
    doRender(svgId);
  }
}

export function clearAll(svgId: string) {
  if (dispatch(svgId, { type: 'CLEAR_ALL' })) {
    clearPenBuffers(svgId);
    doRender(svgId);
    rerenderMini();
    notifyLinesChanged(svgId);
  }
}

// Undo/redo for a chart's drawings (also bound to Ctrl/⌘+Z · Shift+Z · Ctrl+Y on the last-edited chart).
// getState() ensures the state + history baseline exist before querying.
export function undo(svgId: string) { getState(svgId); return undoFor(svgId); }
export function redo(svgId: string) { getState(svgId); return redoFor(svgId); }
export function canUndo(svgId: string) { getState(svgId); const h = _history[svgId]; return !!(h && h.canUndo()); }
export function canRedo(svgId: string) { getState(svgId); const h = _history[svgId]; return !!(h && h.canRedo()); }

// Re-baseline the chart's history to its CURRENT lines, dropping all prior steps. Call at a question/puzzle
// boundary (after the setup clear) so undo can't reach back into a previous question's drawings. The manual
// "Clear" button must NOT call this (it goes through clearAll, staying undoable within the question).
export function resetHistory(svgId: string) { getState(svgId); _history[svgId].reset(_states[svgId].lines); }

export function rerender(svgId: string) {
  getState(svgId);   // lazy-init state + seed its history baseline
  doRender(svgId);
}

export function dispatchActions(svgId: string, actions: Array<{ type: string; [k: string]: unknown }>) {
  let prevLines = getState(svgId).lines;
  let anyChange = false;
  let anyNotify = false;
  for (const action of actions) {
    if (dispatch(svgId, action)) {
      anyChange = true;
      const linesAdded = (action.type === 'ADD_DRAFT_POINT' || action.type === 'ADD_TEXT') && _states[svgId].lines !== prevLines;
      if (linesAdded || _NOTIFY_ACTIONS.has(action.type)) anyNotify = true;
      prevLines = _states[svgId].lines;
    }
  }
  if (anyChange) {
    doRender(svgId);
    rerenderMini();
    if (anyNotify) notifyLinesChanged(svgId);
  }
  return anyChange;
}

export function triggerClick(svgId: string, e: MouseEvent) { return handleClick(svgId, e); }
export function triggerMove(svgId: string, e: PointerEvent | MouseEvent) { handleMove(svgId, e); }
export function triggerPointerDown(svgId: string, e: PointerEvent) { return handlePointerDown(svgId, e); }

export function getState(svgId: string): AppState {
  if (!_states[svgId]) {
    _states[svgId] = initialState(svgId) as AppState;   // AnnotationsState (lines: readonly Record<string,unknown>[]) → AppState (lines: Line[]); the empty-frozen initial set is element-free, so the Line shape can't be violated here
    _history[svgId] = createHistory();
    _history[svgId].record(_states[svgId].lines);   // baseline (the initial lines) so the first undo returns to it
  }
  return _states[svgId];
}

export function dispatchAction(svgId: string, action: { type: string; [k: string]: unknown }) {
  const prevLines = getState(svgId).lines;
  if (!dispatch(svgId, action)) return false;
  doRender(svgId);
  rerenderMini();
  const linesAdded = (action.type === 'ADD_DRAFT_POINT' || action.type === 'ADD_TEXT') && _states[svgId].lines !== prevLines;
  if (linesAdded || _NOTIFY_ACTIONS.has(action.type)) notifyLinesChanged(svgId);
  return true;
}
