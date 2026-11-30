// src/chart-render/instance-buffer.ts — PURE per-candle instance packing for the 3D renderer. Turns the
// stamped plot geometry + the OHLC columns + the per-bar Z-depths into the interleaved Float32
// instance stream the vertex shader expands. node-tested.
//
// LOD PARITY (the key contract): when the 2D chart is decimated (lodK = K > 1) it draws power-of-two,
// ABSOLUTE-index-anchored buckets (chart-render/geometry.js aggregateBarsColumnar: bucket b spans raw
// bars [b·K, b·K+K−1], plotted at the fractional centre (lo+hi)/2, OHLC = first-open / max-high / min-low /
// last-close). packInstances reproduces EXACTLY those buckets when given `lodK` (+ `seriesLen` to clamp the
// last bucket), so the 3D candles are the SAME candles at the SAME x as the 2D view at every zoom. When
// lodK ≤ 1 it packs one box per RAW bar (only stride-sampling past MAX_INSTANCES as an extreme-dezoom GPU cap).
//
// Layout (11 floats, stride 44 B — design M1; `direction` is a 0/1 bit, NOT packed RGB):
//   0 xCenter   1 halfW   2 yTop   3 yBot   4 yHigh   5 yLow   6 zFront   7 thickness   8 direction   9 fold   10 barColor
// (fold = the intro page/accordion 3D hinge angle, radians; 0 = flat. mode3d + every non-fold pack path leave it 0, so
//  the candle shader's gated hinge rotation is a no-op there → mode3d stays byte-identical to the 9-float era.)
// (barColor = the flux `color bars:` per-bar u32 0xRRGGBBAA — a raw u32 stored in the float lane, read as `uint32` by the
//  vertex shader. α=0 (no colour) ⇒ the shader falls back to the up/down direction colour, so a pack with NO barColors
//  column leaves it 0 → mode3d stays BYTE-IDENTICAL. It is a u32: copy it via a Uint32Array view (NEVER float→float — a
//  colour whose bits form a NaN pattern would be canonicalised, corrupting it) — see barColorU32 + the morph snap.)
// yTop = yOf(max(o,c)) (price-down ⇒ smaller y), yBot = yOf(min(o,c)). DEPTH MODEL: each box is
// ANCHORED at the price plane (z=0) and EXTRUDED by the indicator length zLen — so the box spans
// z ∈ [min(0,zLen), max(0,zLen)] (a positive zLen grows toward the viewer, a negative one behind the
// plane). zFront/thickness are derived from zLen so the shader's span [zFront−thickness, zFront] is
// exactly that interval. A tiny min-floor keeps a ~0-indicator bar a thin slab (not a degenerate quad).

export const INSTANCE_FLOATS = 11;
export const INSTANCE_STRIDE_BYTES = INSTANCE_FLOATS * 4;   // 44
// field offsets (floats)
export const F_XCENTER = 0, F_HALFW = 1, F_YTOP = 2, F_YBOT = 3, F_YHIGH = 4, F_YLOW = 5,
  F_ZFRONT = 6, F_THICK = 7, F_DIR = 8, F_FOLD = 9, F_BARCOLOR = 10;

/**
 * Write the per-bar flux barColor (u32 0xRRGGBBAA) into instance `off`'s F_BARCOLOR lane BIT-EXACT, via a Uint32Array
 * view of the SAME buffer (a float→float copy would canonicalise a NaN-pattern colour). `bi` is the DATA bar index
 * (LOD: the bucket's representative bar = round(centre) — mirrors the SVG chart-render barColorAt). null column / na →
 * leaves the lane 0 (writeInstance's default) ⇒ the shader uses the up/down colour ⇒ byte-identical. `u32` is the caller's
 * cached Uint32Array(out.buffer) so the view is built once per pack, not per instance.
 */
function barColorU32(u32: Uint32Array | null, off: number, barColors: ArrayLike<number> | null | undefined, bi: number): void {
  if (!u32 || !barColors) return;                       // no colour column → lane stays 0 (default up/down)
  const c = barColors[bi] >>> 0;
  if ((c & 255) !== 0) u32[off + F_BARCOLOR] = c;       // α byte > 0 → a real override (else leave 0 = default)
}

/** A Uint32Array VIEW over a Float32Array-backed instance stream — for the bit-exact F_BARCOLOR reads/writes the morph
 * needs. Returns null for a plain-array input (unit tests without a colour column → the numeric u32 is read directly). */
