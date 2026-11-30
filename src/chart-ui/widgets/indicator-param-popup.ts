// src/chart-ui/widgets/indicator-param-popup.ts — the GENERIC per-instance parameter popup (multi-instance
// §3d, Commit 4 ; pivot anchor SELECT, Commit 5). Opened from a legend row click (chart/index.js),
// it edits ONE instance's cfg with fields DERIVED from that cfg's shape — no per-indicator
// hand-written UI: a number input per numeric param (period/fast/mult…), a colour picker per
// *Color/`color` hex, a switch per boolean (showLines…), and a SELECT per enum-typed string whose
// key has registry-declared options (pivot `anchor` → Auto/Jour/Semaine/Mois/Barres). Each edit
// calls api.updateInstance(key, patch) → recompute that instance. Built on the shared SettingsPopup
// factory (draggable / ESC / close-on-outside) and the existing .msp-* field styles, so it looks
// like the games' popup without duplicating its markup.
//
// The DERIVATION is pure (deriveFields / paramLabel) → unit-testable without a DOM. The factory
// (createIndicatorParamPopup) is browser glue over window.SettingsPopup.
//
//   port = {
//     updateInstance(key, patch)      — apply a single-field edit (or a reset patch)
//     defaultsOf(type) -> cfg|null    — registry defaults for the « ↻ Réinitialiser » button
//     labelOf(inst) -> string         — the popup title (e.g. « EMA (20) »)
//     getDef(type) -> def|undefined   — registry def, for a select field's enum option list (optional ; absent → no selects)
//     lockOptions(inst) -> {value,options}|null  — MTF lock SELECT descriptor (optional, host-injected)
//     flat3dField(inst) -> {value}|null          — "transparent in 3D" toggle descriptor (optional, on-chart line indicators)
//   }
// → { open(inst, anchor), close(), closeIfStale(liveInstances), dispose() }

import { escapeHtml } from '../combo.ts';
import { getSettingsPopup } from '../settings-popup-registry.ts';   // the tier-safe seam (was window.SettingsPopup) — this T2 widget can't import the T4 factory
import { clampParam } from '../../indicators/param-bounds.ts';

/**
 * The registry def threaded from the host: the per-key enum option lists + the per-key {min,max,step}
 * bounds meta. Both optional (a def with no enum / no bounds → strings can only be colours, numbers
 * fall back to the heuristic step). `clampParam` reads `def.params` so the whole def is forwarded to it.
 */
type RegistryDef = { enums?: Record<string, string[]>, params?: Record<string, {min:number,max:number,step:number}> };

/**
 * An editable field derived from a cfg (see deriveFields). `kind` discriminates the renderer ; `value`
 * is the typed cfg value (number / string / boolean) ; the numeric extras + the select `options` are
 * present only for their respective kinds.
 */
type Field = { key:string, kind:string, value:any, step?:number, min?:number, max?:number, options?:string[] };

/**
 * An instance snapshot ({key,type,cfg,…}) — `cfg` is the LIVE registry-clamped config object (edits
 * flow through it). Matches indicators/instances.ts `Instance`.
 */
type Inst = { key:string, type:string, cfg:Record<string, any> };

/**
 * The host-injected port (see the file header for the contract). The optional members let a caller opt
 * out of selects / the MTF lock / the 3D-transparency toggle.
 */
type Port = {
  updateInstance: (key:string, patch:Record<string, any>) => void,
  defaultsOf: (type:string) => (Record<string, any>|null),
  labelOf: (inst:Inst) => string,
  getDef?: (type:string) => (RegistryDef & {mtfLockable?:boolean} | undefined),
  lockOptions?: (inst:Inst) => ({value:string, options:{value:string,label:string}[]}|null),
  flat3dField?: (inst:Inst) => ({value:boolean}|null),
};

