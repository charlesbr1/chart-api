// src/chart-ui/convict-register.ts — #102 « Registre de calibration »: the convict payoff panel. It confronts
// the trader's STATED confidence (faible/moyen/fort) with the REALISED hit-rate of their convictions, so
// the question « est-ce que “fort” bat vraiment “faible” ? » gets a COUNTS answer.
//
// HONESTY IS LAW: every figure is a COUNT (hit / resolved) with the derived rate = hit/(hit+miss) of the
// SHOWN resolved calls — a ratio of displayed counts, NEVER a fabricated probability. « Indécis » (market
// not unanimous) and « en cours » (horizon not closed) are surfaced SEPARATELY, never folded into a score.
// The calibration verdict is sample-guarded by the leaf (« échantillon insuffisant » until each compared
// bucket has enough resolved calls), so the panel never over-claims from one or two calls.
//
// DI-pure (like the other chart-ui/ panels — drawing-manager.js, htf-overlay.js):
//   port: { getRegister: () => Register,   // api.convictRegister() — { total, resolved, hit, miss, undecided,
//                                          //   pending, byConfidence:{faible,moyen,fort}, verdict:{status,ranking} }
//           onClose?: () => void }
// toggle()/open()/close()/isOpen()/refresh() drive it; refresh() repaints from getRegister() while open.

const CONF_ORDER = ['fort', 'moyen', 'faible'];   // strongest first — the calibration narrative reads top-down

// ── the api.convictRegister() shape this panel renders (the COUNTS read; mirrors convict.js CalibrationRegister + its
// verdict). The aggregator always populates the COUNTS + the three buckets, so they are required; the panel's own `|| 0`
// /`|| {}` guards are belt-and-suspenders normalisation (NaN/float truncation), not nullability of the contract.
/** Per-confidence COUNTS bucket (the panel reads n/hit/miss). */
interface ConvictBucket { n: number; hit: number; miss: number; }
/** A verdict ranking entry — rate-descending; the panel reads only `confidence` (the leaf carries more, kept open). */
interface RankEntry { confidence: string; }
/** The sample-guarded calibration verdict (status + the rate-descending ranking; both absent → « insuffisant »). */
interface CalibrationVerdict { status?: string; ranking?: RankEntry[]; }
/** What api.convictRegister() returns: the register COUNTS + its verdict. */
export interface ConvictRegister {
  total: number; resolved: number; hit: number; miss: number; undecided: number; pending: number;
  byConfidence: Record<string, ConvictBucket>;   // mirrors convict.js CalibrationRegister; the panel's `by[cf] && …` is defensive (a bucket may be missing for a non-CONF_ORDER key)
  verdict?: CalibrationVerdict | null;
}
/** The DI port: a register getter + an optional close callback. */
interface ConvictRegisterPort { getRegister: () => ConvictRegister | null | undefined; onClose?: () => void; }

/** Integer percent of a hit-rate, COUNTS-derived (hit/(hit+miss) of the SHOWN resolved calls); null if none resolved. */
export function ratePct(hit: number, resolved: number): number | null { return resolved > 0 ? Math.round((hit / resolved) * 100) : null; }

/** The calibration verdict sentence from the structured verdict (a pure render of the leaf's COUNTS read). The
 *  ranking is rate-descending, so the « > » chain reads « most-accurate > … > least-accurate ». */
export function verdictText(verdict: CalibrationVerdict | null | undefined): string {
  const v = verdict || {};
  const chain = (v.ranking || []).map((b) => b.confidence).join(' > ');
  if (v.status === 'calibrated') return 'Calibration : ' + chain + ' ✓';        // ✓ — confidence predicts accuracy
  if (v.status === 'inverted') return 'Confiance inversée : ' + chain + ' ⚠';   // ⚠ — confidence anti-predicts
  if (v.status === 'mixed') return 'Calibration : pas de lien net';                   // flat / zig-zag
  return 'Calibration : échantillon insuffisant';                                     // insufficient (or unknown)
}

/**
 * @param host  the chart host (the panel is appended to it)
 * @param port  a register getter (api.convictRegister()) + an optional close callback
 */