function u32View(a: ArrayLike<number> | null | undefined): Uint32Array | null {
  if (!a || !ArrayBuffer.isView(a)) return null;
  const v = a as unknown as Float32Array;
  return new Uint32Array(v.buffer, v.byteOffset, v.length);
}
// safety cap on instance count (extreme dezoom); above it we stride-sample + widen (design §2.4).
export const MAX_INSTANCES = 8000;
export const DEFAULT_BODY_FRAC = 0.72;
export const LOD_BODY_FRAC = 0.8;     // LOD bucket body width — matches chart-render.js LOD_BODY_FRAC so 3D bucket bodies are the SAME on-screen width as 2D

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/** The raw OHLC columns (the displayed series' parallel arrays). */
interface Bars { o: ArrayLike<number>; h: ArrayLike<number>; l: ArrayLike<number>; c: ArrayLike<number>; }

/** The pack input — the stamped plot geometry + the OHLC columns + the per-bar Z-depths. */
interface PackArg {
  bars: Bars;
  viewStart: number; viewEnd: number; padX: number; slot: number;
  yOf: (price: number) => number;       // price→y: PIXEL (makePriceToY) in the legacy pack, or the DATA value
                                        // (priceToValue(price,mode)−vOrigin) in the data-space pack — the caller folds vOrigin in here
  depths: ArrayLike<number>;            // per-bar zFront aligned to [viewStart..viewEnd] (index j = bar viewStart+j — the H1 contract)
  lodK?: number;                        // the 2D decimation factor (1 = raw)
  seriesLen?: number;                   // the full bar count (clamps the last bucket)
  bodyFrac?: number;
  barColors?: ArrayLike<number> | null; // flux `color bars:` per-BAR u32 0xRRGGBBAA column (indexed by DATA bar; LOD reads the bucket's representative bar). null ⇒ every barColor lane stays 0 ⇒ byte-identical.
  maxInstances?: number;                // the stride cap (defaults to MAX_INSTANCES; a test seam)
  packOrigin?: number;                  // DATA-SPACE opt-in: when set, xCenter is the RELATIVE bar (barCentre−packOrigin),
                                        // not the pixel centre; the Viewport's txX folds back padX/viewStart/+0.5/packOrigin.
                                        // Absent ⇒ the legacy PIXEL xCenter (byte-identical). Width/z stay px both ways (step-3 moves width).
  out?: Float32Array;                   // optional reusable buffer (grown if too small)
}

/** The pack output. step = the column stride: K for LOD buckets, the dezoom stride, or 1. */
interface PackResult { data: Float32Array; count: number; capped: boolean; step: number; }

/**
 * The absolute LOD bucket b's bar SPAN at level K over an n-bar series — the SINGLE source of truth for the
 * power-of-two, absolute-index-anchored bucket that chart-render/geometry.js aggregateBarsColumnar draws:
 * lo = max(0, b·K), hi = min(n−1, b·K+K−1). (chart-render/indicator-mips.js keeps the parallel definition for
 * the indicator mip cache; the 3D candle/box/date-label sites all share THIS one — see bucketCentre.)
 */
export function bucketBounds(b: number, K: number, n: number): { lo: number; hi: number } {
  return { lo: Math.max(0, b * K), hi: Math.min(n - 1, b * K + K - 1) };
}

/**
 * Bucket b's FRACTIONAL centre (lo+hi)/2 — the model x the decimated candle box / 3D date label land on (NOT
 * rounded: rounding would shift them +½ bar off the 2D candle buckets). Shared by packBuckets, draw-range's
 * reveal walk, and the 3D time axis so the formula can't drift between them.
 */
export function bucketCentre(b: number, K: number, n: number): number {
  const { lo, hi } = bucketBounds(b, K, n);
  return (lo + hi) / 2;
}

