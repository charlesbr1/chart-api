// src/chart/overlay-geom-provider.ts — P4.4: the PER-INSTANCE overlay-geom source for the GPU intro companion-fold
// (the P1 TODO at index.ts ensureIntroReveal). PURE + injected-ports (node-tested); replaces the arcade-only
// `svg._arcadeData` read on the createChart-instance path.
//
// The fold consumers want PIXEL-SPACE RAW geometry (the training `_arcadeData` contract):
//   • bars  {x, y, w, h, kind:'up'|'down'}  → overlay-instances.ts (wick-less candle-pipeline boxes)
//   • polylines [{x, y}, …]                 → overlay-lines.ts (thin-quad ribbons, folded point-by-point)
// whereas the steady 3D layer (`collectOverlays` / `collectPaneDraws`) emits DATA-SPACE tessellated slab/column
// packs — the wrong space AND the wrong shape for a per-point fold. So this provider RE-DERIVES raw pixel
// geometry from the instance's overlay SOURCES, mirroring the VALUE-reading of the steady twins exactly:
//   • x  = the candle column grid, padX + (centre − viewStart + 0.5)·slot — the SAME formula packInstances uses
//     for the intro's own `final[]` pack (identity pan), so the bar→column x-fraction mapping and the t=1
//     handoff are flush by construction (LOD buckets: absolute-index-anchored centres, like packBuckets).
//   • VOLUME — not a pane: the indicators-host render() recipe (volH = chartH·0.22 anchored at the plot bottom,
//     visible-window max, direction C[hi] ≥ O[lo] read from the RAW instrument OHLC (getRawSeries, D3 — the
//     displayed o=h=l=c alias would fold everything 'up'), zero-volume bars skipped). MUST track indicators-host.ts.
//   • sub-pane series — the committed per-pane band/rect from paneRenders() (NOT recomputable outside the host):
//     y(v) = top + INSET + ((vMax − v)/(vMax − vMin))·(h − 2·INSET), the 2D pane yOf (= buildPaneViewport's
//     mapping), clamped to the host's [top − 2h, top + 3h] bbox guard. Histogram bars mirror the host's
//     value-0 baseline (auto-absmax panes only — the mode3d gate) and reduce the 4-shade walk to the intro's
//     2-shade up/down (kind = v ≥ 0, the training-bag semantic). Line values read the LOD representative bar
//     (arr[round(bucketCentre)], the 2D mip hinge — buildPaneLineSegments).
//   • MAIN-pane overlay lines — plain price polylines only (sd.type 'line', no xShift/xShiftConst, no def.band):
//     EMA/SMA/VWAP/tenkan/kijun fold; shifted lines, step rails, zigzag, markers, profile and band/cloud FILLS
//     don't (no fold primitive / screen-anchored) — absence just means "no fold lane", the candles still reveal
//     and the steady render pops in complete at the handoff, like every pre-P4.4 overlay.
//   • def.offset (#14a, flux causal §3.2.6 rule 6) IS honoured on the folded lanes (main-pane plain lines +
//     pane line/histogram — the 2D's exact drawSamples consumers), via a SOURCE-grid column walk emitted at
//     sourceCentre+off (residual (e): the 2D decimates source-aligned LOD buckets then shifts the emit) — in
//     lockstep with collectOverlays/collectPaneDraws so the t=1 handoff stays flush.
// Non-finite values are DROPPED (the polyline connects across a gap) — the indicators-host's exact semantic
// (its pane/overlay line renderers skip NaN points). Split-mode device snapping (snapUnit/snapYUnit) is NOT replicated:
// it is 0 outside split, and the steady GPU twins don't replicate it either (mode3d-core design note).
//
// Slotting into the fixed fold-bag contract ({volume, macd, macdPts, sigPts, emaPts}): every pane histogram
// concats into `macd`; pane lines fill `macdPts` then `sigPts` (for the canonical macd instance that is exactly
// macd-line → blue, signal → orange, the training colours); FURTHER pane lines overflow into `emaPts` entries
// (gold default) so nothing is silently dropped. FALLIBLE by design: any throw (engine pull, degenerate pane)
// returns null — the fold is optional, a reveal must never die on companion geometry (collectPaneDraws' rule).

