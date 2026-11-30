/**
 * Level-of-detail stage for the virtualized drawing scene — keeps the chart high-FPS at full zoom-out
 * with thousands of drawings, by SHEDDING what can't be perceived rather than rendering it all.
 *
 * Slots into scene.render() between index.queryWindow() (visible ids) and the per-drawing render loop:
 * compute() assigns each visible drawing an ALPHA in [0,1] — 0 = drop (not mounted → DOM shed), (0,1) =
 * fade, 1 = full — and a +N BADGE count for merge keepers. The scene applies alpha as a part `opacity`
 * attr, skips the dropped ones, and appends the keeper's badge part.
 *
 * TWO MECHANISMS, both pan-invariant and pop-free (the fade always reads LIVE geometry, never a cached
 * alpha), so neither needs a cache:
 *   1. SIZE-CULL — drop a drawing whose on-screen size (registry screenSize(d,ctx)) is < ~3px, with a
 *      smoothstep opacity fade band [dropPx, fadePx]. Pure per-drawing function of the zoom.
 *   2. COLLISION MERGE — cross-drawing declutter for kinds that stack (hline y-lines, text labels). Each
 *      mergeable drawing reports a pan-invariant collision cell `lodCell(d,ctx,out) → {x,y}` (px; x in absolute
 *      bar*slot so it doesn't move with the pan, y = priceToY(price)). Drawings are processed in PRIORITY
 *      order (lowest lodPriority — default id — first; protected first of all). Each gets a continuous
 *      MERGE FACTOR = 1 − max over already-placed VISIBLE higher-priority neighbours of
 *      (1 − mergeAlphaFor(gap)) · alpha[neighbour]: i.e. a neighbour SHIELDS this drawing in proportion to
 *      both its closeness (Chebyshev gap, cells normalized by MERGE_X/MERGE_Y) AND its own visibility. This
 *      is pop-free BY CONSTRUCTION: a shield's influence fades smoothly to 0 as the gap → 1 (mergeAlphaFor
 *      → 1) OR as the shield's own alpha → 0, so when a mid-cluster line merges away, the line it was
 *      shielding fades IN continuously (no re-parent pop) rather than snapping to a new keeper. A uniform
 *      spatial grid of the placed-visible set accelerates the neighbour search to O(1) (a gap<1 needs
 *      |Δ|<merge per axis → within ±1 cell; a dense cluster collapses to a few visible lines, so cell
 *      occupancy stays small) → the whole pass is O(visible). The dominant shield carries a "+N" badge
 *      (lodBadge(d,ctx,n)) counting the members it hides (merge factor below BADGE_HIDE).
 *
 * TYPE-AGNOSTIC: size + merge behaviour come entirely from optional registry methods (screenSize, lodCell,
 * lodPriority, lodBadge) alongside render/hitTest, so a new tool opts in with zero engine changes. A kind
 * with no lodCell never merges (trendline/channel/pen); screenSize Infinity = never size-culled (hline).
 *
 * NEVER-DROP: hover/select/drag/fire are passed in via isProtected(id,d); a protected drawing is forced
 * full (mergeFactor 1) and processed FIRST, so it shields others (they fade toward it) and is itself never
 * suppressed. Applied per frame (read-time), never baked into a cache.
 *
 * RESILIENT (mirrors lod-cache.js — "can only ever be FASTER, never DIFFERENT"): any error in a registry
 * method bubbles to the scene's try/catch → render everything that frame; alpha()/badge() default to
 * keep/0 for any id the prepass did not write (epoch-stamped, so stale/unvisited ids never wrongly drop);
 * NOOP_LOD (LOD off) is byte-identical to the pre-LOD renderer.
 *
 * ZERO-ALLOC HOT PATH: id-indexed typed arrays grow like the cull SoA and die with the scene (no leak);
 * the candidate list, visible-line columns, the intrusive cell list, and the grid Map are reused across
 * computes (cleared, not reallocated). `lodCell(d,ctx,out)` fills a reused out-param cell (no per-mergeable
 * alloc). The grid Map's internal entry storage does churn O(cells)/frame — acceptable at realistic mergeable
 * counts (a typed-array int map is deferred; see SHIELD_CELL_CAP notes / DRAWINGS-TEXT-PLAN.md).
 */