/**
 * The COLUMN slice of a packed source frame the asset-switch morph must capture — the COMMITTED in-view portion
 * of a (possibly Phase-2 reveal-EXTENDED) pack. `last.data` holds one box per DRAWN COLUMN, and columns are STRIDED
 * by `step`: step = K at lodK>1 (one column per absolute-index LOD bucket), step = the extreme-dezoom stride at
 * lodK=1 when the visible bar count exceeds MAX_INSTANCES, else 1 (one column per raw bar). The pack's column k
 * holds bar (drawStart + k·step), so a bar maps to column floor((bar − drawStart) / step). captureMorphTgt packs
 * the COMMITTED window, so the source must offer the SAME committed columns — else morphInstances' right-alignment
 * pairs the revealed-edge columns (and the surplus path collapses in-view ones). No extension (ext spans exactly
 * the committed view) → offset 0, the whole pack. The result is CLAMPED into [0, fullCount] so a pack/stride
 * mismatch can NEVER index past last.data (→ no NaN/garbage morph frame).
 *   coords = the COMMITTED stamped geometry (last.coords); ext = the PACKED (extended) bar range (last.ext);
 *   fullCount = the pack's total column count (last.count); step = the pack's column STRIDE (last.step) — omitted
 *   → derived from coords.lodK (back-compat; that fallback MISSES only the unreachable lodK=1 strided path, but
 *   the clamp keeps even that bounded).
 */
export function morphSrcSlice(
  coords: { viewStart: number; viewEnd: number; lodK?: number } | null | undefined,
  ext: { drawStart: number; drawEnd: number } | null | undefined,
  fullCount: number, step?: number,
): { srcOff: number; srcCount: number } {
  if (!coords || !ext || (ext.drawStart === coords.viewStart && ext.drawEnd === coords.viewEnd)) {
    return { srcOff: 0, srcCount: fullCount };
  }
  const s = step != null && step > 1 ? Math.floor(step) : (coords.lodK != null && coords.lodK > 1 ? Math.floor(coords.lodK) : 1);   // the pack's column stride
  const col = (bar: number) => Math.floor((bar - ext.drawStart) / s);       // bar → pack column (raw bar / LOD bucket / dezoom-stride sample)
  let srcOff = col(coords.viewStart);
  let srcCount = col(coords.viewEnd) - srcOff + 1;
  srcOff = Math.max(0, Math.min(srcOff, fullCount));                // clamp into the buffer — a stride/pack mismatch can never over-run last.data
  srcCount = Math.max(0, Math.min(srcCount, fullCount - srcOff));
  return { srcOff, srcCount };
}

/**
 * MORPH two packed instance streams into one, for the asset-switch candle reflow in 3D (T1). RIGHT-ALIGNED
 * (candle j-from-the-right ↔ j-from-the-right — "the latest N reshape into the new asset's latest N", the same
 * slot correspondence the 2D reflow uses) over n = min(srcCount, tgtCount) candles. Each geometry float glides
 * in world space (the camera projects the lerped result, so the candles flow AND tilt).
 *
 * PER-CANDLE PROGRESS (`prog`): the 2D reflow picks 1 of 63 deck presets per switch, each a distinct
 * staggered/eased wave (see chart/candle-reflow.ts morphProgress3D). When `prog = {p, wp}` is supplied (two
 * arrays indexed LEFT→RIGHT, i.e. by the OUTPUT slot m = n−1−k), output candle m glides by `p[m]` (body x/y +
 * depth) and its wick endpoints by `wp[m]` (the wick-lead secondary motion) — so the 3D candles ripple with the
 * SAME preset the 2D path drew instead of a single linear lockstep. The DIRECTION bit (colour selector) is NOT
 * lerped — it would read as a half-colour mid-flight; it SNAPS when that candle's OWN progress crosses 0.5, so a
 * staggered colour flip travels with the wave. (Shader constraint — the candle shader picks one discrete up/down
 * colour per instance — so it DIFFERS from the 2D morph's gradual back-half crossfade; a sub-perceptual hard flip
 * at one frame.) When `prog` is omitted every candle uses the scalar clock `t` (the original uniform-linear path):
 * an optional back-compat default — the sole production caller (mode3d.renderMorph) always supplies `prog`, so the
 * scalar path is exercised only by the unit tests. Endpoints are identical either way: at gt=0 every p=0 (→ src),
 * at gt=1 every p=1 (→ tgt), so the morph still lands on the seed/settle with no pop.
 *
 * Surplus candles on the longer side (a K>1 ±1-bucket count mismatch, mobile-only) are EXCLUDED here (n = min)
 * and animated separately by morphSurplus + renderer.drawFading (collapse + fade, 2D parity), so this stream is
 * always the MATCHED, fully-opaque candles. Pure; node-tested.
 *   prog = per-output-slot progress (body `p`, wick `wp`); omit for uniform `t`.
 */
