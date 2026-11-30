/**
 * Virtualized drawing scene — cost scales with what's VISIBLE, not what EXISTS.
 *   • cull.js      — SoA spatial index (auto: linear < ~384 drawings, else HSIG) → visible ids
 *   • types.js     — per-type render / hit-test / extents (extensible: pen, channel, text, …)
 *   • reconcile.js — keyed diff + element pool → O(changed) DOM; hover/drag touch one drawing
 *   • geometry.js  — the SAME pan fast-path the candles use (translate within overscan, no rebuild)
 *
 * Allocation: queryWindow/queryPoint are alloc-free (caller-owned out buffer, reused _vis); pan writes
 * one transform string/frame; hover/drag allocate ONE drawing's render spec; a re-cull allocates specs
 * for the visible subset only. (moveDrawing allocates 2 small extent objects/frame — negligible.)
 *
 * COORDINATE BASELINE: render() bakes the transform `tx` into child coords and leaves the pan group at
 * translate(0); pan() then sets translate(liveTx − baseTx). So mounted children live in the BASELINE
 * frame — targeted re-renders (hover/drag/select) must therefore also render in the baseline frame
 * (_baseTf), not the live view.tf, or they'd be offset by the residual translate. hitTest, by contrast,
 * compares against the LIVE cursor pixel, so it uses the live view.tf.
 *
 * Two render spaces: 'pan' (bar-anchored, rides translate) and 'fixed' (gutter/screen — hlines, fib
 * rays, price labels). Coordinate fns + element factory are injected → benchable + headless-testable.
 *
 * Preconditions: drawings have FINITE extents when added/moved (non-finite extents are skipped, not
 * indexed). This module is DOM-event-free; the caller invalidates the arcade cache after DOM mutations.
 */
import { createIndex } from './cull.ts';
import { createReconciler } from './reconcile.ts';
import { createLodStage, NOOP_LOD, LOD_DROP_EPS } from './lod.ts';
import { shouldRerender } from '../geometry.ts';

type DrawCtx = import('./types.js').DrawCtx;
type RegistryEntry = import('./types.js').RegistryEntry;
type Drawing = import('./types.js').Drawing;
type Part = import('./types.js').Part;
type DrawView = import('./types.js').DrawView;

/** The pan/zoom transform baked into the baseline frame and carried on the view: x-offset + x-scale. */
interface Tf { tx: number; sx: number; }

/**
 * The scene's reused render/hit-test ctx: the public DrawCtx the registry methods consume, plus two
 * private back-references the barToX closure reads (_view = the live view, _tf = the active transform).
 */
type SceneCtx = DrawCtx & { _view: DrawView, _tf: Tf };

/**
 * A reused item-wrapper slot handed to the reconciler: one drawing's id + its render parts (null in the
 * stale tail past the high-water mark).
 */
interface SceneItem { id: number; parts: Part[] | null; }

/**
 * A registry entry whose extent hooks are present. barExtent/priceExtent are OPTIONAL on RegistryEntry (a
 * kind opts into only the hooks it needs), but the spatial index only ever accepts a kind that defines BOTH
 * — so the indexing/update paths narrow the entry to this shape (the deref would throw today on an extent-less kind).
 */
type WithExtents = RegistryEntry & Required<Pick<RegistryEntry, 'barExtent' | 'priceExtent'>>;

/**
 * Construction options. registry entries are driven engine-wide (barExtent/priceExtent/render/hitTest);
 * createEl + the two SVG groups are injected so the scene is benchable/headless. lod is the opt-in LOD
 * tuning (absent/null → the no-op stage). typeOf maps a drawing to its registry kind (default d.type).
 */
interface SceneOpts {
  panGroup: Element;
  fixedGroup: Element;
  registry: Record<string, RegistryEntry>;
  createEl: (tag: string) => Element;
  indexKind?: 'auto' | 'linear' | 'hsig';
  linearBelow?: number;
  overscan?: number;
  poolCap?: number;
  typeOf?: (d: Drawing) => string;
  lod?: { dropPx?: number, fadePx?: number, mergeX?: number, mergeY?: number, mergeDrop?: number, mergeFade?: number } | null;
}

