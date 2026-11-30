// src/chart-ui/widgets/indicator-legend.ts — the per-INSTANCE indicator legend (multi-instance §3c):
// a TradingView-style list floating top-left of the plot, ONE row per live instance
// (api.listInstances()). Each row carries a colour swatch (the instance's on-screen hue),
// the indicator label + its live params, and a « × » that removes THAT instance
// (api.removeInstance(key)). Removal lives here now — the picker became add-only.
//
// DI pur (zéro window.* / zéro import du registre → testable jsdom) : the port injects the
// instance list, the per-type registry def lookup, a canonical-colour resolver, and the
// remove callback. The colour/label derivation is a PURE function (legendRow), unit-tested
// independently of the DOM. (param-bounds.js is a leaf pure helper — no window/registry dep —
// so importing it keeps the jsdom-testability invariant.)
//
//   port = {
//     getInstances(): Instance[]            // api.listInstances() — { key, type, cfg, visible }
//     getDef(type):   RegistryDef           // INDICATOR_REGISTRY[type] (label + series + cfg shape)
//     canonColor(cssClass): string          // the CSS canonical stroke of a series class (browser
//                                           //   probe in chart/index.js ; a stub map in tests).
//                                           //   '' when unresolved (jsdom / missing rule).
//     onRemove(key): (() => unknown) | null // remove this instance (the « × ») → an UNDO thunk, or
//                                           //   null when nothing was removed / it cannot be undone
//     onSelect?(inst, rowEl)                // open the param popup for this instance (clicking the label, §3d)
//     canEdit?(inst): boolean               // gate the label's settings affordance (false → label inert/disabled)
//   }
// → { refresh(), dispose() }
//
// Re-rendered on the owner's 'instancesChanged' (add/remove/update/applyLayout) + 'dataChanged' (initial
// population + asset switch) events — NOT 'rendered': a pan/zoom/live-tick never changes a row, so
// subscribing there would rebuild every frame for nothing. A cheap content key skips identical re-renders,
// so the 'dataChanged' refresh is a no-op when the instance set is unchanged across an asset switch.

import { clampParam } from '../../indicators/param-bounds.ts';

/**
 * One series descriptor inside a registry def (`def.series[i]`). Shape mirrors
 * indicators/registry.ts entries — only the fields this widget reads are typed.
 */
interface SeriesDef { name?: string; type?: string; cssClass?: string }
/**
 * A registry def (INDICATOR_REGISTRY[type], typed `Record<string, any>` upstream) —
 * the cfg/series/label shape consumed here. `any`-shaped: only the fields read are listed.
 */
type RegistryDef = any;
/**
 * A live indicator instance row (api.listInstances()).
 */
interface Instance { key: string; type: string; cfg: any; visible?: boolean }

// Numeric, meaningful params of an instance cfg, in declaration order — periods/multipliers,
// NOT colours/opacity/booleans (which carry no period meaning in the label). e.g. ema → « 20 »,
// macd → « 12, 26, 9 », bollinger → « 20, 2 », vol → «  » (opacity excluded → just « Volume »).
// Exported : the picker's catalogue hint reuses it (one formatter, no drift — same exclusions/precision).
//
// `def` (optional) = the registry def : when present, each numeric param is CLAMPED to its
// declared bounds (def.params via clampParam) BEFORE display, so an out-of-range programmatic cfg
// (e.g. updateInstance('macd',{fast:99999})) reads « 200 » in the legend — exactly what the pane
// label + the plotted series show (the #2 bug : legend « (99999) » vs pane « (200) »). Without a def
// (legacy callers / a param with no meta) the raw value is shown — graceful, never throws.
/**
 * @param cfg  the instance cfg (numeric params + colours/flags)
 * @param def  the registry def — when present its params are clamped + gate declared keys
 */
