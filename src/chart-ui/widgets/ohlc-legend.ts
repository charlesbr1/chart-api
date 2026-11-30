// src/chart-ui/widgets/ohlc-legend.ts — the OHLCV value read-out (#11 « Crosshair value read-out »):
// a one-line TradingView-style legend floating at the top-left of the plot. It tracks the
// crosshair bar while the cursor hovers the chart and reverts to the LAST displayed bar
// (the live edge) when the cross hides. Pure app-layer chrome: it reads the displayed
// Series directly (asset-series shape `{ bars:{o,h,l,c}, vol, length }`), so no engine
// ctx / P1 work is involved.
//
// Honesty (roadmap §5): every figure is labelled (O/H/L/C/V; the Δ% rides the close it
// qualifies — close vs PREVIOUS close, the TV legend convention). A `v <= 0` bucket shows
// NO volume figure — the live extension stamps vol=0 meaning « no data » by design and the
// volume histogram skips v<=0 the same way — and bar 0 shows no Δ% (there is no previous
// close; omitted rather than a fabricated « 0 % »).

import { fmtVolCompact } from '../../chart-render/drawings/types.ts';

/** Measure's percent voice (ONE product-wide format): U+2212 minus, comma decimal,
 *  1 decimal ≥ 10 else 2, signless when it rounds to zero. Exported so the compare legend
 *  (L4) speaks the SAME voice as this read-out's Δ% — one formatter, no drift. */
export function fmtPct(pct: number): string {
  const a = Math.abs(pct);
  const r10 = Math.round(a * 10) / 10, r100 = Math.round(a * 100) / 100;
  const str = a >= 10
    ? (Number.isInteger(r10) ? String(r10) : String(r10).replace('.', ','))
    : String(r100).replace('.', ',');
  const rounded = a >= 10 ? r10 : r100;
  const sign = rounded === 0 ? '' : pct > 0 ? '+' : '−';
  return sign + str + ' %';
}

/**
 * Pure read-out derivation (unit-testable): the legend segments for one bar.
 * `dir` paints the value (1 = up bar / positive Δ%, -1 = down / negative, 0 = neutral).
 *
 * null = nothing to show (no data / out of range)
 */
export function legendParts(
  ser: { bars: {o:ArrayLike<number>,h:ArrayLike<number>,l:ArrayLike<number>,c:ArrayLike<number>},
         vol: ArrayLike<number>|null, length: number }|null,
  bar: number,
  formatPrice: (p: number) => string,
): {label:string, value:string, dir:-1|0|1}[]|null {
  if (!ser || !ser.length) return null;
  const i = Math.round(bar);
  if (!(i >= 0 && i <= ser.length - 1)) return null;
  const b = ser.bars;
  const o = b.o[i], h = b.h[i], l = b.l[i], c = b.c[i];
  if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) return null;
  const dir = (c > o ? 1 : c < o ? -1 : 0) as -1|0|1;
  const parts = [
    { label: 'O', value: formatPrice(o), dir },
    { label: 'H', value: formatPrice(h), dir },
    { label: 'L', value: formatPrice(l), dir },
    { label: 'C', value: formatPrice(c), dir },
  ];
  const pc = i > 0 ? b.c[i - 1] : NaN;          // Δ% needs a previous close (bar 0: omitted)
  if (Number.isFinite(pc) && pc > 0 && c > 0) {
    // dir follows the RENDERED sign (a −0,004 % rounds to a signless « 0 % » — painting
    // that red would contradict the very figure shown)
    const txt = fmtPct((c / pc - 1) * 100);
    parts.push({ label: '', value: txt, dir: txt.startsWith('+') ? 1 : txt.startsWith('−') ? -1 : 0 });
  }
  const v = ser.vol ? ser.vol[i] : NaN;
  if (Number.isFinite(v) && v > 0) parts.push({ label: 'V', value: fmtVolCompact(v), dir: 0 });
  return parts;
}

export function attachOhlcLegend(
  host: HTMLElement,                            // the chart host (the legend div is appended to it)
  port: { getSeries: () => any|null, formatPrice: (p: number) => string },
): { showBar: (bar: number) => void, showIdle: () => void, refresh: () => void, dispose: () => void } {
  const el = document.createElement('div');
  el.className = 'chart-ohlc-legend';
  el.setAttribute('aria-hidden', 'true');      // pointer-blind chrome (the data lives in the chart)
  host.appendChild(el);

  let hoverBar = -1;                           // -1 = idle → follow the newest bar of the displayed series
  let lastKey = '';                            // rendered content key (skip identical re-renders)
  let disposed = false;                        // a disposing owner may still fire onHide→showIdle (crosshair dispose)

  function render() {
    if (disposed) return;
    const ser = port.getSeries();
    const len = ser ? ser.length : 0;
    const bar = hoverBar >= 0 ? Math.min(hoverBar, len - 1) : len - 1;
    const parts = len > 0 ? legendParts(ser, bar, port.formatPrice) : null;
    if (!parts) {
      if (lastKey !== '') { lastKey = ''; el.replaceChildren(); el.classList.remove('on'); }
      return;
    }
    let key = String(bar);
    for (const p of parts) key += '|' + p.value + p.dir;
    if (key === lastKey) return;
    lastKey = key;
    const nodes = [];
    for (const p of parts) {
      if (p.label) {
        const s = document.createElement('span');
        s.className = 'ohlc-lbl';
        s.textContent = p.label;
        nodes.push(s);
      }
      const v = document.createElement('span');
      v.className = 'ohlc-val' + (p.dir > 0 ? ' up' : p.dir < 0 ? ' dn' : '');
      v.textContent = p.value;
      nodes.push(v);
    }
    el.replaceChildren(...nodes);
    el.classList.add('on');
  }

  return {
    /** Crosshair hover: pin the read-out to that bar. */
    showBar(bar) { hoverBar = bar; render(); },
    /** Cross hidden / left the plot: revert to the newest displayed bar (live edge). */
    showIdle() { hoverBar = -1; render(); },
    /** Post-render refresh: the displayed series may have moved under a stationary state
     *  (live tick, tf preview, asset switch) — re-read whatever is on screen now. */
    refresh() { render(); },
    dispose() { disposed = true; el.remove(); },
  };
}
