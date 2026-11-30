// src/chart-3d/webgpu/text/text-emitter.ts — TextLabel[] → per-page instanced packs
// (TEXT-UNIFY S-A). The STRATA ROUTER lives HERE, inside the module (owner design):
//
//   RUN  (kind 0) — sizePx ≤ RUN_MAX_SIZE_PX AND unrotated AND screen-fixed. Whole-label
//        bitmaps at exact size×dpr; NUMERIC labels compose per-cluster from the hot
//        digit set (massive reuse across price/time ticks — the flux fmt.* discipline),
//        everything else travels as ONE whole-run slot (full native shaping). Quad
//        origins SNAP to device px (kills sampling blur — the RUN crispness contract);
//        advances are whole device px by the atlas contract, so every glyph origin in a
//        run stays snapped. Blank slots (ink:false — spaces) advance EXACTLY but emit
//        no quad (zero fragments).
//   SDF  (kind 1) — everything else: zoomable, rotated, 3D billboards. Per-cluster
//        composition; label rotation transforms centers about the anchor on CPU and
//        rides i_rot for glyph orientation (the flux group-rot recipe).
//
// One pack per (page texture, mode) — ONE draw per page (the renderer's drawText).
// Per-instance color = u32 tint (unorm8x4 at instance float 9, the sceneTexInst slot).
//
// THE THREE ZEROS (packing runs at gesture rate — the axis relabel fast path):
//   0 alloc — the packer is STATEFUL: per-(page,mode) buckets own grow-only pow2
//   Float32Array scratch reused across packs (the flux scene-pack §7.2 idiom); pack()
//   returns the SAME TextPack objects mutated in place (valid until the next pack —
//   the renderer uploads synchronously, nothing retains them).
//   0 copy — instances are written ONCE, straight into the bucket buffer (f32 + u32
//   twin view for the tint); the renderer's vData reads count·10 floats directly.
//   0 lock — pure CPU, no shared state.
//
// The chrome charset PRE-BAKES at boot (digits × 2 weights × the label sizes + the FR
// month/day words) into the first page — zero hot-path rasterization for chart chrome;
// LRU eviction pressure only ever comes from flux UGC (its own hosts).
//
// S-E fold DONE: this is the ONE rgbaToLE — flux scene-pack re-imports it through the
// scene-geom shim (the edt8 precedent); the former flux-local copy is gone.

import type { GlyphAtlas, GlyphSlot, TextFace } from './glyph-atlas.ts';
import { dprQuantize, SDF_RANGE } from './glyph-atlas.ts';
import { MONO_ADVANCE_EM, UI_ADVANCE_EM } from './text-metric.ts';

/**
 * What a chrome label IS, independent of how it is drawn. The SVG voice carries this as a CSS class
 * (`.pane-ref-label`, `.pane-ref-label.pane-tick`, the axis groups); the GPU voice had no equivalent,
 * so a label that moved backends became indistinguishable from any other label with the same glyphs —
 * and every assertion written against the SVG class had to either weaken to a flat text match or opt
 * back into the fallback voice and stop testing what actually ships. This restores OBSERVABILITY
 * PARITY between the two voices. Display-only: nothing reads it to decide geometry, colour or layout,
 * and the values are module-level literals, so carrying it costs no allocation.
 * Optional by design — a producer with no discriminator to lose simply omits it.
 */
export type TextLabelKind =
  | 'axis-price' | 'axis-time' | 'badge' | 'pane-ref' | 'pane-tick'
  /** ③ setDataLabels — author text anchored to a datum on the cartesian chart. */
  | 'data'
  /** ③-D2 on-chart CONTENT labels, price-anchored at the right edge / beside their lines —
   *  the GPU twins of `.ema-label`, `.pivot-label` and `.vp-tag`. Kept apart because the proof
   *  and the specs need to tell an MA period from a pivot level from a volume-profile tag, and
   *  their glyphs are all digits. */
  | 'chart-ma' | 'chart-level' | 'chart-vp'
  /** ③ radial BODY labels. The SVG voice these replaced carried NO class at all — the radial
   *  proof told a rim label from a legend value by regexing its CONTENT — so unlike the chrome
   *  kinds these do not mirror an existing discriminator, they supply the one that was missing:
   *  `radial-tick` = numeric ladder values (gauge/bullet ticks, spider/polar rings, the degree
   *  ladder, the domain-legend ends); `radial-readout` = the big gauge/bullet value and its
   *  unit; `radial-label` = per-datum NAMES (spider axes, polar rim, funnel stages, pie slices);
   *  `radial-value` = the per-datum numeric tail beside a name. */
  | 'radial-tick' | 'radial-readout' | 'radial-label' | 'radial-value';