// French labels for the known param keys ; an unknown key falls back to a capitalised key so a
// future indicator's param still reads sensibly without touching this map.
const LABELS: Record<string, string> = {
  period: 'Période', fast: 'Rapide', slow: 'Lente', signal: 'Signal', mult: 'Multiplicateur',
  smooth: 'Lissage', atrPeriod: 'Période ATR', offsetPct: 'Décalage %', pct: 'Pourcentage %',
  kPeriod: '%K', dPeriod: '%D', smoothK: 'Lissage %K', smoothD: 'Lissage %D',
  rsiPeriod: 'Période RSI', stochPeriod: 'Période Stoch', streakPeriod: 'Série', rankPeriod: 'Rang',
  tenkan: 'Tenkan', kijun: 'Kijun', senkouB: 'Senkou B', displacement: 'Décalage',
  long: 'Longue', short: 'Courte', mid: 'Moyenne', wma: 'WMA', p1: 'P1', p2: 'P2', p3: 'P3',
  afStep: 'Pas AF', afMax: 'AF max', offset: 'Décalage', sigma: 'Sigma', opacity: 'Opacité',
  lineColor: 'Ligne', signalColor: 'Signal', histPosColor: 'Hist. +', histNegColor: 'Hist. −',
  upColor: 'Hausse', downColor: 'Baisse', color: 'Couleur', anchor: 'Ancrage',
  showLines: 'Lignes', showHistogram: 'Histogramme',
  buckets: 'Paliers', va: 'Zone de valeur %', dist: 'Répartition', volume: 'Affichage', // Volume Profile
  width: 'Largeur %', side: 'Côté', showValues: 'Prix POC/VA',                          // Volume Profile (Phase 1d)
};

export function paramLabel(key: string): string {
  return LABELS[key] || (key.charAt(0).toUpperCase() + key.slice(1));
}

// French labels for known enum OPTION values (registry holds the language-neutral value list ; the
// popup owns the presentation, mirroring paramLabel). Unknown key/value → the raw value verbatim.
const OPTION_LABELS: Record<string, Record<string, string>> = {
  anchor: { auto: 'Auto', day: 'Jour', week: 'Semaine', month: 'Mois', bars: 'Barres' },
  dist: { spread: 'Étalé bas-haut', close: 'Au close' },   // Volume Profile : répartition du volume par barre
  volume: { updown: 'Haut/Bas', total: 'Total' },          // Volume Profile : affichage (scindé vert/rouge vs monocouleur)
  side: { right: 'Droite', left: 'Gauche' },               // Volume Profile : bord d'ancrage des barres
};

export function optionLabel(key: string, value: string): string {
  const m = OPTION_LABELS[key];
  return (m && Object.prototype.hasOwnProperty.call(m, value)) ? m[value] : value;
}

// FALLBACK step knowledge for numeric params reached WITHOUT a registry `params` meta (a cfg derived
// with no `def` threaded — the unit tests do this, and any future caller that opts out). Every CLAMPED
// numeric param now declares {min,max,step} in the registry (def.params, read below) and even vol's
// `opacity` now has a bounds block, so this table is no longer the source of truth for ANY in-registry
// param — it only fixes the spinner step for a float domain whose default reads as an integer (e.g.
// mult 2 / sigma 6) when the def is absent, so the step matches the real domain not the value.
const FLOAT_PARAM_STEP: Record<string, number> = { mult: 0.1, offset: 0.01, offsetPct: 0.001, pct: 0.1, sigma: 0.1, afStep: 0.001, afMax: 0.01, opacity: 0.01 };

