// src/chart/live.ts — the chart instance's LIVE TICK layer (Tier 2 Phase 3): subscribes the
// shared SharedWorker feed (window.LiveCandles), aggregates the live 5m tail onto the
// displayed timeframe (the imported live-reconcile pure functions), and maintains a live-extended SERIES the
// render consumes in place of the committed one. The combine contract is the editor's
// liveOverlay — the reference implementation pinned by tests/editor-liveoverlay-store.test.mjs:
// on a SHAPE CHANGE, a FRESH cols-only BarStore via TypedArray.set of the history columns +
// a loop over the small tail; on a same-shape forming tick, IN-PLACE column writes (store +
// wrapper identity stable → the LOD WeakMap and the render fast path keep working).
//
// Eligibility (the editor's liveSync gates): worker available + reconcile bridge present +
// CRYPTO asset + a timeframe whose buckets are epoch-aligned and fit the tail cap (st ≤ 1d
// — multi-day tfs are Monday-aligned and mismatch the epoch-aligned live aggregation).
// Anything else: clean stored history, no subscription, status off.
//
// DI: createLiveLayer(cb, liveSource). cb = { onUpdate({grew, fastEligible}), onStatus(live) } — the
// OWNER (chart/index.js) owns rendering, the right-edge follow, and the status pill. liveSource =
// { available, subscribe, liveDisplayBars, liveCurrentBucket } — the LIVE FEED, INJECTABLE (P5, the
// live twin of dataProvider); createWindowLiveSource() (below) is the default, binding window.LiveCandles
// at call time (BarStore + the live-reconcile functions are imported directly — no longer window reads).
import * as BarStore from '../chart-render/bar-store.ts';
import { liveDisplayBars, liveCurrentBucket } from '../../scripts/lib/live/live-reconcile.mjs';   // pure 5m→display-tf reconciliation, the single source the live worker also uses (was window.LiveReconcile via the data/ bridge; the SharedWorker feed stays window.LiveCandles, late-bound below)

type Series = import('./chart-api.d.ts').Series;

const TAIL_CAP = 1100; // match the worker tailCap (≈92h of 5m — covers a 1d bucket)

/** A single live 5m feed bar (the worker tick/snapshot OHLC shape). */
type LiveBar = { t: number, o: number, h: number, l: number, c: number };

type LiveLayerCb = {
  onUpdate: (u: { grew: number, fastEligible: boolean }) => void,
  onStatus: (live: boolean) => void,
};
type LiveSource = {
  available: () => boolean,
  subscribe: (asset: string, sinceT: number, onTick: (e: any) => void) => (() => void),
  liveDisplayBars: (histLastT: number, step: number, tail: any[]) => number[][],
  liveCurrentBucket: (histLastT: number, step: number, tail: any[], lastBar: any, nowSec: number) => (number[] | null),
};

