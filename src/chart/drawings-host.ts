// src/chart/drawings-host.ts — the THIN adapter between the chart instance and the existing
// drawing APP (the UserAnnotations app, reached via getUserAnnotations() — events/reducer/history/render over the virtualized
// chart-render/drawings scene). NOT a re-bundle: user-annotations/ already owns tools,
// drafts, hit-testing, drag, undo/redo and rendering; this host only
//   · wires init({ main, drawHooks }) + attachChart + setupGlobalListeners,
//   · persists the line set per (asset, tf) through user-annotations/persist.ts (the
//     epoch-anchored codec layer — drawings survive reloads on the same key),
//   · restores on every data change, resetting the undo baseline to the restored set,
//   · SYNCS same-symbol panes live: a structural line change broadcasts, and every other host on the
//     SAME (asset, tf) reloads from the just-written store (the Liquid Layout splits show one symbol in
//     several panes — TradingView-style commit-time sync). LOAD doesn't notify → no save/broadcast loop;
//     a `syncing` guard covers the restore/peer-apply paths,
//   · exposes the pan-arbitration predicate (a press that the drawing app will claim —
//     armed tool, hovered line, active drag — must not start a grab-pan).
//
// persist.js is a PURE ESM leaf (DI'd Storage + Series) — direct import is sanctioned.

import { drawingsKey, saveDrawings, loadDrawings, type DrawingsScope } from '../user-annotations/persist.ts';
import { getUserAnnotations } from './user-annotations-registry.ts';   // window-drop: was window.UserAnnotations (T3 seam; both host factories only run when the importer already proved it present, so getUserAnnotations() is non-null here)
import { nearestOHLC } from '../chart-ui/ohlc-snap.ts';
import { collectSentinelDigest, markSentinelSeen, EDGE_LIFE } from '../user-annotations/sentinel.ts';

/** A persisted drawing (app-stamped payload — `Record<string, any>`; the per-kind fields like
 *  kind/color/dashStyle/p1/p2/text/variant/call/width are addressed dynamically). */
type Drawing = import('../user-annotations/codec.ts').Drawing;

// Same-symbol live sync: a structural line change in one pane re-renders the others on the SAME (asset, tf).
const DRAW_SYNC_EVENT = 'm0:drawings-sync';

// ── editable cosmetics for the contextual selection editor (Step ④) ───────────────────────────────
// The engine's per-line cosmetics are line.color + line.dashStyle (solid/dashed/dotted) — matching
// line-settings.js. There is NO per-line width (stroke-width is fixed by CSS), so the inline editor exposes
// colour + style only. The `<input type=color>` shows a #rrggbb, but the PERSIST CODEC only understands rgba()
// — so updateDrawing normalizes the picked hex back to rgba() (preserving the line's existing alpha), exactly
// like the LineSettings popup (buildRgba). fib is excluded: its level rays are class-coloured, so a colour/style
// control would be a no-op (dishonest).
const COSMETIC_KINDS = new Set(['trendline', 'hline', 'vline', 'rect', 'channel', 'pen']);
const DRAW_COSMETIC_KEYS = new Set(['color', 'dashStyle']);   // the only keys updateDrawing will write
const DASH_OPTIONS = [{ value: 'solid', label: '———' }, { value: 'dashed', label: '– – –' }, { value: 'dotted', label: '· · ·' }];
const DEFAULT_DRAW_HEX = '#4cc9f0';
function colorToHex(c: string | undefined | null): string {  // rgba()/hex/unset → a #rrggbb the color input accepts
  if (!c) return DEFAULT_DRAW_HEX;
  if (c[0] === '#') return c.length >= 7 ? c.slice(0, 7) : DEFAULT_DRAW_HEX;
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(c);
  if (!m) return DEFAULT_DRAW_HEX;
  const h = (n: string): string => Math.max(0, Math.min(255, +n)).toString(16).padStart(2, '0');
  return '#' + h(m[1]) + h(m[2]) + h(m[3]);
}
function alphaOf(c: string | undefined | null): string { const m = /rgba\([^)]*,\s*([\d.]+)\s*\)/i.exec(c || ''); return m ? m[1] : '1'; }   // keep the existing opacity on a colour edit
function hexToRgba(hex: string | undefined, prev: string | undefined | null): string | undefined {   // the codec is rgba-only → normalize the picker's hex, preserving prev's alpha (hex absent → pass through, like the non-color branch)
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(String(hex || ''));
  if (!m) return hex;                                    // already rgba()/named/absent → pass through unchanged
  return 'rgba(' + parseInt(m[1], 16) + ', ' + parseInt(m[2], 16) + ', ' + parseInt(m[3], 16) + ', ' + alphaOf(prev) + ')';
}
/** A cosmetic-editor field descriptor for one editable line property. */
type DrawingField = { key: string, kind: string, value: string, options?: Array<{ value: string, label: string }> };
function drawingFields(line: Drawing): DrawingField[] {
  if (line.kind === 'text') return [{ key: 'color', kind: 'color', value: colorToHex(line.color) }];
  if (!COSMETIC_KINDS.has(line.kind)) return [];          // position/posladder/loupe/measure: no quick cosmetics
  return [
    { key: 'color', kind: 'color', value: colorToHex(line.color) },
    { key: 'dashStyle', kind: 'select', value: line.dashStyle || 'solid', options: DASH_OPTIONS },
  ];
}

