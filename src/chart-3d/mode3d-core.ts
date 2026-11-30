// src/chart-3d/mode3d-core.ts — the PURE logic of the 3D mode controller, split out of mode3d.js so the
// risky parts (Z-source resolution, the H1 window alignment, normalization windowing, instance prep)
// are exhaustively node-testable while mode3d.js stays thin browser glue (canvas/GL/rAF, verified live).
//
// A Z-source DESCRIPTOR is one of:
//   { id:'volume', label:'Volume', kind:'volume' }
//   { id:instSeriesKey(key,name), label, kind:'instance', key, name, type }
// `id` doubles as the engine series key for instances (= instSeriesKey(key,name)).

import { bucketCentre, LOD_BODY_FRAC } from '../chart-render/instance-buffer.ts';
import { pickRepresentation } from '../chart-render/representations.ts';
import type { CandleRenderFrame, CandleRenderScope } from '../chart-render/candle-representation.ts';
import { autoNormMode, computeExtrema, buildDepths, NORM_UNSIGNED } from './z-source.ts';
import { makeViewport, bandCentre } from './viewport.ts';
import { priceToValue } from '../chart-render/price-scale.ts';

export const VOLUME_SOURCE = Object.freeze({ id: 'volume', label: 'Volume', kind: 'volume' });

// The synthetic engine instance key the HIDDEN depth-only indicator is mirrored under (a registry-kind
// Z source not on the chart). indicators-host.setDepthZSource(type, DEPTH_KEY) registers it; its output
// series are keyed instSeriesKey(DEPTH_KEY, name) — which is exactly descriptor.engineKey below.
export const DEPTH_KEY = '__z3d';
// registry ids that produce nonsense as a scalar depth (categorical ribbon / sparse pivots / structural).
const CATALOG_EXCLUDE = new Set(['chopZone', 'zigzag', 'volumeProfile']);
const isScalarSeries = (s: any) => !s.type || s.type === 'line' || s.type === 'histogram';

/**
 * Build the Z-source picker list: Volume first, then every active instance's series, then the REST of the
 * sensible registry (pane-scale oscillators/volatility/volume NOT on the chart — kind:'registry', computed
 * on demand via a hidden engine spec). Overlays (price-level MAs/bands) + sparse/categorical series are
 * excluded (they don't read as a magnitude depth). Drives the picker UI (active vs catalog optgroups).
 * @param {Array<{key:string,type:string,visible?:boolean}>} instances  from ChartInternal.listInstances()
 * @param {(type:string)=>({series?:{name:string,type?:string}[], passthrough?:boolean, mode?:string, label?:string}|null)} registryOf
 * @param {(key:string,name:string)=>string} instSeriesKey
 * @param {(inst:*)=>string} [labelOf]  human label for an instance (else its key)
 * @param {string[]} [allIds]  every registry id (window.Indicators.INDICATOR_IDS) — enables the catalog
 * @returns {Array<{id:string,label:string,kind:string,key?:string,name?:string,type?:string,paneHidden?:boolean,catalog?:boolean,engineKey?:string}>}
 */
export function listZSources(instances: any[], registryOf: (type: string) => any, instSeriesKey: (key: string, name: string) => string, labelOf?: (inst: any) => string, allIds?: string[]) {
  const out: any[] = [{ ...VOLUME_SOURCE }];
  for (const inst of (instances || [])) {
    const def = registryOf(inst.type);
    // skip PASSTHROUGH indicators (volume): the engine never serves them (zSeries would be empty) and
    // they duplicate the special Volume source above.
    if (!def || def.passthrough) continue;
    const seriesList = (def.series && def.series.length) ? def.series : [{ name: inst.type }];
    const base = (labelOf && labelOf(inst)) || inst.key;
    // a user-hidden instance still computes a Z series; flag it so the picker can tag it "(pane masqué)"
    // (H12) — picking depth from an indicator you can't see is the exact confusion the tag prevents.
    const paneHidden = inst.visible === false;
    for (const s of seriesList) {
      out.push({
        id: instSeriesKey(inst.key, s.name),
        label: seriesList.length > 1 ? `${base} · ${s.name}` : base,
        kind: 'instance', key: inst.key, name: s.name, type: inst.type, paneHidden,
      });
    }
  }
  // ── the catalog: every sensible registry indicator NOT already on the chart ──
  const activeTypes = new Set((instances || []).map((i: any) => i.type));
  for (const type of (allIds || [])) {
    if (activeTypes.has(type) || CATALOG_EXCLUDE.has(type)) continue;
    const def = registryOf(type);
    if (!def || def.passthrough || def.mode !== 'pane') continue;   // pane scalars only (overlays = price level)
    const scalar = ((def.series && def.series.length) ? def.series : [{ name: type, type: 'line' }]).filter(isScalarSeries);
    for (const s of scalar) {
      out.push({
        id: 'reg:' + type + ':' + s.name,
        label: (def.label || type) + (scalar.length > 1 ? ' · ' + s.name : ''),
        kind: 'registry', type, name: s.name,
        engineKey: instSeriesKey(DEPTH_KEY, s.name), catalog: true,
      });
    }
  }
  return out;
}

/** Auto normalization mode for a descriptor (volume/unknown → unsigned; else from the registry). */
export function autoModeFor(descriptor: any, registryOf: (type: string) => any) {
  if (!descriptor || descriptor.kind === 'volume') return NORM_UNSIGNED;
  return autoNormMode(registryOf ? registryOf(descriptor.type) : null);
}

