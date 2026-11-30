// src/chart-3d/webgpu/text/glyph-atlas.ts — the engine-tier glyph atlas (TEXT-UNIFY S-A).
//
// PROMOTED from src/flux/display/scene-hosts-browser.ts (a tier move, not a rewrite —
// owner design, HANDOFF-dp5-catalog §0 ①): the shelf allocator and the LRU atlas pager
// move here VERBATIM (flux re-exports them — one source); on top of them this module adds
// the TWO TEXT STRATA the platform standardizes on:
//
//   · RUN strata (kind 0) — whole-label/glyph bitmaps rasterized by the NATIVE
//     ctx.fillText at EXACT size×dpr, stored as raw R8 alpha (NO SDF pass). This is the
//     OS rasterizer's crispness for the 9-11px chrome labels; quad origins are snapped
//     to device px by the emitter (kills sampling blur). Advances are rounded to WHOLE
//     device px at bake time — with the chart's mono numerals that is exact tabular
//     spacing; per-glyph composition is reserved for the numeric charset, words travel
//     as whole runs (full native shaping).
//   · SDF strata (kind 1) — the flux T3.b2 recipe promoted: raster at 2× the bucketed
//     size, edt8 → signed distance field, smoothstep in the fragment. Zoom-continuous,
//     rotation-safe, the 3D-billboard strata.
//
// Pages are R8-only here: color emoji (RGBA pages) remain the flux scene domain
// (sceneTex mode 0) — chart chrome has none. Eviction POLICY hooks stay the flux T6R.c
// domain; this module keeps the same mechanism (LRU page recycle + slot purge, never a
// destroy outside dispose()) with the chrome charset protected in practice by prebake
// order + touch-on-hit (the prebaked page stays MRU while a chart renders; the recycle
// window contract is unchanged and documented at the pager).
//
// Node-testable throughout: the GPU and the rasterizer enter ONLY through the host
// interfaces (AtlasTexHost / RasterHost) — browser glue lives at the bottom, fakes in
// tests (the flux scene-hosts pattern).
//
// ③ TWO FACES over ONE pager: the atlas serves both platform voices — 'num' (JetBrains
// Mono, every chrome readout) and 'ui' (Inter, proportional label TEXT). The shelf
// allocator does not care which font a rect came from, so the faces SHARE the page
// budget; only the cache key and the rasterizer are per-face. Adding the face to the key
// is load-bearing: without it '4' at mono and '4' at sans collide on the first bake.

import { edt8 } from './sdf.ts';
import { FONT_NUM, FONT_UI } from '../../../chart-render/chart-theme.ts';

// ── §1 — the SHELF allocator (pure — fixed-height rows per page) ────────────
// [PROMOTED VERBATIM from scene-hosts-browser.ts §1]

export interface ShelfPage { w: number; h: number; shelves: Array<{ y: number; h: number; x: number }> }

/** allocates a w×h rect in the page (returns its corner or null if full). Policy: first
 * shelf of sufficient height with room, else a new shelf (height = h rounded up to the
 * multiple of 4 — bounds cross-size fragmentation). */
export function shelfAlloc(page: ShelfPage, w: number, h: number): { x: number; y: number } | null {
  if (w > page.w || h > page.h) return null;
  const hq = Math.min(page.h, (Math.ceil(h / 4) * 4));
  for (const s of page.shelves) {
    if (s.h >= h && s.h <= hq * 2 && s.x + w <= page.w) {
      const out = { x: s.x, y: s.y };
      s.x += w;
      return out;
    }
  }
  const yTop = page.shelves.length ? page.shelves[page.shelves.length - 1].y + page.shelves[page.shelves.length - 1].h : 0;
  if (yTop + hq > page.h) return null;
  const shelf = { y: yTop, h: hq, x: w };
  page.shelves.push(shelf);
  return { x: 0, y: shelf.y };
}