/** one label the chrome emitters hand the module (the T0 layout fns already produce
 * exactly these fields — text, position, anchor, font). */
export interface TextLabel {
  text: string;
  /** what this label IS — the GPU-voice twin of the SVG voice's CSS class (display-only). */
  kind?: TextLabelKind;
  /** anchor point in LOGICAL px (screen-fixed) or data units (space 'data'). */
  x: number; y: number;
  /** horizontal anchor (default 'start'); y is the alphabetic BASELINE (the SVG text
   * convention the chrome emitters already speak). */
  anchor?: 'start' | 'middle' | 'end';
  sizePx: number;
  /** which typographic voice draws this label — default 'num' (the tabular mono numerals
   * every chrome readout speaks). 'ui' is the proportional sans for label TEXT (category
   * and slice names, author-supplied data labels). MIRRORS the producer's CSS
   * font-family; it is not a free choice (the S-D badge ruling — a face that differs
   * between the two voices is a defect). */
  font?: TextFace;
  /** ③ — the LEGIBILITY HALO: a stroke of `widthPx` in `color`, painted UNDER the glyphs. The
   * GPU twin of `paint-order: stroke fill` + `stroke-width` on the SVG voice's on-chart labels
   * (ema/pivot), which is the capability that kept them off this lane. Costs a second slot per
   * glyph and a second instance; omit it and nothing changes. RUN strata only — the SDF strata's
   * outline is a fragment threshold rather than a second bake, so a halo on an SDF-routed label
   * (>16 px, rotated, or unscaled-space) is IGNORED. */
  halo?: { color: number; widthPx: number };
  /** CSS `letter-spacing`, in em — mirrors the producer's own rule (the on-chart labels track
   * at 0.02-0.04em). Honoured on BOTH strata. Whole runs bake with it (the 2D context speaks
   * the same property the SVG voice does, so the two agree by construction); every per-cluster
   * path — RUN composition and the whole SDF strata — adds it at the PEN instead, since a
   * single cluster has no inter-glyph gap to bake and a shared SDF slot must not fork per
   * tracking value. */
  letterSpacingEm?: number;
  /** CSS weight (default 400; the chrome's bold voice is 600). */
  weight?: number;
  /** straight u32 0xRRGGBBAA. */
  color: number;
  /** extra alpha ×, default 1. */
  opacity?: number;
  /** radians — routes to the SDF strata. */
  rotate?: number;
  /** default true (chrome). false = the label lives in a zoomed/projected space →
   * SDF strata (RUN bitmaps are only crisp at their exact baked scale). NOTE (p1 O1):
   * pack() emits sdfRamp = SDF_RANGE·dpr, i.e. renderScale = 1 — exact for labels
   * drawn 1:1. A consumer that SCALES the quads after packing (zoomed panes, 3D
   * billboards) must override the ramp at the verb (u.sdfRamp =
   * SDF_RANGE·dpr·renderScale) or the edge softens/aliases with zoom. */
  screenFixed?: boolean;
}

/** RUN-strata ceiling — above this the OS-bitmap advantage fades and SDF wins on reuse
 * (the ~16px of the owner design). */
export const RUN_MAX_SIZE_PX = 16;

/** the numeric hot set — labels made ONLY of these compose per-cluster from prebaked
 * digit slots. The flux packer's class WIDENED for the chrome's REAL formatters (p1
 * MED-1 — provenance per producer): ':' (time ticks), true minus U+2212 (fq's sign
 * voice), em-dash U+2014 (formatPriceFull's non-finite voice), '$'/'k' (formatPrice
 * axis suffixes '104.25$'/'87k$'), 'M'/'d' (fmtVolCompact ' M'/' Md'), '€' (NO default
 * producer today — in the CLASS ONLY as the i18n priceFormatter provision: a future
 * euro voice routes per-cluster and bakes once on first sight, it is NOT prebaked —
 * the euro-provenance seal chore), grouping spaces via \s (U+202F/U+00A0 are JS \s).
 * Unit letters ride INSIDE numeric labels — they belong here, not in CHROME_WORDS
 * (a standalone-word slot can never serve a suffix). A char outside the set = a word
 * → whole-run shaping (months stay whole-run: lowercase letters outside the set). */
const NUMERIC_RE = /^[0-9.,:%+\-−—$€kMd\s]*$/;