/** The registry paneRange for a bounded instance/registry descriptor (RSI 0–100…), else null. */
export function paneRangeFor(descriptor: any, registryOf: (type: string) => any) {
  if (!descriptor || (descriptor.kind !== 'instance' && descriptor.kind !== 'registry') || !registryOf) return null;
  const def = registryOf(descriptor.type);
  return def && Array.isArray(def.paneRange) ? def.paneRange : null;
}

/**
 * Pull the per-bar Z values for the window [a,b]. THE H1 CONTRACT: a,b are the rendered window, so
 * the returned array is aligned `values[i] ↔ bar a+i`. Volume reads the bar-store column directly
 * (it is passthrough, never in the indicator engine); an instance reads the host's zSeries() (which
 * itself re-asserts the length, returning ok=false on any mismatch).
 * @returns {{ values: ArrayLike<number>|null, ok: boolean }}
 */
export function windowValues(descriptor: any, series: any, a: number, b: number, zSeries: any) {
  if (!descriptor || !series || !(b >= a)) return { values: null, ok: false };
  if (descriptor.kind === 'volume') {
    const vol = series.bars && series.bars.vol;
    if (!vol || b >= vol.length || a < 0) return { values: null, ok: false };
    return { values: vol.subarray ? vol.subarray(a, b + 1) : Array.prototype.slice.call(vol, a, b + 1), ok: true };
  }
  if (typeof zSeries !== 'function') return { values: null, ok: false };
  // an active instance reads its own engine key; a registry (catalog) source reads the hidden depth spec's
  // key (instSeriesKey(DEPTH_KEY,name), precomputed as descriptor.engineKey). Both go through the same pull.
  const key = descriptor.kind === 'registry' ? descriptor.engineKey : descriptor.id;
  const r = zSeries([key], a, b);
  if (!r || !r.ok || !r.cols || !r.cols[key]) return { values: null, ok: false };
  return { values: r.cols[key], ok: true };
}

/** #14a — the def-level CAUSAL display offset (`def.offset`, flux §3.2.6 rule 6): bar i draws at
 * column i+offset (SIGNED — <0 draws into the past). The 2D host consumes it raw at the emit site
 * (indicators-host :996, validated integer ±MAX_OFFSET_BARS at the flux lowering); the GPU twins
 * truncate (|0) + clamp ±500 like constShift/xShiftConst — DELIBERATE: a data-driven registry def
 * isn't lowering-validated, and the GPU surfaces shift an INDEX (a fractional offset would produce
 * NaN reads and vanish the line, worse than the 2D's accidental fractional-pixel shift; every real
 * producer emits integers, where the two consumptions agree exactly). 0/absent/non-finite → 0
 * (byte-identical no-offset path). */
export function defOffsetOf(def: any): number {
  const v = Number(def && def.offset) | 0;
  return v ? Math.max(-500, Math.min(500, v)) : 0;
}


/**
 * #14a — the pane twins' SOURCE window under def.offset (the collectPaneDraws seam, extracted PURE so the
 * formula is node-pinned — revue A round-5 F2). [pa..pb] = the RAW view ± the Kdraw margin, SHIFTED by −off,
 * THEN clamped to the data (shift-then-clamp — round-4: clamping the display margin first amputated the walk
 * primer / the last bucket's true representative at the data edges). `seedStart` = the histogram pull's left
 * edge: under offset it snaps to the PRIMER bucket's boundary (floor(pa/K)·K − 1) so the primer's
 * representative read (round(bucketCentre) ≥ bucket lo) is NEVER window-clamped — round-5 F1: a late-in-bucket
 * pa (off ≢ 0 mod K) otherwise hands the next (visible) bucket a wrong `prev` → bright/dark flip vs the 2D.
 * off=0 collapses byte-for-byte to the historical drawStart/drawEnd/seedStart (view±margin then data-clamp IS
 * the caller's line-643 formula; pa is bucket-aligned there so the snap would be inert — gated anyway).
 * Returns null when the whole shifted window is off the data (the 2D draws nothing there either).
 */
export function paneSourceWindow(viewStart: number, viewEnd: number, margin: number, off: number, n: number, lodK: number): { pa: number; pb: number; seedStart: number } | null {
  const pa = Math.max(0, (viewStart - margin) - off), pb = Math.min(n - 1, (viewEnd + margin) - off);
  if (pb < pa) return null;
  const K = lodK > 1 ? Math.floor(lodK) : 1;
  const seedStart = off ? Math.max(0, Math.floor(pa / K) * K - 1) : Math.max(0, pa - 1);
  return { pa, pb, seedStart };
}

/**
 * Compute the normalization extrema for a descriptor over either the whole loaded series (anchored —
 * stable depth while scrolling) or the visible window. Returns null on degenerate/unavailable data
 * (→ a flat plane).
 * @param {{descriptor:*, series:*, mode:string, paneRange:number[]|null, normWindow:'anchored'|'visible',
 *          a:number, b:number, n:number, zSeries:Function}} o
 */
export function resolveExtrema(o: any) {
  const { descriptor, series, mode, paneRange, normWindow, n, zSeries } = o;
  const lo = normWindow === 'visible' ? o.a : 0;
  const hi = normWindow === 'visible' ? o.b : n - 1;
  const { values, ok } = windowValues(descriptor, series, lo, hi, zSeries);
  if (!ok) return null;
  return computeExtrema(values, (mode as 'signed' | 'bounded' | 'unsigned'), paneRange);
}