// ── §2 — the atlas PAGER (pure — budget + LRU recycle-eviction) ─────────────
// [PROMOTED VERBATIM from scene-hosts-browser.ts §1bis — the T6R.c c3 mechanism]
//
// Real pressure is UNBOUNDED (per-text run caches, per-size buckets): the pager bounds
// pages per family (SDF/RGBA) and RECYCLES the least-recently-served page at saturation
// — NEVER a destroy (steady draws may reference the texture: recycling keeps the
// reference VALID; worst case = recycled glyphs visible on a not-yet-repacked steady op
// until its next repack — a documented, counted window, never a crash). `recycled` in
// place()'s return: the host MUST purge its caches of slots pointing at that page
// (otherwise UVs of overwritten content serve forever). `touch`: the LRU feeds on cache
// hits too (a hot glyph re-served without a re-bake stays protected). T = opaque texture
// handle (real GPU in prod, a token in tests).

export interface AtlasPagerOpts<T> { pageSize: number; maxSdf: number; maxRgba: number; create: (rgba: boolean) => T }
export interface AtlasPlacement<T> { tex: T; x: number; y: number; recycled: T | null }

export function createAtlasPager<T>(opts: AtlasPagerOpts<T>): {
  place(rgba: boolean, w: number, h: number): AtlasPlacement<T> | null;
  touch(tex: T): void;
  counters(): { sdfPages: number; rgbaPages: number; recycles: number };
} {
  interface Page { tex: T; shelf: ShelfPage; rgba: boolean; lastUsed: number }
  const pages: Page[] = [];
  let clock = 0;
  let recycles = 0;
  const alloc = (p: Page, w: number, h: number): AtlasPlacement<T> | null => {
    const at = shelfAlloc(p.shelf, w, h);
    if (!at) return null;
    p.lastUsed = ++clock;
    return { tex: p.tex, ...at, recycled: null };
  };
  return {
    place(rgba, w, h) {
      if (w > opts.pageSize || h > opts.pageSize) return null; // oversized: never recycle for nothing (packer clamp, policy unchanged)
      for (const p of pages) {
        if (p.rgba !== rgba) continue;
        const out = alloc(p, w, h);
        if (out) return out;
      }
      const cap = rgba ? opts.maxRgba : opts.maxSdf;
      if (pages.reduce((n, p) => n + (p.rgba === rgba ? 1 : 0), 0) < cap) {
        const p: Page = { tex: opts.create(rgba), shelf: { w: opts.pageSize, h: opts.pageSize, shelves: [] }, rgba, lastUsed: ++clock };
        pages.push(p);
        const out = alloc(p, w, h);
        return out; // null = larger than a page (packer clamp, policy unchanged)
      }
      // saturation: RECYCLE the family's LRU page (never the most recent — the current
      // pack's glyphs live there)
      let lru: Page | null = null;
      for (const p of pages) if (p.rgba === rgba && (!lru || p.lastUsed < lru.lastUsed)) lru = p;
      if (!lru) return null; // cap 0 (defensive)
      lru.shelf.shelves = [];
      recycles++;
      const out = alloc(lru, w, h);
      return out ? { ...out, recycled: lru.tex } : null;
    },
    touch(tex) {
      for (const p of pages) if (p.tex === tex) { p.lastUsed = ++clock; return; }
    },
    counters() {
      let s = 0, r = 0;
      for (const p of pages) (p.rgba ? r++ : s++);
      return { sdfPages: s, rgbaPages: r, recycles };
    },
  };
}

// ── §3 — the engine text atlas (two strata over one R8 pager) ───────────────

/** a glyph/run placed in the atlas. Geometry in LOGICAL px at the requested size; uv
 * normalized to the page. `kind` mirrors the text kernel's fragment flag: 0 = RUN
 * (raw-alpha bitmap at exact size×dpr), 1 = SDF. `ink` = the coverage carried any
 * non-zero alpha at bake time — a blank glyph (space) keeps its EXACT native advance
 * but the emitter skips its quad (zero fragments, no special-cased space metrics). */
export interface GlyphSlot {
  u0: number; v0: number; u1: number; v1: number;
  w: number; h: number; dx: number; dy: number; advance: number;
  texture: unknown; // page handle (GPUTexture in prod — opaque here, node-testable)
  kind: 0 | 1;
  ink: boolean;
}