export function routeStrata(l: TextLabel): 0 | 1 {
  return l.sizePx <= RUN_MAX_SIZE_PX && !(l.rotate) && l.screenFixed !== false ? 0 : 1;
}

/** straight u32 0xRRGGBBAA → memory unorm8x4 (LE 0xAABBGGRR — bytes r,g,b,a). */
export function rgbaToLE(v: number, alphaMul = 1): number {
  const r = (v >>> 24) & 255;
  const g = (v >>> 16) & 255;
  const b = (v >>> 8) & 255;
  const a = Math.round((v & 255) * Math.max(0, Math.min(1, alphaMul)));
  return (((a << 24) | (b << 16) | (g << 8) | r) >>> 0);
}

/** one GPU draw: every instance samples the same page in the same mode. The SAME object
 * is mutated by the next pack() — consume synchronously, never retain. */
export interface TextPack {
  texture: unknown;
  mode: 0 | 1;
  /** SDF screen-px ramp for this draw (SDF_RANGE · dpr · renderScale; 0 on RUN packs). */
  sdfRamp: number;
  /** instance floats — read count·10 from offset 0 (the buffer may be longer). */
  data: Float32Array<ArrayBuffer>;
  count: number;
}

export const TEXT_FLOATS = 10; // the sceneTexInst layout

export interface TextPacker {
  /** packs labels into per-(page, mode) draws. Deterministic: bucket order = page
   * first-appearance, instance order = label order. `dpr` drives RUN snapping and the
   * SDF ramp. */
  pack(atlas: GlyphAtlas, labels: readonly TextLabel[], dpr: number): readonly TextPack[];
}

interface Bucket {
  data: Float32Array<ArrayBuffer>;
  u32: Uint32Array;
  len: number; // floats written this pack
  pack: TextPack;
}

/** bucket slots per page: 0 = RUN fill, 1 = SDF, 2 = ③ RUN HALO. The halo is its own slot,
 *  not a mode: it renders in RUN mode like its fill twin, but EVERY halo bucket is emitted
 *  before EVERY fill bucket so `paint-order: stroke fill` holds across page splits too — with
 *  halos merely queued ahead within one bucket, a label whose fill landed on an earlier page
 *  than a later label's halo would be painted over by it. */
type Slot = 0 | 1 | 2;