export function morphInstances(
  src: ArrayLike<number>, srcCount: number, tgt: ArrayLike<number>, tgtCount: number,
  t: number, out?: Float32Array | null, prog?: { p: ArrayLike<number>; wp: ArrayLike<number> } | null,
): { data: Float32Array; count: number } {
  const n = Math.min(srcCount | 0, tgtCount | 0);
  if (!(n > 0)) return { data: out && out.length ? out : new Float32Array(0), count: 0 };
  const need = n * INSTANCE_FLOATS;
  const data = out && out.length >= need ? out : new Float32Array(need);
  const u = t < 0 ? 0 : t > 1 ? 1 : t;
  const P = prog && prog.p, WP = prog && prog.wp;     // per-candle progress, or null → scalar `u` for all
  // F_BARCOLOR is a u32 — read/write it via Uint32Array views (a float glide/copy would round its 32 bits to f32's 24-bit
  // mantissa / canonicalise a NaN pattern, corrupting the colour). It SNAPS at the candle's midpoint like F_DIR (the shader
  // picks one discrete colour per instance). `data` is always Float32Array-backed → its view is always valid; src/tgt may be
  // plain arrays in unit tests (no barColor there ⇒ 0) → fall back to a numeric `>>> 0` read.
  const du = u32View(data), su = u32View(src), tu = u32View(tgt);
  for (let k = 0; k < n; k++) {
    const m = n - 1 - k;                              // OUTPUT slot, left→right (= the 2D column index for the wave)
    const so = (srcCount - 1 - k) * INSTANCE_FLOATS, to = (tgtCount - 1 - k) * INSTANCE_FLOATS, dOff = m * INSTANCE_FLOATS;
    const pm = P ? P[m] : u;                          // body / x / depth glide
    const wpm = WP ? WP[m] : pm;                      // wick endpoints (lead ahead of the body when the preset opts in)
    for (let f = 0; f < INSTANCE_FLOATS; f++) {
      if (f === F_DIR) { data[dOff + f] = pm < 0.5 ? src[so + f] : tgt[to + f]; continue; }   // colour selector — snap at this candle's own midpoint
      if (f === F_BARCOLOR) { du![dOff + f] = (pm < 0.5 ? (su ? su[so + f] : src[so + f] >>> 0) : (tu ? tu[to + f] : tgt[to + f] >>> 0)) >>> 0; continue; }   // barColor u32 — bit-exact snap
      const e = (f === F_YHIGH || f === F_YLOW) ? wpm : pm;                                    // wick floats ride `wp`, everything else `p`
      data[dOff + f] = src[so + f] + (tgt[to + f] - src[so + f]) * e;                          // geometry — smooth glide
    }
  }
  return { data, count: n };
}

/**
 * Span (max − min) of the first `n` per-candle progress values — the STAGGER a deck preset actually fed
 * the GPU this morph tick (0 = every candle at the same stage = lockstep/uniform; >0 = candles mid-wave at
 * different stages). Summarizes the morphProgress3D buffer that morphInstances consumes; the controller
 * logs its per-tick value so a settle-time reader never races the transient morph state (the same
 * race-free stance as the _lastMorphOvDraws peak). Progress values are eased clamp01 outputs — never NaN
 * in practice; a NaN at p[0] yields a NaN span (visible), later NaNs lose every comparison and are
 * skipped. n ≤ 0 or a missing buffer → 0. Pure; node-tested.
 * @param p  per-candle progress values (only [0, n) is read)
 * @param n  candle count
 */
export function progressSpan(p: ArrayLike<number>, n: number): number {
  if (!p || !(n > 0)) return 0;
  let lo = p[0], hi = p[0];
  for (let m = 1; m < n; m++) {
    const v = p[m];
    if (v < lo) lo = v;
    else if (v > hi) hi = v;
  }
  return hi - lo;
}