/** the platform's two typographic voices — the GPU twin of the CSS font-family a producer
 *  already speaks. 'num' = FONT_NUM (JetBrains Mono): tabular numerals, every chrome
 *  readout (axis ticks, badge, pane refs). 'ui' = FONT_UI (Inter): proportional label
 *  TEXT (category/slice names, author-supplied data labels). The S-D badge ruling stands —
 *  a label whose face differs between the SVG and GPU voices is a DEFECT, so a producer
 *  MIRRORS its CSS family here, it does not choose freely. */
export type TextFace = 'num' | 'ui';

/** the rasterizer per face — the atlas dispatches on the label's face and never mixes
 *  metrics between them. */
export type FaceRasters = Readonly<Record<TextFace, RasterHost>>;

/** GPU-side host: creates R8 pages and writes rects into them (fake in node tests). */
export interface AtlasTexHost<T> {
  create(): T;
  write(tex: T, x: number, y: number, w: number, h: number, bytes: Uint8Array | Uint8ClampedArray): void;
  destroy(tex: T): void;
}

/** rasterizer host: alpha coverage + metrics for `text` at `px` (DEVICE px for the RUN
 * strata, 2×-bucket px for the SDF strata — the atlas decides, the host just rasters).
 * All output metrics are in the SAME px space as `px`.
 * `strokePx > 0` asks for the STROKE ALONE (③ halo): no fill, round joins, the guard ring
 * grown by half the pen so the outward half is never clipped. The advance is UNCHANGED — a
 * pen does not move the text origin — which is what lets a halo pass and a fill pass share
 * one layout exactly.
 * `letterPx` is CSS `letter-spacing` in the same px space; it widens both the ink and the
 * advance (a whole-run bake only — a single cluster carries no inter-glyph gap, so the
 * per-cluster path adds it at the pen instead). */
export interface RasterHost {
  raster(text: string, px: number, weight: number, strokePx?: number, letterPx?: number): { alpha: Uint8ClampedArray; w: number; h: number; dx: number; dy: number; advance: number };
}

export interface GlyphAtlasOpts {
  /** atlas page size (default 512 — R8 256 KB/page). */
  pageSize?: number;
  /** R8 page budget (default 8 = 2 MB — the flux MAX_SDF_PAGES stance). */
  maxPages?: number;
  /** LRU cache entry cap across both strata (default 4096 — the flux net for dynamic labels). */
  cacheCap?: number;
}

export interface GlyphAtlas {
  /** RUN strata — whole text (label or single cluster) at EXACT sizePx×dprQ, raw alpha.
   * Metrics in logical px; the baked advance is rounded to WHOLE device px (tabular
   * crispness — see header). Cache key = (face, weight, dprQ, sizePx, strokePx, text).
   * `strokePx` (LOGICAL px, ③) bakes the STROKE ALONE — the halo slot that paints under its
   * fill twin. Its box is larger and its dx/dy more negative by half the pen, so both slots
   * register on the SAME origin, and its advance is identical to the fill's. */
  run(text: string, sizePx: number, dprQ: number, weight?: number, face?: TextFace, strokePx?: number, letterPx?: number): GlyphSlot | null;
  /** SDF strata — cluster/run at the flux size bucket (2× raster → edt8). Zoom/rotation
   * continuous. Cache key = (face, weight, bucket, text). NO halo variant: the SDF strata's
   * own outline is a fragment threshold, not a second bake — the day it has a producer, that
   * is where it belongs. */
  sdf(text: string, sizePx: number, weight?: number, face?: TextFace): GlyphSlot | null;
  /** total bakes so far (the prebake gate's observable: a fully prebaked charset serves
   * with ZERO further bakes). */
  bakes(): number;
  counters(): { pages: number; recycles: number; entries: number; bakes: number };
  dispose(): void;
}

