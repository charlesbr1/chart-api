// src/chart-ui/combo.ts — the shared custom-select combo (ARIA select-only listbox), EXTRACTED
// from editor.js makeCombo as the first chart-ui/ widget (Tier 2 Phase 0b; the editor
// migrates onto this module in Phase 7a under golden parity — keep behavior IDENTICAL to
// the editor's copy until then; divergences break that migration).
//
// DI-pure: everything reaches the widget through (host, onSelect, cfg) — host supplies the
// .combo__trigger / .combo__menu markup (and host.id seeds the a11y option ids), cfg the
// opt-in behaviors. document/window listeners are page-lifetime, like every production
// combo (header chrome, never torn down).
//
// The trigger button owns focus + aria-activedescendant; setItems rebuilds the option
// list, setValue marks the current one. onSelect(value) fires only on a real change.
//
// cfg:
//   fixedMenu     position the dropdown position:fixed (viewport coords) — for hosts whose
//                 pane clips overflow (and so it paints above modals).
//   fitContent    size the trigger to its LONGEST option (stable, snug).
//   placeholder   label shown while the '__none__' sentinel is the pick.

interface ComboItem {
  value: string; label: string;
  current?: boolean; iconHtml?: string; cyclable?: boolean;
}
//   current  = this item is the selected one (paintTrigger/render mark it)
//   iconHtml = optional leading glyph markup (only for combos whose trigger has a .combo__icon)
//   cyclable = false on the (none)/(random) sentinels so cycle() steps through real entries only

interface ComboConfig {
  fixedMenu?: boolean; fitContent?: boolean; placeholder?: string;
}

export function escapeHtml(s: string): string { return String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[c] || c)); }
// `[c] || c`: the regex only ever yields one of the five mapped keys, so the lookup is never
// undefined — the fallback narrows the index result (string|undefined) to string with zero
// behavior change (every mapped value is a non-empty string, so `|| c` is unreachable).

/**
 * host  supplies the .combo__trigger / .combo__menu markup; host.id seeds option ids
 * onSelect  fired only on a real change (and by cycle())
 */