export function makeConvictRegister(host: HTMLElement, port: ConvictRegisterPort) {
  const el = document.createElement('div');
  el.className = 'chart-convreg';
  el.hidden = true;
  el.innerHTML = '<div class="cvr-head"><span class="cvr-title">Calibration</span>'
    + '<button type="button" class="cvr-close" aria-label="Fermer">✕</button></div>'
    + '<div class="cvr-body"></div>';
  host.appendChild(el);
  // .cvr-body / .cvr-close are non-null by construction — set in `el.innerHTML` just above (no intervening mutation). Cast away the querySelector `| null` (narrowing is impossible: a runtime guard would be dead code — the drawing-manager.ts precedent).
  const bodyEl = (el.querySelector('.cvr-body') as HTMLElement);
  (el.querySelector('.cvr-close') as HTMLElement).addEventListener('click', () => close());

  function refresh() {
    if (el.hidden) return;
    // the empty-object fallback stands in for « no register »; `if (!total)` below bails before any field is read, so the cast is honest (an all-zero register).
    const reg = port.getRegister() || ({} as ConvictRegister);
    const total = reg.total | 0;
    if (!total) { bodyEl.innerHTML = '<div class="cvr-empty">Aucune conviction notée</div>'; return; }
    const by = reg.byConfidence || {};
    const resolvedAll = reg.resolved | 0, undecided = reg.undecided | 0, pending = reg.pending | 0;

    // accounting header: total · résolues, with indécis/en cours surfaced SEPARATELY (never inside the score),
    // and a confidence-less remainder noted for a transparent total = bucketed + sans-niveau (the UI prevents it,
    // but the count is honest if it ever occurs).
    const bucketed = CONF_ORDER.reduce((s, cf) => s + ((by[cf] && by[cf].n) | 0), 0);
    const unbucketed = total - bucketed;
    let head = '<div class="cvr-totals">'
      + '<span><strong>' + total + '</strong> conviction' + plural(total) + ' · <strong>' + resolvedAll + '</strong> résolue' + plural(resolvedAll) + '</span>'
      + '<span class="cvr-wait">' + undecided + ' indécis · ' + pending + ' en cours</span>'
      + (unbucketed > 0 ? '<span class="cvr-note">' + unbucketed + ' sans niveau</span>' : '')
      + '</div>';

    // per-confidence COUNTS (fort → faible): « <conf> <hit>/<resolved> (<rate> %) », or « aucune résolue » when
    // a bucket has nothing graded yet. The rate is the ratio of the shown counts — never a fabricated proba.
    let rows = '';
    for (const cf of CONF_ORDER) {
      const b = by[cf] || { hit: 0, miss: 0 };
      const resolved = (b.hit | 0) + (b.miss | 0);
      const pct = ratePct(b.hit | 0, resolved);
      const frac = resolved > 0 ? ((b.hit | 0) + '/' + resolved) : '—';   // —
      const rate = pct == null
        ? '<span class="cvr-rate cvr-rate--none">aucune résolue</span>'
        : '<span class="cvr-rate">(' + pct + ' %)</span>';
      rows += '<div class="cvr-row">'
        + '<span class="cvr-conf">' + cf + '</span>'
        + '<span class="cvr-frac">' + frac + '</span>'
        + rate + '</div>';
    }

    const verdict = reg.verdict || {};
    const vline = '<div class="cvr-verdict cvr-verdict--' + (verdict.status || 'insufficient') + '">'
      + escapeHtml(verdictText(verdict)) + '</div>';

    bodyEl.innerHTML = head + '<div class="cvr-rows">' + rows + '</div>' + vline;
  }

  function open() { if (!el.hidden) return; el.hidden = false; refresh(); }
  function close() { if (el.hidden) return; el.hidden = true; if (port.onClose) port.onClose(); }

  return {
    toggle() { el.hidden ? open() : close(); },
    open, close,
    isOpen: () => !el.hidden,
    refresh,   // owner calls on drawingsChanged / dataChanged while open
    dispose() { el.remove(); },
  };
}

function plural(n: number) { return n > 1 ? 's' : ''; }
function escapeHtml(s: string) {
  return String(s).replace(/[&<>"]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&quot;'));
}
