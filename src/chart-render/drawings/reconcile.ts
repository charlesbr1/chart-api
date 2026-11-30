/**
 * Keyed SVG reconciler with a typed element pool.
 *
 * Maps (drawingId, partKey) → element so a re-cull updates only changed ATTRIBUTES on surviving nodes
 * (no innerHTML parse, no churn), hover/drag touch O(1) nodes via update(), and elements scrolling out
 * release to a per-tag pool that drawings scrolling in recycle — steady panning creates/destroys ~nothing.
 *
 * A drawing type's render(d, ctx) returns a flat array of parts:
 *   { key, tag, group:'pan'|'fixed', cls, attrs:{k:v,…}, text? }
 * key is unique within the drawing ('line','a1','label',…). 'pan' parts ride the translate fast-path;
 * 'fixed' parts are gutter/screen-anchored. Attr KEY SETS may vary (fire data-attrs, color style),
 * so applyPart removes attrs that disappear — required for correct arcade fire-state.
 *
 * createEl(tag) is injectable so the engine is unit-testable headless.
 */

type Part = import('./types.js').Part;
type Attrs = import('./types.js').Attrs;

/**
 * A pooled SVG element record — the keyed diff target for one render part. `cls`/`attrs`/`text` cache the
 * LAST-applied DOM state so applyPart diffs against them (and sheds attrs/title the new part dropped).
 */
interface Rec {
  el: Element;            // the SVG element this rec wraps (created via the injected createEl)
  tag: string;            // the element's tag — the per-tag recycle-pool bucket key
  group: string | null;   // current render group ('pan'/'fixed'); null while detached/pooled
  cls: string;            // last-applied class string
  attrs: Attrs;           // last-applied attribute values (the diff baseline)
  text: string;           // last-applied text content
  _title?: Element | null;  // optional <title> child (native hover tooltip; Sentinelle chip)
}

// One reconcile() input row: a drawing id + its flat part list (the reorder pass reads both back).
type Item = { id: number, parts: Part[] };