/**
 * The candle price band [priceMin,priceMax] (in SCALE space — log values for log mode) for a Phase-2 reveal-
 * EXTENDED bar range. The reveal exposes bars at OTHER price levels (an asset's history drifts), and the candle
 * pack normalizes Y by the COMMITTED band — so a revealed bar above/below it clips off the plot (invisible). This
 * expands the band TOWARD the revealed bars' extent so they show, BOUNDED to `margin`·committedSpan per side so
 * the in-view candles don't shrink to nothing (the user-chosen "gentle zoom"). No revealed bar outside the
 * committed band (or no extension) → returns the committed band UNCHANGED (so β=0 / no reveal is pixel-identical).
 * @param {number} cMin committed priceMin (scale space) @param {number} cMax committed priceMax (scale space)
 * @param {number} drawStart @param {number} drawEnd  the EXTENDED bar range
 * @param {ArrayLike<number>} low @param {ArrayLike<number>} high  raw per-bar low/high (price)
 * @param {string} mode 'log'|'linear'  @param {number} margin  per-side cap, as a fraction of the committed span
 * @returns {{priceMin:number, priceMax:number}}
 */
export function revealPriceRange(cMin: number, cMax: number, drawStart: number, drawEnd: number, low: ArrayLike<number>, high: ArrayLike<number>, mode: string, margin: number) {
  if (!low || !high || !(drawEnd >= drawStart) || !(cMax > cMin)) return { priceMin: cMin, priceMax: cMax };
  const fwd = mode === 'log' ? Math.log : (v: number) => v;   // percent joins linear (identity); only log maps through Math.log
  let lo = cMin, hi = cMax;
  for (let i = drawStart; i <= drawEnd; i++) {
    const sl = fwd(low[i]); if (Number.isFinite(sl) && sl < lo) lo = sl;
    const sh = fwd(high[i]); if (Number.isFinite(sh) && sh > hi) hi = sh;
  }
  if (lo >= cMin && hi <= cMax) return { priceMin: cMin, priceMax: cMax };   // revealed bars fit the committed band → no change
  const cap = margin * (cMax - cMin);
  return { priceMin: Math.max(lo, cMin - cap), priceMax: Math.min(hi, cMax + cap) };
}

/**
 * Build the instance stream for one frame: pull the visible window, normalize to depths, pack.
 * Pure — the candle stream flows through pickRepresentation(o.seriesType).renderPrimitive (B1-c). A null/short
 * window or null extrema yields flat (z=0) depths, so the boxes still render on the plane.
 * Pass `values` (a pre-pulled window array, or null) to skip the internal pull — the controller does
 * this in visible-normalization mode where it already pulled the window to compute the extrema (one
 * pull per frame, never two). Omit `values` entirely (anchored mode) and the pull happens here.
 * @param {{coords:*, series:*, descriptor:*, extrema:*, depthScale:number, zSeries:Function,
 *          scaleMode:string, values?:ArrayLike<number>|null, seriesType?:string}} o
 * @returns {{ data:Float32Array, count:number, capped:boolean, step:number }}
 */
/**
 * Build the per-pane Viewport affine from chart coords. The rebase ORIGINS (packOrigin, vOrigin) are FIXED at
 * pack time and HELD across pan / zoom / autoscale (viewport.ts doctrine: re-base only on a re-pack) — so a
 * cached frame's buffer (xRel = bar − packOrigin, vRel = value − vOrigin) stays valid while the band / slot
 * move; only the affine scalars change. Pass `origins` (a prior Viewport's {packOrigin, vOrigin}) to REBUILD
 * the vp for a fast-path redraw that REUSES that buffer (step 3); pass null on a fresh full pack (origins = the
 * current view: packOrigin = viewStart, vOrigin = band centre). Returns null on degenerate geometry (the caller
 * falls back to the legacy PIXEL pack). Shared by buildFrameInstances + the step-3 fast path so the two can't
 * disagree on the affine the candle/overlay buffers were packed against.
 */
/** The reused per-morph OHLC lerp columns (DP-3 T2.4 Phase B) — grown as the series grows, never per-tick alloc'd. */
export interface OhlcLerpScratch { o: Float64Array; h: Float64Array; l: Float64Array; c: Float64Array; }

/**
 * DP-3 T2.4 Phase B (the DATA axis of the unified type morph) — lerp the four OHLC geometry columns of
 * `from` toward `to` at `blend`, into a reused scratch, and return a display-series view that carries TO's
 * metadata (length/vol/tf/stamps — so blend→1 converges on the committed store) over the lerped bars.
 * The two-product form `f·(1−b) + t·b` is EXACT at both endpoints (blend 0 ⇒ from's bytes, blend 1 ⇒ to's
 * bytes — `f + (t−f)·1` would not be), so the morph's first frame reproduces the pre-switch values and the
 * settle frame is bit-equal to the steady committed pack. NaN holes in EITHER store propagate (a NaN mid-morph
 * bar — buildFrameInstances/candleRenderPrimitive already skip non-finite bars). Misaligned stores (a length
 * mismatch — no same-asset type switch produces one; a safety net only) return null: the caller draws the
 * committed series unmorphed. Pure; node-tested (matrix + metamorphic).
 */
export function lerpOhlcSeries(from: any, to: any, blend: number, scratch: OhlcLerpScratch | null): { series: any; scratch: OhlcLerpScratch } | null {
  if (!from || !from.bars || !to || !to.bars || from.length !== to.length || !(to.length > 0)) return null;
  const n = to.length | 0;
  let s = scratch;
  if (!s || s.o.length < n) s = { o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n) };
  const fb = from.bars, tb = to.bars;
  const fo = fb.o, fh = fb.h, fl = fb.l, fc = fb.c, tOpen = tb.o, tHigh = tb.h, tLow = tb.l, tClose = tb.c;
  const w = 1 - blend;
  for (let i = 0; i < n; i++) {
    s.o[i] = fo[i] * w + tOpen[i] * blend;
    s.h[i] = fh[i] * w + tHigh[i] * blend;
    s.l[i] = fl[i] * w + tLow[i] * blend;
    s.c[i] = fc[i] * w + tClose[i] * blend;
  }
  // TO's wrapper + bar-store metadata (length, vol, live stamps…) over the lerped geometry columns. The scratch
  // may be LONGER than n (a shrunk series reuses a grown scratch) — every consumer bounds by series.length/seriesLen.
  return { series: { ...to, bars: { ...tb, o: s.o, h: s.h, l: s.l, c: s.c } }, scratch: s };
}