const DEFAULT_DROP_PX = 3;            // ≤ this on-screen size → drop (sub-perceptual)
const DEFAULT_FADE_PX = 6;            // ≥ this → full; (drop, fade) is the smoothstep band
export const LOD_DROP_EPS = 0.03;     // final alpha ≤ this → unmount (DOM shed) AND stop shielding others. A
                                      // continuous merge fade only reaches exactly 0 at perfect coincidence,
                                      // so a near-merged (≤3% opacity, imperceptible) drawing must drop.
const DEFAULT_MERGE_X_PX = 12;        // horizontal merge cell (text); hline has cell.x=0 → this is inert for it
const DEFAULT_MERGE_Y_PX = 8;         // vertical merge cell: drawings closer than this in y collapse
const BADGE_HIDE = 0.5;               // a member whose merge factor is below this counts toward its shield's "+N"
export const MERGE_DROP_KNEE = 0.08;  // merge factor where the ramp REACHES 0 (mf ≤ this → ramped 0). The scene
                                      // unmounts at alpha ≤ LOD_DROP_EPS(0.03), which the ramp hits for raw mf up
                                      // to ~0.145 — so the effective unmount boundary sits a little ABOVE this knee.
export const MERGE_FADE_KNEE = 0.30;  // merge factor ≥ this → unchanged. (drop, fade) is a C1 ramp that pulls the
                                      // dim merge TAIL to 0 (mergeDropRamp) so a heavily-merged drawing UNMOUNTS
                                      // instead of lingering at a few-% opacity — turning the pop-free fade into a
                                      // real DOM reduction. Pop-free: the ramp reaches 0 SMOOTHLY (C1 at both
                                      // knees) so the unmount lands at alpha 0, and a vanishing shield's strength
                                      // (= its own ramped alpha) decays to 0 too → what it hid fades IN continuously.
                                      // The ramp is steep near `drop` but its output is BOUNDED ≤ fade(0.30) across
                                      // the whole band → any fast-zoom artifact is inherently ≤30%-opacity, low-contrast.
const SHIELD_CELL_CAP = 16;           // max drawings INDEXED as shields per grid cell → keeps the neighbour
                                      // search O(visible). When a cell is full we keep the TOP-K BY ALPHA
                                      // (replace the weakest if a stronger arrives), NOT the first-by-
                                      // priority: only the strongest occluders can be a query's argmax
                                      // shield, so a dense faded pile must not starve a separate strong
                                      // shield in the same cell. Every drawing is still RENDERED; the cap
                                      // only bounds which act as shield SOURCES.

// px → alpha. Smoothstep (C1 at both knees → no visible kink, unlike a linear ramp). Sentinel handling:
// px > fadePx OR NaN/Infinity → 1 (keep). Degenerate fadePx ≤ dropPx → a hard cutoff at dropPx (no div0:
// the (dropPx, fadePx] interval is empty, so `t` is never evaluated).
export function sizeAlpha(px: number, dropPx: number, fadePx: number): number {
  if (!(px <= fadePx)) return 1;            // px > fadePx, or px is NaN/Infinity → fully visible
  if (px <= dropPx) return 0;               // sub-perceptual → drop (DOM shed)
  const t = (px - dropPx) / (fadePx - dropPx);
  return t * t * (3 - 2 * t);               // smoothstep
}