/** the SDF bake ramp at 2× (px) — ≈4 logical px of smoothstep range (the flux value). */
export const SDF_RANGE = 8;
/** RUN-strata dpr quantum: dpr is cached on a 1/4 grid (1, 1.25, 1.5, 2 exact — the
 * bake-off dprs land on grid points and render 1:1 texel-on-pixel). An OFF-grid dpr
 * (browser zoom) displays the nearest grid bake at scale dpr/q — a bilinear resample
 * of up to 0.125/q: 12.5% at bucket 1.0 (the common 1×-display browser-zoom case),
 * 10% at 1.25, 6.25% at 2.0 (25% at the rare 0.5 bucket) — a slight softness, NOT
 * the 1:1 contract (p1 O2 + seal-figure correction); the S-C acceptance gate covers
 * the grid dprs only. */
export const dprQuantize = (dpr: number): number => Math.max(0.5, Math.round(dpr * 4) / 4);
/** flux size bucket (SDF strata) — promoted policy: 2px buckets clamped [6, 64]. */
export const sizeBucket = (px: number): number => Math.max(6, Math.min(64, Math.round(px / 2) * 2));

export function createGlyphAtlas<T>(tex: AtlasTexHost<T>, rasters: FaceRasters, opts: GlyphAtlasOpts = {}): GlyphAtlas {
  const PAGE = opts.pageSize ?? 512;
  const MAX_PAGES = opts.maxPages ?? 8;
  const CACHE_CAP = opts.cacheCap ?? 4096;

  const allTex: T[] = [];
  const pager = createAtlasPager<T>({
    pageSize: PAGE, maxSdf: MAX_PAGES, maxRgba: 0, // R8-only (see header)
    create: () => { const t = tex.create(); allTex.push(t); return t; },
  });
  const cache = new Map<string, GlyphSlot | null>();
  let nBakes = 0;

  /** purge slots pointing at a RECYCLED page (UVs over rewritten bytes would serve a
   * WRONG glyph forever) — O(cache), rare (recycle only). */
  const purgeRecycled = (t: T): void => {
    for (const [k, s] of cache) if (s && s.texture === t) cache.delete(k);
  };
  const lruSet = (k: string, v: GlyphSlot | null): void => {
    if (cache.size >= CACHE_CAP && !cache.has(k)) { const first = cache.keys().next(); if (!first.done) cache.delete(first.value); }
    cache.set(k, v);
  };
  const serve = (key: string, bake: () => GlyphSlot | null): GlyphSlot | null => {
    const hit = cache.get(key);
    if (hit !== undefined) {
      if (hit) { pager.touch(hit.texture as T); cache.delete(key); cache.set(key, hit); } // true LRU + page protection on hits
      return hit;
    }
    const slot = bake();
    lruSet(key, slot);
    return slot;
  };

  const place = (w: number, h: number): AtlasPlacement<T> | null => {
    const at = pager.place(false, w, h);
    if (at && at.recycled) purgeRecycled(at.recycled); // recycled slots die BEFORE the page's bytes are rewritten
    return at;
  };

  const hasInk = (a: Uint8ClampedArray): boolean => {
    for (let i = 0; i < a.length; i++) if (a[i] !== 0) return true;
    return false;
  };

  return {
    run(text, sizePx, dprQ, weight = 400, face = 'num', strokePx = 0, letterPx = 0) {
      const q = dprQuantize(dprQ);
      const key = `r:${face}:${weight}:${q}:${sizePx}:${strokePx}:${letterPx}:${text}`;
      return serve(key, () => {
        nBakes++;
        const px = sizePx * q; // exact device size — the OS rasterizer's own hinting/AA
        const r = rasters[face].raster(text, px, weight, strokePx * q, letterPx * q);   // pen AND tracking scale with the bake
        const ink = hasInk(r.alpha);
        const at = place(r.w, r.h);
        if (!at) return null;
        tex.write(at.tex, at.x, at.y, r.w, r.h, r.alpha);
        const k = 1 / q; // device px → logical px
        return {
          u0: at.x / PAGE, v0: at.y / PAGE, u1: (at.x + r.w) / PAGE, v1: (at.y + r.h) / PAGE,
          w: r.w * k, h: r.h * k, dx: r.dx * k, dy: r.dy * k,
          advance: Math.round(r.advance) * k, // WHOLE device px — tabular mono spacing stays snapped
          texture: at.tex, kind: 0, ink,
        };
      });
    },
    sdf(text, sizePx, weight = 400, face = 'num') {
      const bucket = sizeBucket(sizePx);
      const key = `s:${face}:${weight}:${bucket}:${text}`;
      return serve(key, () => {
        nBakes++;
        const px2 = bucket * 2; // 2× bake — the SDF absorbs zoom/DPR
        const r = rasters[face].raster(text, px2, weight);
        const ink = hasInk(r.alpha);
        const at = place(r.w, r.h);
        if (!at) return null;
        tex.write(at.tex, at.x, at.y, r.w, r.h, edt8(r.alpha, r.w, r.h, SDF_RANGE));
        const k = bucket / px2;
        return {
          u0: at.x / PAGE, v0: at.y / PAGE, u1: (at.x + r.w) / PAGE, v1: (at.y + r.h) / PAGE,
          w: r.w * k, h: r.h * k, dx: r.dx * k, dy: r.dy * k, advance: r.advance * k,
          texture: at.tex, kind: 1, ink,
        };
      });
    },
    bakes() { return nBakes; },
    counters() {
      const pc = pager.counters();
      return { pages: pc.sdfPages, recycles: pc.recycles, entries: cache.size, bakes: nBakes };
    },
    dispose() {
      for (const t of allTex) tex.destroy(t); // dispose IS the legitimate destroy channel (no draws after)
      allTex.length = 0;
      cache.clear();
    },
  };
}

