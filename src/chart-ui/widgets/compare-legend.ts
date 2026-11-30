// src/chart-ui/widgets/compare-legend.ts — the COMPARE legend (L4 of DESIGN-compare-series): a
// TradingView-style row, ONE chip per active compare (api.listCompares()), floating in the top-left
// chrome column UNDER the OHLC read-out + indicator legend. Each chip = a colour dot (the compare's
// COMPARE_PALETTE hue), the asset name, its live % (vs the shared 0% anchor, at the crosshair bar or —
// idle — the live edge), an EYE that toggles visibility (setCompareVisible), and a « × » that removes it
// (removeCompare). A trailing « + » is the add-compare picker's TRIGGER — the P1 entry point (the
// toolbar-zones "+ Comparer" is DEFERRED to the liquid-layout campaign). The picker itself (makeCombo)
// is wired by the composition root onto the host this widget EXPOSES (addHostEl) — the widget stays
// combo-logic-free + engine-free (jsdom-testable); the root owns the asset catalogue + addCompare.
//
// Structure: a PERSISTENT combo host (never rebuilt, so makeCombo's listeners survive) + a CHIPS
// container that re-renders ONLY on the owner's 'compareChanged' (add/remove/recolour/visibility/load)
// via refresh(). A crosshair move repaints ONLY the % spans (showBar/showIdle) — never the chip DOM — so
// hovering is cheap; a content key skips an identical structural re-render. a11y: the eye + × are real
// <button>s (Tab + Enter/Space), aria-labelled, with focus RESTORED across the sync rebuild an action
// triggers (mirrors indicator-legend) so a keyboard user keeps their anchor; the « + » carries an
// aria-label (its visible glyph is aria-hidden, the .combo__label makeCombo writes into is CSS-hidden).

import { fmtPct } from './ohlc-legend.ts';   // the ONE product-wide percent voice (≡ the OHLC read-out's Δ%)

/** A compare's live % vs its 0% anchor → the product percent voice, or « — » when there is no finite
 *  value (not loaded, a hole at the bar, or no drawable lane). Exported for the unit test. */
export function fmtComparePct(pct: number | null | undefined): string {
  return (pct == null || !Number.isFinite(pct)) ? '—' : fmtPct(pct);
}

/** The paint direction of a % chip, derived from the RENDERED sign (a −0,004 % that rounds to a signless
 *  « 0 % » paints neutral, not red — the chip never contradicts the figure it shows; ≡ ohlc-legend). */
function pctDir(text: string): -1 | 0 | 1 { return text.startsWith('+') ? 1 : text.startsWith('−') ? -1 : 0; }

interface CompareRow { key: string; asset: string; color: string; visible: boolean }   // the fields the widget renders; listCompares() also carries `loaded`, but the not-loaded state shows as the « — » %, so the widget doesn't read it
interface Readout { key: string; percent: number | null }

export interface CompareLegendPort {
  list: () => ReadonlyArray<CompareRow>;       // api.listCompares() (read-only projection)
  readouts: (bar: number) => Readout[];        // each compare's % at `bar` (bar < 0 ⇒ idle = the live edge)
  onToggle: (key: string, visible: boolean) => void;   // setCompareVisible
  onRemove: (key: string) => void;             // removeCompare
  canAdd: () => boolean;                        // false ⇒ the « + » trigger is disabled (at the cap OR no addable asset)
  addHint: () => string;                        // the disabled « + » tooltip stating WHY ('' when enabled)
}

export interface CompareLegendHandle {
  refresh: () => void; showBar: (bar: number) => void; showIdle: () => void; dispose: () => void;
  /** The picker host (a `.combo` with the trigger + menu markup) — the root calls makeCombo() on it. */
  addHostEl: HTMLElement;
}