export function formatParams(cfg: Record<string, any>, def?: RegistryDef): string {
  const out = [];
  // When the def DECLARES its params (def.params), the legend shows ONLY declared numeric params — so a
  // programmatically-patched UNDECLARED key (e.g. pivots' internal `period`, not in def.params) doesn't
  // leak into the legend string. Without a def / def.params (legacy callers), keep the graceful passthrough.
  const declared = def && def.params ? def.params : null;
  for (const k in cfg) {
    let v = cfg[k];
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;   // colours (strings) + flags (bool) already out
    if (declared && !(k in declared)) continue;                   // declared params only when the def lists them (no undeclared leak)
    // drop ONLY keys literally named like a styling prop (vol's `opacity` is the lone numeric one today) —
    // WHOLE-token match so a future period-like param (bandwidth, alphaDecay…) isn't silently swallowed.
    if (/^(?:opacity|color|alpha|width)$/i.test(k)) continue;
    v = clampParam(def, k, v);                                    // clamp to the registry bounds (no-op without a def / meta)
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;   // defensive : clampParam never NaN-poisons here
    // toPrecision(6) (not a fixed 4-dp clamp) : keeps a legitimately small tuned param (afStep 0.00002)
    // instead of collapsing it to « 0 », while still trimming fp noise (6.00000001 → 6, 0.1+0.2 → 0.3).
    out.push(Number.isInteger(v) ? String(v) : String(+v.toPrecision(6)));
  }
  return out.join(', ');
}

// The swatch colour = the instance's ON-SCREEN hue, resolved the same way the host paints it:
//  1. `cfg.color`        — an explicit per-instance hue (palette for the 2nd+ monoLine instance,
//                          or a user edit) → the host's `--ind-color`.
//  2. first `*Color` cfg — a multi-colour type carries its hues IN cfg (vol → upColor, macd →
//                          lineColor) ; the first is its representative line. Reflects live edits.
//  3. canonical CSS      — a monoLine FIRST instance (no cfg.color), a multi-series type whose
//                          colours live in CSS (bollinger, ichimoku, pivots…), or a fill-only
//                          marker (SAR/fractals): the canonical stroke OR fill of its first
//                          non-histogram series, resolved by the injected probe (stroke→fill fallback).
// '' (unresolved — a categorical ribbon with no single hue) → the caller's neutral default takes over.
/**
 * @param cfg  the instance cfg (carries explicit/per-series hues)
 * @param def  the registry def (series + defaults shape) — may be undefined
 * @param canonColor  resolves a series class' canonical stroke/fill ('' if unresolved)
 * @returns  the on-screen hue, or '' when unresolved
 */
export function swatchColor(cfg: Record<string, any>, def: RegistryDef, canonColor: (cssClass: string) => string): string {
  // step 1 is honoured ONLY for monoLine types — mirror indicators/instances.js monoLine() : the
  // host emits `--ind-color` (which paints cfg.color) for a single 'line' series alone. A multi-series
  // type's cfg.color is NOT painted on screen, so it must NOT win the swatch → fall through to the real hue.
  const monoLine = !!def && !def.passthrough && Array.isArray(def.series)
    && def.series.length === 1 && def.series[0].type === 'line';
  if (monoLine && cfg && typeof cfg.color === 'string' && cfg.color) return cfg.color;
  if (cfg) {
    for (const k in cfg) {
      if (k !== 'color' && /color$/i.test(k) && typeof cfg[k] === 'string' && cfg[k]) return cfg[k];
    }
  }
  const series = (def && def.series) || [];
  // 'profile' (VPVR) : la teinte PEINTE dépend du mode cfg.volume, pas de la classe de série — updown (défaut) peint
  // vp-up (mint)/vp-dn (ruby), total peint vp-bar (teal). Sans ça la pastille montre vp-bar (teal) même en updown où
  // aucune barre teal n'est tracée → la pastille mentirait sur la couleur écran.
  const profileSd = series.find((s: SeriesDef) =>s.type === 'profile');
  if (profileSd && canonColor) {
    const mode = (cfg && cfg.volume) || (def && def.defaults && def.defaults.volume);
    return canonColor(mode === 'total' ? 'vp-bar' : 'vp-up') || '';
  }
  const sd = series.find((s: SeriesDef) =>s.cssClass && s.type !== 'histogram');
  return (sd && canonColor) ? (canonColor(sd.cssClass) || '') : '';
}