// ── §4 — browser glue (prod hosts; node tests use fakes) ────────────────────

/** the CSS family behind each face — the ONE typographic source (chart-theme tokens),
 * never a second literal. Weight is prepended per bake. */
export const FACE_FAMILY: Readonly<Record<TextFace, string>> = { num: FONT_NUM, ui: FONT_UI };

/** scratch-canvas floor (the chrome charset's short mono runs never leave it). */
const RASTER_CANVAS_MIN = 256;

/** OffscreenCanvas rasterizer — the NATIVE fillText path (any font the browser serves,
 * FontFace webfonts included; the host loads them BEFORE — a baked glyph does not
 * re-bake on late font arrival). Metrics follow the flux rasterCluster recipe: 4px
 * guard ring, alphabetic baseline, dx/dy = pen→quad offset.
 *
 * `maxPx` caps the scratch canvas (see the grow block): pass the atlas page size + the
 * guard ring, so the canvas is ALWAYS large enough for every run the pager could place
 * and the clamp is unobservable by construction. */
export function createBrowserRaster(family: string, maxPx = 1024): RasterHost {
  const cap = Math.max(RASTER_CANVAS_MIN, maxPx);
  const canvas = new OffscreenCanvas(RASTER_CANVAS_MIN, RASTER_CANVAS_MIN);
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
  const pow2 = (n: number): number => { let p = RASTER_CANVAS_MIN; while (p < n && p < cap) p *= 2; return Math.min(p, cap); };
  // THE ONE PLACE that installs the state a canvas resize wipes. Setting canvas.width/height
  // resets the 2D drawing state to its defaults — VERIFIED in Chromium, not assumed: after a
  // resize `ctx.letterSpacing` reads back '0px', and re-setting `ctx.font` does NOT restore it.
  // Two call sites (before measuring, after the grow) with one property forgotten is a run that
  // MEASURES tracked and PAINTS untracked — a box wider than its ink and an end/middle anchor off
  // by the whole tracking. Held in closure state rather than a per-call lambda: bakes are the
  // cold path, but a raster host allocates nothing it does not have to.
  let curFont = '', curLetter = '0px';
  const installStyle = (): void => { ctx.font = curFont; ctx.letterSpacing = curLetter; };
  return {
    raster(text, px, weight, strokePx = 0, letterPx = 0) {
      curFont = `${weight} ${px}px ${family}`;
      // CSS letter-spacing. The 2D context speaks the same property the SVG voice does, so the
      // two agree by construction rather than by a hand-rolled approximation; where the context
      // does not support it the assignment is inert and the run simply renders untracked.
      curLetter = `${letterPx}px`;
      installStyle();   // measureText reads the CURRENT font AND tracking — install before measuring
      const m = ctx.measureText(text);
      // the guard ring grows by HALF the pen: actualBoundingBox* measures the FILL outline, and
      // a centred stroke reaches strokePx/2 beyond it on every side (③ halo).
      const pad = 4 + Math.ceil(strokePx / 2);
      const left = Math.ceil(m.actualBoundingBoxLeft ?? 0) + pad;
      const right = Math.ceil(m.actualBoundingBoxRight ?? px) + pad;
      const asc = Math.ceil(m.actualBoundingBoxAscent ?? px) + pad;
      const desc = Math.ceil(m.actualBoundingBoxDescent ?? 0) + pad;
      const w = Math.max(1, left + right);
      const h = Math.max(1, asc + desc);
      // GROW-ON-DEMAND (③): 256² held forever while the only whole-run bakes were the
      // chrome's short mono words, but a proportional UI label ("Consumer Discretionary"
      // at 12px × dpr 2 ≈ 264 device px) overruns it — fillText would clip at the canvas
      // edge and getImageData would read transparent past it, i.e. a SILENTLY TRUNCATED
      // glyph. Grow to the next pow2, never shrink (one-way, bounded by `cap`). A resize
      // RESETS the 2D state, so the whole style is re-installed after it.
      if (w + 2 > canvas.width || h + 2 > canvas.height) {
        canvas.width = Math.max(canvas.width, pow2(w + 2));
        canvas.height = Math.max(canvas.height, pow2(h + 2));
        installStyle();
      }
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = '#fff';
      ctx.clearRect(0, 0, w + 2, h + 2);
      if (strokePx > 0) {
        // STROKE ALONE — the fill twin paints over it, which IS `paint-order: stroke fill`.
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = strokePx;
        ctx.lineJoin = 'round';   // mirrors the CSS stroke-linejoin:round on the labels this serves
        ctx.strokeText(text, left, asc);
      } else {
        ctx.fillText(text, left, asc);
      }
      const img = ctx.getImageData(0, 0, w, h);
      const a = new Uint8ClampedArray(w * h);
      for (let i = 0; i < w * h; i++) a[i] = img.data[i * 4 + 3];
      // the advance is the PEN's, not the ink's — identical for both variants by construction
      return { alpha: a, w, h, dx: -left, dy: -asc, advance: m.width };
    },
  };
}