// gap (in MERGE-cell units) → standalone merge alpha. gap≤0 (coincident) → 0; gap≥1 (or NaN) → 1; smoothstep
// between. `1 − mergeAlphaFor(gap)` is a neighbour's SHIELD strength (1 at coincidence, 0 at ≥1 cell away).
// Continuous in gap, and gap is continuous in zoom, so the merge fade never pops.
export function mergeAlphaFor(gap: number): number {
  if (!(gap < 1)) return 1;                 // gap ≥ 1, or NaN → independent (full)
  if (gap <= 0) return 0;                   // coincident with a neighbour → merged away
  return gap * gap * (3 - 2 * gap);         // smoothstep
}

// Merge-factor transfer: pull the DIM tail to 0 over [drop, fade] so a heavily-merged drawing UNMOUNTS rather
// than lingering at low opacity (the difference between visual-only declutter and a real DOM/perf reduction).
// Identity for mf ≥ fade (so mf 1 — nothing merged — stays 1 → byte-identical), 0 for mf ≤ drop, smoothstep
// between. C1 at BOTH knees (smoothstep is C1 at 0 and 1) → the alpha reaches 0 with zero slope, so the
// unmount is pop-free; monotone in mf → monotone in zoom (no throb). drop ≥ fade (degenerate) → a hard cutoff
// at fade (the (drop,fade) interval is empty, so `t` is never evaluated → no div0). No NaN guard (unlike
// sizeAlpha/mergeAlphaFor, which sanitize registry data): `mf` is computed internally as 1−hide ∈ [0,1] (hide
// is a max of [0,1] terms), so it is always finite here.
export function mergeDropRamp(mf: number, drop: number, fade: number): number {
  if (mf >= fade) return mf;
  if (mf <= drop) return 0;
  const t = (mf - drop) / (fade - drop);
  return mf * (t * t * (3 - 2 * t));
}

// Composite cell id from an interned merge-CLASS k + integer cell coords. Folding the class into the key
// makes BOTH the grid and the top-K cap per-(cell,class) with no hot-loop branch: only same-class drawings
// ever share a cell, so distinct kinds (hline vs text) never shield or evict one another. k=0 reproduces the
// pre-class key exactly → the only shipped mergeable kind (hline = class 0) is byte-identical. Offsets keep a
// slightly-negative floor() non-negative. INJECTIVE while |bx|,|by| < 2^20 — holds for the chart's bar range
// (bar·slot/cell < 2^20 for bar < ~6e6); beyond that a key collision only shares cap/chain accounting (the
// g<1 test reads the true cx/cy/mx/my, so it never falsely merges) — graceful degradation, never wrong.
const CELL_OFF = 1 << 20, CELL_SPAN = 1 << 21;
const cellId = (k: number, bx: number, by: number): number => (k * CELL_SPAN + bx + CELL_OFF) * CELL_SPAN + (by + CELL_OFF);

/**
 * A drawing object. Opaque to this module — it only ever reads the kind (via `typeOf`, default `d.type`)
 * and forwards `d` to the registry's per-kind methods. Heterogeneous per kind, hence the open index.
 */
type Drawing = { type?: string } & Record<string, any>;

/**
 * Render/hit-test context handed through to the registry's LOD methods (this module never reads its
 * fields — it only passes it on). Shape mirrors the scene's reused ctx. Treated as opaque.
 */
type LodCtx = Record<string, any>;

/**
 * Pan-invariant collision cell filled by a kind's `lodCell(d,ctx,out)`: center (x,y) in px plus optional
 * half-extents (mx,my); a kind that omits mx/my falls back to mergeX/2, mergeY/2.
 */
interface LodCell { x: number; y: number; mx?: number; my?: number; }

/**
 * Optional per-kind LOD hooks on a registry entry (alongside render/hitTest). A kind opts into size-cull
 * via `screenSize`, into collision-merge via `lodCell` (+ `lodBadge` for the "+N" keeper); `lodPriority`
 * overrides the default id ordering. Anything else on the entry is ignored here.
 */