export function createReconciler({ panGroup, fixedGroup, createEl, poolCap = 2048 }: {
  panGroup: Element,    // the bar-anchored ('pan') group element
  fixedGroup: Element,  // the gutter/screen ('fixed') group element
  createEl: (tag: string) => Element,  // SVG element factory (injectable → headless-testable)
  poolCap?: number,    // per-tag recycle-pool cap
}) {
  const groups: Record<string, Element> = { pan: panGroup, fixed: fixedGroup };
  const mounted: Map<number, Map<string, Rec>> = new Map();   // drawingId -> Map<partKey, rec>
  const pool: Map<string, Rec[]> = new Map();      // tag -> rec[]  (detached, ready to recycle) — capped per tag at poolCap
  const _nextIds: Set<number> = new Set();  // reused across reconcile() calls
  const _keep: Set<string> = new Set();     // reused across reconcileItem() calls (non-reentrant)
  const _cursors: Map<ParentNode, ChildNode | null> = new Map();   // group element -> next expected node (null = end of list → insertBefore appends), reused by the reorder pass
  let live = 0;

  function acquire(tag: string, group: string): Rec {
    const free = pool.get(tag);
    // free.length truthy ⇒ pop() yields a Rec (always a truthy object), so the `|| fresh` fallback only
    // fires for an empty/absent pool — narrows away pop()'s `Rec | undefined` with zero behavior change.
    const recycled = (free && free.length) ? free.pop() : null;
    const rec: Rec = recycled || { el: createEl(tag), tag, group: null, cls: '', attrs: Object.create(null), text: '' };
    const g = groups[group];
    if (rec.el.parentNode !== g) g.appendChild(rec.el);
    rec.group = group;
    live++;
    return rec;
  }
  function release(rec: Rec): void {
    if (rec.el.parentNode) rec.el.parentNode.removeChild(rec.el);
    rec.group = null;
    live--;
    let free = pool.get(rec.tag); if (!free) { free = []; pool.set(rec.tag, free); }
    if (free.length < poolCap) free.push(rec);   // over cap → drop the rec so the detached element can be GC'd
  }

  function applyPart(rec: Rec, part: Part): void {
    // Move only when the ACTUAL parent differs. (When the consumer uses one group for both pan+fixed —
    // the annotations bridge — a logical group-string flip must NOT re-append, or it would shove the
    // element to the end and scramble z-order on a mixed-type edit. Also a small win in 2-group mode.)
    const g = groups[part.group];
    if (rec.el.parentNode !== g) g.appendChild(rec.el);
    rec.group = part.group;
    // cls is an OPTIONAL part field (like text below); every shipped part supplies it, but coalesce the
    // absent case to '' rather than letting an undefined slip into setAttribute (which stringifies to the
    // literal "undefined" class). Mirrors the part.text handling — honest, and shields the latent case.
    const c = part.cls === undefined ? '' : part.cls;
    if (rec.cls !== c) { rec.el.setAttribute('class', c); rec.cls = c; }
    const a = part.attrs, prev = rec.attrs;
    for (const k in a) { const v = a[k]; if (prev[k] !== v) { rec.el.setAttribute(k, v); prev[k] = v; } }
    for (const k in prev) { if (!(k in a)) { rec.el.removeAttribute(k); delete prev[k]; } }   // drop attrs that disappeared (fire on→off, color cleared)
    const t = part.text === undefined ? '' : part.text;
    if (rec.text !== t) { rec.el.textContent = t; rec.text = t; rec._title = null; }   // textContent wipes children → drop the stale <title> ref so it's re-created below
    // OPTIONAL <title> child (native hover tooltip). Gated on part.titleText (undefined for every
    // existing part → zero impact on candles/other drawings). Re-ensured after textContent (which
    // would otherwise wipe it). Used by the Sentinelle chip to expose « données arrêtées au [date] ».
    const tt = part.titleText;
    if (tt) {
      if (!rec._title || rec._title.parentNode !== rec.el) { rec._title = createEl('title'); rec.el.appendChild(rec._title); }
      if (rec._title.textContent !== tt) rec._title.textContent = tt;
    } else if (rec._title) { if (rec._title.parentNode) rec._title.parentNode.removeChild(rec._title); rec._title = null; }
  }

  // Reconcile ONE drawing's parts in place (mount/update). Does not touch other drawings.
  // NB: do NOT reset a reused rec's attrs/cls/text — a recycled rec carries the real DOM state of its
  // pooled element, which applyPart diffs against (and removes attrs the new part lacks, e.g. a stale
  // data-burning). Resetting to empty would strand those on the element → false arcade fire-state.
  // CONTRACT: a drawing's parts must have UNIQUE keys (map.set would otherwise drop all but the last).
  // All shipped types satisfy this; new tools must too.
  function reconcileItem(id: number, parts: Part[]): void {
    let map = mounted.get(id);
    if (!map) { map = new Map(); mounted.set(id, map); }
    _keep.clear();
    for (let p = 0; p < parts.length; p++) {
      const part = parts[p]; _keep.add(part.key);
      let rec = map.get(part.key);
      if (!rec || rec.tag !== part.tag) { if (rec) release(rec); rec = acquire(part.tag, part.group); map.set(part.key, rec); }
      applyPart(rec, part);
    }
    if (map.size > _keep.size) { for (const [key, rec] of map) { if (!_keep.has(key)) { release(rec); map.delete(key); } } }
  }
  function unmount(id: number): void {
    const map = mounted.get(id); if (!map) return;
    for (const [, rec] of map) release(rec);
    mounted.delete(id);
  }

  // Full reconcile of the visible set. items[0..n) = { id, parts }. Drawings not present are unmounted.
  function reconcile(items: Item[], n: number = items.length): void {
    _nextIds.clear();
    for (let i = 0; i < n; i++) { const item = items[i]; _nextIds.add(item.id); reconcileItem(item.id, item.parts); }
    for (const [id] of mounted) { if (!_nextIds.has(id)) unmount(id); }
    // Enforce DOM order = item/part order, so z-order stays faithful even when ids are reused across
    // different drawing kinds (a mid-list remove). Cheap when already in order — the per-group cursor
    // just advances; only genuinely out-of-order elements are moved (insertBefore).
    _cursors.clear();
    for (let i = 0; i < n; i++) {
      // INVARIANT: loop 1 above ran reconcileItem(item.id) for every item, which mounts a map per id, and the
      // unmount sweep only drops ids absent from _nextIds (= every item.id). So mounted.get(items[i].id) is
      // always present here; the deref is unguarded by contract (a missing map would be a logic bug, not data).
      const map = (mounted.get(items[i].id) as Map<string, Rec>), parts = items[i].parts;
      for (let p = 0; p < parts.length; p++) {
        const rec = map.get(parts[p].key); if (!rec) continue;
        const g = rec.el.parentNode; if (!g) continue;
        // has(g) guards the get, so the cursor is a stored ChildNode|null (never undefined). A stored null is
        // MEANINGFUL — it means "boundary past the last child", and insertBefore(node, null) appends — so only
        // the type-system-phantom undefined collapses to null (`?? null`); a real null is preserved untouched.
        let next = _cursors.has(g) ? (_cursors.get(g) ?? null) : g.firstChild;
        if (rec.el === next) next = rec.el.nextSibling;   // already in place → advance the boundary
        else g.insertBefore(rec.el, next);                // pull into place; boundary unchanged
        _cursors.set(g, next);
      }
    }
  }

  // Targeted single-drawing update (hover/drag). parts falsy/empty → unmount that drawing.
  function update(id: number, parts: Part[] | null): void { if (!parts || parts.length === 0) unmount(id); else reconcileItem(id, parts); }

  function clear() { for (const [, map] of mounted) for (const [, rec] of map) release(rec); mounted.clear(); }
  // Teardown: detach every mounted element and drop the pool so all element refs can be GC'd.
  function destroy() {
    for (const [, map] of mounted) for (const [, rec] of map) { if (rec.el.parentNode) rec.el.parentNode.removeChild(rec.el); }
    mounted.clear(); pool.clear(); _nextIds.clear(); _keep.clear(); live = 0;
  }

  return {
    reconcile, update, clear, destroy,
    isMounted(id: number): boolean { return mounted.has(id); },
    liveCount() { return live; },
    pooledCount() { let n = 0; for (const [, a] of pool) n += a.length; return n; },
    mountedDrawings() { return mounted.size; },
  };
}
