// src/chart/scale-mode-persist.ts — impure boot glue for the persisted price-scale-mode DEFAULT.
//
// render-singletons.ts (T0) holds the scale-mode default as a PURE in-memory value — no storage (invariant 4).
// The localStorage persistence lives HERE (impure) and is INJECTED via bindScaleModePersistence. EVERY surface
// that reads getDefaultScaleMode() at boot must call installScaleModePersistence() at its OWN boot, BEFORE the
// first read — a module-load side effect on ONE lib (chart/index) does NOT cover a surface that loads that lib
// lazily. The training hub is exactly that case: it reads the default for its scale pill (initScaleToggle)
// during boot, before any game / createChart pulls in chart/index. So chart/index installs it at lib load
// (covers the chart page + editor + games created via createChart), AND the training page installs it itself.
// Idempotent: the first caller hydrates + registers the saver; later calls no-op (same key, same value).
import { bindScaleModePersistence } from '../chart-render/render-singletons.ts';

const SCALE_MODE_KEY = 'wos-price-scale-mode';
let _installed = false;

/** Hydrate the persisted scale-mode default from localStorage into the pure render-singletons module and
 *  register the saver. Call once per surface at boot; safe to call repeatedly. */
export function installScaleModePersistence(): void {
  if (_installed) return;
  _installed = true;
  let initial: 'log' | 'linear' | null = null;
  try {
    const s = localStorage.getItem(SCALE_MODE_KEY);
    if (s === 'log' || s === 'linear') initial = s;
  } catch { /* private mode → keep the in-memory default */ }
  bindScaleModePersistence(initial, (m) => {
    try { localStorage.setItem(SCALE_MODE_KEY, m); } catch { /* private mode */ }
  });
}

/** Test-only reset of the idempotency latch (the module-level `_installed`), so a unit test can exercise a
 *  fresh install. Not part of the runtime surface. */
export function _resetScaleModePersistenceForTest(): void {
  _installed = false;
}