export function createTextPacker(): TextPacker {
  // per-(page texture) bucket triple [run, sdf, halo] — persists across packs (grow-only pow2
  // scratch; ≤ atlas maxPages entries by construction, a dead page's entry just idles).
  const byTex = new Map<unknown, [Bucket | null, Bucket | null, Bucket | null]>();
  const out: TextPack[] = [];

  const bucketOf = (texture: unknown, slot: Slot): Bucket => {
    let trio = byTex.get(texture);
    if (!trio) { trio = [null, null, null]; byTex.set(texture, trio); }
    let b = trio[slot];
    if (!b) {
      const data = new Float32Array(64 * TEXT_FLOATS);
      const mode: 0 | 1 = slot === 1 ? 1 : 0;   // the halo slot draws in RUN mode
      b = { data, u32: new Uint32Array(data.buffer), len: 0, pack: { texture, mode, sdfRamp: 0, data, count: 0 } };
      trio[slot] = b;
    }
    return b;
  };

  const ensure = (b: Bucket, floats: number): void => {
    if (b.len + floats <= b.data.length) return;
    let n = b.data.length * 2;
    while (n < b.len + floats) n *= 2;
    const grown = new Float32Array(n);
    grown.set(b.data);
    b.data = grown;
    b.u32 = new Uint32Array(grown.buffer);
    b.pack.data = grown;
  };

  const pushQuad = (b: Bucket, cx: number, cy: number, hw: number, hh: number, rot: number, s: GlyphSlot, tint: number): void => {
    ensure(b, TEXT_FLOATS);
    const o = b.len;
    const d = b.data;
    d[o] = cx; d[o + 1] = cy; d[o + 2] = hw; d[o + 3] = hh; d[o + 4] = rot;
    d[o + 5] = s.u0; d[o + 6] = s.v0; d[o + 7] = s.u1; d[o + 8] = s.v1;
    b.u32[o + 9] = tint;
    b.len = o + TEXT_FLOATS;
  };

  return {
    pack(atlas, labels, dpr) {
      const q = dprQuantize(dpr);
      for (const trio of byTex.values()) for (const b of trio) if (b) b.len = 0;

      for (const l of labels) {
        const weight = l.weight ?? 400;
        const face: TextFace = l.font ?? 'num';
        const tint = rgbaToLE(l.color, l.opacity ?? 1);
        const fallbackAdv = l.sizePx * (face === 'num' ? MONO_ADVANCE_EM : UI_ADVANCE_EM); // atlas-saturation path only
        const trackPx = (l.letterSpacingEm ?? 0) * l.sizePx;   // BOTH strata — a per-cluster pen adds it, a whole run bakes it

        if (routeStrata(l) === 0) {
          // ── RUN — device-px snapped ──
          // PER-CLUSTER composition requires TABULAR advances: each glyph's advance is
          // rounded to a whole device px at bake time, so on the mono face the error is
          // uniform (invisible, and it IS the tabular contract) while on a proportional
          // face it ACCUMULATES — up to half a device px per glyph away from where the
          // same string sits in the SVG voice. So: mono AND the numeric charset ⇒ compose
          // (the axis-tick reuse win); everything else ⇒ ONE whole-run slot, full native
          // shaping, kerning included.
          // ③ — a haloed label paints TWICE from ONE layout: stroke-only slots, then fill slots.
          // Both passes step on the FILL advances (a pen never moves the text origin, so
          // measureText is stroke-independent) — the two register exactly.
          // The UNDER-ness comes from the BUCKET SPLIT, not from the order of these pushes: slot 2
          // is emitted entirely ahead of slot 0 (see pack's emit loop), so two overlapping haloed
          // labels cannot have one's halo land on the other's glyphs either. Verified by mutation:
          // swapping the two pushes below changes nothing, while reversing the emit loop breaks it.
          const haloW = l.halo ? l.halo.widthPx : 0;
          const haloTint = l.halo ? rgbaToLE(l.halo.color, l.opacity ?? 1) : 0;
          const whole = face === 'num' && NUMERIC_RE.test(l.text) ? null : atlas.run(l.text, l.sizePx, q, weight, face, 0, trackPx);
          if (whole) {
            const ax = l.anchor === 'end' ? -whole.advance : l.anchor === 'middle' ? -whole.advance / 2 : 0;
            const px = Math.round((l.x + ax) * dpr) / dpr;
            const py = Math.round(l.y * dpr) / dpr;
            if (haloW > 0) {
              const h = atlas.run(l.text, l.sizePx, q, weight, face, haloW, trackPx);
              if (h && h.ink) pushQuad(bucketOf(h.texture, 2), px + h.dx + h.w / 2, py + h.dy + h.h / 2, h.w / 2, h.h / 2, 0, h, haloTint);
            }
            if (whole.ink) pushQuad(bucketOf(whole.texture, 0), px + whole.dx + whole.w / 2, py + whole.dy + whole.h / 2, whole.w / 2, whole.h / 2, 0, whole, tint);
          } else {
            // Either the router chose per-cluster, or the whole run did not PLACE (a label
            // wider than an atlas page, or saturation): compose per-cluster rather than drop
            // the label — single glyphs always fit, and a spacing-imperfect label beats a
            // vanished one. Two passes (width, then emit) so the anchor never re-measures —
            // slots come from cache on the second pass.
            let width = 0;
            for (const c of l.text) {
              const s = atlas.run(c, l.sizePx, q, weight, face);
              width += (s ? s.advance : fallbackAdv) + trackPx;   // tracking rides the pen, not the bake
            }
            const ax = l.anchor === 'end' ? -width : l.anchor === 'middle' ? -width / 2 : 0;
            const pen0 = Math.round((l.x + ax) * dpr) / dpr; // SNAP the pen origin to device px
            const by = Math.round(l.y * dpr) / dpr;
            for (const strokePx of haloW > 0 ? [haloW, 0] : [0]) {
              let pen = pen0;
              const passTint = strokePx > 0 ? haloTint : tint;
              for (const c of l.text) {
                const fill = atlas.run(c, l.sizePx, q, weight, face);          // the advance, in BOTH passes
                const s = strokePx > 0 ? atlas.run(c, l.sizePx, q, weight, face, strokePx) : fill;
                if (s && s.ink) pushQuad(bucketOf(s.texture, strokePx > 0 ? 2 : 0), pen + s.dx + s.w / 2, by + s.dy + s.h / 2, s.w / 2, s.h / 2, 0, s, passTint);
                pen += (fill ? fill.advance : fallbackAdv) + trackPx;
              }
            }
          }
        } else {
          // ── SDF — zoom/rotation continuous ──
          // Per-cluster on BOTH faces: this is the REUSE strata (one slot per glyph, not
          // per string — a whole-run SDF cache over UGC text is unbounded). The advances
          // are the font's own (no device rounding here), so the only loss on a
          // proportional face is kerning pairs — a documented, sub-px typographic
          // deviation, not the accumulating drift the RUN strata would suffer.
          // TRACKING rides the pen here and NEVER the bake: an SDF slot is cached per
          // (face, weight, size bucket, cluster) and is shared by every tracking value, so
          // baking it in would either fork the cache per value or — the defect this replaced —
          // silently drop it the moment a tracked label crossed RUN_MAX_SIZE_PX, grew a
          // rotation or left screen space. Same convention as the RUN per-cluster path and as
          // CSS: the gap follows EVERY cluster, the last included, so `width` (and therefore
          // the end/middle anchor) matches what the whole-run bake measures.
          const rot = l.rotate ?? 0;
          const cr = Math.cos(rot);
          const sr = Math.sin(rot);
          let width = 0;
          for (const c of l.text) {
            const s = atlas.sdf(c, l.sizePx, weight, face);
            width += (s ? s.advance : fallbackAdv) + trackPx;
          }
          let pen = l.anchor === 'end' ? -width : l.anchor === 'middle' ? -width / 2 : 0;
          for (const c of l.text) {
            const s = atlas.sdf(c, l.sizePx, weight, face);
            if (!s) { pen += fallbackAdv + trackPx; continue; }
            if (s.ink) {
              const lx = pen + s.dx + s.w / 2;   // local, pre-rotation (baseline space)
              const ly = s.dy + s.h / 2;
              pushQuad(bucketOf(s.texture, 1), l.x + cr * lx - sr * ly, l.y + sr * lx + cr * ly, s.w / 2, s.h / 2, rot, s, tint);
            }
            pen += s.advance + trackPx;
          }
        }
      }

      out.length = 0;
      const emit = (b: Bucket | null): void => {
        if (!b || b.len === 0) return;
        b.pack.count = b.len / TEXT_FLOATS;
        b.pack.sdfRamp = b.pack.mode === 1 ? SDF_RANGE * dpr : 0;
        out.push(b.pack);
      };
      for (const trio of byTex.values()) emit(trio[2]);              // ③ every HALO first — under everything
      for (const trio of byTex.values()) { emit(trio[0]); emit(trio[1]); }
      return out;
    },
  };
}