/**
 * Build the SURPLUS (oldest, unmatched) candles of a reflow morph as a small instance stream, with their
 * body+wick Y collapsed toward the candle's body centre by `collapseFrac` (0 = the full shape, 1 = a point at
 * the centre). These are the (count − n) OLDEST candles — indices [0, count−n−1], since the matched n that
 * morphInstances lerps are RIGHT-ALIGNED (the newest). x / halfW / z / direction are copied unchanged; only the
 * four Y's collapse (mirrors candle-reflow.js's 2D exit/enter, which lerp top/bot/yh/yl → cy=(top+bot)/2). The
 * caller draws this with a UNIFORM premultiplied alpha (renderer.drawFading) — the whole group shares one fade
 * clock, so a per-instance alpha attribute isn't needed. EXIT: pass the SOURCE buffer, collapseFrac = exitClock,
 * alpha = 1−exitClock. ENTER: pass the TARGET buffer, collapseFrac = 1−enterClock, alpha = enterClock.
 * Pure; node-tested.
 */
export function morphSurplus(
  buf: ArrayLike<number>, count: number, n: number, collapseFrac: number, out?: Float32Array | null,
): { data: Float32Array; count: number } {
  const surplus = (count | 0) - (n | 0);
  if (!(surplus > 0)) return { data: out && out.length ? out : new Float32Array(0), count: 0 };
  const need = surplus * INSTANCE_FLOATS;
  const data = out && out.length >= need ? out : new Float32Array(need);
  const c = collapseFrac < 0 ? 0 : collapseFrac > 1 ? 1 : collapseFrac;
  const du = u32View(data), bu = u32View(buf);   // F_BARCOLOR (u32) copies bit-exact — a float verbatim-copy would round/canonicalise it
  for (let k = 0; k < surplus; k++) {
    const so = k * INSTANCE_FLOATS, dOff = k * INSTANCE_FLOATS;          // the oldest are at the start of the stream
    for (let f = 0; f < INSTANCE_FLOATS; f++) data[dOff + f] = buf[so + f];   // x / halfW / z / thickness / dir verbatim
    du![dOff + F_BARCOLOR] = (bu ? bu[so + F_BARCOLOR] : buf[so + F_BARCOLOR] >>> 0) >>> 0;   // re-write the barColor lane bit-exact (the float copy above rounded it)
    const cy = (buf[so + F_YTOP] + buf[so + F_YBOT]) / 2;               // body centre — the collapse target
    data[dOff + F_YTOP] = buf[so + F_YTOP] + (cy - buf[so + F_YTOP]) * c;
    data[dOff + F_YBOT] = buf[so + F_YBOT] + (cy - buf[so + F_YBOT]) * c;
    data[dOff + F_YHIGH] = buf[so + F_YHIGH] + (cy - buf[so + F_YHIGH]) * c;
    data[dOff + F_YLOW] = buf[so + F_YLOW] + (cy - buf[so + F_YLOW]) * c;
  }
  return { data, count: surplus };
}

/** Min extrusion floor (px) so a ~0-indicator bar still reads as a thin box (no degenerate flat quad
 * z-fighting the plane). Scales with the on-screen body width so dense candles keep a proportional,
 * unobtrusive floor; capped small so it never masks the indicator-driven length. */
function minDepthFor(bw: number): number {
  return clamp(bw * 0.1, 1, 3);
}

/** Write ONE instance's 10 floats at float-offset `off`. `zLen` is the SIGNED extrusion length (px):
 * the box is anchored at z=0 and grows to z=zLen (toward viewer if +, behind if −), with a min floor.
 * Pure; shared by pack + updateLastInstance so the live tick and the full pack can't disagree. */
function writeInstance(
  out: Float32Array, off: number, xCenter: number, bw: number, halfWAttr: number,
  o: number, h: number, l: number, c: number, yOf: (price: number) => number, zLen: number,
): void {
  const L = Number.isFinite(zLen) ? zLen : 0;
  const minD = minDepthFor(bw);   // depth min-floor + the wick floor read the PX body width `bw` (z, not the stored attr)
  // anchor the back at the plane; extrude to L (clamped to at least the min floor in L's direction).
  let zFront, thick;
  if (L >= 0) { zFront = L > minD ? L : minD; thick = zFront; }              // span [0, zFront]
  else { const zBack = L < -minD ? L : -minD; zFront = 0; thick = -zBack; }  // span [zBack, 0]
  out[off + F_XCENTER] = xCenter;
  out[off + F_HALFW] = halfWAttr;   // px half-width (PIXEL pack) OR the bar SPAN (DATA pack — the shader recomputes the px width from sxX)
  out[off + F_YTOP] = yOf(o > c ? o : c);     // max(o,c) → smaller y (top)
  out[off + F_YBOT] = yOf(o < c ? o : c);     // min(o,c)
  out[off + F_YHIGH] = yOf(h);
  out[off + F_YLOW] = yOf(l);
  out[off + F_ZFRONT] = zFront;
  out[off + F_THICK] = thick;
  out[off + F_DIR] = c >= o ? 1 : 0;
  out[off + F_FOLD] = 0;   // intro fold angle — flat by default; only reveal-instances (page/accordion p.fold) sets it ≠0
  out[off + F_BARCOLOR] = 0;   // flux barColor u32 — 0 (na) by default ⇒ the shader uses the up/down colour; the pack overwrites it bit-exact via barColorU32 when a `color bars:` column is present
}

