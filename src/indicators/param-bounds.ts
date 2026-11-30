// src/indicators/param-bounds.ts — the SINGLE source of per-parameter bounds clamping.
//
// Each registry def declares `params: { <key>: { min, max, step } }` (data). Every consumer reads
// THESE bounds instead of a hand-written `clamp(...)` literal, so the compute, the pane label, the
// legend, and the popup can never disagree (the deferred-#2 bug: legend showed the RAW cfg « (99999) »
// while the compute clamped the pane to « (200) »).
//
// Semantics match the registry's own clamp/fclamp EXACTLY so the migration is byte-identical:
//   step === 1  → integer domain : Math.round then clamp  (≡ registry `clamp`)
//   step  <  1  → float   domain : clamp without rounding (≡ registry `fclamp`)
// A non-finite value falls to `min` (a sane default — never NaN-poisons the indicator), same as
// clamp/fclamp (NaN >= min is false → min). An unknown param (no meta) is passed through untouched.

export function clampParam(def: any, key: string, v: any) {
  const b = def && def.params && def.params[key];
  if (!b) return v;
  const n = b.step === 1 ? Math.round(+v) : +v;
  return n >= b.min ? (n <= b.max ? n : b.max) : b.min;
}

/** Return cfg with every declared param clamped to its bounds (a shallow copy iff something changed ;
 *  the original object identity is preserved when nothing clamps, so the no-op path allocates nothing). */
export function clampCfg(def: any, cfg: any) {
  const p = def && def.params;
  if (!p || !cfg) return cfg;
  let out = null;
  for (const k in p) {
    if (!(k in cfg)) continue;
    const c = clampParam(def, k, cfg[k]);
    if (c !== cfg[k]) { if (!out) out = { ...cfg }; out[k] = c; }
  }
  return out || cfg;
}
