// F2 window-drop: the shared device-pixel span quantizer, imported directly from its ESM single source
// (exactly as chart/candle-reflow.ts does) — replaces the legacy `window.ChartBarGeom.snapSpan` read from
// when chart-render was a classic-script IIFE. chart-render.ts is a bundled ESM module now (T0), so it depends
// on its sibling T0 leaf directly; the window.ChartBarGeom bridge no longer feeds this engine.
import { snapSpan } from './bar-geom.ts';
import { rgbaCssFill, rgbaCssStroke } from './rgba-css.ts'; // #14b : format inline RGBA ÉPINGLÉ, partagé avec les séries flux (indicators-host)
import type { RenderSeriesRegistry } from './representation.ts'; // F5 — type-only (esbuild-stripped): the renderSeries dispatch contract

export const createChartRender = () => {
  'use strict';
  let _main: any = null;
  function bind(main: any) { _main = main; }

  function renderEventMarkers(args: any) {
    const {
      puzzle, viewStart, viewEnd, xb, py, slot, padT, chartH, pxFromBar,
      showEvents, showPhases,
    } = args;
    const events = showEvents ? _main.getRefEvents(puzzle) : [];
    let phaseLines = '';
    let phaseLabels = '';
    if (showPhases && events.length) {
      const phases = _main.detectPhases(puzzle, events, puzzle.phaseOverrides);
      for (const ph of phases) {
        const ps = Math.max(ph.start, viewStart);
        const pe = Math.min(ph.end, viewEnd);
        if (pe <= ps) continue;
        const px1 = xb(ps) - slot / 2;
        const px2 = xb(pe) + slot / 2;
        phaseLines += `<rect class="phase-bg phase-${ph.phase}" x="${px1.toFixed(1)}" y="${padT.toFixed(1)}" width="${(px2 - px1).toFixed(1)}" height="${chartH.toFixed(1)}"/>`;
        phaseLabels += `<text class="phase-letter phase-${ph.phase}" x="${pxFromBar((ps + pe) / 2).toFixed(1)}" y="${(padT + 32).toFixed(1)}" text-anchor="middle">${ph.phase}</text>`;
      }
    }
    let eventLines = '';
    let eventLabels = '';
    const evBars = _main.marketData.bars, evH = evBars.h, evL = evBars.l;                              // Tier 1.4: SoA high/low columns (was bars[ev.bar][1]/[2])
    for (const ev of events) {
      if (ev.bar < viewStart || ev.bar > viewEnd) continue;
      const cx = xb(ev.bar);
      const yPx = ev.placeAbove ? py(evH[ev.bar]) : py(evL[ev.bar]);
      const ly = ev.placeAbove ? yPx - 14 : yPx + 18;
      eventLines += `<line class="ev-line" x1="${cx.toFixed(1)}" y1="${yPx.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${ly.toFixed(1)}"/>`;
      eventLines += `<circle class="ev-marker ${ev.kind}" cx="${cx.toFixed(1)}" cy="${yPx.toFixed(1)}" r="6"/>`;
      eventLabels += `<text class="ev-label" x="${pxFromBar(ev.bar).toFixed(1)}" y="${(ly + (ev.placeAbove ? -4 : 12)).toFixed(1)}" text-anchor="middle">${ev.label}</text>`;
    }
    return { phaseLines, phaseLabels, eventLines, eventLabels };
  }

  function renderRangeMarkers(args: any) {
    const {
      opts, puzzle, viewStart, viewEnd,
      xb, py, slot, padT, chartH, W, padR, pxFromBar,
      showRange, revealAfter,
    } = args;
    let rangeLines = '';
    const rangeLabels = '';
    if (showRange && puzzle.bars.start <= viewEnd && puzzle.bars.end >= viewStart) {
      const rs = Math.max(puzzle.bars.start, viewStart);
      const re = Math.min(puzzle.bars.end, viewEnd);
      const x1 = xb(rs) - slot / 2;
      const x2 = xb(re) + slot / 2;
      rangeLines = `<rect class="range-bg" x="${x1.toFixed(1)}" y="${padT}" width="${(x2 - x1).toFixed(1)}" height="${chartH.toFixed(1)}"/>`;
    }
    let revealLines = '';
    const revealLabels = '';
    if (revealAfter && puzzle.bars.end < viewEnd) {
      const x = xb(puzzle.bars.end) + slot / 2;
      const xRight = xb(viewEnd) + slot / 2;
      const w = Math.max(0, xRight - x);
      if (w > 0) {
        revealLines = `<rect class="reveal-bg" x="${x.toFixed(1)}" y="${padT}" width="${w.toFixed(1)}" height="${chartH.toFixed(1)}"/>
          <line class="reveal-divider" x1="${x.toFixed(1)}" y1="${padT}" x2="${x.toFixed(1)}" y2="${(padT + chartH).toFixed(1)}"/>`;
      }
    }
    let strictBandLines = '';
    let strictBandLabels = '';
    if (opts.showStrictBands) {
      // ±6% bands + per-horizon markers use the SAME meanClose-based derivation as the grader (LF.computeBias /
      // computeBiasStrictMulti): the band is ±6% around mean(end-5..end), and each 30/60/90 marker sits at
      // mean(end+h-5..end+h) — so the reveal's visual evidence is exactly what the player is graded on (round 22C-1).
      // (Was single-close ±6% + majority, which could contradict the mean/unanimity grade on ~2.4% of windows.)
      const bars = _main.marketData.bars;
      // Band NUMBERS single-sourced in LevelFormat.strictBandGeometry (shared with editor.js buildViewMarkers);
      // this renderer keeps its own X-geometry/SVG. The pure geometry fn is INJECTED (args.strictBandGeometry)
      // by the training caller — this pure-tier engine no longer reads window.LevelFormat (F2 window-drop).
      // `sb != null` is the former `before != null` guard (absent injector → no bands, as before).
      const sb = args.strictBandGeometry ? args.strictBandGeometry(puzzle, bars) : null;
      const x1 = xb(puzzle.bars.end) + slot / 2;
      const x2 = xb(viewEnd) + slot / 2;
      const x1_px = pxFromBar(puzzle.bars.end + 0.5);
      const x2_px = W - padR;
      if (sb && x2_px > x1_px + 4) {
        const upper = sb.upper, lower = sb.lower;
        const yU = py(upper), yL = py(lower);
        strictBandLines = `
          <rect class="strict-zone" x="${x1.toFixed(1)}" y="${yU.toFixed(1)}" width="${(x2 - x1).toFixed(1)}" height="${(yL - yU).toFixed(1)}"/>
          <line class="strict-band upper" x1="${x1.toFixed(1)}" y1="${yU.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${yU.toFixed(1)}"/>
          <line class="strict-band lower" x1="${x1.toFixed(1)}" y1="${yL.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${yL.toFixed(1)}"/>
        `;
        const labelLeftX = pxFromBar(puzzle.bars.end + 0.5) + 6;
        strictBandLabels = `<text class="strict-band-label" x="${labelLeftX.toFixed(1)}" y="${(yU - 3).toFixed(1)}">+6%</text><text class="strict-band-label" x="${labelLeftX.toFixed(1)}" y="${(yL + 12).toFixed(1)}">−6%</text>`;
        for (const hz of sb.horizons) {
          const idx = hz.idx;
          if (idx > viewEnd) continue;
          const after = hz.after;
          if (after == null) continue;
          const h = hz.h;
          const xh = xb(idx);
          const inBand = hz.inBand;
          const aboveBand = hz.aboveBand;
          const ico = inBand ? '◯' : (aboveBand ? '▲' : '▼');
          const cls = inBand ? 'flat' : (aboveBand ? 'up' : 'down');
          const delay = 0.6 + (h / 30 - 1) * 0.18;
          const yClose = py(after);
          const xhLabel = pxFromBar(idx);
          strictBandLines += `<line class="horizon-marker" x1="${xh.toFixed(1)}" y1="${padT.toFixed(1)}" x2="${xh.toFixed(1)}" y2="${(padT + chartH).toFixed(1)}"/><circle class="horizon-check ${cls}" cx="${xh.toFixed(1)}" cy="${yClose.toFixed(1)}" r="7" style="animation-delay: ${delay}s"/>`;
          strictBandLabels += `<text class="horizon-label" x="${(xhLabel + 3).toFixed(1)}" y="${(padT + 12).toFixed(1)}">${h}j</text><text class="horizon-check-ico ${cls}" x="${xhLabel.toFixed(1)}" y="${(yClose + 4).toFixed(1)}" text-anchor="middle" style="animation-delay: ${(delay+0.05)}s">${ico}</text>`;
        }
      }
    }
    let trendLineLines = '';
    const trendLineLabels = '';
    if (opts.showTrendLine) {
      const ts = puzzle.bars.start, te = puzzle.bars.end;
      const n = te - ts + 1;
      let sx = 0, sy = 0, sxx = 0, sxy = 0;
      const tlC = _main.marketData.bars.c;                                                            // Tier 1.4: SoA close column (was bars[ts+i][3])
      for (let i = 0; i < n; i++) {
        const c = tlC[ts + i];
        sx += i; sy += c; sxx += i * i; sxy += i * c;
      }
      const denom = n * sxx - sx * sx;
      if (denom > 0 && n > 4) {
        const slope = (n * sxy - sx * sy) / denom;
        const intercept = (sy - slope * sx) / n;
        const x1 = xb(ts).toFixed(1);
        const x2 = xb(te).toFixed(1);
        const y1 = py(intercept).toFixed(1);
        const y2 = py(intercept + slope * (n - 1)).toFixed(1);
        trendLineLines = `<line class="trend-line" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}"/>`;
      }
    }
    let trendCtxLines = '';
    let trendCtxLabels = '';
    if (opts.showTrendCtx) {
      const lookBack = 50;
      const preStart = Math.max(viewStart, puzzle.bars.start - lookBack);
      const preEnd = puzzle.bars.start - 1;
      const postStart = puzzle.bars.end + 1;
      const postEnd = Math.min(viewEnd, puzzle.bars.end + lookBack);
      const sb = preEnd > preStart + 4 ? _main.slopeLSQ(preStart, preEnd) : null;
      const sa = postEnd > postStart + 4 ? _main.slopeLSQ(postStart, postEnd) : null;
      const t = 0.0012;
      const drawZone = (s: number, e: number, cls: string, dir: string) => {
        const x1 = xb(s) - slot / 2;
        const x2 = xb(e) + slot / 2;
        const w = x2 - x1;
        const arrowX = pxFromBar((s + e) / 2);
        const ico = dir === 'up' ? '▲' : '▼';
        return {
          line: `<rect class="trend-zone ${cls}" x="${x1.toFixed(1)}" y="${padT.toFixed(1)}" width="${w.toFixed(1)}" height="${chartH.toFixed(1)}"/>`,
          label: `<text class="trend-arrow ${cls}" x="${arrowX.toFixed(1)}" y="${(padT + 18).toFixed(1)}" text-anchor="middle">${ico}</text>`,
        };
      };
      if (sb != null && Math.abs(sb) > t) {
        const z = drawZone(preStart, preEnd, sb > 0 ? 'pre up' : 'pre down', sb > 0 ? 'up' : 'down');
        trendCtxLines += z.line;
        trendCtxLabels += z.label;
      }
      if (sa != null && Math.abs(sa) > t) {
        const z = drawZone(postStart, postEnd, sa > 0 ? 'post up' : 'post down', sa > 0 ? 'up' : 'down');
        trendCtxLines += z.line;
        trendCtxLabels += z.label;
      }
    }
    return { rangeLines, rangeLabels, revealLines, revealLabels, strictBandLines, strictBandLabels, trendLineLines, trendLineLabels, trendCtxLines, trendCtxLabels };
  }

  // §depth-shadow chart (user 2026-05-27) — per-candle silhouette shadow,
  // single source of truth, applies to every chart (training games and
  // arcades alike).
  //
  // 2026-05-28 v3 (user « il faut une vraie ombre des bougies, qui reprend la
  // forme corps+mèche ») puis « un peu plus diffuse » :
  //   • Architecture SILHOUETTE — en per-<g>, chaque candle a son <g class="cdl-shadow">
  //     reprenant la forme WICK (<line>) + BODY (<rect>) en noir semi-transparent,
  //     décalée de (sOx, DY_PX). En mode collapse, ces mêmes formes sont fusionnées
  //     en <path class="cdl-shadow"> (un line-path + un rect-path PAR couche de pénombre).
  //     Voir CDL_SHADOW_PENUMBRA : un cœur net + un halo doux empilés (= « un peu plus diffuse »).
  //   • Filter-free : PAS de feGaussianBlur — le filtre faisait disparaître
  //     les ombres au scroll/resize (raster bug Safari/Chrome) et coûtait cher.
  //   • Parallax horizontal (CDL_SHADOW_PROJ_K_X) : décalage latéral un peu
  //     plus prononcé aux extrémités du chart.
  //   • Densité/perf : skip total si les bougies VISIBLES dépassent
  //     CDL_SHADOW_SKIP_AT_NBARS (sub-pixel) ; et ombres émises uniquement pour
  //     le viewport visible + CDL_SHADOW_VIEW_MARGIN_BARS (pas d'ombre pour
  //     l'overscan hors-écran, qui serait construit/layouté pour rien).
  //   • aria-hidden="true" + pointer-events="none" sur le wrapper <g>
  //     (decorative, no semantic / no event capture).
  const CDL_SHADOW_OPACITY = 0.28;            // alpha du cœur de l'ombre (pénombre = ×opMul)
  const CDL_SHADOW_DY_PX = 2;                 // décalage vertical du drop-shadow
  const CDL_SHADOW_PROJ_K_X = 0.04;           // lateral parallax (small : chart already busy)
  // 2026-05-28 « un peu plus diffuse » : pénombre filter-free (couches
  // silhouette empilées). PAS de feGaussianBlur — le filtre faisait disparaître
  // les ombres au scroll/resize (raster bug Safari/Chrome + coût connu, cf. v3).
  const CDL_SHADOW_PENUMBRA = [
    { grow: 2.2, opMul: 0.4 },  // halo externe (derrière, large + faible)
    { grow: 0.0, opMul: 1.0 },  // cœur net (devant)
  ];
  // Hard cutoff for the PER-<g> shadow (one <g class="cdl-shadow"> ≈ 5 nodes/candle): beyond this VISIBLE
  // count, skip shadows entirely — at 800 px / 500 bars (1.6 px/bar) they're sub-pixel anyway, and thousands
  // of nodes would freeze. In collapse mode the shadow is a constant ~4 merged <path>s so NODE count stays
  // flat — but its PAINT cost is not flat: 4 stacked semi-transparent paths spanning thousands of sub-paths
  // alpha-blend over the whole surface, which dominates the frame at high res (measured 0.8→12 fps at 16K
  // when dropped). So the dense-mark path below ALSO drops the shadow once candles are sub-perceptual.
  // Shadows are ALSO skipped per-candle while it animates (animThis) — see the depth-shadow block below.
  const CDL_SHADOW_SKIP_AT_NBARS = 500;
  // Two DECOUPLED density thresholds (collapse/steady-state only), because the two layers stop being
  // perceptible at different widths AND have very different paint costs:
  //  • SHADOW_DROP_PX — below this body width the depth-shadow (4 alpha-blended path layers, the paint-
  //    dominant cost: dropping it alone is 0.8→12 fps at 16K) is already a ~1.5% sub-perceptual penumbra.
  //    Drop it FIRST/wider so the common 3–6px band (wide/hi-DPI mid-zoom) isn't stuck on the slow path.
  //  • DENSE_BAR_PX — below this the wick's exact form is invisible too; switch the wick from a non-scaling
  //    stroked round-cap line to a 1px FILLED rect (fill ≪ stroke). Kept lower so crisp wicks survive longer.
  const SHADOW_DROP_PX = 6;
  const DENSE_BAR_PX = 3;
  // Perf (user 2026-05-28 « c moins fluide quand on resize ») — n'émettre les
  // ombres QUE pour les bougies visibles (+ marge). Le rendu inclut jusqu'à
  // ~600 bougies d'overscan hors-écran (clippées par le viewport) : leurs
  // ombres étaient construites + layoutées pour rien (~25 % du DOM bougies).
  // La marge couvre les pans légers du fast-path pour éviter qu'une ombre
  // « pop » au bord ; seul un pan lointain (slow-path) révélera une ombre
  // avec un léger retard, ce que l'overscan rendra au re-render suivant.
  const CDL_SHADOW_VIEW_MARGIN_BARS = 40;

  // Body width of a LOD bucket as a fraction of its full span (the remaining 20% is the
  // inter-bucket gap, so zoomed-out candles read as discrete bars, not a solid block).
  const LOD_BODY_FRAC = 0.8;

  // LOD display list for the candle/volume/macd loops. Each entry carries the
  // OHLC to draw, a representative bar index `i` (for x position + intro stagger),
  // and the body width `bw` in data-space. K=1 → one entry per raw bar (values
  // identical to reading marketData.bars[i] directly, so the zoomed-in path is
  // byte-for-byte unchanged). K>1 → one entry per aggregated bucket, centred on
  // (lo+hi)/2 and widened to span the bucket. Bounded to ~target in both regimes.
  function buildDisplayBars(args: any, marketData: any, renderStart: number, renderEnd: number, bw: number) {
    const buckets = args.lodBuckets;
    const out = [];
    if (buckets && buckets.length) {
      const slotData = args.slotData;
      for (let b = 0; b < buckets.length; b++) {
        const bk = buckets[b];
        out.push({ o: bk.o, h: bk.h, l: bk.l, c: bk.c, i: (bk.lo + bk.hi) / 2, bw: (bk.hi - bk.lo + 1) * slotData * LOD_BODY_FRAC });
      }
    } else {
      const bars = marketData.bars, O = bars.o, H = bars.h, L = bars.l, C = bars.c;                   // Tier 1.4: SoA columns (was per-bar tuple bars[i][0..3])
      for (let i = renderStart; i <= renderEnd; i++) {
        out.push({ o: O[i], h: H[i], l: L[i], c: C[i], i, bw });
      }
    }
    return out;
  }

  // Per-candle vertical geometry from OHLC + the price→pixel map. Single source
  // shared by renderCandles (full draw) and updateLastBar (live-tick mutation)
  // so the two paths can never disagree on a bar's shape. x/width are computed
  // by the caller (data-space, price-invariant); this is the price-derived part.
  function barGeom(o: number, h: number, l: number, c: number, py: (v: number) => number) {
    const yh = py(h), yl = py(l);
    const yo = py(o), yc = py(c);
    const top = Math.min(yo, yc), bot = Math.max(yo, yc);
    return { yh, yl, top, bot, bh: Math.max(1, bot - top), dir: c >= o ? 'up' : 'down' };
  }

  function renderCandles(args: any) {
    const {
      svgId, opts, viewStart, viewEnd,
      renderStart = viewStart, renderEnd = viewEnd,
      bw,
      xb, sx = 1, py,
      introRanges, introFromBar, introStartBar,
    } = args;
    // P5.6 (b8 demolition): the 32-style FULL-intro `use*` flags + their per-style helper args
    // (centerBar/chartCenterX/magRand/shockR/…/holoDelayPx) are GONE — that reveal machinery was
    // reachable ONLY through training.ts renderChart's `isGpuIntro` path, which is provably dead
    // (see docs/HANDOFF-games-chart-api-P5-RESUME.md reachability linchpin). Every LIVE caller
    // (createChart chart/render.ts NO_INTRO, training steady) passed them all-false, so each
    // `use*`-gated expression already emitted its falsy branch → this deletion is byte-identical
    // (proven: renderchart-golden + chart-instance-golden). The `introRanges`/`introFromBar`/
    // `introStartBar` → `animThis` machinery STAYS: it drives the LIVE 'quick' answer-reveal
    // (createChart introAnimate:'quick', the `.cdl.anim` + orb per-<g>).
    // Coord-space convention. After commit ea9bba5 wrapped candles in
    // <g class="chart-pan" transform="translate(tx) scale(sx,1)">, the candle SVG attrs
    // (x/x1/y1/etc.) live in data-space. The one remaining pixel-space quantity is the DEVICE
    // body width `bwPx = bw·sx`, which drives the density LOD thresholds (SHADOW_DROP_PX /
    // DENSE_BAR_PX — sub-perceptual dropping). (The per-style pixel helpers that also needed
    // cxPx were removed with the 32-style SVG intro in P5.6.)
    const marketData = _main.marketData;
    let candlesEls = '';
    // Arcade anchoring data (data-space): lets the 13 arcades read candle
    // tops/wicks from svg._arcadeData instead of scanning rect.body/line.wick — so the steady-state path-
    // collapse of the candle layer can't break them. Populated in the loop below; consumed via arcade/helpers.js.
    const arcadeCandles = [];
    const arcadeWicks = [];
    const collapse = !!args.collapse;
    // §depth-shadow perf cap — in PER-<g> mode, skip shadows when the VISIBLE candles are too narrow to read
    // the silhouette (sub-pixel): each candle's shadow is ~5 DOM nodes, so >500 of them would freeze. The cap
    // is on (viewEnd - viewStart + 1), NOT the rendered range (overscan would trip it post-intro — user
    // 2026-05-28 « les ombres disparaissent au scroll/resize »). In COLLAPSE mode the whole shadow is a constant
    // 4 merged <path>s (node count independent of candle count), so the cap no longer applies — shadows render
    // at every zoom level; the path-`d` length tracks the shadow-band display-bar count (LOD-capped in practice).
    const nVisibleBars = viewEnd - viewStart + 1;
    // Morph seed (asset-switch reflow, chart/candle-reflow.ts): per-<g> candles WITHOUT shadows —
    // the silhouette is dropped during motion exactly like the intros (the morph re-homes only the
    // body/wick), and per-frame shadow mutation would be pure cost. Gated on args.morph (default
    // off → every existing render is byte-identical).
    const morphMode = !!args.morph;
    const cdlShadowSkip = morphMode || (!collapse && nVisibleBars > CDL_SHADOW_SKIP_AT_NBARS);
    // Only candles in this band get a shadow (visible viewport + small margin).
    const shadowLo = viewStart - CDL_SHADOW_VIEW_MARGIN_BARS;
    const shadowHi = viewEnd + CDL_SHADOW_VIEW_MARGIN_BARS;
    // LOD display list — raw bars (K=1, byte-identical) or aggregated buckets
    // (K>1, args.lodBuckets from render-singletons.lodBuckets — a cached mip slice). One loop below ⇒
    // every intro effect / shadow / orb applies to buckets for free, so dense
    // low-timeframe levels animate in bounded (LOD-aware intros).
    const displayBars = buildDisplayBars(args, marketData, renderStart, renderEnd, bw);
    // Collapse mode (steady state): emit candles [renderStart..renderEnd-1] as a handful of merged <path>s
    // instead of one <g class="cdl"> each (~150× fewer nodes), keeping the LAST candle as a per-<g> cdl so the
    // editor's live updateLastBar (mutates .cdl:last-child) keeps working. Gated off during intros (per-candle
    // animation needs the <g>). Bodies/wicks are pixel-exact; the merged shadow's z-order is sub-perceptual.
    const lastK = displayBars.length - 1;
    let upBodyD = '', dnBodyD = '', upWickD = '', dnWickD = '';
    // #14b : recoloration par-barre (colonne u32 RGBA 0xRRGGBBAA, alpha 0 = pas d'override). Le
    // corps de bougie prend un fill INLINE (spécificité (1,0,0,0) : bat la classe .body.up/.down,
    // (0,3,0) — idiome maison, cf. wick-fill). En collapse, les barres colorées sont BUCKETÉES par
    // couleur (1 <path> / couleur distincte, patron delta-histogramme) au lieu des paths up/dn.
    const barColors: Uint32Array | undefined = args.barColors;
    const coloredBodyD = new Map<number, string>();
    const coloredWickD = new Map<number, string>(); // mèche stroke recolorée (candle ENTIÈRE), bucketée par couleur
    const coloredWickFillD = new Map<number, string>(); // mèche dense-fill recolorée (sub-perceptuel)
    const cssFill = rgbaCssFill; // format inline RGBA ÉPINGLÉ (chart-render/rgba-css.ts), partagé bougies + séries flux
    // ARRONDI de l'index : un bucket LOD (dézoom) a un centre FRACTIONNAIRE (_d.i = (lo+hi)/2) ;
    // barColors[14.5] serait undefined→0→transparent (couleurs perdues au dézoom pair = le cas
    // COMMUN). On échantillonne la barre représentative entière du bucket.
    const barColorAt = (bi: number): number => (barColors ? barColors[Math.round(bi)] >>> 0 : 0);
    const bodyFill = (bi: number): string => {
      const c = barColorAt(bi);
      return (c & 255) === 0 ? '' : ` style="${cssFill(c)}"`;
    };
    // la MÈCHE prend le même override (candle entière recolorée — l'override supplante la teinte
    // dir de .wick.up/.down ; le stroke inline bat la classe). Même couleur que le corps.
    const cssStroke = rgbaCssStroke;
    const wickStroke = (bi: number): string => {
      const c = barColorAt(bi);
      return (c & 255) === 0 ? '' : ` style="${cssStroke(c)}"`;
    };
    let upWickFillD = '', dnWickFillD = ''; // dense-mark: wicks as thin FILLED rects (sub-perceptual collapse only)
    // Snapping device-pixel (anti-flou résiduel Chrome, chart/éditeur via args.snapUnit>0,
    // 0 = off → byte-identique, le training ne le passe pas) : l'AA de Chrome à positions
    // FRACTIONNAIRES éteint/fusionne des colonnes denses sub-pixel (sonde isolée : 32/40
    // colonnes survivantes vs 40/40 WebKit ; snappé = 40/40 dans les deux). snapUnit =
    // unités émises par pixel DEVICE (EMIT_PX_FACTOR/dpr) ; bords gauche/droit des rects
    // collapse posés sur la grille device, largeur ≥ 1 px device — le trick canvas de
    // TradingView. Le translate externe est snappé pareil (chart-frame/fast path), sinon
    // la phase fractionnaire du composite détruirait la grille.
    const SN = args.snapUnit || 0;
    const snapL = SN ? (v: number) => Math.round(v / SN) * SN : (v: number) => v;
    const snapW = SN ? (v: number) => Math.max(SN, Math.round(v / SN) * SN) : (v: number) => v;
    // Snap Y (netteté §11, args.snapYUnit = 1/dpr px CSS en mode split, 0 = off byte-identique) :
    // les y du pan sont en PIXELS CSS (le transform ne scale que X) → bords haut/bas des corps
    // et extrémités de mèches posés sur la grille device, cœurs à pleine opacité, frange d'AA
    // ≤ 1 px device par bord. Écrivains collapse + per-<g> du dernier candle (vague 3 : c'est
    // le candle LIVE — updateLastBar le mute avec LE MÊME quantum via opts.snapYUnit, parité
    // attribut-pour-attribut préservée).
    const SNY = args.snapYUnit || 0;
    const snapY = SNY ? (v: number) => Math.round(v / SNY) * SNY : (v: number) => v;
    // snapSpan (the shared two-edges-then-derived-size device snap) is imported at module top from bar-geom.ts.
    // L3 — Y dans le transform : les bougies sont émises en localE (espace du sous-groupe .price-space)
    // pour SUIVRE l'autoscale prix sans rebuild. On snappe TOUJOURS en pixels device d'abord (snapY,
    // grille nette) PUIS on convertit en localE : EY(yPix) = (yPix − tyBuild)·invSyZoom. Net écran =
    // tyBuild + EY(yPix)·syZoom = yPix EXACTEMENT ⟹ netteté identique au pré-L3. Les HAUTEURS (deltas Y)
    // se convertissent par le seul facteur d'échelle d·ISZ. Identité quand non câblé (training / non-split :
    // tyBuild absent ⟹ TYB=0, invSyZoom absent ⟹ ISZ=1 ⟹ EY(y)=y, d·1=d : byte-identique).
    const TYB = args.tyBuild || 0, ISZ = args.invSyZoom || 1;
    const EY = (v: number) => (v - TYB) * ISZ;
    const shLineD: string[] = [], shRectD: string[] = []; // merged shadow path-`d` per penumbra layer (collapse only)
    for (let _k = 0; _k < displayBars.length; _k++) {
      const _d = displayBars[_k];
      const i = _d.i, o = _d.o, h = _d.h, l = _d.l, c = _d.c, bw = _d.bw, bwPx = _d.bw * sx;
      // Decoupled LOD-of-detail (see SHADOW_DROP_PX / DENSE_BAR_PX). The last candle (_k===lastK) always
      // stays full-detail (per-<g>, live-updatable). dropShadow ⊇ dense (6 > 3), so the 3–6px band keeps
      // a crisp stroked wick but loses the (imperceptible, paint-heavy) shadow.
      const mergeable = collapse && _k < lastK;
      // dropShadow sur `collapse` (PAS mergeable — fix vague 3) : le dernier candle per-<g>
      // gardait son ombre quand TOUS ses voisins l'avaient droppée par densité → halo
      // orphelin sur le candle live (la « tache floue » vue par le user). Même seuil que
      // les voisins ; training (collapse=false) inchangé.
      const dropShadow = collapse && bwPx < SHADOW_DROP_PX;
      const dense = mergeable && bwPx < DENSE_BAR_PX;
      const cx = xb(i);
      const { yh, yl, top, bot, bh, dir } = barGeom(o, h, l, c, py);
      const animRange = introRanges.find((r: { start: number; end: number; dir: string }) => i >= r.start && i <= r.end);
      const animThis = !!opts.introAnimate && (introRanges.length ? !!animRange : i >= introFromBar);
      const idx = animRange ? (animRange.dir === 'left' ? animRange.end - i : i - animRange.start) : (animThis ? (i - introStartBar) : 0);
      const cyMid = (top + bot) / 2;
      const orbR = Math.max(7, bw * 1.8);
      const fillRef = dir === 'up' ? 'fireUp' : 'fireDown';
      // §depth-shadow — per-candle silhouette behind body/wick. First child
      // of the candle <g> so it renders bottom (behind everything else).
      //
      // edgeRatio uses BAR INDEX (dimensionless), not pixel-space: cx (from xb) is in chart DATA
      // coords, scaled by the chart-pan transform later, so a pixel-space centre would render the
      // shadow ~900 px off its candle. Bar index works in any coord system: centerBarIdx =
      // (viewStart + viewEnd)/2, half-range = (viewEnd - viewStart)/2.
      let shadowEl = '';
      // Perf — the depth shadow is the bulk of a candle's node count (≈5 of 8) and the costliest to paint
      // (stacked semi-transparent alpha-blends). DROP it while a candle is animating (animThis): a per-<g>
      // intro transforms every candle every frame on the MAIN thread (SVG sub-elements don't get their own
      // GPU layer), and the editor's enlarge preview runs TWO intros at once → thousands of shadow nodes
      // repainting per frame = the jank. The shadow renders the instant candles settle (steady-state collapse
      // / the post-intro re-render). User-approved 2026-06-08 (« drop shadows during intro animations »).
      // Invariant: in collapse/steady mode animThis is ALWAYS false (callers pass collapse=!introActive, and
      // animThis requires introAnimate), so this `!animThis` never starves the merged-shadow branch below.
      if (!dropShadow && !cdlShadowSkip && !animThis && i >= shadowLo && i <= shadowHi) {
        const centerBarIdx = (viewStart + viewEnd) / 2;
        const halfBars = (viewEnd - viewStart) / 2;
        const edgeRatio = halfBars > 0 ? Math.min(1, Math.abs(i - centerBarIdx) / halfBars) : 0;
        // Lateral parallax in DATA units : shift by up to ±0.4 bar width at
        // the edges (bw · CDL_SHADOW_PROJ_K_X · 10), sign = away from center.
        const dirSign = i >= centerBarIdx ? 1 : -1;
        const sOx = dirSign * edgeRatio * bw * CDL_SHADOW_PROJ_K_X * 10;
        const bcx = cx + sOx;
        const bbx = cx - bw / 2 + sOx;
        const bby = top + CDL_SHADOW_DY_PX;
        const wy1 = yh + CDL_SHADOW_DY_PX;
        const wy2 = yl + CDL_SHADOW_DY_PX;
        // Pénombre filter-free : on empile les couches CDL_SHADOW_PENUMBRA
        // (large+faible d'abord = derrière, nette ensuite = devant). Bords
        // adoucis sans feGaussianBlur (qui disparaissait au scroll/resize).
        if (collapse && _k < lastK) {
          // Merge into the per-penumbra-layer shadow paths (rect = body silhouette, line = wick silhouette).
          // Same geometry/toFixed as the per-<g> form below; a single path with constant *-opacity per layer.
          for (let li = 0; li < CDL_SHADOW_PENUMBRA.length; li++) {
            const ly = CDL_SHADOW_PENUMBRA[li];
            shLineD[li] = (shLineD[li] || '') + `M${bcx.toFixed(1)} ${EY(wy1 - ly.grow).toFixed(1)}V${EY(wy2 + ly.grow).toFixed(1)}`;
            shRectD[li] = (shRectD[li] || '') + `M${(bbx - ly.grow).toFixed(1)} ${EY(bby - ly.grow).toFixed(1)}h${(bw + 2 * ly.grow).toFixed(1)}v${((bh + 2 * ly.grow) * ISZ).toFixed(1)}h${(-(bw + 2 * ly.grow)).toFixed(1)}z`;
          }
        } else {
          let layers = '';
          for (const ly of CDL_SHADOW_PENUMBRA) {
            const op = (CDL_SHADOW_OPACITY * ly.opMul).toFixed(3);
            layers += `<line x1="${bcx.toFixed(1)}" y1="${EY(wy1 - ly.grow).toFixed(1)}" x2="${bcx.toFixed(1)}" y2="${EY(wy2 + ly.grow).toFixed(1)}" stroke="#000" stroke-opacity="${op}" stroke-width="${(1.2 + ly.grow).toFixed(1)}" stroke-linecap="round"/>`
              + `<rect x="${(bbx - ly.grow).toFixed(1)}" y="${EY(bby - ly.grow).toFixed(1)}" width="${(bw + 2 * ly.grow).toFixed(1)}" height="${((bh + 2 * ly.grow) * ISZ).toFixed(1)}" fill="#000" fill-opacity="${op}"/>`;
          }
          shadowEl = `<g class="cdl-shadow" pointer-events="none" aria-hidden="true">${layers}</g>`;
        }
      }
      if (collapse && _k < lastK) {
        // Merge into the up/down body + wick paths (same geometry/toFixed as the <rect class="body">/<line
        // class="wick"> below; rect = M x y h w v h h -w z, wick = M cx yh V yl). Reuses the .body/.wick CSS.
        const blS = snapL(cx - bw / 2), bwS = snapW(bw);
        // Snap des DEUX bords Y puis hauteur DÉRIVÉE (jamais top et bh indépendamment :
        // l'erreur s'accumulerait sur le bord bas) ; hauteur ≥ 1 px device. py est déjà
        // clampé ±2·chartH (barGeom) — snap APRÈS clamp.
        const topS = snapY(top), bhS = snapSpan(snapY, SNY, top, top + bh, bh);
        const bodyD = `M${blS.toFixed(1)} ${EY(topS).toFixed(1)}h${bwS.toFixed(1)}v${(bhS * ISZ).toFixed(1)}h${(-bwS).toFixed(1)}z`;
        if (dense) {
          // Sub-perceptual: keep the bw-wide body fill, but draw the wick as a 1px FILLED rect (a fill is
          // far cheaper to rasterize than a non-scaling stroked round-cap line) centered on cx. 1px on
          // screen = 1/sx in data space (fills scale with the chart-pan transform; strokes don't).
          const ww = sx > 0 ? 1 / sx : bw;   // 1px on screen; sx=0 (pre-layout/invisible) → fall back to bw, no Infinity
          const wlS = snapL(cx - ww / 2), wwS = snapW(ww);
          const yhS = snapY(yh), whS = snapSpan(snapY, SNY, yh, yl, yl - yh);   // mêmes deux-bords-puis-hauteur que le corps
          const wickFD = `M${wlS.toFixed(2)} ${EY(yhS).toFixed(1)}h${wwS.toFixed(2)}v${(whS * ISZ).toFixed(1)}h${(-wwS).toFixed(2)}z`;
          const oc = barColorAt(i);
          if ((oc & 255) !== 0) { // candle ENTIÈRE recolorée → bucket couleur (corps + mèche)
            coloredBodyD.set(oc, (coloredBodyD.get(oc) ?? '') + bodyD);
            coloredWickFillD.set(oc, (coloredWickFillD.get(oc) ?? '') + wickFD);
          } else if (dir === 'up') { upBodyD += bodyD; upWickFillD += wickFD; } else { dnBodyD += bodyD; dnWickFillD += wickFD; }
        } else {
          const wickD = `M${(SN ? snapL(cx) : cx).toFixed(1)} ${EY(snapY(yh)).toFixed(1)}V${EY(snapY(yl)).toFixed(1)}`;   // centre du trait sur la grille (phase d'AA stable) ; extrémités V snappées — le cap rond déborde d'un demi-trait, même rendu que TradingView
          const oc = barColorAt(i);
          if ((oc & 255) !== 0) { // candle ENTIÈRE recolorée → bucket couleur (corps + mèche)
            coloredBodyD.set(oc, (coloredBodyD.get(oc) ?? '') + bodyD);
            coloredWickD.set(oc, (coloredWickD.get(oc) ?? '') + wickD);
          } else if (dir === 'up') { upBodyD += bodyD; upWickD += wickD; } else { dnBodyD += bodyD; dnWickD += wickD; }
        }
      } else {
        // Snap du per-<g> (vague 3 — en mode split ce chemin n'est QUE le dernier candle,
        // le candle LIVE que le user fixe : mesuré à 0,2-0,4 px device hors grille + wobble
        // 0,2 px par tick). Même règle deux-bords-puis-hauteur que le collapse ; PARITÉ
        // updateLastBar obligatoire (il mute ces attrs avec le même quantum via
        // opts.snapYUnit — last-bar-fastpath.test). SN/SNY=0 (training) → identité.
        const wxS = SN ? snapL(cx) : cx;
        const blgS = snapL(cx - bw / 2), bwgS = snapW(bw);
        const topgS = snapY(top), bhgS = snapSpan(snapY, SNY, top, top + bh, bh);
        candlesEls += `<g class="cdl ${dir}${morphMode ? ' morph-cdl' : ''}${animThis ? ' anim' : ''}" style="--i:${idx}">`
          + shadowEl
          + (animThis ? `<circle class="orb" cx="${cx.toFixed(1)}" cy="${cyMid.toFixed(1)}" r="${orbR.toFixed(1)}" fill="url(#${fillRef})"/>` : '')
          + `<line class="wick ${dir}" x1="${wxS.toFixed(1)}" y1="${EY(snapY(yh)).toFixed(1)}" x2="${wxS.toFixed(1)}" y2="${EY(snapY(yl)).toFixed(1)}" stroke-linecap="round"${wickStroke(i)}/>`
          + `<rect class="body ${dir}" x="${blgS.toFixed(1)}" y="${EY(topgS).toFixed(1)}" width="${bwgS.toFixed(1)}" height="${(bhgS * ISZ).toFixed(1)}"${bodyFill(i)}/>`
          + `</g>`;
      }
      // Same geometry, data-space — mirrors the <rect class="body">/<line class="wick"> the arcades used to scan.
      arcadeCandles.push({ x: cx - bw / 2, y: top, w: bw, h: bh, kind: dir });
      arcadeWicks.push({ x: cx, y1: yh, y2: yl });
    }
    if (collapse) {
      // Assemble the merged historical layer: shadow paths (behind) → wick paths → body paths (body on top,
      // matching the per-<g> shadow/wick/body order), then the last candle's <g> already in candlesEls (on top).
      let shadowEls = '';
      for (let li = 0; li < CDL_SHADOW_PENUMBRA.length; li++) {
        const ly = CDL_SHADOW_PENUMBRA[li];
        const op = (CDL_SHADOW_OPACITY * ly.opMul).toFixed(3);
        if (shLineD[li]) shadowEls += `<path class="cdl-shadow" d="${shLineD[li]}" stroke="#000" stroke-opacity="${op}" stroke-width="${(1.2 + ly.grow).toFixed(1)}" fill="none" stroke-linecap="round" pointer-events="none" aria-hidden="true"/>`;
        if (shRectD[li]) shadowEls += `<path class="cdl-shadow" d="${shRectD[li]}" fill="#000" fill-opacity="${op}" pointer-events="none" aria-hidden="true"/>`;
      }
      let bodyEls = (upBodyD ? `<path class="body up" d="${upBodyD}"/>` : '') + (dnBodyD ? `<path class="body down" d="${dnBodyD}"/>` : '');
      for (const [c, d] of coloredBodyD) bodyEls += `<path class="body flux-barcolor" style="${cssFill(c)}" d="${d}"/>`; // 1 path / couleur (§14b)
      let wickEls = (upWickD ? `<path class="wick up" fill="none" stroke-linecap="round" d="${upWickD}"/>` : '') + (dnWickD ? `<path class="wick down" fill="none" stroke-linecap="round" d="${dnWickD}"/>` : '');
      for (const [c, d] of coloredWickD) wickEls += `<path class="wick flux-barcolor" fill="none" stroke-linecap="round" style="${cssStroke(c)}" d="${d}"/>`; // mèche recolorée (§14b)
      // Dense-mark wicks: FILLED (not stroked), colored to match .wick (mint/ruby @0.65). var() is invalid
      // in presentation attributes, so set fill via inline style. No pointer-events attr (same as the
      // stroked wick/body — candle interactions go through the overlay layer, not these paths).
      let wickFillEls = (upWickFillD ? `<path class="wick-fill up" style="fill:rgba(var(--mint-rgb),0.65)" d="${upWickFillD}"/>` : '')
        + (dnWickFillD ? `<path class="wick-fill down" style="fill:rgba(var(--ruby-rgb),0.65)" d="${dnWickFillD}"/>` : '');
      for (const [c, d] of coloredWickFillD) wickFillEls += `<path class="wick-fill flux-barcolor" style="${cssFill(c)}" d="${d}"/>`; // mèche dense recolorée
      candlesEls = shadowEls + wickFillEls + wickEls + bodyEls + candlesEls;
    }
    return { candlesEls, arcadeCandles, arcadeWicks };
  }

  function setCdlDir(node: Element, dir: string) { node.classList.remove('up', 'down'); node.classList.add(dir); }

  // Live-tick fast path: mutate ONE existing candle <g> in place to a new OHLC instead of
  // rebuilding the whole SVG. Only the price-derived geometry changes (wick y, body y/height,
  // up/down direction, and the depth-shadow's y/height) — x and width are price-invariant, so
  // they are left untouched. Every attribute is recomputed ABSOLUTELY via the same barGeom the
  // full draw uses (renderCandles), with identical toFixed(1), so the result is attribute-for-
  // attribute identical to a fresh render of this bar — no drift (see last-bar-fastpath.test.mjs).
  // `cdlEl` is the candle's <g class="cdl">; `bar` is [o,h,l,c]; `opts.py` is the price→pixel map.
  // Returns true when applied, false when the node shape is unexpected (caller then full-renders).
  //
  // PRECONDITIONS (caller-enforced — this moves ONLY the last bar, never the axis or its siblings):
  //   1. The visible price range is unchanged by the new OHLC, so `py` is the same map the chart
  //      was last drawn with. If the tick prints a new high/low beyond the axis band, the caller
  //      must full-render to refit (otherwise the sibling bars would be stale). See tryLiveFastPath.
  //   2. The candle is NON-animated (the editor renders introAnimate:false): its class is exactly
  //      `cdl up|down` with no `anim` token and no <circle class="orb"> child — so the dir-swap
  //      stays byte-stable and there is no orb position to keep in sync.
  function updateLastBar(cdlEl: Element, bar: number[], opts: any) {
    if (!cdlEl || !bar) return false;
    const py = opts && opts.py;
    if (typeof py !== 'function') return false;
    const wick = cdlEl.querySelector('.wick'), body = cdlEl.querySelector('.body');
    if (!wick || !body) return false;
    // opts.snapYUnit (vague 3) : LE MÊME quantum Y device que le render per-<g> (threadé par
    // le caller depuis le stash du frame) — sans lui le candle live wobblait de 0,2 px device
    // à chaque tick et re-sortait de la grille que le full render venait de poser. 0 = brut
    // (training/éditeur legacy — byte-identique). Les ombres restent BRUTES comme au render.
    const SNY = (opts && opts.snapYUnit) || 0;
    const snapY = SNY ? (v: number) => Math.round(v / SNY) * SNY : (v: number) => v;
    // L3 — parité avec le per-<g> du render : émission localE (snap device PUIS conversion px→localE).
    // Identité quand non câblé (tyBuild/invSyZoom absents ⟹ TYB=0/ISZ=1 ⟹ byte-identique training/legacy).
    // Le caller (applyLiveBar) thread tyBuild/invSyZoom depuis le MÊME stash que le full render ⟹ le
    // candle live reste collé aux bougies figées sous le transform de .price-space.
    const TYB = (opts && opts.tyBuild) || 0, ISZ = (opts && opts.invSyZoom) || 1;
    const EY = (v: number) => (v - TYB) * ISZ;
    const { yh, yl, top, bh, dir } = barGeom(bar[0], bar[1], bar[2], bar[3], py);
    const topS = snapY(top), bhS = snapSpan(snapY, SNY, top, top + bh, bh);
    wick.setAttribute('y1', EY(snapY(yh)).toFixed(1));
    wick.setAttribute('y2', EY(snapY(yl)).toFixed(1));
    body.setAttribute('y', EY(topS).toFixed(1));
    body.setAttribute('height', (bhS * ISZ).toFixed(1));
    // Only rewrite the up/down token when the direction actually flips (rare intra-bar): a no-op class
    // write still marks the node style-dirty. cdl/wick/body always carry the dir token together, so the
    // parent's token is an accurate proxy for all three.
    if (!cdlEl.classList.contains(dir)) { setCdlDir(cdlEl, dir); setCdlDir(wick, dir); setCdlDir(body, dir); }
    // Depth shadow (optional — absent when shadows are skipped at high bar density). Its children
    // are [line, rect] per penumbra layer (see renderCandles), so child count == 2·PENUMBRA.length;
    // only y/height move (x/width invariant). The per-child guards no-op a malformed group safely.
    const sg = cdlEl.querySelector('.cdl-shadow');
    if (sg) {
      const wy1 = yh + CDL_SHADOW_DY_PX, wy2 = yl + CDL_SHADOW_DY_PX, bby = top + CDL_SHADOW_DY_PX;
      let ci = 0;
      for (const ly of CDL_SHADOW_PENUMBRA) {
        const ln = sg.children[ci++], rc = sg.children[ci++];
        if (ln) { ln.setAttribute('y1', EY(wy1 - ly.grow).toFixed(1)); ln.setAttribute('y2', EY(wy2 + ly.grow).toFixed(1)); }
        if (rc) { rc.setAttribute('y', EY(bby - ly.grow).toFixed(1)); rc.setAttribute('height', ((bh + 2 * ly.grow) * ISZ).toFixed(1)); }
      }
    }
    return true;
  }

  // F5 — the renderSeries[type] keyed-dispatch registry (the RepresentationDescriptor render
  // surface, src/chart-render/representation.ts). Candle is registered VERBATIM — the exact
  // closure above, SVG output unchanged (the GPU renderPrimitive pack body is DP-2-gated).
  // Null prototype + quoted-string keys: the dispatch can never collide with an
  // Object.prototype member on a future type id, and stays mangle-safe by construction
  // (RENDER_SERIES_RESERVED is the allowlist feed for the gated mangleProps end-step).
  // Per-instance by necessity: renderCandles closes over THIS factory's `_main`.
  const renderSeries: RenderSeriesRegistry = Object.create(null);
  renderSeries['candle'] = renderCandles;

  return { bind, renderEventMarkers, renderRangeMarkers, renderCandles, renderSeries, updateLastBar };
};

// The candle engine is a pure ESM module: consumers import { createChartRender } — the
// per-instance factory each ChartView / createChart / editor-mini OWNS (isolated `_main`,
// docs/PLAN-chart-render-factory.md). The module-default singleton (and its strangler-fig
// `.create` shim) died in P6 S2: an engine only ever exists as an owned instance.
