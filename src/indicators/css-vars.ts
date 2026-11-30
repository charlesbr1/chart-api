// src/indicators/css-vars.ts — push the active VOL / EMA / MACD instance cfgs onto a chart-svg as
// CSS variables + visibility classes (the GAMES' theming). These legacy indicators keep their
// rich per-type vars — fed here from the live instances : --vol-* (the vol instance), --ema1..4
// (the four ema instances, in order) + ema-hide-1..4 (their per-line `show`), --macd-* (the macd
// instance). The games' bespoke renderers read these vars ; the chart's registry host colors its
// generic lines via per-instance --ind-color instead (these vars are simply unread there).
//
// Called from renderChart after layout so colors + hide flags stay in sync. Memoized per svg :
// renderChart calls us unconditionally — we only write when a cfg changed since the last apply.

import { instancesOfType } from './instances.ts';
import { getSettingsPopup } from '../chart-ui/settings-popup-registry.ts';   // the tier-safe seam (was window.SettingsPopup) — buildRgba helper, null in unit env

// svg → last applied cfg snapshot. WeakMap so detached svgs get GC'd.
const _lastSnapshot = new WeakMap();

// the live legacy cfgs : the macd/vol instances (one each) + the ema instances (0..4, in order).
function legacyState() {
  const m = instancesOfType('macd')[0];
  const v = instancesOfType('vol')[0];
  return { m: m ? m.cfg : null, v: v ? v.cfg : null, emas: instancesOfType('ema') };
}

// Compact concat of every cfg value that affects CSS vars / toggle classes. Cheap string compare ;
// an absent instance contributes a stable empty marker so add/remove re-applies.
function buildCfgSnapshot() {
  const { m, v, emas } = legacyState();
  const mp = m ? `${m.lineColor}|${m.signalColor}|${m.histPosColor}|${m.histNegColor}|${m.showLines ? 1 : 0}|${m.showHistogram ? 1 : 0}` : '∅';
  const ep = emas.length ? emas.map((x) => `${x.cfg.color},${x.cfg.show === false ? 0 : 1}`).join('|') : '∅';
  const vp = v ? `${v.upColor}|${v.downColor}|${v.opacity}` : '∅';
  return `${mp}#${ep}#${vp}`;
}

export function applyIndicatorCssVars(svgEl: any): void {
  if (!svgEl) return;
  const snap = buildCfgSnapshot();
  if (_lastSnapshot.get(svgEl) === snap) return; // no-op: same cfg as last apply
  _lastSnapshot.set(svgEl, snap);

  // buildRgba is provided by the SettingsPopup factory (registered into the seam when a popup module loads).
  // Fallback to identity if SettingsPopup is not wired (e.g. a unit-test environment → seam null).
  const _sp = getSettingsPopup();
  const helpers = _sp && _sp.helpers;
  const buildRgba = helpers ? helpers.buildRgba : (hex: string /*, a */) => hex;

  const { m, v, emas } = legacyState();

  // MACD
  if (m) {
    svgEl.style.setProperty('--macd-line-color', buildRgba(m.lineColor, 1));
    svgEl.style.setProperty('--macd-signal-color', buildRgba(m.signalColor, 1));
    svgEl.style.setProperty('--macd-hist-pos-bright', buildRgba(m.histPosColor, 0.95));
    svgEl.style.setProperty('--macd-hist-pos-dark', buildRgba(m.histPosColor, 0.42));
    svgEl.style.setProperty('--macd-hist-neg-bright', buildRgba(m.histNegColor, 0.95));
    svgEl.style.setProperty('--macd-hist-neg-dark', buildRgba(m.histNegColor, 0.42));
    // déféré #1 (suite) — les classes svg-level macd-hide-* masquent TOUS les paths macd sous le
    // svg (chart.css), donc le toggle de l'instance #1 masquerait aussi un 2e macd, et le 2e
    // toggle serait inerte. Sur le CHART (svg._indSolid, hôte registre) l'hôte gère désormais le
    // masquage PAR-INSTANCE (saute l'émission par série), donc on ne pose PLUS ces classes ici.
    // On les GARDE pour les JEUX (training.html, _indSolid falsy) dont le renderer bespoke s'appuie
    // sur la classe svg (un seul macd legacy → pas d'ambiguïté inter-instances).
    if (!((svgEl)._indSolid)) {
      svgEl.classList.toggle('macd-hide-lines', !m.showLines);
      svgEl.classList.toggle('macd-hide-histogram', !m.showHistogram);
    }
  }

  // EMA — the four games' ema instances → --ema1..4 + ema-hide-1..4. netteté vague 4 : opaque on
  // the chart page (svg._indSolid), 0.92 on training (the historic look, byte-identical). An absent
  // slot clears its hide class (an ema instance the chart renders via --ind-color leaves these unread).
  const emaA = (svgEl)._indSolid ? 1 : 0.92;
  for (let i = 0; i < 4; i++) {
    const inst = emas[i];
    if (inst) {
      svgEl.style.setProperty('--ema' + (i + 1) + '-color', buildRgba(inst.cfg.color, emaA));
      svgEl.classList.toggle('ema-hide-' + (i + 1), inst.cfg.show === false);
    } else {
      svgEl.classList.toggle('ema-hide-' + (i + 1), false);
    }
  }

  // VOL — opacity baked into the rgba so the existing class rules need no change.
  if (v) {
    svgEl.style.setProperty('--vol-up-color', buildRgba(v.upColor, v.opacity));
    svgEl.style.setProperty('--vol-down-color', buildRgba(v.downColor, v.opacity));
  }
}
