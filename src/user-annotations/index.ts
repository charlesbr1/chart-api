import { getAssetSeries } from '../chart-ui/data-layer-registry.ts';   // the tier-safe data-layer seam (was window.AssetSeries)
import { setUserAnnotations } from '../chart/user-annotations-registry.ts';   // window-drop: self-register into the T3 seam (was window.UserAnnotations); the chart lib reads getUserAnnotations()
import {
  init,
  registerDrawContext,
  canEditChart,
  attachChart,
  detachChart,
  setupGlobalListeners,
  setDrawTool,
  clearAll,
  undo,
  redo,
  canUndo,
  canRedo,
  resetHistory,
  rerender,
  getState,
  dispatchAction,
  dispatchActions,
  triggerClick,
  triggerMove,
  triggerPointerDown,
} from './events.ts';
import { reindex } from './render.ts';   // re-index a label's cull extent after an in-place (TextSettings) edit
import { computeLoupeKids, loupeTfRing, loupeSpanBars } from './loupe-data.ts';
import { epochAtFrac } from './codec.ts';
import { evaluateSentinelEdges, markSentinelSeen, EDGE_ROLE, EDGE_SEEN_SETTLED } from './sentinel.ts';
import { lastClosedBar } from '../core/bar-time.ts';   // #112 ladder grade: drop a still-forming derived bucket (closed-bars-only)
import { gradeLadder, ladderGeom, revealedLastBar } from '../chart-render/drawings/posladder.ts';   // #112: the pure lifecycle grader + memo-geom + reveal-clamp (leaf engine, all unit-testable)
import { computeMeasureRankPoint, finalizeMeasureRank, winretRankBootstrap, measureRankGeom } from '../chart-render/drawings/measure-rank.ts';   // #96 Règle percentile (S-STATS first consumer): cheap point + the off-thread band
import { computeQfibPoint, finalizeQfib, qfibBandsBootstrap, qfibGeom } from '../chart-render/drawings/qfib.ts';   // #95 Échelle de retracement empirique (S-STATS 2nd consumer): cheap levels + the off-thread band
import { computeNulloddsPoint, finalizeNullodds, nulloddsBands, nulloddsGeom } from '../chart-render/drawings/nullodds.ts';   // #94 Cote nulle (S-STATS 3rd consumer): cheap race shares + the off-thread CI + measured null (cacheable:false)
import { getDefaultScaleMode } from '../chart-render/render-singletons.ts';   // the process-wide scale-mode default (fallback when the host port omits getScaleMode)
import { computeVolconePoint, finalizeVolcone, volconeBands, volconeGeom } from '../chart-render/drawings/volcone.ts';   // #97 Cône de volatilité (S-STATS 4th consumer): cheap rails + the off-thread sup-t simultaneous bands (cacheable:false)
import { computeTimerulerPoint, finalizeTimeruler, timerulerBands, timerulerGeom } from '../chart-render/drawings/timeruler.ts';   // #98 Règle des délais (S-STATS 5th consumer): cheap KM census + the off-thread first-passage CI (cacheable:true)
import { computeLevelAudit, levelauditGeom } from '../chart-render/drawings/levelaudit.ts';   // #92 Mémoire de niveau (S-STATS 6th/last consumer): a SYNCHRONOUS per-level touch census (no Worker; line-memoised, recompute-on-demand is cheap)
import { resolvePlan, planGeom } from './plan.ts';   // #89 Plan armé: the armed-POSITION auto-resolution (FUSION — position + sentinel, the #88 augment extended to a 3-level position; synchronous, line-memoised like _life)
import { resolveConvict, convictGeom, CONVICT_CALLS } from './convict.ts';   // #102 Tampon de conviction: a VLINE with a directional call → graded vs the strict bias (FUSION — vline augment, not a new kind; synchronous, line-memoised like _plan)
import { resolveTrendlineGrade, resolveHlineGrade, selfgradeTrendlineGeom, selfgradeHlineGeom } from './selfgrade.ts';   // #79 Auto-évaluation: an UN-armed trendline/hline self-grades (rides / touch-census) when the « Auto-évaluation » layer is on (FUSION — augment, not a new kind; synchronous, line-memoised like _convict)
import { makeStatsCache } from '../core/stats-cache.ts';   // S-STATS Layer-2 distribution cache
import { stampPfCount, stampPfTrend, pfStampKey, type PfGridStamp as PfCountStamp } from '../chart-render/drawings/pfcounts.ts';   // DP-3 P5: the count/45° snap+derive passes (pure; the grid arrives via port.getPfGrid — the engine's own structural grid contract)

// A committed drawing — the open per-kind payload bag (kind + optional p1/p2/price/width + sidecars like
// _kids/_rank/_life addressed dynamically). Reuse events.ts's own Line (the type its getState threads + its
// DataHost.cycleTf contract uses) so this orchestrator's `line` is exactly what the reducer hands it and what
// `getState().lines.includes(line)` accepts. Derived via getState's return (Line is module-private to events).
// Each strict leaf-engine *Line param (qfib/nullodds/… {p1: Anchor}) is stricter than this open Line, so the
// leaf calls carry an erasable `as Parameters<typeof fn>[i]` cast at that boundary (the runtime kind-guard proves it).
type Line = ReturnType<typeof import('./events.ts').getState>['lines'][number];

// Leaf-engine boundary types. The per-tool *Line / *Point interfaces (qfib/nullodds/… {p1: Anchor}, the
// stamped point objects) are module-private to chart-render/drawings/* — not exported — so they're referenced
// structurally off the imported functions' own signatures (zero new surface, stays in lockstep if a leaf's
// shape changes). The open `Line` (events) is wider than each *Line, and a sidecar field (line._rank/_qfib/…)
// is `unknown` on Line's index — so the kind-guarded call sites carry an erasable `as <LeafType>` at this boundary.
type RankLine = NonNullable<Parameters<typeof computeMeasureRankPoint>[1]>;
type RankPoint = NonNullable<ReturnType<typeof computeMeasureRankPoint>>;
type QfibLine = NonNullable<Parameters<typeof computeQfibPoint>[1]>;
type QfibPoint = NonNullable<ReturnType<typeof computeQfibPoint>>;
type NulloddsLine = NonNullable<Parameters<typeof computeNulloddsPoint>[1]>;
type NulloddsPoint = NonNullable<ReturnType<typeof computeNulloddsPoint>>;
type VolconeLine = NonNullable<Parameters<typeof computeVolconePoint>[1]>;
type VolconePoint = NonNullable<ReturnType<typeof computeVolconePoint>>;
type TimerulerLine = NonNullable<Parameters<typeof computeTimerulerPoint>[1]>;
type TimerulerPoint = NonNullable<ReturnType<typeof computeTimerulerPoint>>;
type LevelLine = NonNullable<Parameters<typeof computeLevelAudit>[1]>;
type PlanGeomLine = Parameters<typeof planGeom>[0];
type ConvictLine = Parameters<typeof resolveConvict>[0];
type GradeLine = NonNullable<Parameters<typeof resolveTrendlineGrade>[0]>;
type LoupeLine = Parameters<typeof computeLoupeKids>[0];
type LoupeOpts = Parameters<typeof computeLoupeKids>[1];
type LoupeKids = ReturnType<typeof computeLoupeKids>;
type PlanPos = Parameters<typeof resolvePlan>[0];