/**
 * onToolChange fires on EVERY tool transition the app makes, including Escape's reset
 * (the toolbar repaints + the host cursor classes follow).
 * getSeries = the COMMITTED series (RESTORE decodes epochs against it).
 * getSaveSeries = the DISPLAYED series at SAVE time (defaults to getSeries): drawings are
 * placed against the live-extended geometry, so a bar index past the committed history
 * must encode its REAL timestamp — the committed timeAt would clamp it to the last
 * stored bar and permanently collapse a live-edge drawing.
 */
// The per-vline « conviction » picker (#102), injected by the host (chart-boot) via the chart config so this
// T3 module never imports the T4 ui provider — its ABSENCE (game/editor hosts, which don't inject it) is why
// those contexts show no convict popup. The narrow surface the dblclick handler drives (was `window.ConvictSettings`).
export interface DrawingSettingsPopup { open(line: Drawing, opts: unknown): void }
// The burning-drawing surface the chart drives (attach/detach/toggle) — a LOCAL (T3) narrow view of the T4
// FireEffect the host injects, so this module needs no import of the provider (a `import type` from T4 would
// still count as an upward layer edge). The full FireEffectApi (incl. ignite/extinguish for LineSettings) is
// assignable to it; the extra members ride through untyped as the value is forwarded into the opts.
export interface ChartFireEffect { attach(svgId: string, areaEl: HTMLElement, opts: { resolveLines: () => any[] }): void; detach(svgId: string): void; toggle(line: any): void }