// ── the boot prebake ────────────────────────────────────────────────────────

/** the chart chrome charset, sized to the REAL producers (p1 MED-1/O3 — every entry
 * has a named producer, no dead bakes): the per-cluster hot set = digits + numeric
 * punctuation + the unit/currency suffix letters the axis formatters embed
 * (formatPrice '$'/'k$', formatPriceFull U+202F grouping + '—' non-finite,
 * fmtVolCompact ' k'/' M'/' Md', formatPercent '%' + U+202F, time ':') — blank slots
 * [space, U+202F, U+00A0] carry the exact native advance, no quad; the whole-run
 * words = the FR month abbreviations (labelFor's month voice, ≡ MONTHS_FR — weekdays
 * have NO producer and are deliberately absent). Sizes/weights = the chart.css label
 * voice (price 11px, time 10px; 400 + the 600 period voice). */
export const CHROME_DIGITS = '0123456789.,:%+-−—$kMd   ';
export const CHROME_WORDS: readonly string[] = [
  'janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.',
];
export const CHROME_SIZES: readonly number[] = [10, 11];
export const CHROME_WEIGHTS: readonly number[] = [400, 600];

/** bakes the whole chrome charset now (boot) — after this, chart chrome packs serve
 * from cache with ZERO rasterization (`atlas.bakes()` is the gate's observable).
 * MONO FACE ONLY, deliberately: chrome IS the numeric voice (the S-D badge ruling), and
 * the 'ui' face's producers are unbounded label TEXT — category names, slice names,
 * author data labels — so a fixed UI charset would be dead bakes. UI labels bake on
 * first sight and then serve from the same cache. */
export function prebakeChartChrome(atlas: GlyphAtlas, dpr: number, extraWords: readonly string[] = []): void {
  const q = dprQuantize(dpr);
  for (const size of CHROME_SIZES) {
    for (const weight of CHROME_WEIGHTS) {
      for (const c of CHROME_DIGITS) atlas.run(c, size, q, weight);
      for (const w of CHROME_WORDS) atlas.run(w, size, q, weight);
      for (const w of extraWords) atlas.run(w, size, q, weight);
    }
  }
}