export function makeCombo(host: HTMLElement, onSelect: (value: string) => void, cfg: ComboConfig = {}) {
  const fixedMenu = !!cfg.fixedMenu;
  const fitContent = !!cfg.fitContent; // size the trigger to its LONGEST option (stable, snug) — user 2026-06-01
  const trigger = (host.querySelector('.combo__trigger') as HTMLElement);
  const menu = (host.querySelector('.combo__menu') as HTMLElement);
  // a11y: a select-only combobox. role="combobox" + aria-controls makes the aria-activedescendant set
  // in paintFocus() spec-valid (it's invalid on a bare button) so SRs announce the highlighted option.
  if (!menu.id) menu.id = host.id + '-menu';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-controls', menu.id);
  const labelEl = (trigger.querySelector('.combo__label') as HTMLElement);
  const iconEl = (trigger.querySelector('.combo__icon') as HTMLElement | null); // null for icon-less combos
  let items: ComboItem[] = [], focus = -1, open = false;
  const opts = () => (menu.querySelectorAll('.combo__opt[data-i]') as NodeListOf<HTMLElement>);
  function paintTrigger() {
    const cur = items.find(it => it.current) || items[0];
    let text = cur ? cur.label : '—';
    // Placeholder: when the "(aucune)" sentinel is the pick, show what the combo IS so an
    // unlabeled combo stays identifiable. A real pick still shows its full name.
    if (cfg.placeholder && cur && cur.value === '__none__') {
      text = cfg.placeholder;
    }
    labelEl.textContent = text;
    if (iconEl) iconEl.innerHTML = cur && cur.iconHtml ? cur.iconHtml : '';
  }
  // Size the trigger to its WIDEST option so its width is stable and never exceeds the longest item
  // (user 2026-06-01: combos must not be wider than their longest entry). Pick the widest label by
  // canvas text-measure (cheap), then take one real layout pass at width:auto to get the exact box
  // (padding + icon + chevron included), restore the selected label, and pin the width.
  // CSS max-width caps a runaway item name (the label then ellipsises).
  let _mctx: CanvasRenderingContext2D | null = null;
  function fitTriggerWidth() {
    if (!fitContent || !items.length) return;
    const cs = getComputedStyle(labelEl);
    const font = (cs.font && cs.font.trim()) ? cs.font : `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize}/${cs.lineHeight} ${cs.fontFamily}`;
    if (!_mctx) {
      // getContext('2d') is `CanvasRenderingContext2D | null` per spec. A null _mctx would
      // throw on the deref below (the "context required" contract for this width-fit helper);
      // preserve that by throwing here rather than silently skipping the fit.
      const ctx2d = document.createElement('canvas').getContext('2d');
      if (!ctx2d) throw new Error('combo: 2D canvas context unavailable');
      _mctx = ctx2d;
    }
    _mctx.font = font;
    const cands = items.map(it => it.label || '');
    let widest = cands[0] || '', wmax = -1;
    for (const lab of cands) { const w = _mctx.measureText(lab).width; if (w > wmax) { wmax = w; widest = lab; } }
    const curLabel = labelEl.textContent;
    trigger.style.width = 'auto';
    labelEl.textContent = widest;
    const need = Math.ceil(trigger.getBoundingClientRect().width) + 1;
    labelEl.textContent = curLabel;                          // restore the selected item's label
    if (need > 8) trigger.style.width = need + 'px'; else trigger.style.width = ''; // ignore a not-yet-laid-out 0
  }
  function render() {
    menu.innerHTML = items.length
      ? items.map((it, i) =>
          `<li class="combo__opt${it.current ? ' is-current' : ''}" role="option" id="${host.id}-opt-${i}" data-i="${i}" aria-selected="${it.current ? 'true' : 'false'}">`
          + (iconEl ? `<span class="combo__icon" aria-hidden="true">${it.iconHtml || ''}</span>` : '')
          + `<span class="combo__optlabel">${escapeHtml(it.label)}</span></li>`).join('')
      : '<li class="combo__opt is-disabled" role="option" aria-disabled="true">— aucun —</li>';
    opts().forEach(li => {
      // preventDefault on mousedown so clicking an option doesn't blur the trigger: otherwise the
      // trigger 'blur' below schedules a setTimeout(0) close that fires BETWEEN a human's mousedown
      // and mouseup, hiding the menu before the click lands → the pick is swallowed and the combo
      // "does nothing". A synthetic/instant click (incl. Playwright .click()) beats the timer; a real
      // mouse with any dwell loses the menu — which is why this passed e2e clicks but broke for users.
      li.addEventListener('mousedown', e => e.preventDefault());
      // li comes from opts() = querySelectorAll('.combo__opt[data-i]'), so the [data-i]
      // attribute is always present (render() writes data-i="${i}") — the cast asserts that
      // selector invariant, which TS can't see; no runtime narrowing is possible.
      li.addEventListener('click', () => pick(+((li.dataset.i as string))));
    });
    paintTrigger();
    fitTriggerWidth();
  }
  function paintFocus() {
    const list = opts();
    list.forEach((li, i) => li.classList.toggle('is-focus', i === focus));
    const cur = list[focus];
    if (cur) { cur.scrollIntoView({ block: 'nearest' }); trigger.setAttribute('aria-activedescendant', cur.id); }
    else trigger.removeAttribute('aria-activedescendant');
  }
  // Anchor a fixed-position menu to the trigger; flip upward + cap height when there's
  // little room below, and clamp the left edge so a trigger near the right of the
  // viewport doesn't push the menu off-screen.
  function positionFixedMenu() {
    const r = trigger.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;
    const below = vh - r.bottom - 12, above = r.top - 12;
    const up = below < 200 && above > below;
    menu.style.position = 'fixed';
    menu.style.zIndex = '250';                 // paints above iframes/modals in-pane
    menu.style.minWidth = Math.round(r.width) + 'px';
    menu.style.maxHeight = Math.max(80, Math.round(up ? above : below)) + 'px'; // cap at the chosen side's available room; a fixed floor could EXCEED a small `above`/`below` near a viewport edge and push the menu off-screen
    if (up) { menu.style.top = 'auto'; menu.style.bottom = Math.round(vh - r.top + 6) + 'px'; }
    else { menu.style.bottom = 'auto'; menu.style.top = Math.round(r.bottom + 6) + 'px'; }
    menu.style.left = '0px';                   // tentative, so offsetWidth reflects the real width
    const mw = menu.offsetWidth || Math.round(r.width);
    menu.style.left = Math.max(8, Math.min(Math.round(r.left), vw - mw - 8)) + 'px';
  }
  function clearFixedMenu() {
    menu.style.position = menu.style.zIndex = menu.style.left = menu.style.minWidth
      = menu.style.maxHeight = menu.style.top = menu.style.bottom = '';
  }
  function openMenu() {
    if (open || !items.length) return;
    open = true; menu.hidden = false; trigger.setAttribute('aria-expanded', 'true');
    if (fixedMenu) positionFixedMenu();
    focus = items.findIndex(it => it.current); if (focus < 0) focus = 0;
    paintFocus();
  }
  function closeMenu() {
    if (!open) return;
    open = false; menu.hidden = true; trigger.setAttribute('aria-expanded', 'false');
    trigger.removeAttribute('aria-activedescendant');
    if (fixedMenu) clearFixedMenu();
  }
  function move(d: number) { if (!items.length) return; focus = (focus + d + items.length) % items.length; paintFocus(); }
  function pick(i: number) { const it = items[i]; closeMenu(); trigger.focus(); if (it && !it.current) onSelect(it.value); }
  trigger.addEventListener('click', () => { open ? closeMenu() : openMenu(); });
  trigger.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { if (open) { e.preventDefault(); e.stopPropagation(); closeMenu(); } return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); open ? move(1) : openMenu(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); open ? move(-1) : openMenu(); return; }
    if (e.key === 'Home' && open) { e.preventDefault(); focus = 0; paintFocus(); return; }
    if (e.key === 'End' && open) { e.preventDefault(); focus = items.length - 1; paintFocus(); return; }
    if ((e.key === 'Enter' || e.key === ' ') && open) { e.preventDefault(); pick(focus); }
    // closed + Enter/Space → the native button click opens it (trigger click listener)
  });
  // Named so dispose() can unbind them — a combo mounted in a re-rendering host (e.g. the toolbar) would
  // otherwise leak one document pointerdown listener per render. (Page-lifetime combos simply never dispose.)
  const onDocDown = (e: PointerEvent) => { if (open && !host.contains((e.target as Node))) closeMenu(); };
  document.addEventListener('pointerdown', onDocDown);
  // Close when focus leaves the combo (e.g. Tab-away) — deferred so pick()'s trigger.focus() hop isn't caught.
  trigger.addEventListener('blur', () => { setTimeout(() => { if (open && !host.contains(document.activeElement)) closeMenu(); }, 0); });
  // A fixed menu is anchored at open time; a viewport resize or a scroll of the host pane
  // would leave it stranded, so just close it (re-open re-anchors). A scroll INSIDE the
  // menu itself (mouse-wheel / Arrow-key scrollIntoView over a long list) must NOT
  // close it — guard on menu.contains(target).
  let onWinResize: (() => void) | null = null, onDocScroll: ((e: Event) => void) | null = null;
  if (fixedMenu) {
    onWinResize = () => { if (open) closeMenu(); };
    onDocScroll = (e: Event) => { if (open && !menu.contains((e.target as Node))) closeMenu(); };
    window.addEventListener('resize', onWinResize);
    document.addEventListener('scroll', onDocScroll, true);
  }
  return {
    /** Remove the document/window listeners (for a combo that is torn down + recreated, e.g. a toolbar item). */
    dispose() {
      document.removeEventListener('pointerdown', onDocDown);
      if (onWinResize) window.removeEventListener('resize', onWinResize);
      if (onDocScroll) document.removeEventListener('scroll', onDocScroll, true);
    },
    setItems(list: ComboItem[]) { items = (list || []).map(it => ({ ...it })); if (focus >= items.length) focus = items.length - 1; render(); if (open) { if (items.length) paintFocus(); else closeMenu(); } },
    setValue(v: string) { items.forEach(it => { it.current = (it.value === v); }); render(); if (open) paintFocus(); },
    // Advance to the next/prev CYCLABLE item and fire onSelect (cycle buttons). Items flagged
    // cyclable:false (the (none)/(random) sentinels) are skipped so the cycle steps through
    // real entries only. If the current pick is a sentinel, +1 lands on the first cyclable,
    // −1 on the last.
    cycle(dir?: number) {
      const d = dir || 1;
      const cyc = items.filter(it => it.cyclable !== false);
      if (!cyc.length) return;
      let i = cyc.findIndex(it => it.current);
      if (i < 0) i = d > 0 ? -1 : 0;
      const it = cyc[((i + d) % cyc.length + cyc.length) % cyc.length];
      if (it) onSelect(it.value);
    },
    close: closeMenu,
    hostEl: host,
    isOpen: () => open,
  };
}