// Compose a uniform whole-drawing LOD opacity (rounded to 0.01 → no sub-perceptual churn) into each part.
// MULTIPLIES into any per-part opacity a type already baked (fib level-tiering, substep 4c); a part with NO
// pre-existing opacity (every non-fib type + the lodBadge) gets `o` — byte-identical to the prior overwrite.
// INVARIANT: no non-fib part and no lodBadge may pre-set attrs.opacity (locked by a registry-shape test).
// Reconcile removes the attr on return-to-full. Called only for 0 < a < 1.
function applyOpacity(parts: Part[], a: number): void {
  const o = Math.round(a * 100) / 100;
  if (o >= 1) return;
  for (let i = 0; i < parts.length; i++) {
    const ex = parts[i].attrs.opacity;
    parts[i].attrs.opacity = ex === undefined ? o : Math.round(ex * o * 100) / 100;
  }
}

export function createDrawingScene(opts: SceneOpts) {
  // typeOf default: a scene-managed drawing always carries its engine-known `type` (the immediate
  // registry[typeOf(d)].barExtent/render/hitTest deref already requires it), so the default honors the
  // declared (d: Drawing) => string contract — d.type is string|undefined only in the opaque public type.
  const { panGroup, fixedGroup, registry, createEl, indexKind = 'auto', linearBelow = 384, overscan = 100, poolCap, typeOf = ((d) => d.type) as (d: Drawing) => string, lod = null } = opts;
  let drawings: (Drawing | null)[] = [];           // id-indexed; tombstoned (null) on remove. ids recycled via _freeIds.
  const _freeIds: number[] = [];
  let _live = 0;
  let kind = indexKind === 'auto' ? 'linear' : indexKind;
  let index = createIndex(kind);
  const recon = createReconciler({ panGroup, fixedGroup, createEl, poolCap });
  // LOD stage (opt-in): when `lod` is absent the NOOP stage keeps every drawing full → byte-identical to the
  // pre-LOD renderer (zero overhead — the render loop never even builds the protected predicate).
  // registry/typeOf cross to the LOD stage, which reads the SAME entries through a looser Record<string,any>
  // ctx lens (lod.js LodCtx) than types.js's DrawCtx — strictFunctionTypes won't bridge that contravariant
  // param, so assert the whole config to LodConfig (same objects at runtime; not a widening of real types).
  const _lod = lod ? createLodStage(({ dropPx: lod.dropPx, fadePx: lod.fadePx, mergeX: lod.mergeX, mergeY: lod.mergeY, mergeDrop: lod.mergeDrop, mergeFade: lod.mergeFade, registry, typeOf } as unknown) as NonNullable<Parameters<typeof createLodStage>[0]>) : NOOP_LOD;
  const lodEnabled = !!lod;
  let hoverId = -1, selectedId = -1;
  // pan fast-path baseline captured at the last full render. curCount = -1 ⇒ "dirty": next pan() must
  // render() (set by every data mutation so added/moved drawings can't be skipped). _baseTf is the
  // frame the mounted children are drawn in (and the anchor for the pan group's translate).
  let curRS = 0, curRE = 0, curCount = -1, curPLo = 0, curPHi = 0;
  const _baseTf = { tx: 0, sx: 1 };
  const _vis: number[] = [];             // reused id scratch (render AND hitTest — never concurrently)
  let _items: SceneItem[] = [];             // reused item-wrapper pool
  let _itemsUsed = 0;          // high-water of _items slots used last render (to release stale tail specs)
  // stable ctx reused across calls; barToX is one closure over _ctx (no per-call alloc).
  // INVARIANT: ctxFor() binds every field before any consumer runs (the barToX closure + every registry method
  // only fire during render/hit-test, which call ctxFor first) — the null/0 placeholders are never read. The
  // module-scope `const` hides that lifecycle from narrowing, so assert via unknown (mirrors the LOD-config cast
  // above): same object at runtime, not a widening of the real SceneCtx shape.
  const _ctx = ({ _view: null, _tf: null, view: null, barToX: null, priceToY: null, xR: 0, padX: 0, padT: 0, chartH: 0, slot: 0, hoverId: -1, selectedId: -1, fmt: null } as unknown) as SceneCtx;
  _ctx.barToX = (bar) => _ctx._view.barToX(bar, _ctx._tf);

  function writeExtent(d: Drawing, op: 'insert' | 'move'): void {
    // every caller (add after `d.id = id`, rebuildIndex/moveDrawing on already-indexed drawings) sets the
    // engine id before indexing → present-by-invariant; narrowing impossible (no guard here), so cast once.
    const id = d.id as number;
    // barExtent/priceExtent are optional on RegistryEntry (kinds opt into hooks) but the spatial index ONLY
    // accepts kinds that define both — an extent-less kind would throw here today. Indexing contract, no guard
    // to narrow → assert the entry carries its extents (all shipped kinds do).
    const t = registry[typeOf(d)] as WithExtents, be = t.barExtent(d), pe = t.priceExtent(d);
    // Non-finite extents (half-made drawing: NaN width, empty pen → ±Infinity) would poison the cull
    // (never culled, rendered at NaN). Skip indexing; on move, drop from the index until finite again.
    if (!(Number.isFinite(be.b0) && Number.isFinite(be.b1) && Number.isFinite(pe.p0) && Number.isFinite(pe.p1))) { if (op === 'move') index.remove(id); return; }
    // A drawing that was skipped while non-finite (or dropped on move) must be (re)inserted, not moved
    // (move is a no-op on an absent id). Upsert: insert if not currently indexed, else move.
    index[op === 'move' && !index.has(id) ? 'insert' : op](id, be.b0, be.b1, pe.p0, pe.p1, !!t.infinite);
  }
  function rebuildIndex() {
    kind = indexKind === 'auto' ? (_live < linearBelow ? 'linear' : 'hsig') : indexKind;
    index = createIndex(kind);
    for (let i = 0; i < drawings.length; i++) { const d = drawings[i]; if (d) writeExtent(d, 'insert'); }
  }
  const dirty = () => { curCount = -1; };   // force next pan() → full render

  function setData(arr: Drawing[]): void {
    drawings = arr || []; _freeIds.length = 0; _live = drawings.length; hoverId = -1; selectedId = -1;
    for (let i = 0; i < drawings.length; i++) { const d = drawings[i]; if (d) d.id = i; }   // fresh from arr (Drawing[]) → no tombstones yet; guard mirrors rebuildIndex's defensive null-skip
    rebuildIndex(); dirty();
  }
  function add(d: Drawing): Drawing {
    const id = _freeIds.length ? _freeIds.pop() as number : drawings.length;   // length>0 ⇒ pop() is defined (its T|undefined isn't narrowed by the length check)
    d.id = id; drawings[id] = d; _live++;
    if (indexKind === 'auto' && kind === 'linear' && _live >= linearBelow) rebuildIndex();
    else writeExtent(d, 'insert');
    dirty(); return d;
  }
  function moveDrawing(d: Drawing): void { const id = d.id; if (id != null && drawings[id] === d) { writeExtent(d, 'move'); dirty(); } }   // after mutating anchors. id==null fails the old drawings[undefined]===d guard identically (no-op)
  function removeDrawing(d: Drawing): void {
    const id = d && d.id;                                   // capture once; a null/undefined id fails the old drawings[undefined]!==d guard identically (early return)
    if (!d || id == null || drawings[id] !== d) return;     // identity guard FIRST (stale handle / recycled id)
    index.remove(id); recon.update(id, null);
    drawings[id] = null; _freeIds.push(id); _live--;
    if (hoverId === id) hoverId = -1; if (selectedId === id) selectedId = -1;   // don't latch onto a recycled id
    dirty();
  }

  function ctxFor(view: DrawView, tf: Tf): SceneCtx {
    _ctx._view = view; _ctx._tf = tf; _ctx.view = view;   // .view: escape hatch for app-specific registry fields
    _ctx.priceToY = view.priceToY; _ctx.xR = view.xR; _ctx.padX = view.padX; _ctx.padT = view.padT; _ctx.chartH = view.chartH; _ctx.slot = view.slot;
    _ctx.hoverId = hoverId; _ctx.selectedId = selectedId; _ctx.fmt = view.fmt || String;
    return _ctx;
  }

  // FULL render: cull → render visible (in the baseline frame) → reconcile. Resets the pan baseline. O(visible).
  function render(view: DrawView): number {
    if (view.hoverId !== undefined) hoverId = view.hoverId;          // bulk consumers set hover via the view
    if (view.selectedId !== undefined) selectedId = view.selectedId; // (incremental consumers use setHover/setSelected)
    // priceLo/priceHi are optional on DrawView (the vline render coalesces them) but a full render() is
    // contractually handed a complete view with a finite price band — queryWindow culls by it. Present-by-
    // contract, no guard to narrow through → cast once.
    const priceLo = view.priceLo as number, priceHi = view.priceHi as number;
    curRS = view.renderStart; curRE = view.renderEnd; _baseTf.tx = view.tf.tx; _baseTf.sx = view.tf.sx;
    curCount = view.viewEnd - view.viewStart; curPLo = priceLo; curPHi = priceHi;
    _vis.length = 0;
    index.queryWindow(view.renderStart, view.renderEnd, priceLo, priceHi, _vis);
    const ctx = ctxFor(view, _baseTf);
    // LOD stage: assign each visible drawing an alpha (size-cull + opacity fade). Protected drawings
    // (hover/select/fire, plus a caller-supplied drag predicate view.protect) are forced full. Resilient:
    // any stage error → render everything this frame (correct, just busier).
    let lodActive = false;
    if (lodEnabled) {
      const vProtect = view.protect;
      const prot = (id: number, d: Drawing) => id === hoverId || id === selectedId || (d && d.burning) || (vProtect ? vProtect(id) : false);
      lodActive = true;
      try { _lod.compute(_vis, _vis.length, drawings, ctx, prot); } catch (_e) { lodActive = false; }
    }
    let n = 0;
    for (let i = 0; i < _vis.length; i++) {
      const d = drawings[_vis[i]]; if (!d) continue;        // defensive: never render a tombstoned id
      const id = d.id; if (id == null) continue;            // every indexed drawing carries its engine id (setData/add); guard mirrors the tombstone skip above
      if (d.hidden) continue;                               // #122 manager: hidden → not mounted (reconciler sheds the DOM); id slot kept so indices stay stable
      const a = lodActive ? _lod.alpha(id) : 1;
      if (a <= LOD_DROP_EPS) continue;                      // dropped/near-merged → not mounted (reconciler sheds the DOM)
      if (_items.length <= n) _items.push({ id: -1, parts: null });
      const it = _items[n++]; it.id = id;
      const t = registry[typeOf(d)];
      const parts = t.render(d, ctx);
      // Merge keeper badge ("+N"): appended BEFORE applyOpacity so it fades with the keeper if the keeper is
      // itself size-faded. bn===0 (not a keeper / un-merged) → no badge part → reconciler removes any stale one.
      if (lodActive) { const bn = _lod.badge(id); if (bn > 0 && t.lodBadge) { const bp = t.lodBadge(d, ctx, bn); if (bp) parts.push(bp); } }
      if (a < 1) applyOpacity(parts, a);
      it.parts = parts;
    }
    panGroup.setAttribute('transform', 'translate(0 0)');
    // reconcile reads only items[0..n); every such slot got `it.parts = parts` (non-null) in the loop above —
    // the nullable stale tail past n is never touched — so the SceneItem[] satisfies the reconciler's Item[].
    recon.reconcile(_items as Parameters<typeof recon.reconcile>[0], n);
    for (let i = n; i < _itemsUsed; i++) _items[i].parts = null;   // release specs retained from a larger prior render
    _itemsUsed = n;
    return n;
  }

  // PAN: O(1) translate if still within overscan, same zoom, same scale, same price band; else full
  // render. Mirrors training.js updateChartTransform. The caller MUST hold the price band constant
  // during a horizontal pan (refit only on the slow path) or the band check forces a full render.
  function pan(view: DrawView): boolean {
    const tf = view.tf;
    const same = (view.viewEnd - view.viewStart) === curCount && tf.sx === _baseTf.sx
      && view.priceLo === curPLo && view.priceHi === curPHi;
    if (!same || shouldRerender(view.viewStart, view.viewEnd, curRS, curRE, Math.floor(overscan / 2))) { render(view); return false; }
    panGroup.setAttribute('transform', `translate(${(tf.tx - _baseTf.tx).toFixed(2)} 0)`);
    return true;
  }

  // Re-render ONE mounted drawing in place (cosmetic change / drag) IN THE BASELINE FRAME. O(1). For a
  // geometry change call moveDrawing(d) first. Guarded to mounted drawings (never mounts an off-screen
  // stray; visibility changes flow through the next render()/pan()).
  // NB: updateDrawing/setHover/setSelected do NOT run the DOM-order pass — newly-added parts (e.g. hover
  // anchors) append at the group end. Only render() guarantees strict z-order; call it if order matters.
  function updateDrawing(d: Drawing, view: DrawView): void {
    const id = d && d.id;                                   // capture once; a null/undefined id fails the old drawings[undefined]!==d guard identically (early return)
    if (!d || id == null || drawings[id] !== d || !recon.isMounted(id)) return;
    // mounted ⇒ previously indexed ⇒ a kind with extents (same indexing contract as writeExtent); assert it.
    const t = registry[typeOf(d)] as WithExtents, be = t.barExtent(d), pe = t.priceExtent(d);
    if (!(Number.isFinite(be.b0) && Number.isFinite(be.b1) && Number.isFinite(pe.p0) && Number.isFinite(pe.p1))) return;  // don't paint NaN onto a live element
    recon.update(id, t.render(d, ctxFor(view, _baseTf)));
  }
  function reRenderOne(id: number, ctx: DrawCtx): void { const d = drawings[id]; if (id >= 0 && d && recon.isMounted(id)) recon.update(id, registry[typeOf(d)].render(d, ctx)); }
  function setHover(id: number, view: DrawView): void { if (id === hoverId) return; const prev = hoverId; hoverId = id; const ctx = ctxFor(view, _baseTf); reRenderOne(prev, ctx); reRenderOne(id, ctx); }
  function setSelected(id: number, view: DrawView): void { if (id === selectedId) return; const prev = selectedId; selectedId = id; const ctx = ctxFor(view, _baseTf); reRenderOne(prev, ctx); reRenderOne(id, ctx); }

  // Hit-test (LIVE frame — cursor pixel is live). Spatial point query → precise per-type test, limited
  // to MOUNTED (visible) drawings so a "hit" always has visual feedback. TOPMOST = highest id
  // (last-created; matches old reverse-array order), chosen explicitly since candidate order varies. O(k).
  function hitTest(px: number, py: number, view: DrawView): { drawing: Drawing, part: string } | null {
    const bar = view.pixelToBar ? view.pixelToBar(px, view.tf) : 0;
    if (!Number.isFinite(bar)) return null;                 // pre-layout (sx=0) → no hit
    _vis.length = 0;
    index.queryPoint(Math.round(bar), 0, view.barTol == null ? 3 : view.barTol, 1e9, _vis);
    const ctx = ctxFor(view, view.tf);
    let best: { drawing: Drawing, part: string } | null = null, bestId = -1;
    for (let i = 0; i < _vis.length; i++) {
      const id = _vis[i]; if (id <= bestId) continue; const d = drawings[id]; if (!d || !recon.isMounted(id)) continue;
      const part = registry[typeOf(d)].hitTest(d, px, py, ctx);
      if (part) { best = { drawing: d, part }; bestId = id; }   // topmost (highest id) wins; loop keeps the last set
    }
    return best;
  }

  // Teardown (chart destroy): detach all DOM, drop the pool + index so everything GCs. After this the
  // scene is empty and safe to drop; calling it is optional if the host removes the container subtree.
  function destroy() {
    recon.destroy();
    drawings = []; _freeIds.length = 0; _live = 0; _vis.length = 0; _items.length = 0; _itemsUsed = 0;
    hoverId = -1; selectedId = -1; curCount = -1;
    index = createIndex(kind);
  }

  return {
    setData, add, moveDrawing, removeDrawing, updateDrawing, setHover, setSelected, render, pan, hitTest, destroy,
    stats: () => ({ kind, n: _live, live: recon.liveCount(), pooled: recon.pooledCount(), mounted: recon.mountedDrawings(), lod: _lod.stats() }),
    _index: () => index,
  };
}