/**
 * The display label « registry label (params) » — shared by the legend row and the param popup title.
 * @param def  the registry def for inst.type — params clamped when present
 */
export function instanceLabel(inst: Instance, def?: RegistryDef): string {
  const base = (def && def.label) ? def.label : inst.type;
  const params = formatParams(inst.cfg || {}, def);   // def → params clamped to the registry bounds (legend ≡ pane)
  return params ? `${base} (${params})` : base;
}

/**
 * Pure derivation of one legend row (unit-testable).
 * @param def  the registry def for inst.type (label + series + cfg shape) — may be undefined
 */
export function legendRow(inst: {key:string, type:string, cfg:any, visible?:boolean}, def: any, canonColor: (cssClass:string)=>string): {key:string, type:string, label:string, color:string, visible:boolean} {
  return {
    key: inst.key,
    type: inst.type,
    label: instanceLabel(inst, def),
    color: swatchColor(inst.cfg || {}, def, canonColor),
    visible: inst.visible !== false,
  };
}

/**
 * @param host  the chart host (the legend div is appended to it)
 * @param port  lockBadge → the MTF « · 1H » suffix (display-TF-aware) or ''
 */
export function attachIndicatorLegend(host: HTMLElement, port: { getInstances: () => any[], getDef: (type: string) => any,
           canonColor: (cssClass: string) => string,
           /** Remove this instance, and hand back a thunk that puts it BACK — or null when nothing
            *  was removed (unknown key, dead chart) or the removal cannot be undone. */
           onRemove: (key: string) => (() => unknown) | null | void,
           onSelect?: (inst: any, rowEl: HTMLElement) => void, canEdit?: (inst: any) => boolean,
           lockBadge?: (inst: any) => string }): { refresh: () => void, dispose: () => void } {
  const el = document.createElement('div');
  el.className = 'chart-ind-legend';
  host.appendChild(el);

  let lastKey = '';      // rendered content key (skip identical re-renders — a pan changes nothing)
  let disposed = false;

  // ── THE UNDO SLOT ────────────────────────────────────────────────────────────────────────────
  // Removal is destructive and the « × » sits INSIDE the plot (chart.css grows it to a 28×28 target
  // on a coarse pointer), so a tap meant for the chart can delete an indicator that took a dozen
  // edits to tune. The removal therefore leaves a GHOST ROW in the departed instance's place,
  // carrying an « ↶ » that puts it back — no tax on the intentional path, unlike a confirm.
  //
  // It is ONE slot, deliberately: a second removal commits the first, so the legend never grows a
  // column of ghosts. And it is state that render() PROJECTS, never DOM the handler patches — the
  // removal's own 'instancesChanged' rebuilds this widget synchronously, so anything written onto
  // a button would be destroyed a microsecond later. Rendering it from state is what survives that.
  const UNDO_MS = 6000;   // long enough to notice the row you did not mean to delete, short enough not to linger
  type Pending = { key: string, label: string, rank: number, cfg: unknown, restore: (() => unknown) | null, timer: ReturnType<typeof setTimeout> | null };
  let pending: Pending | null = null;
  /** Drop the undo slot. Total: safe when empty, and it always clears the timer. Does NOT render —
   *  callers decide, because the two call sites differ (the timer must repaint, the commit paths
   *  are already inside a render that will read the cleared slot). */
  function clearPending() {
    if (!pending) return;
    if (pending.timer !== null) clearTimeout(pending.timer);
    pending = null;
  }

  // Only the « × » and the label are interactive (pointer-events:auto in CSS) — the container + swatch
  // stay pointer-blind so the plot pans / the draw toolbar stays clickable UNDER the legend rows.
  // Delegated click: « × » removes ; the label opens the param popup (§3d).
  el.addEventListener('click', (e) => {
    const t = (e.target as Element | null);
    if (!t || !t.closest) return;
    if (t.closest('.chart-ind-legend__undo')) {   // the ghost row's « ↶ » → put the instance back
      e.preventDefault();
      const restore = pending && pending.restore, rank = pending ? pending.rank : 0;
      const hadFocus = document.activeElement === t.closest('.chart-ind-legend__undo');
      clearPending();
      // ⚠ The thunk may REFUSE — the model voids a token taken under a previous layout, since
      // applyLayout rewinds the key counter. Its answer is deliberately not acted on HERE: the
      // render() below reads the port again, so a refusal shows as "nothing came back", which is the
      // truth. Acting on it would need a message surface this widget does not own and must not
      // invent (it is DI-pure, zero window.*). The user-visible gap that leaves is named in the
      // ledger rather than papered over.
      if (restore) restore();
      render();
      if (hadFocus) refocus(rank);   // the « ↶ » we were standing on is gone — land on the restored row's « × »
      return;
    }
    const btn = (t.closest('.chart-ind-legend__rm') as HTMLElement | null);
    if (!btn) {
      // not the « × » → a label click opens the param popup for that row's instance
      const labelEl = t.closest('.chart-ind-legend__label');
      const rowEl = ((labelEl && labelEl.closest('.chart-ind-legend__row')) as HTMLElement | null);
      if (rowEl && port.onSelect) {
        const inst = (port.getInstances ? port.getInstances() : []).find((i) => i.key === rowEl.dataset.key);
        if (inst) port.onSelect(inst, rowEl);
      }
      return;
    }
    e.preventDefault();
    // a11y: if the « × » HAD keyboard focus, removal destroys it (replaceChildren) → focus would
    // fall to <body>. So afterwards land focus on the ghost row's « ↶ » — which is both at the same
    // row position and the control a keyboard user is most likely to want next.
    const wasFocused = document.activeElement === btn;
    // dataset.key is always present: every .chart-ind-legend__rm is built by buildRow with rm.dataset.key = r.key (a string).
    const key = (btn.dataset.key as string);
    const row = (btn.closest('.chart-ind-legend__row') as HTMLElement | null);
    const rows = [...el.querySelectorAll('.chart-ind-legend__row')];
    const rank = row ? rows.indexOf(row) : rows.length;
    // ARM THE SLOT BEFORE the removal, not after: onRemove repaints SYNCHRONOUSLY (the owner's
    // 'instancesChanged'), so this way that repaint already paints the ghost and the render() below
    // is a keyed no-op — one rebuild instead of two. A second removal commits the first (one slot).
    clearPending();
    pending = {
      key,
      label: row ? (row.querySelector('.chart-ind-legend__label')?.textContent || key) : key,
      rank,
      // the cfg object of the instance leaving — the identity render() compares against to tell a
      // RE-MINTED instance from one whose removal has not landed yet (see the check in render()).
      cfg: (port.getInstances ? port.getInstances() : []).find((i) => i && i.key === key)?.cfg ?? null,
      restore: null,
      timer: null,
    };
    // A THROWING port must not leave the slot armed. Everything below — the thunk, the timer, the
    // trailing render — is skipped by the unwind, so `pending` would survive with no restore and NO
    // TIMER: a ghost beside a still-live row, for the same indicator, that nothing can ever expire.
    let undo: unknown;
    try { undo = port.onRemove(key); } catch (e) { clearPending(); render(); throw e; }
    if (typeof undo !== 'function') {
      // nothing was removed, or it cannot be undone → no ghost. (A port that returns nothing keeps
      // the pre-undo behaviour: a straight removal.)
      clearPending();
    } else if (pending) {   // a port that DISPOSED us from inside onRemove has already cleared the slot
      pending.restore = undo as () => unknown;
      pending.timer = setTimeout(() => { expire(rank); }, UNDO_MS);
    }
    render();   // no-op when onRemove already repainted (the content key matches); the safety net when it did not
    if (wasFocused) refocus(rank);
  });

  /** The undo window running out, from the timer. It destroys the « ↶ » — which may be exactly where
   *  the keyboard is standing, since refocus() puts it there after a keyboard removal. So the window
   *  DOES NOT RUN OUT UNDER A FOCUSED « ↶ »: a control the user is standing on is not pulled away
   *  mid-decision (the rule an auto-dismissing notice follows), and it is the one case re-anchoring
   *  cannot save — when the ghost was the last thing in the legend there is no surviving control to
   *  hand the keyboard to. The hold is a RE-ARMED window, not a cancelled one: one Tab away and the
   *  next window closes it, so nothing leaks. Every OTHER focused control is preserved by render()
   *  itself, which is where the destruction actually happens. */
  function expire(rank: number) {
    const active = document.activeElement;
    if (pending && active && active === el.querySelector('.chart-ind-legend__undo')) {
      pending.timer = setTimeout(() => { expire(rank); }, UNDO_MS);
      return;
    }
    // Only a keyboard that was ALREADY INSIDE this legend may be re-anchored — focus the user has put
    // anywhere else must never be pulled back by a timer.
    const wasInside = !!(active && el.contains(active));
    clearPending();
    render();
    if (wasInside && !el.contains(document.activeElement)) refocus(rank);   // render could not put it back — the position anchor
  }

  /** After a removal destroyed the focused « × », re-anchor the keyboard: on the ghost's « ↶ » when
   *  there is one, else on the « × » that now sits at the departed row's position (clamped). */
  function refocus(rank: number) {
    const undoBtn = (el.querySelector('.chart-ind-legend__undo') as HTMLElement | null);
    const rmBtns = el.querySelectorAll('.chart-ind-legend__rm');
    const next = undoBtn || (rmBtns[Math.min(rank, rmBtns.length - 1)] as HTMLElement | undefined);
    if (next && next.focus) next.focus();
  }

  // a press on the interactive chrome (label / ×) must NOT arm the chart's pan/touch gestures —
  // pan-zoom + touch attach to the host and gate on pointer COORDINATES, not the event target, so a
  // press-drag starting here would otherwise pan. Stop it at the source (covers both gesture layers).
  el.addEventListener('pointerdown', (e) => {
    const t = (e.target as Element | null);
    if (t && t.closest && t.closest('.chart-ind-legend__label, .chart-ind-legend__rm, .chart-ind-legend__undo')) e.stopPropagation();
  });

  function buildRow(r: {key:string,type:string,label:string,color:string,visible:boolean,editable?:boolean,badge?:string}) {
    const row = document.createElement('div');
    row.className = 'chart-ind-legend__row' + (r.visible ? '' : ' is-hidden');
    row.dataset.key = r.key;
    const sw = document.createElement('span');
    sw.className = 'chart-ind-legend__swatch';
    if (r.color) sw.style.background = r.color;     // '' → keep the CSS neutral fallback
    // the label IS the settings opener — a real <button> so it is keyboard-operable (Tab + Enter/Space)
    // and screen-reader-announced ; disabled when the instance has no derivable field (a string-only cfg
    // with no registry enum) so it is neither a tab stop nor a misleading affordance.
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'chart-ind-legend__label';
    // the text is its OWN span so a narrow viewport can ellipsise it WITHOUT eating the lock badge
    // beside it (the badge is what says the line is sampled off another timeframe — losing that
    // silently is worse than losing a digit of the period). Unstyled it behaves as the bare text
    // node it replaces, so nothing changes above the compaction breakpoint.
    const text = document.createElement('span');
    text.className = 'chart-ind-legend__text';
    text.textContent = r.label;
    label.appendChild(text);
    // MTF lock badge (docs/DESIGN-mtf-indicator-lock.md §5) — e.g. « · 1H » when this instance is locked to a TF ≠
    // the chart's (higher = stepped/lagging, lower = finer-sampled), so the line's shape is understood. Display-TF-
    // aware + legend-only: the host's port.lockBadge suppresses it when the lock is demoted (chart TF === lockTf). Appended INSIDE the label
    // button so a click on the badge also opens the settings (the lock is edited there).
    if (r.badge) {
      const bdg = document.createElement('span');
      bdg.className = 'chart-ind-legend__badge';
      bdg.textContent = ' ' + r.badge;
      label.appendChild(bdg);
    }
    if (r.editable === false) label.disabled = true;
    else label.title = 'Réglages';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'chart-ind-legend__rm';
    rm.dataset.key = r.key;
    rm.setAttribute('aria-label', `Retirer ${r.label}`);
    rm.textContent = '×';
    row.append(sw, label, rm);
    return row;
  }

  /** The GHOST of a just-removed instance: its label, struck through, plus the « ↶ » that brings it
   *  back. No swatch (the series is gone from the plot) and no settings button (there is nothing to
   *  configure) — so the row is exactly one tab stop, on the only action it offers.
   *  ⚠ It is deliberately NOT a `.chart-ind-legend__row` and does NOT carry `data-key`: a removed
   *  instance must answer to no query that means "a live indicator". Everything that counts rows or
   *  looks one up by key — the e2e suite included — must see the removal the instant it happens,
   *  whatever is still recoverable on screen. */
  function buildGhostRow(p: Pending) {
    const row = document.createElement('div');
    row.className = 'chart-ind-legend__gone';
    row.dataset.goneKey = p.key;
    const label = document.createElement('span');
    label.className = 'chart-ind-legend__gone-label';
    label.textContent = p.label;
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'chart-ind-legend__undo';
    undo.setAttribute('aria-label', `Annuler la suppression : ${p.label}`);
    undo.title = 'Annuler la suppression';
    undo.textContent = '↶';
    row.append(label, undo);
    return row;
  }

  function render() {
    if (disposed) return;
    const insts = port.getInstances ? port.getInstances() : [];
    // A ghost whose key is LIVE again is a contradiction on screen — the same indicator as a struck
    // -through residue and as a working row at once. It happens when the instance set is REPLACED
    // under a pending undo (applyLayout re-mints keys from a rewound counter), and the undo behind
    // it is void anyway: the model refuses a token taken under a previous layout epoch.
    // ⚠ THE TEST IS THE cfg OBJECT, NOT THE KEY. A live key alone cannot tell a RE-MINTED instance
    // from one whose removal simply has not landed yet — and reading it as the former dropped the
    // ghost of any port that removes asynchronously, stranding its undo. The cfg is per-instance and
    // identity-stable (seedCfg mints one per instance, restoreInstance puts the SAME one back), so a
    // different cfg under the same key is a different instance, exactly.
    if (pending) {
      const live = insts.find((i) => i && i.key === pending!.key);
      if (live && live.cfg !== pending.cfg) clearPending();
    }
    const rows = insts.map((inst) => {
      const r = (
        legendRow(inst, port.getDef(inst.type), port.canonColor) as {key:string,type:string,label:string,color:string,visible:boolean,editable?:boolean,badge?:string});
      r.editable = port.canEdit ? !!port.canEdit(inst) : true;   // gates the label's settings affordance (§3d)
      r.badge = port.lockBadge ? (port.lockBadge(inst) || '') : '';   // MTF « · 1H » (display-TF-aware; '' = none)
      return r;
    });
    let key = '';
    for (const r of rows) key += `${r.key}\x1f${r.label}\x1f${r.color}\x1f${r.visible ? 1 : 0}${r.editable ? 1 : 0}\x1f${r.badge}\n`; // \x1f delim => no cross-field collision (badge joins the key so a TF change re-renders it)
    // the ghost joins the content key, so arming/expiring/undoing the slot repaints — and so a
    // removal whose live rows happen to key identically (there are none today, but the dedupe must
    // not be the thing that decides that) can never swallow the undo affordance.
    if (pending) key += `\x1e${pending.key}\x1f${pending.label}\x1f${pending.rank}\n`;
    if (key === lastKey) return;
    lastKey = key;
    const nodes = rows.map(buildRow);
    if (pending) nodes.splice(Math.min(pending.rank, nodes.length), 0, buildGhostRow(pending));
    // ⚠ THIS is where the DOM dies — replaceChildren destroys every control, so focus preservation
    // belongs HERE and not in each caller. It used to live in the timer path alone, which left every
    // other entry (a removal on a browser that does not focus a clicked button, a host add/edit, an
    // asset switch that repaints a badge) dropping the keyboard to <body> — and, when the « ↶ » was
    // what it dropped, silently defeating the focus-pause that keeps the undo window open.
    // Focus OUTSIDE the legend is never touched.
    const mark = markFocus();
    if (!nodes.length) { el.replaceChildren(); el.classList.remove('on'); return; }
    el.replaceChildren(...nodes);
    el.classList.add('on');
    restoreFocus(mark);
  }

  /** What the keyboard was standing on inside this legend, in terms that survive a rebuild: which
   *  ROW (by instance key, or the ghost), which CONTROL, and the row's position as a last resort. */
  type FocusMark = { id: string | null, sel: string, index: number };
  /** A row's identity for this purpose, KIND INCLUDED: a ghost and a live row can carry the same
   *  instance key at the same moment (a layout swap re-mints it), so the kind is folded into the id
   *  rather than checked beside it — an ambiguity you cannot construct beats a guard you cannot
   *  witness. (A separate `isGhost` test was measured un-killable: the two kinds hold disjoint
   *  controls today, so getting it wrong is masked — until the day it is not.) */
  const rowId = (r: HTMLElement): string | null => (r.classList.contains('chart-ind-legend__gone')
    ? (r.dataset.goneKey === undefined ? null : `gone:${r.dataset.goneKey}`)
    : (r.dataset.key === undefined ? null : `row:${r.dataset.key}`));
  function markFocus(): FocusMark | null {
    const active = document.activeElement as HTMLElement | null;
    if (!active || !el.contains(active)) return null;
    const row = active.closest('.chart-ind-legend__row, .chart-ind-legend__gone') as HTMLElement | null;
    const sel = active.classList.contains('chart-ind-legend__undo') ? '.chart-ind-legend__undo'
      : active.classList.contains('chart-ind-legend__label') ? '.chart-ind-legend__label'
      : '.chart-ind-legend__rm';
    return { id: row ? rowId(row) : null, sel, index: row ? [...el.children].indexOf(row) : -1 };
  }
  /** Put the keyboard back on the equivalent control of the rebuilt list. Rows are WALKED rather than
   *  selected: an instance key carries a « # », which an attribute selector would need escaping for,
   *  and the escape helper is a global this DI-pure widget has no business reaching for. */
  function restoreFocus(mark: FocusMark | null) {
    if (!mark) return;
    let back: HTMLElement | null = null;
    if (mark.id !== null) {
      for (const row of el.children) {
        if (rowId(row as HTMLElement) !== mark.id) continue;
        back = (row as HTMLElement).querySelector(mark.sel);
        break;
      }
    }
    if (!back && mark.index >= 0) {                       // its row is gone — the same position, whatever is there
      const at = el.children[Math.min(mark.index, el.children.length - 1)] as HTMLElement | undefined;
      back = at ? (at.querySelector(mark.sel) || at.querySelector('.chart-ind-legend__rm, .chart-ind-legend__undo')) : null;
    }
    if (back && back.focus) back.focus();
    // asking is not landing: focus() on a DISABLED control is a silent no-op, so if it did not take,
    // leave the browser's own fallback alone rather than pretending the anchor held.
  }

  return {
    refresh() { render(); },
    dispose() { disposed = true; clearPending(); el.remove(); },
  };
}
