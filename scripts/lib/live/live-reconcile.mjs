// live-reconcile.mjs — turn the client's live 5m tail into the read-only bars APPENDED to the right of the
// Supabase history for the displayed timeframe. PURE + testable.
//
// CONTRACT: the editor shows Supabase-native history up to its last bar (`histLast`), then the live extension
// = the 5m tail aggregated to the displayed tf, kept ONLY as the CONTIGUOUS run starting at histLast+tfStep so
// the combined array's index maps cleanly to time (bar i ↔ histT0 + i·tfStep). The 5m tail comes from the SAME
// venues + VENUE_WEIGHTS as the ingest, so the live extension is seam-consistent with the stored history and
// snaps cleanly when Supabase later publishes those bars. Coarser tfs are derived from 5m the same UTC-anchored
// way the ingest's aggregateBars does (floor(t/step)·step) — verified equivalent in tests.

// histLastSec : epoch-sec of the displayed series' LAST bar.  tfStepSec : displayed tf step (sec).
// tail5m : live composite 5m bars [{t(sec),o,h,l,c,v}] ascending.
// → the live extension as [[o,h,l,c], …], contiguous from histLastSec+tfStepSec (stops at the first gap; any
//   bucket at/under histLastSec is dropped — Supabase already owns it).
//
// ONE pass, no intermediate arrays: it aggregates the 5m tail to the tf AND enforces contiguity together, so it
// runs per forming tick (rAF-coalesced) without re-mapping the whole tail into temp objects.
/** @typedef {{ t: number, o: number, h: number, l: number, c: number, v?: number }} Bar5m  a live composite 5m bar (epoch-sec t) */
/**
 * @param {number} histLastSec  epoch-sec of the displayed series' LAST bar
 * @param {number} tfStepSec  displayed tf step (sec)
 * @param {Bar5m[]} tail5m  live composite 5m bars, ascending
 * @returns {number[][]}  the live extension as [[o,h,l,c], …], contiguous from histLastSec+tfStepSec
 */
export function liveDisplayBars(histLastSec, tfStepSec, tail5m) {
  if (!tail5m || !tail5m.length || !(tfStepSec > 0)) return [];
  const out = [];
  let expect = histLastSec + tfStepSec;          // the next tf-bucket boundary the display needs
  let cur = null;                                // the tf-bucket being accumulated {t,o,h,l,c}
  for (const b of tail5m) {
    const bucket = Math.floor(b.t / tfStepSec) * tfStepSec;
    if (bucket < expect) continue;               // bucket Supabase already owns / before the display range → skip
    if (!cur || bucket !== cur.t) {              // a new tf-bucket opens
      if (cur) { if (cur.t !== expect) return out; out.push([cur.o, cur.h, cur.l, cur.c]); expect += tfStepSec; } // a gap → stop
      cur = { t: bucket, o: b.o, h: b.h, l: b.l, c: b.c };
    } else { if (b.h > cur.h) cur.h = b.h; if (b.l < cur.l) cur.l = b.l; cur.c = b.c; }
  }
  if (cur && cur.t === expect) out.push([cur.o, cur.h, cur.l, cur.c]); // the still-forming tf-bucket
  return out;
}

// The displayed bucket CONTAINING histLastSec is PARTIAL when it is still OPEN — i.e. on a DERIVED tf whose
// stored base ended mid-bucket, so the last history bar covers only part of [histLastSec, histLastSec+tfStep).
// Complete it from the live tail: keep the stored OPEN (the true bucket open), raise the high, lower the low,
// take the live close. Returns a merged [o,h,l,c], or null when there is nothing to complete.
//   GATE (critical): only when the last stored bucket is STILL OPEN (histLast+tfStep > nowSec). A closed bucket
//   is settled — on a native stored tf (1h/1d) the last bar is a full closed bucket, yet the live 5m tail DOES
//   contain bars inside it (the seed fetches (histLast, now]); without this gate we would re-derive and OVERWRITE
//   that authoritative settled candle with live-rebuilt OHLC that differs via venue-set / outlier / quantization.
// lastHistBar = [o,h,l,c]. (Merge is max/min/close — idempotent over the part the stored bar already covered, so
// it never double-counts; volume is not in the display tuple.)
/**
 * @param {number} histLastSec  epoch-sec of the displayed series' LAST bar
 * @param {number} tfStepSec  displayed tf step (sec)
 * @param {Bar5m[]} tail5m  live composite 5m bars, ascending
 * @param {number[]} lastHistBar  the last stored bar as [o,h,l,c]
 * @param {number} nowSec  current epoch-sec (the open-bucket gate)
 * @returns {number[]|null}  the merged [o,h,l,c], or null when there is nothing to complete
 */
export function liveCurrentBucket(histLastSec, tfStepSec, tail5m, lastHistBar, nowSec) {
  if (!tail5m || !tail5m.length || !(tfStepSec > 0) || !lastHistBar) return null;
  if (!(histLastSec + tfStepSec > nowSec)) return null;   // last stored bucket already CLOSED → settled, never re-complete it
  const bEnd = histLastSec + tfStepSec;
  let h = lastHistBar[1], l = lastHistBar[2], c = lastHistBar[3], any = false;
  for (const b of tail5m) {
    if (b.t < histLastSec) continue;
    if (b.t >= bEnd) break;                          // tail is ascending → past this bucket
    any = true;
    if (b.h > h) h = b.h; if (b.l < l) l = b.l; c = b.c;
  }
  return any ? [lastHistBar[0], h, l, c] : null;
}