/**
 * True iff two stamped-geometry records describe the SAME packed instances UP TO the price band — i.e. the bars,
 * zoom (slot), LOD factor, pads and surface size are identical, but priceMin/priceMax MAY differ. A pure
 * autoscale-Y (the band moved, the view/zoom/LOD did not) satisfies samePack but NOT sameGeom: it's absorbed by
 * rebuilding the vp's Y transform around the cached vOrigin (the data-space buffers are band-independent), so it
 * needs NO re-pack (step 3 fast path). NB priceMin/priceMax are DELIBERATELY excluded here (sameGeom keeps them);
 * an indicator toggle leaves the band UNCHANGED (the band is candle-driven), so "samePack && band changed" can't
 * be a stale-overlay indicator toggle — it's an autoscale-Y. Any view/zoom/LOD/size change ⇒ false ⇒ re-pack.
 */
export function samePack(a: any, b: any) {
  return !!a && !!b
    && a.viewStart === b.viewStart && a.viewEnd === b.viewEnd
    && a.padX === b.padX && a.padR === b.padR && a.padT === b.padT && a.chartH === b.chartH
    && a.slot === b.slot && a.cw === b.cw && a.ch === b.ch
    && a.lodK === b.lodK;
}

/**
 * The HORIZONTAL OVERSCAN range (step-3 pan/zoom): widen [viewStart, viewEnd] by `margin` bars each side, clamped
 * to the data edges [0, seriesLen−1] AND to a `maxInstances` budget (so the widened pack never strides the in-view
 * bars → packInstances stays 1:1 → committed view byte-identical). Packing this range (instead of just the view)
 * lets a later pan/zoom WITHIN the margin reuse the cached buffer (only the vp's X rebuilds) — the scissor hides the
 * off-view margin bars. The budget is split per side after clamping to each data edge. Pure; node-tested.
 */
export function overscanRange(coords: any, seriesLen: number, margin: number, maxInstances: number) {
  const { viewStart, viewEnd } = coords;
  if (!(seriesLen > 0) || !(viewEnd >= viewStart)) return { drawStart: viewStart, drawEnd: viewEnd };
  const m = Math.max(0, margin | 0);
  const cap = maxInstances > 0 ? maxInstances : Infinity;
  const headroom = Math.max(0, cap - (viewEnd - viewStart + 1));           // extra bars the pack may hold beyond the view
  const left = Math.min(m, viewStart, Math.ceil(headroom / 2));            // clamp to the data edge + half the headroom
  const right = Math.min(m, seriesLen - 1 - viewEnd, headroom - left);     // clamp to the data edge + the remaining headroom
  return { drawStart: viewStart - left, drawEnd: viewEnd + right };
}

/**
 * True iff the cached pack (its committed `last.coords` + packed range `last.packRange = {renderStart, renderEnd}`)
 * can serve the CURRENT committed `coords` by only rebuilding the Viewport — i.e. the plot geometry is unchanged
 * (sameGeom MINUS viewStart/viewEnd — a PAN moves the view — MINUS slot — a ZOOM-X rescales the view — MINUS
 * priceMin/priceMax — autoscale moves the band) AND the current view sits INSIDE the cached packed range (the
 * buffer covers every visible bar). Generalises samePack (which required the EXACT view): samePack ⊂ samePackX
 * (an unmoved view is trivially ⊆ its own pack).
 *
 * WHY slot is EXCLUDED (the step-3 zoom-X reuse): the data-space pack is SLOT-INDEPENDENT — the candle buffer
 * stores xCenter = bar − packOrigin (bar units) and F_HALFW = the bar SPAN (the shader recomputes the px width
 * from sxX = slot), and every overlay is data-space too (x = bar − packOrigin, mapped by the vp). So a zoom that
 * keeps the SAME bars at the SAME lodK only rescales the affine (new sxX = slot, new txX) — exactly what the vp
 * rebuild does — with NO re-pack, just like a pan only retranslates it. The candle DEPTH floor (minDepthFor) was
 * baked at the pack-time slot and goes slightly stale on a zoom-without-re-pack, but zoom-X reuse is β=0-only and
 * depth ×depthFactor(0)=0 there → invisible (memory: "z, not width"). lodK STAYS in the predicate: a zoom that
 * crosses an LOD bucket boundary changes the bucket SET (different geometry) → must re-pack. (And lodK=1 ⟹ step=1
 * in any realistic chart — lodStep decimates once visibleBars > chartW/2, so a slot-strided lodK=1 pack would need
 * chartW > 16000px; the buffer is thus per-bar/per-bucket and genuinely slot-independent whenever lodK matches.)
 * Any LOD / size / pad change, or a view that escapes the packed range, ⇒ false ⇒ re-pack.
 */
export function samePackX(coords: any, last: any) {
  if (!coords || !last || !last.coords || !last.packRange) return false;
  const b = last.coords;
  if (!(coords.padX === b.padX && coords.padR === b.padR && coords.padT === b.padT && coords.chartH === b.chartH
        && coords.cw === b.cw && coords.ch === b.ch && coords.lodK === b.lodK)) return false;
  return coords.viewStart >= last.packRange.renderStart && coords.viewEnd <= last.packRange.renderEnd;
}