/**
 * Aggregate the visible raw bars into the SAME power-of-two LOD buckets the 2D path draws (lodK = K > 1),
 * and pack one box per bucket. Buckets are ABSOLUTE-index-anchored (bucket b spans [b·K, b·K+K−1]) so they
 * are pan-stable and identical to chart-render/geometry.js aggregateBarsColumnar + buildDisplayBars.
 * Pure; reads the raw o/h/l/c columns directly (no BarStore tag needed → works on any composite series).
 *   step = K (so the live tick re-packs).
 */
function packBuckets(a: PackArg, K: number): PackResult {
  const { bars, viewStart, viewEnd, padX, slot, yOf, depths } = a;
  const bodyFrac = a.bodyFrac != null ? a.bodyFrac : LOD_BODY_FRAC;   // 0.8 = the 2D LOD body fraction (same on-screen width)
  const O = bars.o, H = bars.h, L = bars.l, C = bars.c;
  const n = a.seriesLen != null ? a.seriesLen : (C ? C.length : viewEnd + 1);
  const bStart = Math.floor(viewStart / K), bLast = Math.floor(viewEnd / K);
  const B = bLast - bStart + 1;
  if (!(B > 0)) return { data: new Float32Array(0), count: 0, capped: true, step: K };
  const dlen = depths ? depths.length : 0;
  const data = a.out && a.out.length >= B * INSTANCE_FLOATS ? a.out : new Float32Array(B * INSTANCE_FLOATS);
  const u32 = a.barColors ? new Uint32Array(data.buffer, data.byteOffset, data.length) : null;   // bit-exact barColor writer (once per pack)
  let off = 0;
  // O(visible bars) max-high/min-low scan — same magnitude as the depths build this frame already pays (the
  // 3D full frame is inherently O(visible); it has no transform-only pan). Future: read the shared lod-cache mip.
  for (let bi = 0; bi < B; bi++) {
    const b = bStart + bi;
    const { lo, hi } = bucketBounds(b, K, n);                // the single-source bucket span (shared with draw-range + the 3D axis)
    if (hi < lo) continue;                                   // degenerate (out of data) — skip
    let hh = H[lo], ll = L[lo];                              // aggregate: first-open/max-high/min-low/last-close (= 2D aggregateBarsColumnar)
    for (let i = lo + 1; i <= hi; i++) { if (H[i] > hh) hh = H[i]; if (L[i] < ll) ll = L[i]; }
    const centre = (lo + hi) / 2;                            // fractional bucket centre = the 2D candle x (= bucketCentre(b,K,n))
    const span = hi - lo + 1;
    const bw = clamp(span * slot * bodyFrac, 1, span * slot);
    // depth at the bucket's representative bar (round of the centre). The two EDGE buckets can overhang the view;
    // their depth read clamps into [viewStart,viewEnd] (the depths window) — a ≤K/2-bar deviation vs the 2D
    // overscan read, but those vertices sit at/beyond the clip edges so it's not visible. Body/x/OHLC are exact.
    const j = clamp(Math.round(centre), viewStart, viewEnd) - viewStart;
    const zLen = depths && j >= 0 && j < dlen ? depths[j] : 0;
    const xc = a.packOrigin != null ? centre - a.packOrigin : padX + (centre - viewStart + 0.5) * slot;   // DATA-space (rel bucket centre) or legacy PIXEL
    writeInstance(data, off, xc, bw, a.packOrigin != null ? span : bw / 2, O[lo], hh, ll, C[hi], yOf, zLen);   // DATA: F_HALFW = bar SPAN (shader recomputes width); PIXEL: bw/2
    barColorU32(u32, off, a.barColors, Math.round(centre));   // flux `color bars:` override at the bucket's representative bar (= the SVG barColorAt(round((lo+hi)/2)))
    off += INSTANCE_FLOATS;
  }
  return { data, count: off / INSTANCE_FLOATS, capped: true, step: K };
}