// The band Worker's message protocol (orchestrator-owned, not a leaf type). A `request` boot is one of two
// shapes: the LEGACY #96 winret-rank boot (no `type`/`sync` → the sync fallback defaults to winretRankBootstrap),
// or the GENERIC #95-onward boot (`type`+`transfer`+`rest`+`sync`, tool-agnostic). `B` = the band the callback
// + the sync fallback yield (QfibBands | RankBand | …); the legacy arm pins B to the winret-rank band.
type RankBand = { ci: ({ lo: number; hi: number } | null) } | null;
type LegacyBandBoot = { magSeq: Float64Array; mag: number; block: number; seed: number; type?: undefined; sync?: never };
type GenericBandBoot<B> = { type: string; transfer: Float64Array; rest: Record<string, unknown>; sync: () => B };
// `type` discriminates the two arms (string on generic, undefined on legacy). The legacy arm's band is always
// the winret-rank band (the sync fallback hard-codes winretRankBootstrap), so the legacy request is request<RankBand>.
type BandBoot<B> = GenericBandBoot<B> | LegacyBandBoot;

// #96: the async bootstrap Worker (chart/stats-worker.ts) — fills the rank's precision band off the main
// thread so the point shows instantly and a 5m/2y chart never hitches on every drag-settle / bar close.
// RESILIENT (mirrors chart-render/path-prebuilder.js): lazy creation; on a crash / module-load failure the
// dead worker is terminated + dropped and ALL requests (in-flight + future) compute the band SYNCHRONOUSLY
// (winretRankBootstrap) — correct, just not offloaded — so a rank is never permanently stranded. `request`'s
// callback ALWAYS receives a band ({ci,nEff} | null), whether from the worker or the sync fallback.
function makeBandWorker() {
  if (typeof Worker === 'undefined' || typeof URL === 'undefined') return null;
  const cbs = new Map<number, { cb: (band: unknown) => void; boot: BandBoot<unknown> }>();
  let worker: Worker | null = null, nextId = 1, deaths = 0, gone = false;
  // The synchronous fallback for ANY tool's band: a generic boot ({type,transfer,rest,sync}, #95 onward) carries
  // its own `sync` closure; the legacy #96 boot ({magSeq,mag,block,seed}, no `type`/`sync`) defaults to
  // winretRankBootstrap — its deployed protocol, kept verbatim so #96 is untouched (no regression risk).
  const syncBand = (boot: BandBoot<unknown>) => (boot.sync ? boot.sync() : winretRankBootstrap(boot.magSeq, boot.mag, { block: boot.block, seed: boot.seed }));
  function ensure() {
    if (worker || gone || deaths >= 2) return worker;        // gave up after repeated failures → sync forever (a permanent load-failure can't loop)
    try {
      worker = new Worker(new URL('../chart/stats-worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e) => { const d = e.data; const it = d && cbs.get(d.id); if (it) { cbs.delete(d.id); it.cb(d.band); } };
      worker.onerror = () => {                               // drop the corpse; resolve in-flight via the SYNC fallback (not a fabricated below-floor)
        deaths++; try { worker!.terminate(); } catch (_) {} worker = null;   // `worker` was just assigned (line above) when this handler bound; TS can't track the closure-captured `let` → non-null assert (the try/catch also covers it)
        const inflight = [...cbs.values()]; cbs.clear();
        for (const it of inflight) it.cb(syncBand(it.boot));
      };
    } catch (_) { deaths = 99; worker = null; }
    return worker;
  }
  return {
    request<B>(boot: BandBoot<B>, cb: (band: B) => void) {
      const w = ensure();
      if (!w) { cb(syncBand(boot) as B); return; }            // unsupported / dead → on-thread band
      const id = nextId++; cbs.set(id, { cb: cb as (band: unknown) => void, boot });
      // a generic boot ({type, transfer, rest, sync}) is the tool-agnostic shape (#95 qfib onward); the legacy
      // #96 boot ({magSeq, mag, block, seed}, no `type`) keeps its deployed winret-rank message VERBATIM. Either
      // way a COPY of the heavy array is transferred so the cached sample stays usable (never detached).
      // (`boot.type` narrows to the generic arm; in the legacy branch TS can't prove a non-empty `type: string`
      //  excludes the generic arm, so the legacy-field reads carry an erasable `as LegacyBandBoot` at this boundary.)
      const heavy = boot.type ? boot.transfer : (boot as LegacyBandBoot).magSeq;
      const copy = heavy.slice();
      const msg = boot.type ? { ...boot.rest, id, type: boot.type, data: copy }   // rest spread FIRST so a future tool's rest can never clobber the protocol fields id/type/data
        : { id, type: 'winret-rank', magSeq: copy, mag: (boot as LegacyBandBoot).mag, block: (boot as LegacyBandBoot).block, seed: (boot as LegacyBandBoot).seed };
      try { w.postMessage(msg, [copy.buffer]); }
      catch (_) { cbs.delete(id); cb(syncBand(boot) as B); }
    },
    dispose() { gone = true; try { if (worker) worker.terminate(); } catch (_) {} worker = null; cbs.clear(); },
  };
}

// Coalesce the async band-fill re-renders: N bands landing within a frame ⇒ ONE rerender (keyed by svgId).
const _rerenderPending = new Set<string>();
function scheduleRerender(svgId: string) {
  if (_rerenderPending.has(svgId)) return;
  _rerenderPending.add(svgId);
  const flush = () => { _rerenderPending.delete(svgId); rerender(svgId); };
  if (typeof requestAnimationFrame !== 'undefined') requestAnimationFrame(flush); else setTimeout(flush, 0);
}

/**
 * COMMIT-TIME data host factory — the data side of the kinds that need series data the render ctx lacks
 * (P1 bypass): the LOUPE's child candles (_kids) and the MEASURE's duration + volume (_stats). Shared by
 * training.js and the standalone chart (chart/drawings-host.ts); plugs into events.js init({ dataHost })
 * at MODULE level (per-svgId DRAW_HOOKS entries get clobbered by game modules — this must survive that).
 *
 *   port.getKey(svgId) -> { asset, tf } | null   (null = data-stamping unsupported on this chart)
 *   port.getMaxEpoch?(svgId) -> sec | null       (reveal clamp for graded puzzles)
 *   port.onMutated?(svgId)                        (in-place tf cycle → persist)
 *
 * ensure(svgId) re-stamps every line whose data key changed — called from the ONE content-settle seam
 * (notifyLinesChanged), so commit / drag-settle / undo-redo / mirror-replay are all covered without
 * per-call wiring. cycleTf(svgId, line) is the loupe chip click (next finer rung, wraps).
 */
// The host's data key (the displayed symbol/timeframe) + the per-svgId seam the consumer provides. getKey is
// required (returns null where data-stamping is unsupported); the rest are optional capabilities (chart vs
// training/editor differ). Matches the JSDoc contract + chart/drawings-host.ts's makeDataHost({...}) call shape.
type DataKey = { asset: string; tf: string };
type DataHostPort = {
  getKey: (svgId: string) => DataKey | null;
  getMaxEpoch?: (svgId: string) => number | null;
  getScaleMode?: () => string | null | undefined;
  getSelfgrade?: (svgId: string) => boolean;
  onMutated?: (svgId: string) => void;
  /** DP-3 P5: the ACTIVE displayed P&F grid (the Class-B wrapper's __pf stamp + its column count) —
   *  null off the pf type. The count/45° stamp pass snaps ordinals + derives targets through it. */
  getPfGrid?: (svgId: string) => { stamp: PfCountStamp; len: number } | null;
};
// optsFor()'s per-pass bundle: the resolved AssetSeries handle (any — window.AssetSeries is untyped) + the
// chart-wide constants the leaf engines need. `series` stays `any` so every leaf *Series param is satisfied.
type StampOpts = {
  series: any;
  asset: string;
  chartTf: string;
  stepSec: (tf: string) => number;
  tfCandidates: unknown;
  resolve: (asset: string, tf: string) => any;
  maxEpoch: number | null;
};
function makeDataHost(port: DataHostPort) {
  const AS = () => getAssetSeries();
  const rankCache = makeStatsCache();   // #96: shared per-(symbol,tf,H,dir,lastClosedBar) winret-distribution cache
  const qfibCache = makeStatsCache();   // #95: shared per-(symbol,tf,dir,band,rule,lastClosedBar) retracement-distribution cache
  const timerulerCache = makeStatsCache();   // #98: shared per-(symbol,tf,H,dir,theta,lastClosedBar) first-passage census cache
  const bandWorker = makeBandWorker();  // #96/#95: off-thread precision band (null ⇒ synchronous fallback), shared by both tools
  const kidsKey = (line: Line, key: DataKey) => { const s = loupeSpanBars(line as LoupeLine); return key.asset + ':' + key.tf + ':' + s.b0 + ':' + s.b1 + ':' + (line.tf || 'auto'); };
  function optsFor(key: DataKey, svgId: string): StampOpts | null {
    const as = AS(); if (!as) return null;
    const series = as.resolve(key.asset, key.tf);
    if (!series) return null;
    return {
      series, asset: key.asset, chartTf: key.tf, stepSec: as.stepSec, tfCandidates: as.TF_ORDER, resolve: as.resolve,
      // graded puzzles: never slice children past the displayed/reveal boundary (loupe-data clamps e1)
      maxEpoch: port.getMaxEpoch ? port.getMaxEpoch(svgId) : null,
    };
  }
  // measure (#12): real elapsed duration between the FRACTIONAL anchors (gapped-aware epochs) +
  // cumulative volume over the rounded bar span (null when the series has no volume — FX/metals).
  // statsKey + stampMeasure run ONLY inside the measure / range3 branches, whose drawings always carry both
  // anchors (the reducer + codec guarantee p1/p2 for these kinds) — `Line.p1?` is optional only because Line
  // spans every kind, so the anchor reads here are un-narrowable non-null at this call site.
  const statsKey = (line: Line, key: DataKey) => { const b0 = Math.round(Math.min(line.p1!.bar, line.p2!.bar)), b1 = Math.round(Math.max(line.p1!.bar, line.p2!.bar)); return key.asset + ':' + key.tf + ':' + b0 + ':' + b1; };
  function stampMeasure(line: Line, opts: StampOpts) {
    const ser = opts.series;
    const bLo = Math.min(line.p1!.bar, line.p2!.bar), bHi = Math.max(line.p1!.bar, line.p2!.bar);
    const b0 = Math.round(bLo), b1 = Math.round(bHi);
    let volSum = null;
    if (ser.vol) {
      let sum = 0, n = 0;
      for (let i = Math.max(0, b0), e = Math.min(ser.length - 1, b1); i <= e; i++) { sum += ser.vol[i]; n++; }
      if (n > 0) volSum = sum;                    // a span past the data end summed NOTHING — « vol 0 » would lie
    }
    // duration only when BOTH anchors sit inside the data: epochAtFrac clamps at the edges, which would
    // silently truncate the elapsed time while the bar count keeps counting — hide it instead (honest).
    const inData = bLo >= 0 && bHi <= ser.length - 1;
    line._stats = { b0, b1, durSec: inData ? Math.abs(epochAtFrac(ser, bHi) - epochAtFrac(ser, bLo)) : 0, volSum };
  }
  // Sentinelle (#88): evaluate an armed level (hline or oblique trendline) against the arbitration series'
  // CLOSED bars (AS.resolve returns the STORED series = all closed, no forming bar → no intrabar lie) and
  // stamp line._life (+ _lifeB) for the chip. evaluateSentinelEdges (sentinel.js) is the ONE closed-bars
  // evaluator the cross-symbol scan also uses (no divergent intrabar path). The geom key re-stamps on edits.
  // log↔linear matters ONLY for an oblique trendline (the drawn line shape differs per axis); hline ignores
  // it. The scale mode is process-wide (the shared render-singletons default owns it) — read live so a
  // toggle re-interprets the line. The host port supplies getScaleMode on the chart (this chart's mode);
  // training/editor omit it → fall back to the process-wide default.
  const readLogScale = () => (port.getScaleMode ? port.getScaleMode() === 'log'
    : getDefaultScaleMode() === 'log');
  const ISOBLIQUE: Record<string, number> = { trendline: 1, channel: 1 };   // edges are sloped → the drawn line shape (hence the verdict) depends on the axis
  const lifeGeom = (line: Line) => {
    if (line.kind === 'channel' && line.p1 && line.p2) return line.p1.bar + ',' + line.p1.price + ',' + line.p2.bar + ',' + line.p2.price + ',' + line.width;
    if ((line.kind === 'trendline' || line.kind === 'rect') && line.p1 && line.p2) return line.p1.bar + ',' + line.p1.price + ',' + line.p2.bar + ',' + line.p2.price;
    return line.price;
  };
  const lifeKey = (line: Line, key: DataKey, serLen: number, logScale: boolean) => key.asset + ':' + key.tf + ':' + lifeGeom(line) + ':' + (line.armEpoch || 0) + ':' + serLen + ':' + (ISOBLIQUE[line.kind] ? (logScale ? 'L' : 'l') : '');   // scale only re-shapes OBLIQUE edges → a toggle re-stamps trendline/channel only (constant hline/rect verdicts are axis-independent)
  function stampLife(svgId: string, line: Line, opts: StampOpts, logScale: boolean, nowSec: number) {
    const edges = evaluateSentinelEdges(line, opts.series, { arbTf: opts.chartTf, stepSec: opts.stepSec(opts.chartTf) || 0, nowSec, logScale });
    line._life = edges[0] ? edges[0].life : undefined;   // edge 0 = the primary (hline/trendline line, rect top, channel base)
    if (edges[1]) line._lifeB = edges[1].life; else delete line._lifeB;   // edge 1 = rect bottom / channel far (2-edge kinds only)
    let persist = false;
    for (let i = 0; i < edges.length; i++) {
      // role is FROZEN per edge at arm (persisted). Re-freeze when a drag cleared it (or a legacy level
      // lacks it) so a later tf/scale switch can't flip support↔résistance → persist the freeze.
      const r = edges[i].role;
      if (r && line[EDGE_ROLE[i]] !== r) { line[EDGE_ROLE[i]] = r; persist = true; }
      // seed the « depuis votre absence » baseline at FIRST sight (fresh arm / pre-feature level): records
      // « seen at the current state ». A baseline already present (a normal reload) is the OLD compare value.
      if (!Number.isFinite(line[EDGE_SEEN_SETTLED[i]])) { markSentinelSeen(line, i); persist = true; }
    }
    if (persist && port.onMutated) port.onMutated(svgId);
  }
  // Échelle de sorties (#112): grade the ladder against the arbitration series' CLOSED bars (the STORED
  // series, like Sentinelle → no forming-bar lie) for touch-marking + BE choreography + indéterminé.
  // `lastBar` is computed in the loop (it's also the memo key); fromBar = entryBar+1 (the anchor is
  // re-anchored to THIS series on load → a fresh index). NB: unlike Sentinelle (which re-resolves fromBar via
  // idxAt(armEpoch) every eval), the ladder has no persisted entry epoch + a geometry-based memo key — correct
  // ONLY because the feed APPENDS, never prepends, in-session; a back-scroll prepend would need an epoch
  // re-resolve here. `side` is in the key (it flips the grade direction). evalEpoch = §5 freshness.
  const ladderKey = (line: Line, key: DataKey, serLen: number, lastBar: number) => key.asset + ':' + key.tf + ':' + ladderGeom(line) + ':' + serLen + ':' + lastBar;   // ladderGeom imported from posladder.js (unit-tested there)
  function stampLadder(line: Line, ser: any, fromBar: number, lastBar: number) {
    const g = gradeLadder(line, ser, fromBar, lastBar);
    if (g && Number.isFinite(g.lastEvalBar)) g.evalEpoch = ser.timeAt(g.lastEvalBar);
    line._ladder = g || undefined;
  }
  /**
   * DP-3 P5 — the P&F count/45° stamp pass (its OWN entry point, not a branch of the heavy `ensure` loop).
   * It snaps the grid ordinals from the current anchors (pose / drag-settle), rewrites p1/p2 onto the exact
   * grid, and derives the read-outs — all through the CONTENT-keyed memo, so an unchanged drawing costs one
   * string compare. Split out because the LIVE seam must run THIS and nothing else: `ensure`'s other branches
   * are keyed on (series.length, lastClosedBar) and are commit-time by design (a per-tick `ensure` would drag
   * the sentinel/selfgrade/rank recomputes onto the tick path). Returns whether anything re-stamped.
   */
  function stampPf(svgId: string): boolean {
    const grid = port.getPfGrid ? port.getPfGrid(svgId) : null;
    if (!grid) return false;                                       // off the pf type → zero work (the common case)
    let any = false;
    for (const line of getState(svgId).lines) {
      if (!line || (line.kind !== 'pfcount' && line.kind !== 'pftrend')) continue;
      const rev = Number.isFinite(line.reversal) ? (line.reversal as number) : grid.stamp.reversal;
      if (line._pfcKey === pfStampKey(line, grid.stamp, grid.len, rev)) continue;   // inputs unchanged → skip
      if (line.kind === 'pfcount') stampPfCount(line, grid.stamp, rev); else stampPfTrend(line, grid.stamp);
      line._pfcKey = pfStampKey(line, grid.stamp, grid.len, rev);   // the SNAPPED state's key (stable next pass)
      reindex(svgId, line);                                         // the targets moved the cull extents
      any = true;
    }
    return any;
  }

  function stamp(svgId: string, line: Line, key: DataKey, opts: StampOpts) {
    line._kids = computeLoupeKids(line as LoupeLine, opts as LoupeOpts);
    line._kidsKey = kidsKey(line, key);
    if ((line._kids as LoupeKids).state === 'loading') {
      AS().ensure(key.asset, (line._kids as { tf?: string }).tf).then(() => {   // inside the state==='loading' guard → the loading variant carries tf?
        if (!getState(svgId).lines.includes(line)) return;   // erased/undone while the base fetched
        const o2 = optsFor(key, svgId);
        if (o2) { line._kids = computeLoupeKids(line as LoupeLine, o2 as LoupeOpts); line._kidsKey = kidsKey(line, key); }
        reindex(svgId, line);
        rerender(svgId);
      }).catch(() => {
        line._kids = { state: 'refused', reason: 'chargement échoué' };
        rerender(svgId);
      });
    }
    reindex(svgId, line);   // kids change the price extent (panel/coverage) — keep the cull bbox honest
  }
  return {
    ensure(svgId: string) {
      const st = getState(svgId);
      const key = port.getKey(svgId);   // chart-wide constant — one lookup for the whole pass
      const logScale = readLogScale();  // chart-wide too — one read for the whole pass
      const selfgradeOn = !!(port.getSelfgrade && port.getSelfgrade(svgId));   // #79 Auto-évaluation layer flag — one read for the whole pass (OFF → the grade branches are skipped entirely, zero compute)
      const sgCache = selfgradeOn ? new Map() : null;   // #79: ONE pass-scoped memo so detectSwingPivots + wilderAtr (pass-invariant) compute ONCE, not once per graded line
      const nowSec = Math.floor(Date.now() / 1000);   // ONE clock read for the whole pass → sentinel + ladder agree on the closed-bar cutoff (no second-boundary straddle)
      let any = stampPf(svgId);   // DP-3 P5: the pf count/45° pass (its own entry point — the live seam calls it alone)
      for (const line of st.lines) {
        if (!line) continue;
        if (line.sentinel && (line.kind === 'hline' || line.kind === 'trendline' || line.kind === 'rect' || line.kind === 'channel')) {   // #88 Sentinelle: stamp the lifecycle (hline/trendline = 1 edge; rect/channel = 2)
          if (!key) continue;
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const lk = lifeKey(line, key, opts.series.length, logScale);
          if (line._lifeKey === lk) continue;            // re-stamps when the series grows (a new closed bar) or the scale toggles (oblique)
          stampLife(svgId, line, opts, logScale, nowSec);
          line._lifeKey = lk;
          any = true;
          continue;
        }
        if (line.sentinel && line.kind === 'position') {   // #89 Plan armé: the Sentinelle augment, POSITION variant (FUSION — not a new kind)
          if (!key) continue;
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          if (!Number.isFinite(line.armEpoch)) continue;   // defense-in-depth: no honest arm bar → never resolve (the arm path already refuses a no-series arm; this also rejects a corrupt persisted epoch — never scan from bar 0)
          const ser = opts.series;
          // resolve the armed position against CLOSED bars (reveal-clamped), from the arm bar forward. Re-stamps on a
          // bar close (lastBar grows), a level edit (planGeom), or a re-arm (armEpoch). Synchronous + line-memoised, like _life.
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const armBar = (typeof ser.idxAt === 'function') ? ser.idxAt(line.armEpoch) : 0;
          const pk = key.asset + ':' + key.tf + ':' + planGeom(line as PlanGeomLine) + ':' + (line.armEpoch || 0) + ':' + ser.length + ':' + lastBar;
          if (line._planKey === pk) continue;
          line._planKey = pk;
          any = true;
          line._plan = resolvePlan(line as unknown as PlanPos, ser, { lastBar, armBar }) || undefined;
          continue;
        }
        if (line.kind === 'vline' && CONVICT_CALLS.includes(line.call as string)) {   // #102 Tampon de conviction: a vline carrying a directional call → graded vs the strict bias (FUSION — vline augment, not a new kind)
          if (!key) continue;
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const ser = opts.series;
          if (!ser || !ser.bars || !ser.bars.c) continue;
          // grade the call at the vline's bar against CLOSED bars (reveal-clamped); CAUSAL — pending until bar+90 closes
          // (the leaf gates it). Re-stamps on a bar close (lastBar grows), a call/confidence edit, or a re-anchor (the
          // bar moves on a TF/asset switch). Synchronous + line-memoised, like _plan.
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const ck = key.asset + ':' + key.tf + ':' + convictGeom(line as ConvictLine) + ':' + ser.length + ':' + lastBar;
          if (line._convictKey === ck) continue;
          line._convictKey = ck;
          any = true;
          line._convict = resolveConvict(line as ConvictLine, { c: ser.bars.c, length: ser.length }, { lastBar }) || undefined;
          continue;
        }
        if (selfgradeOn && line.kind === 'trendline') {   // #79 Auto-évaluation: grade an UN-armed trendline's rides (armed lines took the sentinel branch above → keep _life). Mutually exclusive with arming.
          if (!key) continue;
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const ser = opts.series;
          if (!ser || !ser.bars || !ser.bars.c) continue;   // .c needed (wilderAtr) — symmetric with the hline branch
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const gk = key.asset + ':' + key.tf + ':' + selfgradeTrendlineGeom(line as GradeLine, logScale) + ':rides:' + ser.length + ':' + lastBar;   // folds logScale (linePriceAt is axis-dependent) + re-stamps on a bar close
          if (line._selfgradeKey === gk) continue;
          line._selfgradeKey = gk;
          any = true;
          line._selfgrade = resolveTrendlineGrade(line as GradeLine, ser, { lastBar, logScale, cache: sgCache }) || undefined;
          continue;
        }
        if (selfgradeOn && line.kind === 'hline') {   // #79 Auto-évaluation: grade an UN-armed hline's touch census (close-through break). Mutually exclusive with arming.
          if (!key) continue;
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const ser = opts.series;
          if (!ser || !ser.bars || !ser.bars.c) continue;
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const gk = key.asset + ':' + key.tf + ':' + selfgradeHlineGeom(line as GradeLine) + ':touches:' + ser.length + ':' + lastBar;   // NO scale token — an hline verdict is axis-independent
          if (line._selfgradeHKey === gk) continue;
          line._selfgradeHKey = gk;
          any = true;
          line._selfgradeH = resolveHlineGrade(line as GradeLine, ser, { lastBar, cache: sgCache }) || undefined;
          continue;
        }
        if (line.kind === 'range3') {               // #49 Projection de plage: only the date/both modes need a duration
          if (!key) continue;                       // no host data → date/both show « N barres » without an elapsed time
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const mk = statsKey(line, key);
          if (line._statsKey !== mk) { stampMeasure(line, opts); line._statsKey = mk; any = true; }   // reuses measure's gapped-aware _stats stamp (durSec; volSum unused by range3) — NO #96 rank (the plain projector)
          continue;
        }
        if (line.kind === 'measure') {
          if (!key) continue;                       // no host data → the readout shows the pure metrics only
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const mk = statsKey(line, key);
          if (line._statsKey !== mk) { stampMeasure(line, opts); line._statsKey = mk; any = true; }   // #12 duration/volume: geometry-only key (append-invariant)
          // #96 Règle percentile: a SEPARATE memo key — the rank re-stamps when a bar CLOSES (lastClosedBar grows),
          // not only on a geometry change. Closed/reveal-clamped lastBar, distribution routed through rankCache.
          const ser = opts.series;
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const rkey = key.asset + ':' + key.tf + ':' + measureRankGeom(line as RankLine) + ':winret:' + ser.length + ':' + lastBar;
          if (line._winretKey !== rkey) {
            line._winretKey = rkey;
            any = true;
            const pt = computeMeasureRankPoint(ser, line as RankLine, { asset: key.asset, tf: key.tf, lastBar, cache: rankCache });
            if (!pt || pt.status !== 'pending') { line._rank = pt || undefined; continue; }   // null / saturated / below-floor → final, no band
            const boot = pt._boot!; delete pt._boot;   // pending ⟹ _boot present (the leaf's documented invariant; its typedef declares _boot? independent of status, not a discriminated union → un-narrowable, assert)
            line._rank = pt;                                  // stamp the pending point — the rank shows IMMEDIATELY
            if (bandWorker) {
              let phaseSync = true;                            // a callback DURING request() is synchronous (no-worker fallback) → just set; the pass's own rerender shows it
              bandWorker.request<RankBand>(boot, (band) => {   // legacy boot → the winret-rank band (no `sync` to infer B from)
                if (phaseSync) { line._rank = finalizeMeasureRank(line._rank as RankPoint, band || null); return; }
                // async (a later macrotask): re-stamp + coalesced rerender, guarded against a stale/erased/edited line
                if (getState(svgId).lines.includes(line) && line._winretKey === rkey && line._rank && (line._rank as RankPoint).status === 'pending' && (line._rank as RankPoint).geom === pt.geom) {
                  line._rank = finalizeMeasureRank(line._rank as RankPoint, band || null);
                  scheduleRerender(svgId);
                }
              });
              phaseSync = false;
            } else {                                          // no Worker (SSR / tests) → compute the band synchronously
              line._rank = finalizeMeasureRank(pt, winretRankBootstrap(boot.magSeq, boot.mag, { block: boot.block, seed: boot.seed }));
            }
          }
          continue;
        }
        if (line.kind === 'qfib') {
          if (!key) continue;                       // no host data → the render shows bare anchors only (no empirical levels)
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const ser = opts.series;
          // #95 Échelle de retracement empirique: re-stamps when a bar CLOSES (lastBar grows) or the anchors change.
          // Closed/reveal-clamped lastBar (both pure + unit-tested in posladder.js); distribution routed through qfibCache.
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const qk = key.asset + ':' + key.tf + ':' + qfibGeom(line as QfibLine) + ':legretrace:' + ser.length + ':' + lastBar;   // serLen catches the append, lastBar a forming-bar-replaced-on-close (DESIGN §7)
          if (line._qfibKey === qk) continue;
          line._qfibKey = qk;
          any = true;
          const pt = computeQfibPoint(ser, line as QfibLine, { asset: key.asset, tf: key.tf, lastBar, cache: qfibCache });
          if (!pt || pt.status !== 'pending') { line._qfib = pt || undefined; continue; }   // null / below-floor / thin-ok → final, no band
          const boot = pt._boot!; delete pt._boot;   // pending ⟹ _boot present (leaf invariant; _boot? is status-independent in the typedef → un-narrowable, assert)
          line._qfib = pt;                                    // stamp the pending point — the levels show IMMEDIATELY
          const req = { type: 'legretrace', transfer: boot.fracSeq, rest: { qs: boot.qs, block: boot.block, seed: boot.seed },
            sync: () => qfibBandsBootstrap(boot.fracSeq, boot.qs, { block: boot.block, seed: boot.seed }) };
          if (bandWorker) {
            let phaseSync = true;                             // a callback DURING request() is synchronous (no-worker fallback) → just set; the pass's own rerender shows it
            bandWorker.request(req, (band) => {
              if (phaseSync) { line._qfib = finalizeQfib(line._qfib as QfibPoint, band || null); return; }
              // async (a later macrotask): re-stamp + coalesced rerender, guarded against a stale/erased/edited line
              if (getState(svgId).lines.includes(line) && line._qfibKey === qk && line._qfib && (line._qfib as QfibPoint).status === 'pending' && (line._qfib as QfibPoint).geom === pt.geom) {
                line._qfib = finalizeQfib(line._qfib as QfibPoint, band || null);
                scheduleRerender(svgId);
              }
            });
            phaseSync = false;
          } else {                                            // no Worker (SSR / tests) → compute the band synchronously
            line._qfib = finalizeQfib(pt, qfibBandsBootstrap(boot.fracSeq, boot.qs, { block: boot.block, seed: boot.seed }));
          }
          continue;
        }
        if (line.kind === 'nullodds') {
          if (!key) continue;                       // no host data → the render shows bare levels only (no race)
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const ser = opts.series;
          // #94 Cote nulle: cacheable:false (DESIGN §6) — the race re-runs every stamp (NO statsCache), the per-share CI
          // + the measured null fill OFF-THREAD. Re-stamps on a bar close (lastBar grows) or any of the 3 levels changing.
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const nk = key.asset + ':' + key.tf + ':' + nulloddsGeom(line as unknown as NulloddsLine) + ':barrierrace:' + ser.length + ':' + lastBar;
          if (line._nulloddsKey === nk) continue;
          line._nulloddsKey = nk;
          any = true;
          const pt = computeNulloddsPoint(ser, line as unknown as NulloddsLine, { asset: key.asset, tf: key.tf, lastBar });   // NO cache (cacheable:false)
          if (!pt || pt.status !== 'pending') { line._nullodds = pt || undefined; continue; }   // null / below-floor / thin-ok → final, no band
          const boot = pt._boot!; delete pt._boot;   // pending ⟹ _boot present (leaf invariant; _boot? is status-independent in the typedef → un-narrowable, assert)
          line._nullodds = pt;                                // stamp the pending point — the shares show IMMEDIATELY
          const req = { type: 'barrierrace', transfer: boot.catSeq,
            rest: { block: boot.block, seed: boot.seed, h: boot.h, l: boot.l, c: boot.c, side: boot.side, sUnits: boot.sUnits, tUnits: boot.tUnits, horizon: boot.horizon, atrPeriod: boot.atrPeriod },
            sync: () => nulloddsBands(boot) };
          if (bandWorker) {
            let phaseSync = true;
            bandWorker.request(req, (band) => {
              if (phaseSync) { line._nullodds = finalizeNullodds(line._nullodds as NulloddsPoint, band || null); return; }
              if (getState(svgId).lines.includes(line) && line._nulloddsKey === nk && line._nullodds && (line._nullodds as NulloddsPoint).status === 'pending' && (line._nullodds as NulloddsPoint).geom === pt.geom) {
                line._nullodds = finalizeNullodds(line._nullodds as NulloddsPoint, band || null);
                scheduleRerender(svgId);
              }
            });
            phaseSync = false;
          } else {                                            // no Worker (SSR / tests) → compute the band + null synchronously
            line._nullodds = finalizeNullodds(pt, nulloddsBands(boot));
          }
          continue;
        }
        if (line.kind === 'volcone') {
          if (!key) continue;                       // no host data → the render shows the bare anchor guide only (no cone)
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const ser = opts.series;
          // #97 Cône de volatilité: cacheable:false (DESIGN §6) — the forward scan re-runs every stamp (NO statsCache),
          // the sup-t SIMULTANEOUS bands fill OFF-THREAD. Re-stamps on a bar close (lastBar grows) or any anchor change.
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const vk = key.asset + ':' + key.tf + ':' + volconeGeom(line as VolconeLine) + ':cone:' + ser.length + ':' + lastBar;
          if (line._volconeKey === vk) continue;
          line._volconeKey = vk;
          any = true;
          const pt = computeVolconePoint(ser, line as VolconeLine, { asset: key.asset, tf: key.tf, lastBar });   // NO cache (cacheable:false)
          if (!pt || pt.status !== 'pending') { line._volcone = pt || undefined; continue; }   // null / below-floor / thin-ok → final, no bands
          const boot = pt._boot!; delete pt._boot;   // pending ⟹ _boot present (leaf invariant; _boot? is status-independent in the typedef → un-narrowable, assert)
          line._volcone = pt;                                 // stamp the pending point — the cone rails show IMMEDIATELY
          const req = { type: 'cone', transfer: boot.C,        // the close path is the (one) transferred heavy array
            rest: { Hf: boot.Hf, Lf: boot.Lf, last: boot.last, horizons: boot.horizons, qs: boot.qs, point: boot.point, refLogDist: boot.refLogDist, refDir: boot.refDir, seed: boot.seed },
            sync: () => volconeBands(boot) };
          if (bandWorker) {
            let phaseSync = true;
            bandWorker.request(req, (band) => {
              if (phaseSync) { line._volcone = finalizeVolcone(line._volcone as VolconePoint, band || null); return; }
              if (getState(svgId).lines.includes(line) && line._volconeKey === vk && line._volcone && (line._volcone as VolconePoint).status === 'pending' && (line._volcone as VolconePoint).geom === pt.geom) {
                line._volcone = finalizeVolcone(line._volcone as VolconePoint, band || null);
                scheduleRerender(svgId);
              }
            });
            phaseSync = false;
          } else {                                            // no Worker (SSR / tests) → compute the bands synchronously
            line._volcone = finalizeVolcone(pt, volconeBands(boot));
          }
          continue;
        }
        if (line.kind === 'timeruler') {
          if (!key) continue;                       // no host data → the render shows the bare ruler baseline only (no KM)
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const ser = opts.series;
          // #98 Règle des délais: cacheable:true (DESIGN §6) — the first-passage census is byte-cached per
          // (symbol,tf,H,dir,θ,lastClosedBar) via timerulerCache; the CIs (reached share + KM median) fill OFF-THREAD.
          // Re-stamps on a bar close (lastBar grows) or any anchor change.
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const tk = key.asset + ':' + key.tf + ':' + timerulerGeom(line as TimerulerLine) + ':firstpass:' + ser.length + ':' + lastBar;
          if (line._timerulerKey === tk) continue;
          line._timerulerKey = tk;
          any = true;
          const pt = computeTimerulerPoint(ser, line as TimerulerLine, { asset: key.asset, tf: key.tf, lastBar, cache: timerulerCache });
          if (!pt || pt.status !== 'pending') { line._timeruler = pt || undefined; continue; }   // null / below-floor / thin-ok → final, no band
          const boot = pt._boot!; delete pt._boot;   // pending ⟹ _boot present (leaf invariant; _boot? is status-independent in the typedef → un-narrowable, assert)
          line._timeruler = pt;                               // stamp the pending point — the KM survivors show IMMEDIATELY
          const req = { type: 'firstpass', transfer: boot.C,   // the close path is the (one) transferred heavy array; the bar-level bootstrap rebuilds synthetic paths from it + Hf/Lf
            rest: { Hf: boot.Hf, Lf: boot.Lf, last: boot.last, H: boot.H, up: boot.up, expTheta: boot.expTheta, seed: boot.seed },
            sync: () => timerulerBands(boot) };
          if (bandWorker) {
            let phaseSync = true;
            bandWorker.request(req, (band) => {
              if (phaseSync) { line._timeruler = finalizeTimeruler(line._timeruler as TimerulerPoint, band || null); return; }
              if (getState(svgId).lines.includes(line) && line._timerulerKey === tk && line._timeruler && (line._timeruler as TimerulerPoint).status === 'pending' && (line._timeruler as TimerulerPoint).geom === pt.geom) {
                line._timeruler = finalizeTimeruler(line._timeruler as TimerulerPoint, band || null);
                scheduleRerender(svgId);
              }
            });
            phaseSync = false;
          } else {                                            // no Worker (SSR / tests) → compute the CIs synchronously
            line._timeruler = finalizeTimeruler(pt, timerulerBands(boot));
          }
          continue;
        }
        if (line.kind === 'levelaudit') {
          if (!key) continue;                       // no host data → the render shows the bare band only (no census)
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const ser = opts.series;
          // #92 Mémoire de niveau: cacheable but SYNCHRONOUS (DESIGN §4/§6) — a touch sweep is cheap, so the host
          // LINE-MEMOISES the Ledger (no byte-LRU: a Ledger is rows of objects, not Float64Arrays; recompute-on-
          // demand is the fallback). Re-stamps on a bar close (lastBar grows) or any band-edge change (price-only geom).
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const lk = key.asset + ':' + key.tf + ':' + levelauditGeom(line as LevelLine) + ':touchledger:' + ser.length + ':' + lastBar;
          if (line._levelauditKey === lk) continue;
          line._levelauditKey = lk;
          any = true;
          line._levelaudit = computeLevelAudit(ser, line as LevelLine, { asset: key.asset, tf: key.tf, lastBar }) || undefined;
          continue;
        }
        if (line.kind === 'posladder') {
          if (!key) continue;                       // no host data → static readout only (no touch-marking)
          const opts = optsFor(key, svgId);
          if (!opts) continue;
          const ser = opts.series;
          // closed-bar boundary, then clamp to the last REVEALED bar on a graded puzzle (maxEpoch); both pure + unit-tested in posladder.js.
          const lastBar = revealedLastBar(ser, lastClosedBar((i: number) => ser.timeAt(i), ser.length, opts.stepSec(opts.chartTf) || 0, nowSec), opts.maxEpoch);
          const lk = ladderKey(line, key, ser.length, lastBar);
          if (line._ladderKey === lk) continue;     // re-stamps when a bar closes (lastBar grows) or the ladder geometry changes
          stampLadder(line, ser, Math.round(line.p1!.bar) + 1, lastBar);   // posladder always carries p1 (the entry anchor); Line.p1? is optional only because Line spans every kind
          line._ladderKey = lk;
          any = true;
          continue;
        }
        if (line.kind !== 'loupe') continue;
        if (!key) {
          if (!line._kids) { line._kids = { state: 'refused', reason: 'indisponible ici' }; any = true; }
          continue;
        }
        const k = kidsKey(line, key);
        if (line._kidsKey === k && line._kids && (line._kids as LoupeKids).state !== 'loading') continue;
        const opts = optsFor(key, svgId);
        if (!opts) continue;
        stamp(svgId, line, key, opts);
        any = true;
      }
      if (any) rerender(svgId);
      return any;   // #79: restampSelfgrade() reads this — it paints the cleared state ONLY when ensure() did not already rerender (no double render on toggle-ON)
    },
    /** DP-3 P5 — the ACTIVE P&F grid, read-only (the draft PREVIEW derives through the very same lattice the
     *  commit will snap to: the 45°'s grid lock IS the tool, so a free-slope rubber band would lie). */
    pfGrid(svgId: string) { return port.getPfGrid ? port.getPfGrid(svgId) : null; },
    /** DP-3 P5 — the LIVE seam: re-stamp ONLY the pf count/45° kinds (the trailing provisional pole grows on
     *  every tick, so a vertical count anchored on it must follow it). Rerenders iff something moved. */
    ensurePf(svgId: string) {
      const any = stampPf(svgId);
      if (any) rerender(svgId);
      return any;
    },
    cycleTf(svgId: string, line: Line) {
      const key = port.getKey(svgId); if (!key) return;
      const opts = optsFor(key, svgId); if (!opts) return;
      const chartStep = opts.stepSec(key.tf);
      const s = loupeSpanBars(line as LoupeLine);
      const e0 = opts.series.timeAt(Math.max(0, s.b0));
      const e1 = opts.series.timeAt(Math.min(opts.series.length - 1, s.b1)) + chartStep;
      const ring = loupeTfRing(Math.max(chartStep, e1 - e0), chartStep, opts as LoupeOpts);
      if (!ring.length) return;
      const i = ring.indexOf((((line._kids as { tf?: string } | undefined) && (line._kids as { tf?: string }).tf) || line.tf) as string);   // current rung token (loupe _kids.tf falls back to line.tf) — both stored on Line's `unknown` index
      line.tf = ring[(i + 1) % ring.length];          // unknown current → ring[0] (i = −1)
      stamp(svgId, line, key, opts);
      rerender(svgId);
      if (port.onMutated) port.onMutated(svgId);      // in-place tf mutation → let the host persist it
    },
    // #79 Auto-évaluation: DELETE every stamped grade sidecar (the toggle-OFF path). ensure() alone cannot undo a stamp
    // — its memo key would still match and skip a cleared line — so the toggle calls clearSelfgrade() THEN ensure()
    // (re-stamps under the live flag) + rerender. Returns whether anything was cleared (so the caller can rerender).
    clearSelfgrade(svgId: string) {
      const st = getState(svgId);
      let any = false;
      for (const line of st.lines) {
        if (!line) continue;
        if (line._selfgrade !== undefined || line._selfgradeKey !== undefined || line._selfgradeH !== undefined || line._selfgradeHKey !== undefined) any = true;
        delete line._selfgrade; delete line._selfgradeKey; delete line._selfgradeH; delete line._selfgradeHKey;
      }
      return any;
    },
    dispose() { if (bandWorker) bandWorker.dispose(); },   // #96: terminate the band Worker (no leak on host destroy)
  };
}

// window-drop (invariant 5): `export const UserAnnotations` (was `window.UserAnnotations`). T4 same-page
// readers (training, the game modes) import it directly; the T3 chart lib + the node-imported
// mini-htf-interactions reach it via getUserAnnotations() (the seam self-registered below). splitting → one
// shared instance across the chart-boot/training TIER_A graphs.
export const UserAnnotations = {
  init,
  registerDrawContext,
  canEdit: canEditChart,
  attachChart,
  detachChart,
  setupGlobalListeners,
  setDrawTool,
  clearAll,
  undo,
  redo,
  canUndo,
  canRedo,
  resetHistory,
  rerender,
  reindex,
  getState,
  dispatchAction,
  dispatchActions,
  triggerClick,
  triggerMove,
  triggerPointerDown,
  makeDataHost,
};
setUserAnnotations(UserAnnotations);   // self-register into the T3 seam so the chart lib's getUserAnnotations() resolves (null on editor.html where this module never loads → P5b degrade)

// Test seam (no production consumer): makeDataHost is also on the UserAnnotations export, but makeBandWorker is
// module-private — exported so user-annotations/data-host-rank.test.mjs can unit-test the #96 async band
// orchestration (the resilient Worker fallback, the stale-result guard, the rAF rerender coalescing) directly.
export { makeDataHost, makeBandWorker };