export function buildViewport(coords: any, origins: { packOrigin: number; vOrigin: number } | null) {
  const { viewStart, padX, padT, chartH, priceMin, priceMax, slot } = coords;
  const packOrigin = origins ? origins.packOrigin : viewStart;
  const vOrigin = origins ? origins.vOrigin : bandCentre(priceMin, priceMax);
  return makeViewport({ viewStart, slot, padX, packOrigin }, { vMin: priceMin, vMax: priceMax, padT, chartH, vOrigin });
}

/** The 2D oscillator pane's per-edge breathing room (indicators-host.ts pane yOf): the band maps into the
 *  rect INSET by this on the top AND bottom — i.e. [top+INSET, top+h−INSET], a usable height of h−2·INSET. */
export const PANE_INSET = 4;

/**
 * Build a SUB-PANE's data-space Viewport (étape 5). The X side is SHARED with the candle pack byte-for-byte —
 * sub-panes ride the SAME x axis, so {viewStart, slot, padX, packOrigin} are identical → the step-3 X machinery
 * (samePackX zoom-X reuse, overscan pan reuse, slot-independent buffers) applies UNCHANGED. The Y side is the
 * pane's OWN band mapped into its inset rect: fold the 4px inset INTO the rect (padT = top+INSET, chartH =
 * h−2·INSET) so `makeViewport` reproduces the 2D pane `yOf` EXACTLY (derived in docs/DESIGN-etape5-subpanes.md):
 *   fixed → band [rLo, rHi] · auto-minmax → [lo, hi] · auto-absmax → [−absMax, +absMax] (panes are LINEAR raw units).
 * `origins` (a prior pane Viewport's {packOrigin, vOrigin}) → REBUILD for a fast-path redraw (pan/zoom/per-pane
 * autoscale-Y reuse); null → fresh pack (packOrigin = viewStart, vOrigin = band centre). Returns null on degenerate
 * geometry (slot ≤ 0 / inverted-or-empty band / h ≤ 2·INSET / non-finite) — the caller skips that pane's GPU draw
 * and leaves its 2D SVG. PURE, node-tested (byte-parity vs the 2D pane yOf). `coords` supplies only the X axis.
 */
export function buildPaneViewport(
  coords: { viewStart: number; padX: number; slot: number },
  pane: { vMin: number; vMax: number; top: number; h: number },
  origins: { packOrigin: number; vOrigin: number } | null,
) {
  const { viewStart, padX, slot } = coords;
  const { vMin, vMax, top, h } = pane;
  // Explicit degenerate guards (the pane band/rect come from the host's per-window scan, which CAN degenerate —
  // an all-NaN window, a flat series, a too-short pane). REDUNDANT with makeViewport → makeYTransform (which
  // already rejects vMax ≤ vMin incl. NaN, chartH ≤ 0, and non-finite inputs — y-transform.ts:54-56), kept to
  // make the pane contract explicit at this boundary and give a clean early null. → null = skip this pane's GPU draw.
  if (!(slot > 0) || !(vMax > vMin) || !(h - 2 * PANE_INSET > 0) || !Number.isFinite(top)) return null;
  const packOrigin = origins ? origins.packOrigin : viewStart;
  const vOrigin = origins ? origins.vOrigin : bandCentre(vMin, vMax);
  return makeViewport({ viewStart, slot, padX, packOrigin }, { vMin, vMax, padT: top + PANE_INSET, chartH: h - 2 * PANE_INSET, vOrigin });
}

/**
 * Étape 5 S3: build a SUB-PANE LINE's DATA-space segments (a polyline, broken at gaps) — byte-parity with the 2D
 * pane line (indicators-host `linePath` → `encodeMultiRel`). For each DRAWN COLUMN over [drawStart, drawEnd] (a raw
 * bar at lodK=1, an absolute-index LOD bucket at lodK>1 — the SAME columns the candle pack draws), read the column's
 * REPRESENTATIVE value: the 2D mip is `arr[round(bucketCentre)]` (NOT a min/max aggregate — indicator-mips.ts), so
 * reading the raw value at `round(centre)` is BIT-IDENTICAL to the 2D, at lodK=1 AND under LOD. The representative
 * bar is clamped into the pulled window (the 2D edge-bucket clamp); a non-finite value BREAKS the polyline (matching
 * `encodeMultiRel`'s gap handling — a sub-segment needs ≥2 points). Emits each point as `(centre − packOrigin,
 * value − vOrigin, ds=0)`: the pane Viewport (buildPaneViewport) maps it → (the shared candle x, the pane yOf) in the
 * shader; drawn FLAT (ds=0, like bandEdges) and scissored to the pane rect. PURE, node-tested.
 *   `values` = the raw per-bar pane values; `values[i] ↔ bar (valuesStart + i)`. `packOrigin`/`vOrigin` = the pane vp's.
 * NB the 2D `yOf` clamps the projected y to [top−2h, top+3h]; NOT replicated here because in-band oscillator values
 * (RSI ∈ [0,100]; an auto-* band = the visible min/max) never reach that clamp — out-of-band edge cases are an S5
 * refinement (the per-pane scissor already hides anything beyond the rect).
 */