export function attachCompareLegend(host: HTMLElement, port: CompareLegendPort): CompareLegendHandle {
  const el = document.createElement('div');
  el.className = 'chart-cmp-legend';
  const chipsEl = document.createElement('div');
  chipsEl.className = 'chart-cmp-legend__chips';
  // the PERSISTENT combo host — built once so makeCombo (wired by the root) keeps its trigger/menu +
  // document listeners across every chip re-render.
  const addHost = document.createElement('div');
  addHost.className = 'chart-cmp-legend__addcombo combo';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'chart-cmp-legend__add combo__trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', 'Ajouter une comparaison');
  const glyph = document.createElement('span');
  glyph.className = 'chart-cmp-legend__add-glyph';
  glyph.setAttribute('aria-hidden', 'true');
  glyph.textContent = '+';
  const comboLabel = document.createElement('span');   // makeCombo writes the (CSS-hidden) option label here
  comboLabel.className = 'combo__label';
  trigger.append(glyph, comboLabel);
  const menu = document.createElement('ul');
  menu.className = 'combo__menu';
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;
  addHost.append(trigger, menu);
  el.append(chipsEl, addHost);
  host.appendChild(el);

  let curBar = -1;        // the % read-out bar (-1 = idle → the live edge; else the crosshair bar)
  let lastKey: string | null = null; // rendered STRUCTURAL key (≠ any real key ⇒ the first refresh always paints)
  let disposed = false;

  // A press on the interactive chrome must NOT arm the chart's pan/touch gestures (they attach to the host
  // and gate on COORDINATES, not the target) — stop it at the source, like the indicator legend.
  el.addEventListener('pointerdown', (e) => {
    const t = e.target as Element | null;
    if (t && t.closest && t.closest('.chart-cmp-legend__eye, .chart-cmp-legend__rm, .combo__trigger, .combo__menu')) e.stopPropagation();
  });

  // Delegated click for the chips' eye + × (the « + » trigger + its menu are owned by makeCombo).
  chipsEl.addEventListener('click', (e) => {
    const t = e.target as Element | null;
    if (!t || !t.closest) return;
    const chip = t.closest('.chart-cmp-legend__chip') as HTMLElement | null;
    const key = chip ? chip.dataset.key : undefined;
    if (!key) return;
    // « × » → remove. onRemove fires a SYNC 'compareChanged' → refresh() (replaceChildren) which would drop
    // keyboard focus to <body>; so if the × was focused, re-land focus on the next chip's × (clamped) or the « + ».
    const rm = t.closest('.chart-cmp-legend__rm') as HTMLElement | null;
    if (rm) {
      e.preventDefault();
      const wasFocused = document.activeElement === rm;
      const keys = [...chipsEl.querySelectorAll('.chart-cmp-legend__chip')].map((c) => (c as HTMLElement).dataset.key);
      const idx = keys.indexOf(key);
      port.onRemove(key);
      if (wasFocused) {
        const rms = chipsEl.querySelectorAll('.chart-cmp-legend__rm');
        const next = (rms.length ? rms[Math.min(idx, rms.length - 1)] : (trigger.disabled ? null : trigger)) as HTMLElement | null;   // no chip left → the « + » (unless it's disabled: an empty/failed catalogue ⇒ focusing it is a no-op → <body>; leave focus where the browser puts it rather than force a bad landing)
        if (next && next.focus) next.focus();
      }
      return;
    }
    // eye → toggle visibility. Same sync-rebuild focus restore, but the chip survives ⇒ re-focus its (new) eye.
    const eye = t.closest('.chart-cmp-legend__eye') as HTMLElement | null;
    if (eye) {
      e.preventDefault();
      const wasFocused = document.activeElement === eye;
      const cur = port.list().find((c) => c.key === key);
      port.onToggle(key, !(cur && cur.visible));
      if (wasFocused) {
        const next = chipsEl.querySelector(`.chart-cmp-legend__chip[data-key="${key}"] .chart-cmp-legend__eye`) as HTMLElement | null;
        if (next && next.focus) next.focus();
      }
    }
  });

  function buildChip(r: CompareRow): HTMLElement {
    const chip = document.createElement('div');
    chip.className = 'chart-cmp-legend__chip' + (r.visible ? '' : ' is-hidden');
    chip.dataset.key = r.key;
    const dot = document.createElement('span');
    dot.className = 'chart-cmp-legend__dot';
    if (r.color) dot.style.background = r.color;
    const name = document.createElement('span');
    name.className = 'chart-cmp-legend__name';
    name.textContent = r.asset.toUpperCase();
    const pct = document.createElement('span');
    pct.className = 'chart-cmp-legend__pct';
    pct.dataset.key = r.key;   // the showBar/showIdle repaint targets this by key
    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'chart-cmp-legend__eye';
    // an ACTION button: the aria-label names what a click DOES (the visibility STATE is conveyed by the icon +
    // the chip's is-hidden dim). No aria-pressed — WAI-ARIA: convey state via a changing action name OR
    // aria-pressed with a stable name, never both (else a SR reads "Afficher ETH, pressed" — verb ⊕ state).
    eye.setAttribute('aria-label', `${r.visible ? 'Masquer' : 'Afficher'} ${r.asset.toUpperCase()}`);
    eye.textContent = r.visible ? '◉' : '◎';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'chart-cmp-legend__rm';
    rm.setAttribute('aria-label', `Retirer ${r.asset.toUpperCase()}`);
    rm.textContent = '×';
    chip.append(dot, name, pct, eye, rm);
    return chip;
  }

  function paintPercents(bar: number): void {
    if (disposed) return;
    const outs = port.readouts(bar);
    const byKey = new Map(outs.map((o) => [o.key, o.percent]));
    for (const span of chipsEl.querySelectorAll('.chart-cmp-legend__pct')) {
      const s = span as HTMLElement;
      const txt = fmtComparePct(byKey.get(s.dataset.key as string));
      s.textContent = txt;
      const d = pctDir(txt);
      s.classList.toggle('up', d > 0);
      s.classList.toggle('dn', d < 0);
    }
  }

  function render(): void {
    if (disposed) return;
    const rows = port.list();
    const canAdd = port.canAdd();
    const hint = port.addHint();
    // The disabled-« + » tooltip reason — written UNCONDITIONALLY (idempotent) on the trigger (for the SR/
    // description path) + the WRAPPER (the VISIBLE tooltip: a disabled <button> suppresses its own native
    // title + pointer-events:none, so a hover falls THROUGH to this always-enabled wrapper). '' ⇒ no tooltip.
    // DELIBERATELY OUT of the chip structural key: addHint() can flip (a background catalogue-resolve) with
    // canAdd unchanged, and folding it into the key would rebuild the chips + steal focus from a chip the
    // user is operating — a trigger/wrapper attribute must not churn the chip DOM.
    trigger.title = hint;
    addHost.title = hint;
    // STRUCTURAL key: chips (key/asset/colour/visible) + the « + » enabled state — NOT the % (repaints
    // separately) and NOT the hint (a trigger attribute, written above).
    let key = canAdd ? '+' : '-';
    for (const r of rows) key += `\x1f${r.key}\x1e${r.asset}\x1e${r.color}\x1e${r.visible ? 1 : 0}`;
    if (key !== lastKey) {
      lastKey = key;
      const trigWasFocused = document.activeElement === trigger;   // a cap-REACHING pick disables the trigger WHILE it's focused (pick → addCompare → sync compareChanged → this render) ⇒ the browser blurs it to <body>; relocate below
      chipsEl.replaceChildren(...rows.map(buildChip));
      trigger.disabled = !canAdd;                     // disabled ⇒ not a tab stop
      if (!canAdd && trigWasFocused) {                // keep a keyboard anchor: land on the last chip's × (mirrors the removal focus restore) rather than dropping to <body>
        const rms = chipsEl.querySelectorAll('.chart-cmp-legend__rm');
        const last = rms[rms.length - 1] as HTMLElement | undefined;
        if (last && last.focus) last.focus();
      }
    }
    paintPercents(curBar);   // ALWAYS repaint: the rolling anchor + the live edge move the % under a STABLE structure (a pan / live tick) — so a per-frame refresh() is a cheap %-only update
  }

  return {
    refresh() { render(); },
    showBar(bar) { curBar = bar; paintPercents(bar); },
    showIdle() { curBar = -1; paintPercents(-1); },
    dispose() { disposed = true; el.remove(); },
    addHostEl: addHost,
  };
}