import { MAX_INSTANCES, bucketBounds } from '../chart-render/instance-buffer.ts';
import { PANE_INSET, paneHistogramBarWidth, defOffsetOf } from '../chart-3d/mode3d-core.ts';   // #14a — def.offset, shared with the steady GPU twins (fixing one surface alone would break the t=1 handoff parity)

/** One fold bar (pixel space) — the overlay-instances.ts packer input. */
export interface OverlayGeomBar { x: number; y: number; w: number; h: number; kind: 'up' | 'down'; }
/** One polyline point (pixel space) — the overlay-lines.ts packer input. */
export interface OverlayGeomPt { x: number; y: number; }
/** The fold bag — the `svg._arcadeData` field contract the intro destructures (intro-reveal.ts play()). */
export interface OverlayGeomBag {
  volume: OverlayGeomBar[];
  macd: OverlayGeomBar[];
  macdPts: OverlayGeomPt[] | null;
  sigPts: OverlayGeomPt[] | null;
  emaPts: Array<{ pts: OverlayGeomPt[]; cls: string }>;
  // The (instance-key, DOM cssClass) of every FOLDED keyed series — the ONLY SVG twins the intro hides while it
  // draws the GPU fold. "Hide ≡ redrawn" (the mode3d overlay-hide invariant, mode3d.ts:427-435): a NON-folded el
  // (a band / cloud / marker / VP / step / zigzag / shifted line / non-auto-absmax pane hist / a pane LABEL, or an
  // MTF-locked instance the provider filtered out) is NEVER in this set, so it can't be hidden-but-not-drawn and
  // vanish. Volume has no `data-inst-key` (class-only `.vol`) → the caller hides it via `bag.volume.length`, not here.
  hideKeys: Array<{ key: string; cls: string }>;
}

/** The injected host accessors — the SAME per-instance block mode3d/ensureIntroReveal already receive
 *  (index.ts wires the mode3d accessor superset; every shape is the host's data-driven `any`). */
export interface OverlayGeomPorts {
  getCoords: () => any;                                     // chartCoords + merged lodK (the intro/mode3d accessor)
  getSeries: () => any;                                     // the DISPLAYED series (the store render()/buildFinal consumed)
  getRawSeries?: () => any;                                 // D3/pass-H — the RAW (instrument) series for DIRECTION reads (volume up/down): under line/area the displayed store is the derived o=h=l=c alias (close−open≡0 ⇒ always 'up'); absent → displayed (candle ≡)
  getInstances: () => any[];                                // listInstances() minus MTF-locked (the mode3d filter)
  registryOf: (type: string) => any;
  instSeriesKey: (instanceKey: string, seriesName: string) => string;
  zSeries: (keys: string[], a: number, b: number) => any;   // { cols, ok } — cols[k][j] ↔ bar a+j (H1 contract)
  getPaneInfo: () => any[];                                 // indicators.paneRenders() — committed {key,top,h,vMin,vMax,paneScale}
  makePriceToY: (min: number, max: number, padT: number, chartH: number, mode: any) => (p: number) => number;
  getScaleMode: () => any;
}

/** One display column — the candle grid the fold maps bars/points onto. */
interface Col {
  x: number;      // pixel centre (= the candle F_XCENTER at identity pan)
  j: number;      // read index into a [viewStart..viewEnd] pull (representative bar − viewStart)
  lo: number;     // bucket bounds (volume sums); lo === hi === bar at lodK 1
  hi: number;
  span: number;   // bucket bar count (histogram/volume bar width); 1 at lodK 1
  inView: boolean; // centre ∈ [viewStart, viewEnd] (the volume maxV window test — edge buckets can overhang)
}

const VOL_BAND_FRAC = 0.22;   // the volume lane = the bottom 22% of the price plot (indicators-host recipe)

/**
 * The display COLUMNS — the SAME selection the intro candle pack draws (packInstances/packBuckets), pixel branch:
 * lodK > 1 → one column per ABSOLUTE-index-anchored LOD bucket (fractional centre, edge buckets clamped for the
 * representative read); else one per raw bar, stride-sampled past the GPU cap (MAX_INSTANCES — unreachable in
 * practice before LOD kicks in, mirrored for parity). The pixel x keeps packInstances' exact f64 associativity.
 */