type LodRegistryEntry = {
  screenSize?: (d: Drawing, ctx: LodCtx) => number,
  lodCell?: (d: Drawing, ctx: LodCtx, out: LodCell) => (LodCell | null | undefined),
  lodPriority?: (d: Drawing) => number,
  lodBadge?: (d: Drawing, ctx: LodCtx, n: number) => any,
} & Record<string, any>;

/** Kind string → registry entry. */
type LodRegistry = Record<string, LodRegistryEntry>;

interface LodConfig {
  dropPx?: number; fadePx?: number; mergeX?: number; mergeY?: number; mergeDrop?: number; mergeFade?: number;
  registry?: LodRegistry; typeOf?: (d: Drawing) => string;
}

/** Cumulative debug/ops counters (not per-frame). */
export interface LodStats { computes: number; visited: number; dropped: number; faded: number; merged: number; }

/**
 * The LOD stage interface (the real stage and NOOP_LOD share it). `compute` runs the prepass; `alpha`/
 * `badge` read the latest result by id; `stats` snapshots the counters (null for the no-op stage).
 */
interface LodStage {
  compute: (visIds: ArrayLike<number>, n: number, drawings: ReadonlyArray<Drawing | null>, ctx: LodCtx, isProtected: (id: number, d: Drawing) => boolean) => void;
  alpha: (id: number) => number;
  badge: (id: number) => number;
  stats: () => (LodStats | null);
}

// No-op stage: LOD off. Byte-identical to the pre-LOD renderer (every drawing full, no opacity, no badge).
export const NOOP_LOD = Object.freeze({ compute() {}, alpha: () => 1, badge: () => 0, stats: () => null } as LodStage);