export function createDrawingsHost(port: {
  svgId: string,
  main: any,                                  // the chart's main-adapter seam
  getSeries: () => ({ timeAt: (i: number) => number, idxAt: (sec: number) => number } | null),
  getSaveSeries?: () => ({ timeAt: (i: number) => number, idxAt: (sec: number) => number } | null),
  getKey: () => ({ asset: string, tf: string, scope?: DrawingsScope }),   // DP-3 T3: scope null/absent = the shared-A slot (legacy key); an own-slot type supplies {type[, gridHash]}
  getMagnet?: () => boolean,                 // OHLC magnet (#2) — snap active iff true
  getSnapSeries?: () => any,                  // the on-screen (live-extended) series to snap against
  onChanged?: () => void,
  getSelfgrade?: () => boolean,
  onSelectionChanged?: (desc: any) => void,
  onToolChange?: () => void,
  convictSettings?: DrawingSettingsPopup | null,   // #102 — injected on the chart page only (see the type above)
  positionSettings?: DrawingSettingsPopup | null,   // #13/#14/#112 position + ladder popup — injected on the chart page only (was window.PositionSettings; close-on-erase is event-decoupled, so the port only needs .open)
  lineSettings?: DrawingSettingsPopup | null,   // line/trendline/channel/pen/marker cosmetics popup — injected on the chart page only (was window.LineSettings; close-on-erase is event-decoupled, so the port only needs .open)
  textSettings?: DrawingSettingsPopup | null,   // text/note/callout popup — injected on the chart page only (was window.TextSettings; also threaded into registerDrawContext for user-annotations' auto-open-on-create)
  fireEffect?: ChartFireEffect | null   // burning-drawing overlay — forwarded into LineSettings.open opts (chart page only; games/editor omit it)
}) {
  const UA = getUserAnnotations();   // window-drop: non-null here — chart/index only builds this host when getUserAnnotations() is truthy
  const { svgId } = port;
  let disposed = false;
  let syncing = false;   // true while applying an EXTERNAL load (restore OR a peer-pane sync) → suppress the broadcast

  function save() {
    // DP-3 P5 (review pass-2 LOW): re-stamp BEFORE encoding — the pf kinds' persisted truth is the
    // stamped ordinals, and a MID-DRAG direct save (flush on setAsset/setType, beforeunload, dispose)
    // would otherwise encode the drag-cleared ordinals as zeros. The stamp re-snaps from the live
    // mid-drag p1/p2 (a valid instantaneous position — exactly what non-pf kinds persist); every other
    // kind is a memo-keyed no-op. notifyLinesChanged's own ensure() then double-runs harmlessly.
    dataHost.ensure(svgId);
    const ser = (port.getSaveSeries ? port.getSaveSeries() : null) || port.getSeries();
    if (!ser) return false;
    const { asset, tf, scope } = port.getKey();
    return saveDrawings(window.localStorage, drawingsKey(asset, tf, scope), UA.getState(svgId).lines, (ser as any));   // false on a quota throw
  }

  const keyStr = () => { const k = !disposed && port.getKey && port.getKey(); return k ? drawingsKey(k.asset, k.tf, k.scope) : null; };
  // A structural line change → tell same-symbol panes to reload (after save() has written the store).
  // Suppressed while applying an external load (restore/peer) so a reload never echoes back out.
  function broadcastSync() {
    if (syncing || disposed || typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
    const key = keyStr(); if (!key) return;
    try { window.dispatchEvent(new CustomEvent(DRAW_SYNC_EVENT, { detail: { key, svgId } })); } catch (e) {}
  }

  // OHLC magnet (#2) resolver — shared by the placement `snap` and the re-drag `dragSnap`
  // hooks. Returns null when the magnet is off / out of soft radius (→ free placement).
  const magnetSnap = (c: Parameters<typeof nearestOHLC>[0], local: Parameters<typeof nearestOHLC>[1]): ReturnType<typeof nearestOHLC> => {
    if (disposed || !port.getMagnet || !port.getMagnet()) return null;
    const ser = (port.getSnapSeries ? port.getSnapSeries() : null) || port.getSeries();
    return nearestOHLC(c, local, ser, port.main);
  };

  // Loupe (#71): the chart page's key IS the displayed (asset, tf). The chip's tf cycle mutates the
  // line in place (like cosmetics — no reducer action) → onMutated persists the chosen UT.
  const dataHost = UA.makeDataHost({
    getScaleMode: () => (port.main ? port.main._scaleMode : undefined),   // #3: the oblique sentinel/selfgrade verdict uses THIS chart's mode
    getKey: () => (disposed ? null : port.getKey()),
    // DP-3 P5: the P&F grid for the count/45° stamp pass — port.getSeries() IS the Class-B displayed
    // wrapper under the pf type (the T3 pass-7 decode port), so its __pf stamp is the ACTIVE grid.
    getPfGrid: () => {
      if (disposed) return null;
      const s = port.getSeries() as any;   // the host's series handles are untyped throughout (the file idiom)
      const pf = s && s.bars && s.bars.__pf;
      return pf ? { stamp: pf, len: s.length } : null;   // the memo reads the POLE off this stamp — no gen term needed
    },
    getSelfgrade: () => (disposed ? false : !!(port.getSelfgrade && port.getSelfgrade())),   // #79 « Auto-évaluation » layer flag (off → the grade branches never run)
    onMutated: () => { if (!disposed) { save(); if (port.onChanged) port.onChanged(); } },
  });

  // Register THIS chart's coordinate provider + hooks under svgId. UA.init keys the active context by
  // the drawHooks svgId(s), so two drawing-enabled createCharts coexist (each draws/hit-tests through
  // its own main); dispose() calls UA.detachChart(svgId) to release it.
  UA.init({
    main: port.main,
    drawHooks: {
      [svgId]: {
        onLinesChanged() {
          if (disposed) return;
          if (save()) broadcastSync();   // only tell peers to reload if the store ACTUALLY updated (a quota-failed save must not desync them)
          if (port.onChanged) port.onChanged();
        },
        // PERSISTENT selection changed (Step ④) → describe the selected drawing for the contextual editor
        onSelectionChange(_id: any, selIdx: number | null | undefined) {
          if (disposed) return;
          if (port.onSelectionChanged) port.onSelectionChanged(describeSelection(selIdx));
        },
        // OHLC magnet (#2): a snap source the live event layer queries on every anchor
        // place/drag. Null when the magnet is off OR the cursor is past the soft radius —
        // either way the app falls back to free pixelToData placement. `dragSnap` is the
        // SAME resolver under a distinct hook name so re-dragging an existing anchor snaps
        // too WITHOUT touching the shared placement `snap` that training/editor also use
        // (they register neither — their re-drags stay free, no graded-game change).
        snap: magnetSnap,
        dragSnap: magnetSnap,
      },
    },
    dataHost,
    textSettings: port.textSettings || null,   // user-annotations' auto-open-on-create (was window.TextSettings; chart page only)
  });
  // Reload THIS pane's lines from the (just-written) store — the shared core of restore() + peer sync.
  // dispatchAction(LOAD) doesn't notify → no save/broadcast; dataHost.ensure re-stamps loupes/measures.
  function loadFromStore() {
    const ser = port.getSeries(); if (!ser) return false;
    const { asset, tf, scope } = port.getKey();
    const lines = loadDrawings(window.localStorage, drawingsKey(asset, tf, scope), (ser as any));
    UA.dispatchAction(svgId, { type: 'LOAD', lines });
    UA.resetHistory(svgId);              // an adopted set is the new baseline, not an undoable edit
    UA.rerender(svgId);
    dataHost.ensure(svgId);              // LOAD doesn't notify → stamp adopted loupes/measures + sentinels
    return true;
  }
  // A peer pane on the SAME (asset, tf) committed a structural change → adopt it (guarded so it never
  // echoes back out). Ignores our own broadcast and other symbols. Only UNCOMMITTED state is ever lost:
  // LOAD resets draft/drag, so a peer drawing mid-draft loses its draft, and a peer mid-drag of a committed
  // line snaps it back (its later END_DRAG no-ops on the cleared `dragging` → it never clobbers the peer).
  // Committed drawings never collide (both converge on the just-written store). The key is read LIVE, so a
  // broadcast that lands during an async asset/tf switch (state=new, series still loading) either no-ops
  // (null series) or is instantly overwritten by the switch's own restore() — never a cross-symbol write.
  const onPeerSync = (e: CustomEvent<{ key: string, svgId: string }>) => {
    if (disposed || !e || !e.detail || e.detail.svgId === svgId || e.detail.key !== keyStr()) return;
    syncing = true;
    try { loadFromStore(); } finally { syncing = false; }
  };
  if (typeof window !== 'undefined') window.addEventListener(DRAW_SYNC_EVENT, (onPeerSync as EventListener));

  // In-place mutations (typing in the PLACEMENT TextSettings popup, cosmetic edits) never
  // flow through notifyLinesChanged — flush at the boundaries where they'd otherwise be
  // lost. The owner also flushes BEFORE an asset/tf switch (while key+series still match).
  const onBeforeUnload = () => { if (!disposed) save(); };
  window.addEventListener('beforeunload', onBeforeUnload);

  UA.attachChart(svgId, { clickable: true });
  UA.setupGlobalListeners({
    svgId,   // scope these keydown opts to THIS chart (handleKeydown resolves per the last-edited svgId)
    isModalOpen: () => false,
    onToolReset: () => { if (port.onToolChange) port.onToolChange(); }, // Escape disarmed the tool
  });

  // dblclick on a hovered drawing opens its settings popup (the training pattern verbatim:
  // text → TextSettings, trendline/hline/channel → LineSettings; popups are optional globals)
  const svgEl = document.getElementById(svgId);
  const onDblClick = (e: MouseEvent) => {
    const d = UA.getState(svgId);
    if (!d || d.tool === 'erase' || d.hoverIdx < 0) return;
    const line = d.lines[d.hoverIdx];
    if (!line) return;
    const isText = line.kind === 'text';
    const isNote = line.kind === 'marker' && line.variant === 'note';   // a note edits its hover text via TextSettings
    const isCallout = line.kind === 'callout';   // a callout edits its bubble text via TextSettings (same popup as note/text)
    const isPos = line.kind === 'position' || line.kind === 'posladder';
    if (!isText && !isNote && !isCallout && !isPos && line.kind !== 'trendline' && line.kind !== 'hline' && line.kind !== 'vline' && line.kind !== 'channel' && line.kind !== 'pen' && line.kind !== 'rect' && line.kind !== 'poly' && line.kind !== 'marker') return;   // a non-note marker (arrow/flag/plabel) falls through to LineSettings (color/dash/glow/blink); note → TextSettings via isNote
    e.preventDefault();
    e.stopPropagation();
    // The settings-popup options (TextSettings/LineSettings/PositionSettings/ConvictSettings.open). The
    // text-only members (getPitch/onClose) and the glyph/callout flags (glyphText/hideColor) are assigned
    // conditionally below, so they're optional.
    const opts: {
      svgId: string, anchor: { x: number, y: number }, allowFusionToggles: boolean, isOwnerEvent: () => boolean,
      onChange: (l: Drawing) => void, getPitch?: () => number, onClose?: (l: Drawing) => void,
      glyphText?: boolean, hideColor?: boolean, fireEffect?: ChartFireEffect | null
    } = {
      svgId,
      anchor: { x: e.clientX, y: e.clientY },
      allowFusionToggles: true,   // the CHART exposes the line-family (extend/arrow) + pen (fin/surligneur) toggles (chart-only fusion params)
      fireEffect: port.fireEffect,   // LineSettings' « Feu » toggle drives the shared burning-drawing instance (undefined off the chart page → bare-flag fallback)
      isOwnerEvent: () => {
        const dd = UA.getState(svgId);
        return !!(dd && dd.hoverIdx >= 0 && dd.lines[dd.hoverIdx] === line);
      },
      // popup edits mutate the line IN PLACE (no lines-array slice → no notifyLinesChanged)
      // — persist here or the typed text/cosmetics silently revert on reload
      onChange: (l) => {
        UA.reindex(svgId, l);
        if (l && (l.kind === 'posladder' || (l.kind === 'vline' && l.call))) dataHost.ensure(svgId);   // rung/size/acct → _ladder ; #102 a convict vline's call/confidence → re-stamp _convict
        UA.rerender(svgId);
        save();
        if (port.onChanged) port.onChanged();
      },
    };
    if (isText) {
      if (port.textSettings) {
        opts.getPitch = () => {
          const cc = port.main.chartCoords(svgId);
          return cc ? (port.main.barToX(cc, 1) - port.main.barToX(cc, 0)) : 0;
        };
        opts.onClose = (l) => {                  // auto-remove a label edited down to blank text
          if (!l || l.kind !== 'text' || (l.text && l.text.trim())) return;
          const st = UA.getState(svgId);
          const idx = st && st.lines ? st.lines.indexOf(l) : -1;
          if (idx >= 0) {
            UA.dispatchAction(svgId, { type: 'REMOVE_LINE', idx }); UA.rerender(svgId);
            save();
            if (port.onChanged) port.onChanged();
          }
        };
        port.textSettings.open(line, opts);
      }
    } else if (isNote || isCallout) {
      // a note / callout reuses the text popup for its text only — NO getPitch/onClose (a blank one is valid,
      // and it ignores fontPx/align/scaleLock); onChange persists the text + the anchors stay put. glyphText
      // hides the never-rendered size/style/bg/lock controls; the callout bubble is CSS-themed so it also hides
      // Couleur (a note keeps Couleur — its dot honours d.color).
      opts.glyphText = true;
      if (isCallout) opts.hideColor = true;
      if (port.textSettings) port.textSettings.open(line, opts);
    } else if (isPos) {
      if (port.positionSettings) port.positionSettings.open(line, opts);   // #13/#14 + #112: account/risk + rung count/sizes (host-injected, chart page only)
    } else if (line.kind === 'vline') {
      if (port.convictSettings) port.convictSettings.open(line, opts);         // #102 Tampon de conviction (host-injected, chart page only): a vline's directional call + confidence
    } else if (port.lineSettings) {
      port.lineSettings.open(line, opts);   // host-injected, chart page only
    }
  };
  if (svgEl) svgEl.addEventListener('dblclick', onDblClick);

  // the selected drawing → a descriptor the chart emits as `selectionChanged` (null when nothing is selected)
  function describeSelection(selIdx: number | null | undefined): { kind: string, idx: number, type: string, fields: DrawingField[] } | null {
    if (selIdx == null || selIdx < 0) return null;
    const st = UA.getState(svgId); const line = st && st.lines ? st.lines[selIdx] : null;
    if (!line) return null;
    return { kind: 'drawing', idx: selIdx, type: line.kind, fields: drawingFields(line) };
  }

  return {
    /** Load the stored set for the CURRENT (asset, tf) and make it the undo baseline. Returns the #88
     * « depuis votre absence » digest for THIS symbol (sentinels whose settled-transition count grew since
     * the user last viewed it), captured BEFORE the baseline is advanced. */
    restore() {
      syncing = true;                         // a restore loads IN (mount/data change) — it must not broadcast OUT
      try {
        if (!loadFromStore()) return null;    // load + LOAD + resetHistory + rerender + ensure (shared with peer-sync)
        // #88: read the digest off the LIVE lines (ensure stamped _life on them; their seenSettled is still the
        // persisted OLD baseline) BEFORE advancing — viewing this chart = acknowledging its levels.
        const { asset, tf } = port.getKey();
        const live = UA.getState(svgId).lines;
        const digest = collectSentinelDigest(live, asset, tf);
        let advanced = false;
        // advance the baseline of EVERY armed edge (a rect/channel has 2) — else its edge-1 transition would
        // re-brief on every open. Mirrors collectSentinelDigest's per-edge iteration.
        for (const l of live) { if (l && l.sentinel) for (let e = 0; e < EDGE_LIFE.length; e++) if (l[EDGE_LIFE[e]]) { markSentinelSeen(l, e); advanced = true; } }
        if (advanced) save();                 // persist the advanced baseline (so the next load measures from here)
        return digest;
      } finally { syncing = false; }
    },
    /** Declarative arm/disarm over the app's TOGGLE reducer (SET_TOOL with the current tool
     * clears it; a null/unknown tool is a reducer no-op — so disarm = re-send the current). */
    setTool(tool: string | null) {
      const cur = UA.getState(svgId).tool;
      if (tool == null) { if (cur) UA.setDrawTool(svgId, cur); }
      else if (tool !== cur) UA.setDrawTool(svgId, tool);
      else return;                              // already armed — no transition, no notify
      if (port.onToolChange) port.onToolChange();
    },
    getTool() { const d = UA.getState(svgId); return d ? d.tool : null; },
    // ── contextual selection (Step ④) ──
    /** The current selection descriptor (or null) — the chart re-reads it e.g. after an asset switch. */
    getSelection() { return disposed ? null : describeSelection((UA.getState(svgId) || {}).selIdx); },
    /** Clear the persistent selection (the chart calls this when an INDICATOR is selected — one editor at a time). */
    clearSelection() { if (!disposed) UA.dispatchAction(svgId, { type: 'CLEAR_SELECT' }); },
    /** Edit the selected drawing's cosmetics IN PLACE (color/dashStyle only), mirroring the LineSettings popup
     * onChange — reindex + rerender + persist. No history step, exactly like the popup (the accepted pattern).
     * Patch is a cosmetics bag (only color/dashStyle keys are honoured — DRAW_COSMETIC_KEYS).
     * `patch` = the cosmetics to write (filtered to color/dashStyle). */
    updateDrawing(idx: number, patch: Record<string, string | undefined>) {
      if (disposed || !patch || typeof patch !== 'object') return;
      const st = UA.getState(svgId); const line = st && st.lines ? st.lines[idx] : null;
      if (!line) return;
      let touched = false;
      for (const k in patch) if (DRAW_COSMETIC_KEYS.has(k)) { line[k] = (k === 'color') ? hexToRgba(patch[k], line.color) : patch[k]; touched = true; }   // colour → rgba() so it survives the codec
      if (!touched) return;
      UA.reindex(svgId, line); UA.rerender(svgId); save();
      if (port.onChanged) port.onChanged();
    },
    /** Persist NOW (the owner calls it before a key switch, while lines/series still match). */
    flush() { save(); },
    /** Re-stamp the data-host kinds (#88: an oblique trendline sentinel re-interprets on a log↔linear
     * toggle — its lifeKey carries the scale, so this re-stamps it; rerenders only if something changed). */
    restampSentinels() { dataHost.ensure(svgId); },
    /** DP-3 P5 — the LIVE seam: re-stamp ONLY the P&F count/45° kinds (the chart calls this per live tick /
     *  appended bar). A vertical count anchored on the trailing PROVISIONAL column must follow its growing
     *  pole — the Wyckoff case (counting the thrust in progress). Off the pf type it is a null-grid no-op;
     *  under it, an unchanged drawing costs one memo compare (the count/45° kinds are live-invariant by
     *  construction, so only a v-count whose own pole moved re-stamps). Never the heavy `ensure` pass — its
     *  sentinel/selfgrade/rank branches are commit-time by design. */
    restampPf() { if (!disposed && (dataHost as any).ensurePf) (dataHost as any).ensurePf(svgId); },
    // #79 « Auto-évaluation » toggled — CLEAR every stale grade (ensure alone can't undo a stamp: its memo key still
    // matches a cleared line), THEN re-stamp under the live flag + rerender. Both directions: ON → clear+stamp fresh;
    // OFF → clear, ensure skips the branches → clean. The toggle isn't a data/geometry change, so rerender explicitly —
    // but ONLY when ensure() did not already rerender (it returns whether it stamped anything), so toggle-ON paints once.
    restampSelfgrade() {
      const cleared = dataHost.clearSelfgrade(svgId);
      const stamped = dataHost.ensure(svgId);            // ensure() rerenders iff it stamped (its `any`); ON-path → it already painted the fresh grades
      if (cleared && !stamped) UA.rerender(svgId);        // OFF-path (or no gradable lines): ensure painted nothing → paint the cleared state exactly once
    },
    undo() { return UA.undo(svgId); },
    redo() { return UA.redo(svgId); },
    canUndo() { return UA.canUndo(svgId); },
    canRedo() { return UA.canRedo(svgId); },
    clearAll() { UA.clearAll(svgId); },
    // ── #122 drawing manager ──
    /** The live drawing list (raw line objects, index = drawing index). */
    lines() { const d = UA.getState(svgId); return (d && d.lines) || []; },
    /** Toggle a drawing's visibility (SET_HIDDEN persists + re-renders via dispatchAction). */
    setHidden(idx: number, hidden: boolean) { UA.dispatchAction(svgId, { type: 'SET_HIDDEN', idx, hidden: !!hidden }); },
    /** Delete one drawing by index (the manager's per-row trash; eraser's REMOVE_LINE path). */
    remove(idx: number) { UA.dispatchAction(svgId, { type: 'REMOVE_LINE', idx }); },
    /** Arm/disarm a level as a Sentinelle (#88) — armEpoch + the frozen edge role(s) are owner-supplied at
     * arm (armRole = edge 0; armRoleB = edge 1 for a 2-edge rect/channel).
     * armRole/armRoleB = the frozen 'support'/'résistance' role per edge. */
    setSentinel(idx: number, on: boolean, armEpoch: number, armRole?: string | null, armRoleB?: string | null) { UA.dispatchAction(svgId, { type: 'SET_SENTINEL', idx, sentinel: on, armEpoch, armRole, armRoleB }); },
    /** A press the drawing app will claim → the grab-pan must yield. */
    blocksPan() {
      const d = UA.getState(svgId);
      return !!(d && (d.tool || d.hoverIdx >= 0 || d.dragging || (d.draft && d.draft.p1)));
    },
    dispose() {
      // the chart's destroy() removes the svg element — its pointer listeners go with it; release the
      // per-svgId active context (main/hooks/dataHost) and clear the armed tool (app state keyed by svgId)
      save();                                  // last flush (an open popup edit survives)
      disposed = true;
      window.removeEventListener('beforeunload', onBeforeUnload);
      if (typeof window !== 'undefined') window.removeEventListener(DRAW_SYNC_EVENT, (onPeerSync as EventListener));
      UA.setDrawTool(svgId, null);
      UA.detachChart(svgId);                   // drop this chart's per-svgId context so a co-resident chart is unaffected
      if (dataHost.dispose) dataHost.dispose();   // #96: terminate the band Worker (no leak on chart destroy)
    },
  };
}

/**
 * A LEAN drawings host for a GAME-OWNED createChart instance (config.drawings = { hooks }). The instance
 * renders + hosts the annotation app for ITS svgId, but the GAME (training) owns the lifecycle: it injects
 * its own per-svgId drawHooks (pivot-snap / submit-gating / canEdit / lineExtraClass), clears per question,
 * and grades the result. So this host SKIPS everything chart.html-specific — NO localStorage persistence
 * (save/restore/peer-sync/beforeunload), NO fire, NO dblclick→LineSettings popups, NO sentinel/selfgrade/
 * loupe dataHost, NO global keydown (training owns the keyboard). It registers the context per-svgId via
 * UA.registerDrawContext (NOT init → it must not clobber training's page-level boot-init fallback context that the
 * page's other UA resolution — e.g. the mini-HTF line-drag canEdit + the rev-* review-reveal charts — falls back
 * through) + attachChart, and exposes the SAME drawings.* surface as
 * createDrawingsHost / noopDrawingsHost (inert for the chart-only members) so createChart's call sites stay uniform.
 *
 * clickable (default true): the chart's click/move surface. An INTERACTIVE-chart game (events/fib/mm — the
 * chart is CLICKED to place markers, not just drawn on) passes false, so the draw app binds pointerdown+leave
 * only (hover/erase state) and the GAME's own pointer handler routes draw-vs-place via drawHandleClick — exactly
 * how those games' chart-<mode> svgs were attached on the renderChart path (training.js attachChart clickable:false).
 */
export function createGameDrawingsHost(port: {
  svgId: string, main: any, drawHooks: object, dataHost?: any, onToolChange?: () => void,
  clickable?: boolean
}) {
  const UA = getUserAnnotations();   // window-drop: non-null here — chart/index only builds this host when getUserAnnotations() is truthy
  const { svgId } = port;
  let disposed = false;
  // Per-svgId registration (coexists with training's boot init — see registerDrawContext). dataHost defaults to
  // null: a drawing game (trendline) offers no loupe/measure, so it needs none (and a null one must NOT inherit
  // the page fallback for stamping — but with no loupe/measure kinds, ensure() is a no-op regardless).
  UA.registerDrawContext(svgId, { main: port.main, hooks: port.drawHooks, dataHost: port.dataHost || null });
  UA.attachChart(svgId, { clickable: port.clickable !== false });
  return {
    // Declarative arm/disarm over the toggle reducer (identical contract to createDrawingsHost.setTool).
    setTool(tool: string | null) {
      const cur = UA.getState(svgId).tool;
      if (tool == null) { if (cur) UA.setDrawTool(svgId, cur); }
      else if (tool !== cur) UA.setDrawTool(svgId, tool);
      else return;                              // already armed — no transition
      if (port.onToolChange) port.onToolChange();
    },
    getTool() { const d = UA.getState(svgId); return d ? d.tool : null; },
    undo() { return UA.undo(svgId); },
    redo() { return UA.redo(svgId); },
    canUndo() { return UA.canUndo(svgId); },
    canRedo() { return UA.canRedo(svgId); },
    clearAll() { UA.clearAll(svgId); },
    lines() { const d = UA.getState(svgId); return (d && d.lines) || []; },
    /** A press the drawing app will claim → the grab-pan must yield (same predicate as createDrawingsHost). */
    blocksPan() {
      const d = UA.getState(svgId);
      return !!(d && (d.tool || d.hoverIdx >= 0 || d.dragging || (d.draft && d.draft.p1)));
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      UA.setDrawTool(svgId, null);             // clear the armed tool (app state keyed by svgId)
      UA.detachChart(svgId);                    // release the per-svgId context (paired with registerDrawContext)
    },
    // chart.html-only members → inert (the game owns persistence/selection/sentinel/loupe/cosmetics elsewhere)
    flush() {},
    restore(): null { return null; },
    restampSentinels() {}, restampSelfgrade() {}, restampPf() {},   // DP-3 P5: a game chart is candle-only (arcade × non-candle never co-occur — D5), so the pf counts can never exist here
    updateDrawing() {},
    getSelection(): null { return null; },
    clearSelection() {},
    setHidden() {}, remove() {}, setSentinel() {},
  };
}