export function createLiveLayer(cb: LiveLayerCb, liveSource: LiveSource) {
  const st = {
    key: null as string | null,
    unsub: null as (() => void) | null,
    base: null as Series | null,           // the committed Series (history)
    histLastT: -Infinity, step: 0,
    tail: [] as LiveBar[],
    display: [] as number[][], // closed live buckets beyond the history ([o,h,l,c][])
    curMerge: null as number[] | null, // live completion of the still-open LAST history bucket (derived tfs)
    combined: null as any,       // the live-extended Series wrapper (identity stable per shape)
    live: false,
  };

  function setLive(on: boolean) {
    if (st.live === on) return;
    st.live = on;
    cb.onStatus(on);
  }

  function reset() {
    if (st.unsub) { try { st.unsub(); } catch (e) {} }
    st.key = null; st.unsub = null; st.base = null; st.histLastT = -Infinity; st.step = 0;
    st.tail = []; st.display = []; st.curMerge = null; st.combined = null;
    setLive(false);
  }

  /**
   * (Re)establish the subscription for the committed (asset, series) — call on every load.
   */
  function sync(asset: string, assetClass: string, series: Series) {
    if (!liveSource.available() || assetClass !== 'crypto'
      || !series || !series.length || series.st > 86400) { reset(); return; }
    const key = asset + ':' + series.tf;
    if (st.key === key) { st.base = series; st.histLastT = series.timeAt(series.length - 1); return; }
    reset();
    st.key = key; st.base = series; st.histLastT = series.timeAt(series.length - 1); st.step = series.st;
    // seed gap = from the displayed series' last bar: the worker's exchange-REST seed fills
    // (histLast, now] at 5m — no extra Supabase load
    st.unsub = liveSource.subscribe(asset, st.histLastT, onTick);
  }

  function onTick(event: { type?: string, bars?: LiveBar[], bar?: LiveBar }) {
    try {
      if (event && event.type === 'snapshot') {
        st.tail = (event.bars || []).filter((b: LiveBar) => b && Number.isFinite(b.t) && b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0); // validate OHLC, not just t
      } else {
        const bar = event && event.bar; if (!bar) return;
        const tail = st.tail;
        if (tail.length && tail[tail.length - 1].t === bar.t) tail[tail.length - 1] = bar;  // same bucket → replace
        else if (!tail.length || tail[tail.length - 1].t < bar.t) tail.push(bar);           // newer bucket → append
        if (tail.length > TAIL_CAP) tail.splice(0, tail.length - TAIL_CAP);
      }
      recompute();
      if (!st.display.length && !st.curMerge) return;            // nothing live to show yet
      // base is non-null here: onTick fires only while subscribed, and the subscription is
      // established (sync) AFTER st.base is set and torn down (reset → st.unsub) when it's cleared.
      const base = (st.base as Series);
      const prevLen = st.combined ? st.combined.length : base.length;
      combine();
      setLive(true);
      cb.onUpdate({ grew: st.combined.length - prevLen, fastEligible: st.curMerge == null });
    } catch (e) {}
  }

  function recompute() {                       // live 5m tail → displayed-tf bars (aggregated + contiguity-checked)
    st.display = liveSource.liveDisplayBars(st.histLastT, st.step, st.tail) || [];
    // complete the still-OPEN current displayed bucket (the history↔live seam on derived
    // tfs); null for a closed/settled last bar. Boundary API stays tuple-shaped — a fresh
    // 4-slot per worker tick is negligible vs the out[] liveDisplayBars allocates.
    st.curMerge = (st.base && st.base.length)
      ? liveSource.liveCurrentBucket(st.histLastT, st.step, st.tail,
          BarStore.barInto(st.base.bars, st.base.length - 1, []), Math.floor(Date.now() / 1000))
      : null;
  }

  function combine() {                         // history + live tail → the cols-only store (editor liveOverlay contract)
    // base is non-null: combine() is called only from onTick (while subscribed → st.base set; see sync/reset).
    const base = (st.base as Series), hb = base.bars, histLen = base.length;
    const ext = st.display, want = histLen + ext.length;
    let bars = st.combined ? st.combined.bars : null;
    // A same-shape tick is allowed to move the FORMING bar and nothing else. If it would rewrite any
    // committed cell, that is a history correction, and reusing the store for it is what makes the
    // level caches wrong: they key on identity and stamp on (len, firstC, lastC), so an interior
    // rewrite moves nothing they can see — and since scale-optim S3 the columnar VALUE level is built
    // from the M4 index selection, so even a cold rebuild inherits the pre-edit selection instead of
    // healing it (docs/HANDOFF-scale-optim.md §0, the p5 residual: served h/l 303/300 where the
    // canonical scan says 9999/300, and the polyline misses the peak bar).
    // So: write only what CHANGED, and mint a fresh store the moment a change lands off the forming
    // bar — a new object is a cold key for every identity-keyed cache, which removes the class at the
    // source without touching any freshness stamp. Cost is one comparison per live bar per tick (the
    // extension is a handful of closed buckets); the O(n) prefix copy fires only on a real correction,
    // which is exactly when a full re-render is the right answer anyway.
    const forming = want - 1;
    let corrected = false;
    if (bars && bars.length === want) {
      const differs = (k: number, t: number[]) => !Object.is(bars!.o[k], t[0]) || !Object.is(bars!.h[k], t[1])
        || !Object.is(bars!.l[k], t[2]) || !Object.is(bars!.c[k], t[3]);
      for (let i = 0; i < ext.length && !corrected; i++) {
        const k = histLen + i;
        if (k !== forming && differs(k, ext[i])) corrected = true;
      }
      if (!corrected && st.curMerge && histLen - 1 !== forming && differs(histLen - 1, st.curMerge)) corrected = true;
    }
    if (!bars || bars.length !== want || corrected) {
      const o = new Float64Array(want), h = new Float64Array(want), l = new Float64Array(want), c = new Float64Array(want);
      o.set(hb.o); h.set(hb.h); l.set(hb.l); c.set(hb.c);
      for (let i = 0; i < ext.length; i++) { const b = ext[i], k = histLen + i; o[k] = b[0]; h[k] = b[1]; l[k] = b[2]; c[k] = b[3]; }
      // carry the committed volume column (live buckets have NO volume by design — the
      // reconcile display tuple is OHLC-only; the extension stays 0 and the histogram
      // renderer skips v<=0, so history volume keeps rendering while live)
      let vol = null;
      if (hb.vol) { vol = new Float64Array(want); vol.set(hb.vol); }
      bars = { o, h, l, c, vol, length: want, __barStore: true };
      // Stamp the committed SOURCE (the history column store the prefix [0, histLen) was just COPIED from). The
      // indicator host keys its setLive-vs-setSeries split on this identity: a verbatim copy of an immutable-after-
      // load source means SAME identity ⟺ committed prefix byte-unchanged (any reload/asset-switch/history-extension
      // yields a NEW base.bars → setSeries). Stamped ONLY here (the fresh-store branch, where the prefix is copied);
      // the same-shape branch below reuses this store and KEEPS the stamp (its prefix is never re-copied).
      bars.__committedSrc = hb;
      st.combined = wrapSeries(base, bars);    // NEW wrapper → the render's identity gates full-render once
    } else {
      // same shape AND no committed cell moved → the forming bar only, in place (the 0-alloc tick)
      for (let i = 0; i < ext.length; i++) { const b = ext[i], k = histLen + i; bars.o[k] = b[0]; bars.h[k] = b[1]; bars.l[k] = b[2]; bars.c[k] = b[3]; }
    }
    if (st.curMerge) { const m = st.curMerge, k = histLen - 1; bars.o[k] = m[0]; bars.h[k] = m[1]; bars.l[k] = m[2]; bars.c[k] = m[3]; } // seam bucket live-completed (histBars itself never mutated)
    // Generation stamp: the same-shape branch above mutates columns IN PLACE while keeping `bars`
    // identity stable, so the indicators host (which guards its recompute on store identity) would miss
    // the change. Bumping a counter the host compares forces the recompute (the fresh-store branch
    // already changes identity; bumping there too is harmless — the new store starts its own count).
    bars.__liveGen = (bars.__liveGen | 0) + 1;
    // Live frontier for the indicator engine (Phase 5 B.2b): bars [0, committedN) are the committed history
    // (checkpointed); the seam (histLen−1) and the live tail are the live region the engine replays fresh per
    // pull and tick() rewrites. histLen−1 makes live.js's still-open seam bar the FIRST live bar — never
    // checkpointed (engine-core/checkpoint-store MF-2). The committed history never grows during a live session.
    bars.__committedN = histLen - 1;
  }

  // Series-shaped wrapper over the combined store: history index↔time via the base, the
  // uniform live extension beyond it (live is crypto-only → epoch-aligned contiguous buckets).
  function wrapSeries(base: Series, bars: import('../chart-render/bar-store.ts').BarStore) {
    const histLast = base.length - 1, lastT = st.histLastT, step = st.step;
    return {
      asset: base.asset, tf: base.tf, sc: base.sc, t0: base.t0, st: step,
      length: bars.length, bars, vol: bars.vol,
      timeAt: (i: number) => (i <= histLast ? base.timeAt(i) : lastT + (i - histLast) * step),
      idxAt: (sec: number) => {
        if (sec <= lastT) return base.idxAt(sec);
        const i = histLast + Math.round((sec - lastT) / step);
        return i >= bars.length ? bars.length - 1 : i;
      },
      priceDecimals: base.priceDecimals,
    };
  }

  const api = {
    sync,
    reset,
    /** The live-extended Series to RENDER, or null when live has nothing to add. */
    series() { return (st.display.length || st.curMerge) ? st.combined : null; },
    /** The raw 5m FEED tail [{t,o,h,l,c}] (empty when not live) — the MTF lock live-extends a NON-nesting higher
     *  lock by aggregating these (the 5m feed nests into any lock TF) onto the stored 5m base (indicators-mtf #2). */
    tail: () => st.tail,
    isLive: () => st.live,
    dispose: reset,
  };
  return api;
}