export function createLodStage(config: LodConfig = {}): LodStage {
  const dropPx = config.dropPx ?? DEFAULT_DROP_PX;
  const fadePx = config.fadePx ?? DEFAULT_FADE_PX;
  const mergeX = config.mergeX ?? DEFAULT_MERGE_X_PX;
  const mergeY = config.mergeY ?? DEFAULT_MERGE_Y_PX;
  const mergeDrop = config.mergeDrop ?? MERGE_DROP_KNEE;   // merge factor ≤ this → unmount (real DOM shed)
  const mergeFade = config.mergeFade ?? MERGE_FADE_KNEE;   // ≥ this → unchanged (mf 1 → byte-identical)
  const registry = (config.registry || {}) as LodRegistry;   // {} fallback IS an (empty) LodRegistry → index yields LodRegistryEntry; per-id existence is still guarded at the use sites
  // typeOf yields the registry key (the drawing's kind). The `LodConfig.typeOf` contract already promises a
  // `string`; the default reads `d.type`, which the open `Drawing` shape types as optional only as a
  // heterogeneous-record escape hatch — every forwarded drawing has a kind. Casting the default to its own
  // declared `(d) => string` contract keeps the existing runtime (a missing key would still hit the guarded
  // `registry[k] === undefined` → no-hooks path) while letting TS see a string key at the index sites.
  const typeOf = (config.typeOf || ((d: Drawing) => d.type)) as (d: Drawing) => string;

  // id-indexed state + an epoch stamp so a read for any id NOT written by the current compute returns the
  // resilient default (alpha 1 = keep, badge 0). Raw typed arrays default to 0; the gen stamp (mirrors
  // cull.js's epoch dedup) gives the right default without a per-frame fill. Grow on demand, die with scene.
  let alpha = new Float32Array(1024);
  let badgeN = new Int32Array(1024);
  let gen = new Uint32Array(1024);
  let prot = new Uint32Array(1024);   // prot[id] === epoch ⇒ protected this frame (forced full, processed first)
  let epoch = 1;                       // start at 1 so a read BEFORE the first compute (gen all 0) hits the keep default
  function fit(id: number) {
    if (id < alpha.length) return;
    let n = alpha.length; while (n <= id) n <<= 1;
    const a = new Float32Array(n); a.set(alpha); alpha = a;
    const b = new Int32Array(n); b.set(badgeN); badgeN = b;
    const g = new Uint32Array(n); g.set(gen); gen = g;
    const p = new Uint32Array(n); p.set(prot); prot = p;
  }
  // Wrap-safe (gen/prot are Uint32): keep epoch in (0, 2^32); on the astronomically-rare wrap clear stamps.
  function nextEpoch() { epoch = (epoch + 1) >>> 0; if (epoch === 0) { gen.fill(0); prot.fill(0); epoch = 1; } return epoch; }

  const stats = { computes: 0, visited: 0, dropped: 0, faded: 0, merged: 0 };   // cumulative (debug/ops, not per-frame)

  // reused scratch (cleared/overwritten, never reallocated, per compute)
  const _cand = [] as number[];            // candidate ids for the merge pass
  const _cx = [] as number[], _cy = [] as number[], _cmx = [] as number[], _cmy = [] as number[], _ck = [] as number[]; // per-candidate cell center (x,y) + half-extents + class
  const _vx = [] as number[], _vy = [] as number[], _va = [] as number[], _vid = [] as number[], _vmx = [] as number[], _vmy = [] as number[], _next = [] as number[]; // placed-visible columns + intrusive list
  const _grid = new Map() as Map<number, number>;   // cell id → head index into the _v* columns
  const _cellN = new Map() as Map<number, number>;  // cell id → count of shields indexed there (cap below)
  const _cell = { x: 0, y: 0, mx: 0, my: 0 };            // reused out-param for lodCell → zero per-frame alloc
  // Per-class adaptive grid cell: the max half-extent seen this frame in each axis → cell = max(merge, 2·maxHalf),
  // so an overlapping pair's box centers are < one cell apart (loose-grid theorem) and a ±1 scan never misses.
  const _maxHx = [] as number[], _maxHy = [] as number[], _cellX = [] as number[], _cellY = [] as number[]; // indexed by interned class int
  // Merge-CLASS interning (kind string → small int; persists across computes, bounded by #kinds). Only
  // same-class drawings merge — the class is folded into the cell id. (Default class = the drawing's kind.)
  let _classN = 0;
  const _classId = new Map() as Map<string, number>;
  const internClass = (cls: string) => { let k = _classId.get(cls); if (k === undefined) { k = _classN++; _classId.set(cls, k); } return k; };

  const prioOf = (d: Drawing, id: number) => { const t = registry[typeOf(d)]; return t && t.lodPriority ? t.lodPriority(d) : id; };

  /**
   * @param visIds visible drawing ids (this frame)
   * @param n count of valid entries in visIds
   * @param drawings id-indexed drawing store (tombstoned with null)
   * @param ctx render/hit-test context forwarded to the registry methods
   * @param isProtected never-drop predicate (hover/select/drag/fire)
   */
  function compute(visIds: ArrayLike<number>, n: number, drawings: ReadonlyArray<Drawing | null>, ctx: LodCtx, isProtected: (id: number, d: Drawing) => boolean) {
    stats.computes++;
    const e = nextEpoch();
    _cand.length = 0;
    // PASS 1 — size-cull + protect flag; gather mergeable candidates (protected, or size-surviving).
    for (let i = 0; i < n; i++) {
      const id = visIds[i], d = drawings[id]; if (!d) continue;
      fit(id); gen[id] = e; badgeN[id] = 0;
      stats.visited++;
      const t = registry[typeOf(d)];                                   // one lookup, reused for size + the lodCell gate
      let protd = false;
      if (isProtected(id, d)) { alpha[id] = 1; prot[id] = e; protd = true; }
      else {
        const px = (t && t.screenSize) ? t.screenSize(d, ctx) : Infinity;
        const a = sizeAlpha(px, dropPx, fadePx);
        alpha[id] = a;
        if (a <= 0) stats.dropped++; else if (a < 1) stats.faded++;
      }
      if (t && t.lodCell && (protd || alpha[id] > 0)) _cand.push(id);
    }
    const C = _cand.length;
    if (!(mergeY > 0) || !(mergeX > 0) || C < 2) return;   // merge disabled / nothing to merge

    // Process protected first, then ascending lodPriority (default id), so each cluster's shield is its
    // highest-priority member and lower-priority neighbours fade toward it.
    _cand.sort((a, b) => {
      const pa = prot[a] === e, pb = prot[b] === e;
      if (pa !== pb) return pa ? -1 : 1;
      // _cand holds only ids whose drawings[id] was non-null at push time (PASS 1 `if (!d) continue`), and the
      // store is not mutated within a compute → the slot is still a live Drawing.
      return prioOf(drawings[a] as Drawing, a) - prioOf(drawings[b] as Drawing, b);
    });

    // PRE-PASS — project each candidate's collision cell + per-drawing half-extents (lodCell, out-param; a
    // kind that omits mx/my defaults to mergeX/2, mergeY/2 → reduces EXACTLY to 4a's fixed cell), intern its
    // merge class, and track the per-class MAX half-extent → an adaptive grid cell sized to the largest box.
    const hmx = mergeX / 2, hmy = mergeY / 2;
    for (let c0 = 0; c0 < _classN; c0++) { _maxHx[c0] = hmx; _maxHy[c0] = hmy; }   // reset known classes to the default floor
    for (let k = 0; k < C; k++) {
      // drawings[id] is a live Drawing (id from _cand; see the sort note). registry[ty].lodCell is present:
      // a candidate was pushed in PASS 1 only when its entry had a lodCell, so cast away the optional method.
      const id = _cand[k], ty = typeOf(drawings[id] as Drawing), kc = internClass(ty);
      if (kc >= _maxHx.length) { _maxHx[kc] = hmx; _maxHy[kc] = hmy; }   // class first seen this frame (interning is dense → no holes)
      _cell.x = 0; _cell.y = NaN; _cell.mx = NaN; _cell.my = NaN;
      const c = (registry[ty].lodCell as NonNullable<LodRegistryEntry['lodCell']>)(drawings[id] as Drawing, ctx, _cell);
      _ck[k] = kc;
      _cx[k] = c && Number.isFinite(c.x) ? c.x : 0;
      const cy = c && c.y === c.y ? c.y : NaN;                          // NaN y → skip marker (non-mergeable, stays full)
      _cy[k] = cy;
      // explicit `!= null` makes the optional half-extent narrow to number (the old `>= 0` already rejected an
      // absent mx/my, since `undefined >= 0` is false → numeric default); behavior unchanged, just SNC-narrowed.
      const mx = c && c.mx != null && c.mx >= 0 ? c.mx : hmx, my = c && c.my != null && c.my >= 0 ? c.my : hmy;
      _cmx[k] = mx; _cmy[k] = my;
      if (cy === cy) {                                                  // only a real (finite-y) mergeable sizes the cell — a corrupt label can't inflate it
        if (mx > _maxHx[kc]) _maxHx[kc] = mx;
        if (my > _maxHy[kc]) _maxHy[kc] = my;
      }
    }
    for (let c0 = 0; c0 < _classN; c0++) { _cellX[c0] = Math.max(mergeX, 2 * _maxHx[c0]); _cellY[c0] = Math.max(mergeY, 2 * _maxHy[c0]); }

    // PASS 2 — continuous shielding over the per-class adaptive grid; gap = AABB overlap of the two boxes
    // (gap<1 ⟺ boxes overlap). _v* + _grid hold the already-placed VISIBLE drawings (per-(cell,class)).
    _vx.length = 0; _vy.length = 0; _va.length = 0; _vid.length = 0; _vmx.length = 0; _vmy.length = 0; _next.length = 0; _grid.clear(); _cellN.clear();
    for (let k = 0; k < C; k++) {
      const cy = _cy[k]; if (cy !== cy) continue;                     // NaN y → not mergeable (stays full)
      const id = _cand[k], cx = _cx[k], mx = _cmx[k], my = _cmy[k], kc = _ck[k], CX = _cellX[kc], CY = _cellY[kc];
      let mf = 1, shield = -1;
      if (prot[id] !== e) {                                           // protected stays full; others can be shielded
        const bx = Math.floor(cx / CX), by = Math.floor(cy / CY);
        let hide = 0;
        for (let gx = bx - 1; gx <= bx + 1; gx++) for (let gy = by - 1; gy <= by + 1; gy++) {
          const head = _grid.get(cellId(kc, gx, gy));
          for (let vi = (head === undefined ? -1 : head); vi >= 0; vi = _next[vi]) {
            const g = Math.max(Math.abs(cx - _vx[vi]) / (mx + _vmx[vi]), Math.abs(cy - _vy[vi]) / (my + _vmy[vi]));
            if (g < 1) { const h = (1 - mergeAlphaFor(g)) * _va[vi]; if (h > hide) { hide = h; shield = vi; } }
          }
        }
        mf = 1 - hide;
      }
      mf = mergeDropRamp(mf, mergeDrop, mergeFade);   // shed the dim merge tail (pop-free C1 ramp → alpha 0): heavily-merged → UNMOUNT, not just fade
      alpha[id] *= mf;
      if (mf < BADGE_HIDE && shield >= 0) { badgeN[_vid[shield]]++; stats.merged++; }
      // Index as a shield for lower-priority drawings (visible only). The cell keeps the TOP-K BY ALPHA so
      // the per-frame neighbour search stays O(visible) without a strong shield being starved by a faded
      // pile (see SHIELD_CELL_CAP). Rendering is unaffected: alpha[id] is already final and the scene draws
      // every id with alpha > LOD_DROP_EPS regardless of whether it was indexed.
      if (alpha[id] > LOD_DROP_EPS) {
        const cell = cellId(kc, Math.floor(cx / CX), Math.floor(cy / CY));
        const head = _grid.get(cell);
        if (head === undefined) {                          // empty cell → first shield
          const vi = _vx.length; _vx.push(cx); _vy.push(cy); _va.push(alpha[id]); _vid.push(id); _vmx.push(mx); _vmy.push(my);
          _next.push(-1); _grid.set(cell, vi); _cellN.set(cell, 1);
        } else if ((_cellN.get(cell) as number) < SHIELD_CELL_CAP) {   // room → prepend; _grid & _cellN are filled/cleared in lockstep, so head !== undefined ⇒ the count is set
          const vi = _vx.length; _vx.push(cx); _vy.push(cy); _va.push(alpha[id]); _vid.push(id); _vmx.push(mx); _vmy.push(my);
          _next.push(head); _grid.set(cell, vi); _cellN.set(cell, (_cellN.get(cell) as number) + 1);
        } else {                                           // full → overwrite the weakest IF this is stronger
          let minIdx = head;
          for (let cur = _next[head]; cur >= 0; cur = _next[cur]) if (_va[cur] < _va[minIdx]) minIdx = cur;
          if (alpha[id] > _va[minIdx]) { _vx[minIdx] = cx; _vy[minIdx] = cy; _va[minIdx] = alpha[id]; _vid[minIdx] = id; _vmx[minIdx] = mx; _vmy[minIdx] = my; }
        }
      }
    }
  }

  return {
    compute,
    // KEEP (1) / no-badge (0) unless this id was written by the latest compute — stale/unvisited ids never
    // wrongly drop or show a stale badge.
    alpha: (id) => (id >= 0 && id < alpha.length && gen[id] === epoch ? alpha[id] : 1),
    badge: (id) => (id >= 0 && id < badgeN.length && gen[id] === epoch ? badgeN[id] : 0),
    stats: () => ({ ...stats }),
  };
}