function displayColumns(coords: any, seriesLen: number): Col[] {
  const { viewStart, viewEnd, padX, slot } = coords;
  const total = viewEnd - viewStart + 1;
  const cols: Col[] = [];
  const K = coords.lodK > 1 ? Math.floor(coords.lodK) : 1;
  if (K > 1) {
    const bStart = Math.floor(viewStart / K), bLast = Math.floor(viewEnd / K);
    for (let b = bStart; b <= bLast; b++) {
      const { lo, hi } = bucketBounds(b, K, seriesLen);
      if (hi < lo) continue;                                   // degenerate (out of data) — same skip as packBuckets
      const centre = (lo + hi) / 2;
      const bar = Math.min(viewEnd, Math.max(viewStart, Math.round(centre)));   // edge-bucket clamp (the 2D mip read)
      cols.push({
        x: padX + (centre - viewStart + 0.5) * slot,
        j: bar - viewStart, lo, hi, span: hi - lo + 1,
        inView: centre >= viewStart && centre <= viewEnd,
      });
    }
  } else {
    const step = total > MAX_INSTANCES ? Math.ceil(total / MAX_INSTANCES) : 1;
    const cnt = step === 1 ? total : Math.ceil(total / step);
    for (let k = 0; k < cnt; k++) {
      const i = viewStart + k * step;
      // two ·slot terms, NOT (a+b)·slot — the packInstances/collectOverlays f64 associativity (≤2 ULP parity)
      cols.push({
        x: padX + (i - viewStart + 0.5) * slot + (step > 1 ? ((step - 1) * 0.5) * slot : 0),
        j: i - viewStart, lo: i, hi: i, span: 1, inView: true,
      });
    }
  }
  return cols;
}

/**
 * Residual (e) fix — SOURCE-grid columns for an OFFSET lane: the 2D decimates SOURCE-aligned LOD buckets and
 * shifts the emit (drawSamples: x = emitXOf(i + off)), so under lodK>1 the drawn grid is the source bucket grid
 * displaced by +off — the old display-grid re-align sat off by (off mod K) with drifted representative reads
 * (revue A round-3 class, provider lanes). `j` is PULL-relative (bar − sa; the caller pulls [sa..sb]), `x` the
 * display position of (sourceCentre + off). K=1 emits the exact point set of the old model (x expression
 * identical in f64 — (i+off) is the anchor bar). off=0 callers keep the shared display `cols` (byte-identical).
 */
function shiftedColumns(coords: any, seriesLen: number, off: number, sa: number, sb: number): Col[] {
  const { viewStart, viewEnd, padX, slot } = coords;
  const out: Col[] = [];
  if (sb < sa) return out;
  const K = coords.lodK > 1 ? Math.floor(coords.lodK) : 1;
  if (K > 1) {
    const bStart = Math.floor(sa / K), bLast = Math.floor(sb / K);
    for (let b = bStart; b <= bLast; b++) {
      const { lo, hi } = bucketBounds(b, K, seriesLen);
      if (hi < lo) continue;
      const centre = (lo + hi) / 2;
      const bar = Math.min(sb, Math.max(sa, Math.round(centre)));   // source rep, clamped into the pull (the candle edge-bucket class)
      out.push({
        x: padX + ((centre + off) - viewStart + 0.5) * slot,
        j: bar - sa, lo, hi, span: hi - lo + 1,
        inView: true,   // unused by the offset lanes (the volume maxV test walks the SHARED cols only) — kept for the Col shape
      });
    }
  } else {
    const total = sb - sa + 1;
    const step = total > MAX_INSTANCES ? Math.ceil(total / MAX_INSTANCES) : 1;
    const cnt = step === 1 ? total : Math.ceil(total / step);
    for (let k = 0; k < cnt; k++) {
      const i = sa + k * step;
      out.push({
        x: padX + ((i + off) - viewStart + 0.5) * slot + (step > 1 ? ((step - 1) * 0.5) * slot : 0),
        j: i - sa, lo: i, hi: i, span: 1, inView: true,
      });
    }
  }
  return out;
}