export function buildPaneLineSegments(
  drawStart: number, drawEnd: number, lodK: number, seriesLen: number,
  values: ArrayLike<number>, valuesStart: number, packOrigin: number, vOrigin: number,
): number[][] {
  const K = lodK > 1 ? Math.floor(lodK) : 1;
  const segments: number[][] = [];
  let cur: number[] = [];
  const lastIdx = values.length - 1;
  const cStart = Math.floor(drawStart / K), cEnd = Math.floor(drawEnd / K);
  for (let c = cStart; c <= cEnd; c++) {
    const centre = K === 1 ? c : bucketCentre(c, K, seriesLen);
    // the representative bar (round of the fractional centre), CLAMPED into the pulled window [valuesStart, last] —
    // the 2D mip read; the ≤K/2-bar deviation at the two EDGE buckets sits at/beyond the scissor, so it's hidden.
    const bar = Math.min(valuesStart + lastIdx, Math.max(valuesStart, Math.round(centre)));
    const value = values[bar - valuesStart];
    if (Number.isFinite(value)) cur.push(centre - packOrigin, value - vOrigin, 0);
    else { if (cur.length >= 6) segments.push(cur); cur = []; }   // gap → break (a drawable sub-segment needs ≥2 points = 6 floats)
  }
  if (cur.length >= 6) segments.push(cur);
  return segments;
}

/**
 * Étape 5 S4 → P2 (M1): build a SUB-PANE HISTOGRAM's bars (MACD-hist / AO) as DATA-space P2 COLUMNS, grouped by shade —
 * byte-parity with the 2D pane histogram (indicators-host `:1284-1315`). Each non-zero column becomes a BOX spanning
 * `[yA=baseline(value 0), yB=value]` at `xCenter`; drawn via the P2 column program (`drawColumn` / `kind:'column'`),
 * whose flat β=0 front cap is EXACTLY the 2D filled `<rect>` ([cx±halfW]×[baseline,value]) and which EXTRUDES NATIVELY
 * at β>0 (the depth is the `drawColumn` depth uniform × depthFactor — this REPLACES the S6 slab-`ds` extrude hack). The
 * binbox program does NOT rasterize a flat z=0 box at β=0; the P2 column DOES (the candle-recipe cull:'none' full-XY
 * front cap — proven flat headed AND headless, so the β=0 pixel parity is a real CI oracle).
 * The baseline is value 0 (= the pane's `yOf(0)` once the vp maps it) — **DESIGN NOTE 3: the value-zero, NOT the
 * geometric pane mid** (they coincide only for the symmetric auto-absmax band; today's histograms — macd/awesome/ac/
 * netvol — are ALL auto-absmax, and collectPaneDraws gates the twin to auto-absmax so this stays byte-parity). NB the
 * 2D snaps bar L/W/Y to the device grid in SPLIT mode only (snapUnit/snapYUnit, 0 on the generic host); not replicated
 * (sub-pixel, and the pane LINE is unsnapped too) — an S5 refinement shared with the line.
 * Per DRAWN COLUMN over [drawStart,drawEnd] read the REPRESENTATIVE value `arr[round(bucketCentre)]` (= the 2D mip; the
 * SAME hinge as {@link buildPaneLineSegments}). The shade mirrors the 2D EXACTLY: `histColorMode==='delta'` (AO) →
 * rising-vs-previous alone (up-bright/dn-bright); else (MACD) → sign first, then bright/dark by rising. The rising flag
 * walks the previous column's value, SEEDED from `seedValue` (the raw read at bar drawStart−1, NaN if drawStart==0) —
 * matching the 2D seed from the bar before the drawn range (a NaN/seed resets prev to 0). MIN-EXTENT: skips `v===0` (the
 * 2D `if(!finite||v===0)`) which is EXACTLY the 2D `if(!(hh>0))` for auto-absmax (hh=|yOf(v)−yOf(0)|>0 ⟺ v≠0) — so a
 * zero bar is dropped and a tiny-but-nonzero bar KEEPS its exact sub-1px cap (NO artificial 1px floor: the 2D draws
 * sub-1px rects, UNLIKE the candle doji which the 2D DRAWS as a 1px line, so a floor here would BREAK β=0 byte-parity).
 * Emits each column as `[xCenter=centre−packOrigin, yA=0−vOrigin (baseline), yB=v−vOrigin (value)]` — the pane Viewport
 * maps it, the shader canonicalises the y-order (min/max) so the β>0 extrude winding is order-free. PURE, node-tested.
 *   `values[i] ↔ bar (valuesStart + i)`; the baseline folds vOrigin too (`0 − vOrigin`).
 * S5-LOD: grouped by (shade, SPAN) — the LOD bucket span (`min(n−1, c·K+K−1) − c·K + 1`; 1 at K=1, K interior, partial
 * GLOBAL-last). Each group draws with `halfW = paneHistogramBarWidth(lodK, span, slot)/2` (the cap is a per-DRAW uniform,
 * so spans can't mix in one pack — but there are ≤2 spans: K + the one partial last bucket → ≤2 groups/shade).
 */