/**
 * Pack the visible window into the instance stream. With lodK > 1 it reproduces the 2D LOD buckets (parity —
 * see file header); otherwise one box per raw bar [viewStart..viewEnd].
 */
export function packInstances(a: PackArg): PackResult {
  const { bars, viewStart, viewEnd, padX, slot, yOf, depths } = a;
  const bodyFrac = a.bodyFrac != null ? a.bodyFrac : DEFAULT_BODY_FRAC;
  const maxInstances = a.maxInstances != null ? a.maxInstances : MAX_INSTANCES;
  const total = viewEnd - viewStart + 1;
  if (!(total > 0) || !(slot > 0)) return { data: new Float32Array(0), count: 0, capped: false, step: 1 };
  const K = a.lodK != null && a.lodK > 1 ? Math.floor(a.lodK) : 1;
  if (K > 1) return packBuckets(a, K);                        // LOD: aggregate into the 2D buckets (parity)
  const step = total > maxInstances ? Math.ceil(total / maxInstances) : 1;
  const count = step === 1 ? total : Math.ceil(total / step);
  // when capped we widen each kept box to tile its stride (else extreme-dezoom samples leave gaps)
  const effSlot = slot * step;
  const bw = clamp(effSlot * bodyFrac, 1, effSlot);
  const need = count * INSTANCE_FLOATS;
  const data = a.out && a.out.length >= need ? a.out : new Float32Array(need);
  const u32 = a.barColors ? new Uint32Array(data.buffer, data.byteOffset, data.length) : null;   // bit-exact barColor writer (once per pack)
  let off = 0;
  for (let k = 0; k < count; k++) {
    const i = viewStart + k * step;
    // PIXEL centre (legacy) kept byte-exact in the else branch; DATA-space (a.packOrigin set) = the relative bar
    // centre, stride-aware (a strided box spans `step` bars). The Viewport's txX folds padX/viewStart/+0.5/packOrigin.
    const xCenter = a.packOrigin != null
      ? i + (step > 1 ? (step - 1) * 0.5 : 0) - a.packOrigin
      : padX + (i - viewStart + 0.5) * slot + (step > 1 ? ((step - 1) * 0.5) * slot : 0);
    const j = i - viewStart;
    const zLen = depths && j < depths.length ? depths[j] : 0;
    writeInstance(data, off, xCenter, bw, a.packOrigin != null ? step : bw / 2, bars.o[i], bars.h[i], bars.l[i], bars.c[i], yOf, zLen);   // DATA: F_HALFW = step (bar span); PIXEL: bw/2
    barColorU32(u32, off, a.barColors, i);   // flux `color bars:` override (bar i; na → lane stays 0 = default up/down)
    off += INSTANCE_FLOATS;
  }
  return { data, count, capped: step > 1, step };
}

/**
 * Rewrite the LAST instance in place (the live/forming bar) — O(1), for a live tick (bufferSubData
 * at (count−1)·stride). Uses the SAME geometry as packInstances for bar `barIdx` (the displayed
 * series' last bar). Returns the float-offset written (for the caller's bufferSubData range).
 *   zLen = the SIGNED extrusion length (px) for the forming bar (depthScale·chartH·normalizeValue).
 *   Returns the float offset of the rewritten instance, or −1 if out of range.
 */