/** Polyline from a windowed pull: per column the representative value; non-finite value OR projected y DROPPED
 *  (connect-across — the training producer semantic). `arr[j] ↔ bar viewStart + j`. */
function polyline(cols: Col[], arr: ArrayLike<number>, yOf: (v: number) => number): OverlayGeomPt[] {
  const pts: OverlayGeomPt[] = [];
  for (const col of cols) {
    if (col.j < 0 || col.j >= arr.length) continue;
    const v = arr[col.j];
    if (!Number.isFinite(v)) continue;
    const y = yOf(v);
    if (!Number.isFinite(y)) continue;                         // log scale: price ≤ 0 → NaN → drop (pushLine parity)
    pts.push({ x: col.x, y });
  }
  return pts;
}

/**
 * Build the fold bag for the CURRENT frame, or null (no overlay sources / not renderable / any internal failure).
 * Read AT play() time (once per intro), after a committed render — coords/paneRenders are that render's snapshot.
 */
export function buildOverlayGeom(ports: OverlayGeomPorts): OverlayGeomBag | null {
  try {
    return build(ports);
  } catch (_e) {
    return null;   // fallible by design — the fold is optional, never break the reveal on companion geometry
  }
}

function build(ports: OverlayGeomPorts): OverlayGeomBag | null {
  const coords = ports.getCoords();
  const series = ports.getSeries();
  if (!coords || !(coords.slot > 0) || !(coords.viewEnd >= coords.viewStart) || !(coords.chartH > 1)) return null;
  if (!series || !series.bars || !(series.length > 0)) return null;
  const { viewStart, viewEnd, padT, chartH, slot } = coords;
  const K = coords.lodK > 1 ? Math.floor(coords.lodK) : 1;
  const cols = displayColumns(coords, series.length);
  if (!cols.length) return null;
  const instances = (ports.getInstances() || []).filter((inst: any) => inst && inst.visible !== false);

  const volume: OverlayGeomBar[] = [];
  const macd: OverlayGeomBar[] = [];
  const emaPts: Array<{ pts: OverlayGeomPt[]; cls: string }> = [];
  const paneLines: OverlayGeomPt[][] = [];                     // slot order: [0] → macdPts, [1] → sigPts, rest → emaPts
  const paneLineCls: string[] = [];
  const hideKeys: Array<{ key: string; cls: string }> = [];   // the (key, DOM cssClass) of each series that ACTUALLY folded → the intro hides EXACTLY these

  // ── VOLUME (mode 'overlay' + passthrough — not a pane): the indicators-host render() recipe. Emitted ONCE
  //    even with several vol instances mounted (they all draw the SAME bars; the intro bag paints one layer). ──
  const hasVol = instances.some((inst: any) => { const def = ports.registryOf(inst.type); return !!(def && def.mode === 'overlay' && def.passthrough); });
  const vol = series.vol;
  if (hasVol && vol) {
    // D3/pass-H — the up/down DIRECTION reads the INSTRUMENT OHLC (raw), never the derived o=h=l=c close-store
    // (line/area), where C≥O is vacuously true ⇒ every bar folds 'up' (≠ TV, ≠ the 2D host post-B). Length-guarded
    // (an absolute read must never mis-index); candle: raw ≡ displayed → byte-identical. In lockstep with the
    // steady twins (collectVolumeProfile dirBars + the host's dirBars) so the t=1 handoff never flips colours.
    const rawS = ports.getRawSeries ? ports.getRawSeries() : null;
    const dirBars = (rawS && rawS.bars && rawS.length === series.length) ? rawS.bars : series.bars;
    const O = dirBars.o, C = dirBars.c;
    const volAt = (col: Col): number => {
      if (col.lo === col.hi) return vol[col.lo];
      let v = 0;                                               // bucket volume = Σ [lo..hi] (indicators-host sumVol)
      for (let i = Math.max(0, col.lo); i <= col.hi && i < vol.length; i++) v += vol[i];
      return v;
    };
    let maxV = 0;
    for (const col of cols) { if (col.inView) { const v = volAt(col); if (v > maxV) maxV = v; } }
    if (maxV > 0) {
      const volH = chartH * VOL_BAND_FRAC, volBottom = padT + chartH;
      for (const col of cols) {
        const v = volAt(col);
        if (!(v > 0)) continue;                                // zero-volume bars are skipped (recipe parity)
        const h = Math.min((v / maxV) * volH, chartH * 2);     // the host's anti-blur bound (an offscreen spike)
        if (!(h > 0)) continue;
        const w = paneHistogramBarWidth(K, col.span, slot);
        volume.push({ x: col.x - w / 2, y: volBottom - h, w, h, kind: C[col.hi] >= O[col.lo] ? 'up' : 'down' });
      }
    }
  }

  // ── MAIN-pane overlay lines (plain price polylines) → emaPts entries {pts, cls}. The intro maps cls through
  //    EMA_COLORS (ema20/50/100/200) and falls to the gold single-EMA default for everything else (.ema-line …). ──
  const yMain = ports.makePriceToY(coords.priceMin, coords.priceMax, padT, chartH, ports.getScaleMode());
  for (const inst of instances) {
    const def = ports.registryOf(inst.type);
    if (!def || def.passthrough || def.mode !== 'overlay' || !def.series || def.band) continue;
    const plainSd = def.series.filter((sd: any) => sd && sd.type === 'line' && !sd.xShift && !sd.xShiftConst);
    if (!plainSd.length) continue;
    // #14a — def.offset (flux causal): the 2D host draws SOURCE bar i at column i+off (drawSamples,
    // indicators-host :996), decimating on the SOURCE bucket grid under LOD. Mirror = pull the source window and
    // walk SOURCE-grid columns emitted at +off (shiftedColumns — residual (e) fix; the old display-grid re-align
    // sat off by (off mod K) at lodK>1). off=0 ⇒ the shared display cols + the same pull (byte-identical).
    const off = defOffsetOf(def);
    const pa = Math.max(0, viewStart - off), pb = Math.min(series.length - 1, viewEnd - off);
    if (pb < pa) continue;                                     // the whole view shifted off the data → no fold lane
    const keys = plainSd.map((sd: any) => ports.instSeriesKey(inst.key, sd.name));
    const r = ports.zSeries(keys, pa, pb);
    if (!r || !r.ok || !r.cols) continue;                      // uncomputed → no fold lane for this instance
    // the lane colour key: a period-carrying instance folds as `<type><period>` so the intro's EMA_COLORS
    // palette (ema20/50/100/200) hits for the canonical EMAs — the registry cssClass is instance-shared
    // ('ema-line' on all four game EMAs → four gold lanes, headed-pass finding); anything unmatched
    // falls to the gold default in the consumer, as before.
    const period = inst.cfg && Number.isFinite(inst.cfg.period) ? inst.cfg.period : null;
    const laneCls = period != null ? `${inst.type}${period}` : null;
    for (let s = 0; s < plainSd.length; s++) {
      const arr = r.cols[keys[s]];
      if (!arr) continue;
      const pts = polyline(off ? shiftedColumns(coords, series.length, off, pa, pb) : cols, arr, yMain);   // (e): source-grid walk; arr stays pull-aligned (j = bar − pa)
      if (pts.length > 1) {
        emaPts.push({ pts, cls: laneCls || plainSd[s].cssClass || '' });
        if (plainSd[s].cssClass) hideKeys.push({ key: inst.key, cls: plainSd[s].cssClass });   // hide THIS instance's SVG line (DOM cssClass, not the colour laneCls) — only now that it folded
      }
    }
  }

  // ── SUB-PANES (committed band/rect from paneRenders): histogram bars → `macd`, lines → macdPts/sigPts slots. ──
  const panes = ports.getPaneInfo() || [];
  for (const p of panes) {
    if (!p || p.vMin == null || p.vMax == null) continue;      // ribbon (categorical) — no value band, no fold lane
    if (!(p.vMax > p.vMin) || !(p.h - 2 * PANE_INSET > 0) || !Number.isFinite(p.top)) continue;   // buildPaneViewport guards
    const inst = instances.find((i: any) => i && i.key === p.key);
    const def = inst && ports.registryOf(inst.type);
    if (!def || !def.series) continue;                         // locked/removed since the render → skip (mode3d parity)
    const cfg = inst.cfg || {};
    const yLo = p.top - 2 * p.h, yHi = p.top + 3 * p.h;        // the host's ±2h bbox guard (indicators-host yOf clamp)
    const usable = p.h - 2 * PANE_INSET;
    const paneY = (v: number) => {
      const y = p.top + PANE_INSET + ((p.vMax - v) / (p.vMax - p.vMin)) * usable;
      return y < yLo ? yLo : (y > yHi ? yHi : y);
    };
    const sds = def.series.filter((sd: any) => sd && (
      (sd.type === 'histogram' && cfg.showHistogram !== false && def.paneScale === 'auto-absmax')   // value-0 baseline ⇔ auto-absmax (the mode3d byte-parity gate)
      || (sd.type === 'line' && cfg.showLines !== false)
    ));
    if (!sds.length) continue;
    // #14a — def.offset on the pane fold lanes (line + histogram): the 2D pane consumes it via drawSamples
    // (indicators-host :1394/:1416/:1443/:1456). Same SOURCE-grid walk as the main-pane lines above;
    // off=0 ⇒ byte-identical. (The 2-shade intro reduction keeps kind = v ≥ 0 — value-driven, offset-neutral.)
    const off = defOffsetOf(def);
    const pa = Math.max(0, viewStart - off), pb = Math.min(series.length - 1, viewEnd - off);
    if (pb < pa) continue;                                     // the whole view shifted off the data → no fold lane
    const keys = sds.map((sd: any) => ports.instSeriesKey(p.key, sd.name));
    const r = ports.zSeries(keys, pa, pb);
    if (!r || !r.ok || !r.cols) continue;
    const paneCols = off ? shiftedColumns(coords, series.length, off, pa, pb) : cols;   // (e): one source-grid walk shared by this pane's lanes
    for (let s = 0; s < sds.length; s++) {
      const sd = sds[s];
      const arr = r.cols[keys[s]];
      if (!arr) continue;
      if (sd.type === 'histogram') {
        const y0 = paneY(0);                                   // the value-0 baseline (= the geometric mid on auto-absmax)
        let emitted = false;
        for (const col of paneCols) {
          if (col.j < 0 || col.j >= arr.length) continue;
          const v = arr[col.j];
          if (!Number.isFinite(v) || v === 0) continue;        // a zero bar paints nothing (host parity)
          const yV = paneY(v);
          const h = Math.abs(yV - y0);
          if (!(h > 0)) continue;
          const w = paneHistogramBarWidth(K, col.span, slot);
          macd.push({ x: col.x - w / 2, y: v > 0 ? yV : y0, w, h, kind: v >= 0 ? 'up' : 'down' });   // 2-shade intro reduction of the 4-shade walk (training-bag semantic)
          emitted = true;
        }
        if (emitted && sd.cssClass) hideKeys.push({ key: p.key, cls: sd.cssClass });   // the SVG hist paths of THIS pane instance — only now that ≥1 bar folded
      } else {
        const pts = polyline(paneCols, arr, paneY);
        if (pts.length > 1) {
          paneLines.push(pts); paneLineCls.push(sd.cssClass || '');
          if (sd.cssClass) hideKeys.push({ key: p.key, cls: sd.cssClass });   // the SVG pane line of THIS instance
        }
      }
    }
  }

  // slot the pane lines into the fixed bag: [0] macdPts (blue), [1] sigPts (orange) — the canonical macd order —
  // and overflow into emaPts (gold default) so a 3rd+ pane line still folds instead of being silently dropped.
  const macdPts = paneLines.length > 0 ? paneLines[0] : null;
  const sigPts = paneLines.length > 1 ? paneLines[1] : null;
  for (let i = 2; i < paneLines.length; i++) emaPts.push({ pts: paneLines[i], cls: paneLineCls[i] });

  if (!volume.length && !macd.length && !emaPts.length && !macdPts && !sigPts) return null;   // nothing to fold → the caller's fallback (arcade bag) applies
  return { volume, macd, macdPts, sigPts, emaPts, hideKeys };
}