export function buildPaneHistogramColumns(o: {
  drawStart: number; drawEnd: number; lodK: number; seriesLen: number;
  values: ArrayLike<number>; valuesStart: number; seedValue: number;
  histColorMode: string | undefined; packOrigin: number; vOrigin: number;
  /** The RAW (unclamped) twin of `values`, same alignment — the SHADE walk (rising/prev + sign + zero-skip)
   *  reads it so an S6 value-clamp can never flip a bright/dark nuance vs the 2D's raw walk (revue A residual
   *  (d), facet b — reachable under def.offset where the displayed window exits the scanned band). GEOMETRY
   *  stays on `values` (the bbox-guard clamp). Absent → `values` (byte-identical legacy path); the caller's
   *  `seedValue` must come from the SAME array family as shadeValues (raw when raw). */
  shadeValues?: ArrayLike<number>;
}): Array<{ shade: string; span: number; columns: number[][] }> {
  const { drawStart, drawEnd, lodK, seriesLen, values, valuesStart, histColorMode, packOrigin, vOrigin } = o;
  const shadeVals = o.shadeValues || values;
  const K = lodK > 1 ? Math.floor(lodK) : 1;
  const cStart = Math.floor(drawStart / K), cEnd = Math.floor(drawEnd / K);
  const lastIdx = values.length - 1;
  const base = 0 - vOrigin;   // the baseline (value 0) rebased — the box spans from here to (value − vOrigin)
  const byKey = new Map<string, { shade: string; span: number; columns: number[][] }>();   // key = shade+'|'+span (the LOD bar width is per-span)
  let prevRaw = o.seedValue;
  for (let c = cStart; c <= cEnd; c++) {
    const centre = K === 1 ? c : bucketCentre(c, K, seriesLen);
    const bar = Math.min(valuesStart + lastIdx, Math.max(valuesStart, Math.round(centre)));
    const v = values[bar - valuesStart];
    const sv = shadeVals[bar - valuesStart];               // the 2D walks RAW values (indicators-host :1422-1431)
    const prev = Number.isFinite(prevRaw) ? prevRaw : 0;   // a NaN/seed resets prev to 0 (2D :1299) — set BEFORE the skips
    prevRaw = sv;
    if (!Number.isFinite(sv) || sv === 0) continue;        // 2D :1301/:1304 (a zero-height bar paints nothing) — the min-extent gate (raw ⇔ clamped for NaN/0: the S6 clamp is sign-preserving and NaN-transparent)
    const rising = sv > prev;
    const shade = histColorMode === 'delta'
      ? (rising ? 'up-bright' : 'dn-bright')
      : (sv >= 0 ? (rising ? 'up-bright' : 'up-dark') : (rising ? 'dn-dark' : 'dn-bright'));   // 2D :1308-1310 — sign + rising on the RAW value
    const span = Math.min(seriesLen - 1, c * K + K - 1) - c * K + 1;   // LOD bucket span = (hi−lo+1); 1 at K=1, K interior, partial at the GLOBAL-last bucket
    const x = centre - packOrigin;
    const key = shade + '|' + span;
    let g = byKey.get(key); if (!g) { g = { shade, span, columns: [] }; byKey.set(key, g); }
    g.columns.push([x, base, v - vOrigin]);   // one P2 column: xCenter, yA=baseline(0), yB=value — a flat cap at β=0, an extruded box at β>0
  }
  return [...byKey.values()];
}

/**
 * Étape 5 S4/S5-LOD: the 2D pane-histogram bar width ON SCREEN (→ the slab cap `halfW = width/2`).
 * - **lodK=1**: the raw-bar body = `frame.emitBw` on screen = `max(1.5, 0.7·slot)` (chart-frame `bwData = max(1.5/sx,
 *   BAR_WIDTH_DATA·0.7)`; `slot = BAR_WIDTH_DATA·sx`). 0.7 is the 2D body fraction (NOT the candle's 0.72), + a 1.5px floor.
 * - **lodK>1**: the LOD BUCKET body = `span·slot·LOD_BODY_FRAC` (the 2D `lodSamples` `bw = (hi−lo+1)·slot·0.8`; = the
 *   candle bucket body — `span` = the bucket's bar count). No floor (K·slot·0.8 ≫ 1 when zoomed out). PURE.
 */
export function paneHistogramBarWidth(lodK: number, span: number, slot: number): number {
  return lodK > 1 ? span * slot * LOD_BODY_FRAC : Math.max(1.5, 0.7 * slot);
}

/**
 * Étape 5 S4b: a sub-pane's column x in SCREEN px = `legacyPixelX(bar)` = the candle x convention (ChartGeometry).
 * Identical to a candle/line vp's `toPixelX(bar)` when packOrigin = viewStart (txX = padX + 0.5·slot) — pinned in
 * the node test. Used by the RIBBON (which has no value band → no `buildPaneViewport` vp) to place its columns. PURE.
 */
export function paneColumnX(coords: { viewStart: number; padX: number; slot: number }, bar: number): number {
  return coords.padX + (bar - coords.viewStart + 0.5) * coords.slot;
}

/**
 * Étape 5 S4b → P2 (M2): build a sub-pane RIBBON's columns (chopZone) as PIXEL-space P2 COLUMNS, grouped by zone index —
 * byte-parity with the 2D pane ribbon (indicators-host `:1195-1222`). The ribbon is CATEGORICAL: no value Y axis (its
 * `vMin/vMax` are null) — each column spans the FULL pane height `[top, top+h]` (no 4px inset), full SLOT width
 * (`halfW = slot/2` at the draw), coloured by the zone index `z|0`. Drawn via the P2 column program (drawColumn /
 * kind:'column') with `depth 0` → the box stays FLAT (cull:'none') at ALL β (the ribbon TILTS with the plane, NEVER
 * extrudes) — replacing the S4b line-expand slab. At β=0 the flat cap = the 2D `<rect>` (byte-parity, both cull:'none');
 * at β>0 the PIXEL-x positions AND the world-px width foreshorten TOGETHER (UNLIKE the slab's screen-perp width, which
 * left the foreshortened columns overlapping) → the abutting zone columns stay seamless.
 * Per DRAWN COLUMN over [drawStart,drawEnd] read the REPRESENTATIVE zone `arr[round(bucketCentre)]` (= the 2D mip; the
 * SAME hinge as the line/histogram); a non-finite zone skips the column (2D `:1211`). Emits `[xCenter=cx, yA=top,
 * yB=top+h]` per column; `cx = xOf(centre)` is the SCREEN-px column x ({@link paneColumnX}). PIXEL-space (the ribbon Y
 * is the fixed pane rect, not value-mapped) → drawn with an IDENTITY viewport. PURE, node-tested.
 *   `values[i] ↔ bar (valuesStart + i)`.
 * S5-LOD: grouped by (zone, SPAN) — at lodK>1 the column is the full LOD BUCKET (`span·slot` wide, `halfW = span·slot/2`),
 * `span = (hi−lo+1)` (1 at K=1, K interior, partial GLOBAL-last). ≤2 spans → ≤2 groups/zone (the cap halfW is per-DRAW).
 */