export function updateLastInstance(a: {
  data: Float32Array; count: number; bars: Bars; barIdx: number; viewStart: number; viewEnd: number;
  padX: number; slot: number; yOf: (p: number) => number; zLen: number; bodyFrac?: number; step?: number; packOrigin?: number;
  barColors?: ArrayLike<number> | null;   // re-gather the forming bar's flux `color bars:` override (it can flip intra-bar when the formula reads close)
}): number {
  const { data, count, bars, barIdx, viewStart, viewEnd, padX, slot, yOf, zLen } = a;
  // guard BOTH ends: a forming bar scrolled left of viewStart OR right of viewEnd must NOT overwrite
  // the last visible instance with off-screen OHLC (the caller full-re-packs when the view moved).
  if (!(count > 0) || barIdx < viewStart || (viewEnd != null && barIdx > viewEnd)) return -1;
  const step = a.step || 1;
  const bodyFrac = a.bodyFrac != null ? a.bodyFrac : DEFAULT_BODY_FRAC;
  const effSlot = slot * step;
  const bw = clamp(effSlot * bodyFrac, 1, effSlot);
  const off = (count - 1) * INSTANCE_FLOATS;
  const xCenter = a.packOrigin != null
    ? barIdx + (step > 1 ? (step - 1) * 0.5 : 0) - a.packOrigin
    : padX + (barIdx - viewStart + 0.5) * slot + (step > 1 ? ((step - 1) * 0.5) * slot : 0);
  writeInstance(data, off, xCenter, bw, a.packOrigin != null ? step : bw / 2, bars.o[barIdx], bars.h[barIdx], bars.l[barIdx], bars.c[barIdx], yOf, zLen);   // DATA: F_HALFW = step; PIXEL: bw/2
  barColorU32(a.barColors ? u32View(data) : null, off, a.barColors, barIdx);   // re-apply the forming bar's flux barColor (writeInstance reset it to 0)
  return off;
}

/**
 * Bake a DATA-space instance stream (xCenter = relative bar, y* = relative value) back to PIXELS through a
 * Viewport affine (xCenter ← sxX·x+txX, each y ← syY·v+tyY), copying halfW / z / thickness / direction / fold
 * verbatim. The asset-switch MORPH lerps two assets' candles, which only composes in a COMMON space; rather than
 * lerp data-space coords across two different (packOrigin, vOrigin), it bakes the cached committed frame to pixels
 * here (and packs the target in pixels), lerps in PIXELS as before, and draws with an IDENTITY Viewport — so the
 * reflow stays sub-pixel from the old pixel reflow (≤1 f32 ULP) while the steady-state pack is data-space. Reproduces the pixel pack to ≤1 ULP
 * (pinned in instance-buffer.test.mjs). Pure; reuses `out` when big enough.
 *   vp = a Viewport's scalars { sxX, txX, syY, tyY }.
 */
export function viewportBake(
  src: ArrayLike<number>, count: number,
  vp: { sxX: number; txX: number; syY: number; tyY: number }, bodyFrac?: number | null, out?: Float32Array | null,
): { data: Float32Array; count: number } {
  const n = count | 0;
  if (!(n > 0)) return { data: out && out.length ? out : new Float32Array(0), count: 0 };
  const need = n * INSTANCE_FLOATS;
  const data = out && out.length >= need ? out : new Float32Array(need);
  const { sxX, txX, syY, tyY } = vp;
  const du = u32View(data), su = u32View(src);   // F_BARCOLOR (u32) rides verbatim — copy it bit-exact (the float loop below would round/canonicalise it)
  for (let k = 0; k < n; k++) {
    const o = k * INSTANCE_FLOATS;
    for (let f = 0; f < INSTANCE_FLOATS; f++) data[o + f] = src[o + f];   // z / thickness / direction / fold verbatim
    du![o + F_BARCOLOR] = (su ? su[o + F_BARCOLOR] : src[o + F_BARCOLOR] >>> 0) >>> 0;   // re-write the barColor lane bit-exact
    data[o + F_XCENTER] = sxX * src[o + F_XCENTER] + txX;                 // relative bar → pixel x
    data[o + F_YTOP] = syY * src[o + F_YTOP] + tyY;                       // relative value → pixel y (×4)
    data[o + F_YBOT] = syY * src[o + F_YBOT] + tyY;
    data[o + F_YHIGH] = syY * src[o + F_YHIGH] + tyY;
    data[o + F_YLOW] = syY * src[o + F_YLOW] + tyY;
    // F_HALFW: a SHADER-WIDTH data pack stores the bar SPAN, not px (the shader recomputes the width from sxX). The
    // morph draws an IDENTITY viewport (widthMode 0), so bake the px half-width HERE — the SAME clamp packInstances/
    // packBuckets do — using this pack's slot (= sxX) + bodyFrac. (bodyFrac null = a legacy px-halfW pack → verbatim.)
    if (bodyFrac != null) { const spanPx = src[o + F_HALFW] * sxX; data[o + F_HALFW] = clamp(spanPx * bodyFrac, 1, spanPx) / 2; }
  }
  return { data, count: n };
}