/** R8 page host over a real GPUDevice. */
export function createGpuAtlasTexHost(device: GPUDevice, pageSize = 512): AtlasTexHost<GPUTexture> {
  return {
    create: () => device.createTexture({
      size: [pageSize, pageSize], format: 'r8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      label: 'engine-text-atlas',
    }),
    write: (tex, x, y, w, h, bytes) => {
      device.queue.writeTexture({ texture: tex, origin: [x, y] }, bytes as Uint8Array<ArrayBuffer>, { bytesPerRow: w }, { width: w, height: h });
    },
    destroy: (tex) => tex.destroy(),
  };
}

/** the one-call prod assembly: engine atlas on a real device + one native rasterizer per
 *  face. The scratch canvases are capped at the page size + the guard ring — the largest
 *  bitmap the pager could ever place (see createBrowserRaster). */
export function createEngineTextAtlas(device: GPUDevice, opts: GlyphAtlasOpts = {}): GlyphAtlas {
  const pageSize = opts.pageSize ?? 512;
  const rasters: FaceRasters = {
    num: createBrowserRaster(FACE_FAMILY.num, pageSize + 8),
    ui: createBrowserRaster(FACE_FAMILY.ui, pageSize + 8),
  };
  return createGlyphAtlas(createGpuAtlasTexHost(device, pageSize), rasters, { ...opts, pageSize });
}