export function buildPaneRibbonColumns(o: {
  drawStart: number; drawEnd: number; lodK: number; seriesLen: number;
  values: ArrayLike<number>; valuesStart: number;
  xOf: (centre: number) => number; top: number; h: number;
}): Array<{ zone: number; span: number; columns: number[][] }> {
  const { drawStart, drawEnd, lodK, seriesLen, values, valuesStart, xOf, top, h } = o;
  const K = lodK > 1 ? Math.floor(lodK) : 1;
  const cStart = Math.floor(drawStart / K), cEnd = Math.floor(drawEnd / K);
  const lastIdx = values.length - 1;
  const yB = top + h;
  const byKey = new Map<string, { zone: number; span: number; columns: number[][] }>();   // key = zone+'|'+span (the LOD column width is per-span)
  for (let c = cStart; c <= cEnd; c++) {
    const centre = K === 1 ? c : bucketCentre(c, K, seriesLen);
    const bar = Math.min(valuesStart + lastIdx, Math.max(valuesStart, Math.round(centre)));
    const z = values[bar - valuesStart];
    if (!Number.isFinite(z)) continue;          // 2D :1211 (a non-finite zone paints nothing)
    const zi = z | 0;
    const span = Math.min(seriesLen - 1, c * K + K - 1) - c * K + 1;   // LOD bucket span = (hi−lo+1); 1 at K=1, K interior, partial at the GLOBAL-last bucket
    const x = xOf(centre);
    const key = zi + '|' + span;
    let g = byKey.get(key); if (!g) { g = { zone: zi, span, columns: [] }; byKey.set(key, g); }
    g.columns.push([x, top, yB]);     // one P2 column: xCenter=cx, yA=top, yB=top+h — a full-pane-height flat cap (depth 0 ⇒ tilts, never extrudes)
  }
  return [...byKey.values()];
}

export function buildFrameInstances(o: any) {
  const { coords, series, descriptor, extrema, depthScale, zSeries } = o;
  const { viewStart, viewEnd, padX, padT, chartH, priceMin, priceMax, slot } = coords;
  const wv = ('values' in o) ? { values: o.values, ok: o.values != null } : windowValues(descriptor, series, viewStart, viewEnd, zSeries);
  const zspan = depthScale * chartH;
  const depths = (wv.ok && extrema) ? buildDepths(wv.values, extrema, zspan) : new Float32Array(Math.max(0, viewEnd - viewStart + 1));
  // lodK (the 2D decimation factor, stamped into chartCoords) makes the pack reproduce the SAME LOD
  // buckets the 2D chart draws — so the 3D candles match the 2D candles at every zoom (LOD parity).
  const lodK = coords.lodK > 1 ? coords.lodK : 1;
  // DATA-SPACE pack (step 2): x = bar − packOrigin (packOrigin = viewStart), y = priceToValue(price) − vOrigin
  // (vOrigin = band centre). The per-pane Viewport (returned) maps both → pixels, folded into the candle uniform —
  // so pan/zoom/autoscale become a uniform change. Degenerate geometry (makeViewport null — slot≤0 / empty band)
  // falls back to the legacy PIXEL pack inside the descriptor (origins null) → byte-identical, viewport null (the
  // caller then draws an identity Viewport). priceMin/priceMax are already SCALE-space, as ever.
  const viewport = buildViewport(coords, null);   // fresh full pack → origins = the current view (packOrigin = viewStart, vOrigin = band centre)
  // B1-c/P4.1 — the main-series stream flows through the REPRESENTATION REGISTRY (foundation:
  // registries-not-switches): renderPrimitive == the canonised packing recipe (byte-identical for
  // candle, node-proven — candle-representation.test), emitting the §5 PrimitivePack. o.seriesType
  // is the DP-3 seam (absent ⇒ the candle default, pickSeriesRenderer's exact semantics). The pack
  // is returned KIND-TAGGED (pack.kind) — the CALLER narrows per kind (prism → candlePackStream,
  // the one runtime-verified place; a ribbon pack narrows through its own stream fn, P4.2): this
  // producer stays representation-agnostic, so a new type never touches it.
  const frame: CandleRenderFrame = {
    renderStart: viewStart, renderEnd: viewEnd, priceMin, priceMax,
    padX, slot, padT, chartH, scaleMode: o.scaleMode, lodK,
    packOrigin: viewport ? viewStart : null,
    vOrigin: viewport ? viewport.vOrigin : null,
  };
  const scope: CandleRenderScope = { bars: series.bars, vol: series.vol != null ? series.vol : null, lodBuckets: null, seriesLen: series.length, depths, out: o.out != null ? o.out : null, fillOut: o.fillOut != null ? o.fillOut : null, barColors: o.barColors != null ? o.barColors : null, aux: series.aux != null ? series.aux : null, heatStream: (series as { heatStream?: import('../chart-render/lattice-stream.ts').LatticeStream }).heatStream ?? null };   // DP-5: per-point aux channels (bubble size…) + the D16 heat ring ride the series
  const pack = pickRepresentation(o.seriesType).renderPrimitive(frame, scope);
  return { pack, viewport };
}