// The SharedWorker 5m-feed client (was window.LiveCandles = the ambient T4 live-client, genuinely impure so the
// T3 chart lib can't import it up). Each live-feed page's boot (chart-boot / editor) INJECTS it once via
// setLiveCandles; unset (e.g. training, historical puzzles) → the default source is simply unavailable. The client
// is stable + its connect() is lazy, so reading _liveCandles at CALL time still lets a late worker attach.
let _liveCandles: { subscribe: (asset: string, sinceT: number, onTick: (e: any) => void) => (() => void); available: () => boolean } | null = null;
export function setLiveCandles(client: typeof _liveCandles) { _liveCandles = client; }

// The default live source: binds the injected LiveCandles client at CALL time; the 5m→display-tf
// reconciliation is the imported pure functions. An embedder passes its own via createChart's config.liveSource.
export function createWindowLiveSource() {
  return {
    available: () => { const LC = _liveCandles; return !!(LC && LC.available && LC.available()); },
    subscribe: (asset: string, sinceT: number, onTick: (e: any) => void) => _liveCandles!.subscribe(asset, sinceT, onTick),
    liveDisplayBars: (histLastT: number, step: number, tail: any[]) => liveDisplayBars(histLastT, step, tail),
    liveCurrentBucket: (histLastT: number, step: number, tail: any[], lastBar: any, nowSec: number) => liveCurrentBucket(histLastT, step, tail, lastBar, nowSec),
  };
}