// SINGLE source of the per-key classification → '' = not an editable field. number = any finite numeric ;
// select = a string whose key has a registry-declared enum (def.enums[key] = the option list — e.g. pivot
// `anchor`) ; color = a `*Color`/`color` 6-hex (an <input type=color> only renders 6-hex — 3/4/8-digit are
// skipped) ; toggle = boolean. A string with NO enum context that isn't a colour maps to '' (inert).
// `enums` is `def.enums` (nullable — no registry def / no enum → strings can only be colours).
function fieldKind(key: string, v: any, enums?: Record<string, string[]>|null): ''|'toggle'|'number'|'select'|'color' {
  if (typeof v === 'boolean') return 'toggle';
  if (typeof v === 'number' && Number.isFinite(v)) return 'number';
  if (typeof v === 'string') {
    if (enums && Array.isArray(enums[key]) && enums[key].length) return 'select';
    if (/color$/i.test(key) && /^#[0-9a-fA-F]{6}$/.test(v)) return 'color';
  }
  return '';
}

/**
 * Derive the editable fields from an instance cfg (declaration order = registry default order).
 * A number field reads its {min,max,step} from the registry meta `def.params[key]` (the SINGLE source
 * of bounds, #2) → the input both floors at min AND caps at max. When a param has no registry meta (the
 * meta-less tail, e.g. vol's opacity) it falls back to FLOAT_PARAM_STEP / the integer heuristic, with NO
 * max (the historic behaviour). An enum string (its key declared in `def.enums`) becomes a select.
 * @param def  the registry def (enum + bounds meta)
 */
export function deriveFields(cfg: Record<string, any>, def?: RegistryDef|null): Field[] {
  const enums = (def && def.enums) || null;
  const params = (def && def.params) || null;
  const out: Field[] = [];
  for (const key in cfg) {
    const v = cfg[key];
    const kind = fieldKind(key, v, enums);
    if (!kind) continue;
    if (kind === 'number') {
      const b = params && params[key];
      if (b) {
        // registry bounds = single source (caps at max). EMIT the CLAMPED value (#2 residual) so a
        // programmatic out-of-range cfg shows the same value as the legend/pane (which clampParam too),
        // not the raw cfg — the input is then in lock-step with what the compute actually used.
        out.push({ key, kind, value: clampParam(def, key, v), step: b.step, min: b.min, max: b.max });
      } else {
        // fallback : no registry meta (vol opacity…) — fine step for a float domain, integer otherwise, no max.
        const flt = Object.prototype.hasOwnProperty.call(FLOAT_PARAM_STEP, key) || !Number.isInteger(v);
        out.push({ key, kind, value: v, step: flt ? (FLOAT_PARAM_STEP[key] || 0.01) : 1, min: flt ? 0 : 1 });
      }
    } else if (kind === 'select') {
      // fieldKind returns 'select' ONLY when enums!=null && enums[key] is a non-empty array, so the deref is safe here.
      out.push({ key, kind, value: v, options: (enums as Record<string, string[]>)[key].slice() }); // copy → never aliases the registry array
    } else {
      out.push({ key, kind, value: v });
    }
  }
  return out;
}

/** Allocation-free « does this cfg have ANY editable field? » — gates the legend label / openParams
 *  (the popup opener) without building + discarding a deriveFields array per row. Same `def` as
 *  deriveFields (an enum-typed string is editable only when its key is declared in `def.enums`). */
export function hasEditableFields(cfg: Record<string, any>, def?: RegistryDef|null): boolean {
  const enums = (def && def.enums) || null;
  for (const key in cfg) if (fieldKind(key, cfg[key], enums)) return true;
  return false;
}

function numberFieldHTML(f: Field): string {
  const L = escapeHtml(paramLabel(f.key));
  const max = (f.max !== undefined && f.max !== null) ? ` max="${f.max}"` : ''; // cap the spinner at the registry max when known
  return `<label class="msp-num" title="${L}"><input type="number" class="ipp-input" data-key="${escapeHtml(f.key)}"`
    + ` min="${f.min}"${max} step="${f.step}" value="${escapeHtml(String(f.value))}" aria-label="${L}"><span>${L}</span></label>`;
}
function colorFieldHTML(f: Field): string {
  const L = escapeHtml(paramLabel(f.key));
  return `<label class="msp-color-item"><input type="color" class="ipp-input" data-key="${escapeHtml(f.key)}"`
    + ` value="${escapeHtml(String(f.value))}" aria-label="${L}"><span>${L}</span></label>`;
}
function toggleFieldHTML(f: Field): string {
  const L = escapeHtml(paramLabel(f.key));
  return `<div class="msp-section"><div class="msp-section-head"><label class="msp-label">${L}</label>`
    + `<label class="msp-switch" title="${L}"><input type="checkbox" class="ipp-input" data-key="${escapeHtml(f.key)}"`
    + `${f.value ? ' checked' : ''} aria-label="${L}"><span class="msp-switch-track"></span></label></div></div>`;
}
// enum string → a native <select> in a head-row (label left, control right) like the toggle. The current
// value is `selected` (a value outside the option list — never happens for pivots — would fall to option 0).
function selectFieldHTML(f: Field): string {
  const L = escapeHtml(paramLabel(f.key));
  const opts = (f.options || []).map((v: string) =>
    `<option value="${escapeHtml(String(v))}"${v === f.value ? ' selected' : ''}>${escapeHtml(optionLabel(f.key, v))}</option>`).join('');
  return `<div class="msp-section"><div class="msp-section-head"><label class="msp-label">${L}</label>`
    + `<select class="ipp-input msp-select" data-key="${escapeHtml(f.key)}" aria-label="${L}">${opts}</select></div></div>`;
}

// MTF lock SELECT (docs/DESIGN-mtf-indicator-lock.md §5) — a generic meta-field, NOT a registry param, so
// deriveFields does NOT yield it (lockTf is a no-enum string → fieldKind ''). The host injects it via
// port.lockOptions(inst) → { value, options:[{value,label}] } whose options are DYNAMIC per chart TF (Auto + every
// TF ≠ the displayed one — a finer one is sampled, a coarser one held). The Auto option's value is the literal 'auto'
// sentinel; the input handler maps it to `undefined` so JSON.stringify OMITS the key → the engine cfgKey stays
// byte-identical to a never-locked instance. data-key="lockTf" routes through the same delegated SELECT handler as the enum selects.
function lockFieldHTML(lf: {value:string, options:{value:string,label:string}[]}): string {
  const L = 'Unité de temps';
  // honesty=law : the title documents the NON-REPAINT behaviour in BOTH directions — a HIGHER UT shows the last
  // CLOSED bar of that UT, held in a step that jumps at each close (it lags within a forming bar, by design); a
  // LOWER UT samples the finer value at each displayed bar's close. Never a look-ahead/repaint either way.
  const tip = 'Verrouiller l’indicateur sur une UT différente (MTF). Sans repeinte : une UT supérieure tient la '
    + 'dernière bougie CLÔTURÉE en palier et saute à chaque clôture ; une UT inférieure échantillonne la valeur fine '
    + 'à la clôture de chaque bougie affichée.';
  const opts = (lf.options || []).map((o: {value:string,label:string}) =>
    `<option value="${escapeHtml(String(o.value))}"${o.value === lf.value ? ' selected' : ''}>${escapeHtml(String(o.label))}</option>`).join('');
  return `<div class="msp-section"><div class="msp-section-head"><label class="msp-label" title="${escapeHtml(tip)}">${L}</label>`
    + `<select class="ipp-input msp-select ipp-lock" data-key="lockTf" aria-label="${L}" title="${escapeHtml(tip)}">${opts}</select></div></div>`;
}

// "Transparent in 3D" toggle (chart-3d/overlay-source → the mode3d line slab's translucent border). A generic
// META-field like the MTF lock — NOT a registry param, so deriveFields never yields it and it stays out of the
// engine cfgKey shape. The host injects it (port.flat3dField) ONLY for on-chart LINE indicators. data-key="flat3d"
// routes through the same delegated checkbox handler; the host maps an OFF toggle to undefined so the cfg returns
// to its default shape (no flat3d key) — like the MTF Auto sentinel.
function flat3dFieldHTML(value: boolean): string {
  const L = 'Transparent en 3D';
  const tip = 'En 3D, rendre le bord de la ligne translucide (au lieu d’opaque), pour qu’elle masque moins les bougies en relief.';
  return `<div class="msp-section"><div class="msp-section-head"><label class="msp-label" title="${escapeHtml(tip)}">${L}</label>`
    + `<label class="msp-switch" title="${escapeHtml(tip)}"><input type="checkbox" class="ipp-input" data-key="flat3d"`
    + `${value ? ' checked' : ''} aria-label="${L}"><span class="msp-switch-track"></span></label></div></div>`;
}

/** Pure body HTML for an instance's fields (grouped: numbers, colours, then selects + toggles + the MTF lock
 *  select + the "transparent in 3D" toggle + reset). `lockField` / `flat3dField` (optional) = host-injected meta
 *  descriptors; rendered after the registry selects so the param controls stay grouped above them.
 */
export function renderParamBody(fields: Field[], lockField?: {value:string, options:{value:string,label:string}[]}|null, flat3dField?: {value:boolean}|null): string {
  const nums = fields.filter((f: Field) => f.kind === 'number');
  const colors = fields.filter((f: Field) => f.kind === 'color');
  const selects = fields.filter((f: Field) => f.kind === 'select');
  const toggles = fields.filter((f: Field) => f.kind === 'toggle');
  let html = '';
  if (nums.length) {
    html += '<div class="msp-section"><div class="msp-section-head"><label class="msp-label">Paramètres</label></div>'
      + `<div class="msp-periods-row">${nums.map(numberFieldHTML).join('')}</div></div>`;
  }
  if (colors.length) {
    html += '<div class="msp-section"><div class="msp-section-head"><label class="msp-label">Couleurs</label></div>'
      + `<div class="msp-color-row">${colors.map(colorFieldHTML).join('')}</div></div>`;
  }
  for (const s of selects) html += selectFieldHTML(s);
  for (const t of toggles) html += toggleFieldHTML(t);
  if (lockField) html += lockFieldHTML(lockField);   // MTF lock select (a mtfLockable indicator with no tunable param still shows it)
  if (flat3dField) html += flat3dFieldHTML(flat3dField.value);   // "transparent in 3D" toggle (on-chart line indicators)
  if (!fields.length && !lockField && !flat3dField) { // deriveFields yields only editable kinds → empty AND no meta-field ⇔ nothing to adjust
    html += '<div class="ipp-empty">Aucun paramètre ajustable.</div>';
  } else {
    html += '<button type="button" class="msp-reset-btn ipp-reset" aria-label="Réinitialiser les réglages">↻ Réinitialiser</button>';
  }
  return html;
}

export function createIndicatorParamPopup(port: Port) {
  const api = getSettingsPopup().create({
    kind: 'ind-param',
    title: 'Réglages',
    ariaLabel: 'Réglages de l’indicateur',
    // reuse the games' popup SHELL + .msp-* field styling (scoped under .indicators-settings-popup) ;
    // `ind-param-popup` is the generic-popup marker (specs + the few .ipp-* overrides).
    classes: { popup: 'indicators-settings-popup ind-param-popup', header: 'msp-header', close: 'msp-close', dragging: 'msp-dragging' },
    bodyHTML: '<div class="ipp-body"></div>',
    wireBody(ctx: { popup: HTMLElement, getTarget: () => (Inst|null), refresh: () => void }) {
      const { popup, getTarget, refresh } = ctx;
      const body = (popup.querySelector('.ipp-body') as HTMLElement); // bodyHTML builds .ipp-body → always present here (unguarded deref = present contract)
      // Round+clamp a number input's RAW text to the field's domain (step 1 → integer ; floor at min ;
      // cap at the registry max when one is set). Returns NaN for an empty/non-finite field (no write).
      const clampNumberInput = (t: HTMLInputElement) => {
        if (t.value === '') return NaN;                // mid-edit empty field → don't write 0 (would show « (0) »)
        let n = Number(t.value);
        if (!Number.isFinite(n)) return NaN;
        if (Number(t.step) === 1) n = Math.round(n);   // integer-domain field → match the compute's Math.round
        const lo = Number(t.min);                      // (so cfg/legend/axis stay integral) ; then floor at the
        if (Number.isFinite(lo)) n = Math.max(lo, n);      // field min (no negatives / sub-1)
        const hi = t.max === '' ? NaN : Number(t.max);     // and CAP at the registry max when one is set (#2)
        if (Number.isFinite(hi)) n = Math.min(hi, n);      // so the cfg can never exceed the bounds (legend ≡ pane ≡ cfg)
        return n;
      };
      // delegated edit : a single field → a single-key patch → recompute that instance live.
      body.addEventListener('input', (e: Event) => {
        const t = (e.target as HTMLInputElement);
        if (!t || !t.dataset || !t.dataset.key) return;
        const inst = getTarget();
        if (!inst) return;
        const key = t.dataset.key;
        let val;
        if (t.type === 'checkbox') { val = t.checked; if (key === 'flat3d' && val === false) val = undefined; } // OFF → omit (JSON drops it → cfg default shape, like the MTF Auto sentinel)
        else if (t.type === 'color') val = t.value;
        else if (t.tagName === 'SELECT') {
          val = t.value;                                 // enum string (pivot anchor) → patch verbatim
          if (key === 'lockTf' && val === 'auto') val = undefined; // MTF Auto sentinel → absent (JSON omits → cfgKey unchanged)
        } else {
          val = clampNumberInput(t);
          if (Number.isNaN(val)) return;               // empty / non-finite mid-edit → don't write
        }
        port.updateInstance(inst.key, { [key]: val });   // mutates the live cfg (same ref as inst.cfg) + recompute
        const h = popup.querySelector('.msp-header span'); // keep the title in sync with the edit (legend/pane label already follow)
        if (h) h.textContent = port.labelOf(inst); // reuse the guarded target (updateInstance mutates cfg in place, never re-targets the popup)
      });
      // On COMMIT (blur / Enter — the `change` event, NOT every keystroke) reconcile the visible number
      // input to the value actually written, so an out-of-range / unrounded entry snaps to its clamped
      // form (e.g. typing « 99999 » then committing shows « 200 »). Guarded by `String(n) !== t.value`
      // to avoid a needless write — and on `change`, not `input`, so it never fights the caret mid-typing.
      body.addEventListener('change', (e: Event) => {
        const t = (e.target as HTMLInputElement);
        if (!t || !t.dataset || !t.dataset.key) return;
        if (t.type === 'checkbox' || t.type === 'color' || t.tagName === 'SELECT') return; // only number inputs
        const n = clampNumberInput(t);
        if (Number.isNaN(n)) return;                   // empty field → leave it for the user to fill
        if (String(n) !== t.value) t.value = String(n);
      });
      // « ↻ Réinitialiser » : write the registry defaults back, then re-sync the inputs from the reset cfg.
      body.addEventListener('click', (e: Event) => {
        const t = (e.target as Element|null);
        const btn = t && t.closest ? t.closest('.ipp-reset') : null;
        if (!btn) return;
        const inst = getTarget();
        if (!inst) return;
        const def = port.defaultsOf(inst.type);
        if (def) {
          // clear the meta-fields too : registry defaults carry no lockTf/flat3d, and Object.assign can't remove a
          // key, so reset must explicitly write them undefined (omitted by JSON → cfg returns to its default shape).
          const d = port.getDef ? port.getDef(inst.type) : null;
          const patch: Record<string, any> = { ...def, flat3d: undefined };
          if (d && d.mtfLockable !== false) patch.lockTf = undefined;
          port.updateInstance(inst.key, patch);
          refresh();                                   // rebuilds the body innerHTML → restore focus to the reset button
          const rb = (popup.querySelector('.ipp-reset') as HTMLElement|null);
          if (rb && rb.focus) rb.focus();
        }
      });
    },
    syncControls(popup: HTMLElement, inst: Inst) {
      const h = popup.querySelector('.msp-header span');
      if (h) h.textContent = port.labelOf(inst);
      const body = popup.querySelector('.ipp-body');
      // def → the enum option list for any select field (pivot anchor) ; absent for non-enum indicators.
      const def = port.getDef ? port.getDef(inst.type) : null;
      // lockField → the MTF lock SELECT descriptor (Auto + every TF ≠ the chart TF — lower sampled / higher held), dynamic per chart TF.
      const lockField = port.lockOptions ? port.lockOptions(inst) : null;
      // flat3dField → the "transparent in 3D" toggle descriptor { value }, host-injected only for on-chart line indicators.
      const flat3dField = port.flat3dField ? port.flat3dField(inst) : null;
      if (body) body.innerHTML = renderParamBody(deriveFields(inst.cfg, def), lockField, flat3dField);
    },
  });

  return {
    /**
     * Open for an instance snapshot ({key,type,cfg,…}). cfg is the LIVE ref → edits flow through.
     */
    open(inst: Inst, anchor: {x:number, y:number}) {
      if (!inst) return;
      // a click ON a legend row is the owner — don't let the same click's outside-handler close it.
      // ⚠ THE GHOST ROW COUNTS TOO. A removal leaves a `.chart-ind-legend__gone` carrying the « ↶ »
      // that undoes it, and that row is deliberately NOT a `__row` (a removed instance must answer to
      // no live-row query). Without it named here, pressing undo reads as an OUTSIDE click and
      // dismisses an unrelated settings popup the user had open — the first legend control to do so.
      api.open(inst, {
        anchor,
        isOwnerEvent: (ev: Event) => !!(ev && ev.target && (ev.target as Element).closest
          && (ev.target as Element).closest('.chart-ind-legend__row, .chart-ind-legend__gone')),
      });
    },
    /** Close if the open instance is gone OR was re-minted under the same key (applyLayout resets the
     *  per-type counter, so a fresh instance can reuse e.g. ema#1 — caught by the cfg-identity check). */
    closeIfStale(liveInstances: Inst[]) {
      const cur = api.getCurrentTarget();
      if (!cur) return;
      const live = (liveInstances || []).find((i: Inst) => i.key === cur.key);
      if (!live || live.cfg !== cur.cfg) api.close();
    },
    close: api.close,
    dispose() { if (api.destroy) api.destroy(); else api.close(); },   // remove the element + document listeners
  };
}
