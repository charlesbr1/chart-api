// src/indicators/instances.ts — the MULTI-INSTANCE state model (replaces the old
// per-id state: indToggles{id→bool} + userCfgById{id→cfg}).
//
// An INSTANCE is a configured occurrence of a registry indicator on the chart:
//
//     Instance = { key: string, type: string, cfg: object, visible: boolean }
//
// - `type`    : the registry id ('ema', 'rsi', 'pivotStandard'…). INDICATOR_REGISTRY[type]
//               stays the shared DEFINITION (compute, series shape, defaults, paneScale…).
// - `key`     : stable unique id, `${type}#${n}` with n a per-type monotonic counter
//               (ema#1, ema#2…). Never reused within a session → no IND/prebuild aliasing.
// - `cfg`     : THIS instance's params (period, mult, colors…), seeded from the registry
//               defaults (deep clone — defaults stay pure) then patched. Replaces userCfgById.
// - `visible` : currently shown? Absorbs the role indToggles[id] played. Toggling visibility
//               PRESERVES cfg (the games' pills hide/show without losing the popup's edits);
//               removeInstance() fully drops an instance (the chart picker). A hidden instance
//               is not computed (perf: only visible instances pay) and not rendered.
//
// The ordered `instances` list IS the state: order = render + legend order. A LAYOUT is just
// a named Instance[] preset (the games' default = one layout; future = user-managed layouts).
//
// MULTI-INSTANCE de-globalization: the live list + key counter live in a `M = {_seq, instances}`
// model. `createInstanceModel()` mints an ISOLATED one (one per createChart instance, so two
// charts never share/overwrite a list). The module-level named exports stay, backed by a DEFAULT
// model — back-compat for training/jeux/tests (one game per page) that import them directly.
// The HOT paths (precompute/render) read `model.instances` directly; listInstances() hands back a
// copy so callers can't mutate the live list. The 84-id registry + the colour helpers stay SHARED
// (immutable / pure). IND/IND_BY_ASSET (chart-unused; games-only) stay shared too — see state.js.

import { INDICATOR_REGISTRY } from './registry.ts';
import { IND, IND_BY_ASSET } from './state.ts';

// Instance series storage key — IND['ema#1·e20']. The '·' (U+00B7) separator is
// unambiguous: keys carry '#', series names carry neither '#' nor '·' (a registry
// invariant test enforces this, so the key never collides or mis-parses).
export const instSeriesKey = (key: string, name: string): string => `${key}·${name}`;

// Per-type monotonic counter → stable keys (ema#1, ema#2…). Reset by applyLayout so a
// given layout always yields the SAME keys (deterministic goldens/tests); never reset by
// add/remove, so removing ema#1 then adding gives ema#2 (no stale-cache aliasing mid-session).
// Lives on the model (M._seq) so each instance counts independently.
function allocKey(M: Model, type: string): string {
  M._seq[type] = (M._seq[type] || 0) + 1;
  return `${type}#${M._seq[type]}`;
}

/** A configured occurrence of a registry indicator on the chart. `autoHue` marks a `cfg.color` this
 *  module CHOSE from the palette (never one a caller set) — the only colour restoreInstance may
 *  re-pick when the one it held has been handed to somebody else meanwhile. */
export interface Instance { key: string; type: string; cfg: any; visible: boolean; autoHue?: boolean; }
/** What a removal took away: the instance object, the rank it held, and the model EPOCH it was
 *  taken under — the UNDO TOKEN that restoreInstance() consumes to put it back exactly. */
export interface RemovedInstance { inst: Instance; index: number; epoch: number; }
/** An isolated instance-model: the ordered list, the per-type key counter, and the LAYOUT EPOCH.
 *  The epoch is bumped by applyLayout — the one operation that REWINDS `_seq`, and therefore the one
 *  after which a key an outstanding undo token holds can be minted a second time. It is what makes
 *  restoreInstance's key-uniqueness guarantee true rather than nearly true. */
type Model = { _seq: Record<string, number>; instances: Instance[]; _epoch: number };

// deep clone the registry defaults (pure data) → the instance's own mutable cfg.
function seedCfg(def: any, patch?: any) {
  const base = def.defaults ? JSON.parse(JSON.stringify(def.defaults)) : {};
  return patch ? Object.assign(base, patch) : base;
}

// INSTANCE PALETTE — distinct, legible hues for ADDITIONAL same-type instances (a 2nd SMA, a
// 3rd EMA…). The FIRST instance of a type keeps its canonical CSS color via the --ind-color
// FALLBACK (no cfg.color → the host emits no var → the class' var(--ind-color, <canon>) resolves
// to <canon>) ; only the 2nd+ get a palette hue → a per-instance --ind-color → a distinct line.
const PALETTE = [
  '#5b9cff', '#ff8f5b', '#5bd6a0', '#e15bd0', '#d4c95b',
  '#9b8cff', '#ff5b7a', '#5bd0e1', '#7ad65b', '#ff6fb0',
];
// color-eligible = a single 'line' series (one tunable hue). Multi-series (stoch %K/%D,
// bollinger bands, ichimoku…) keep their intrinsic per-series colors ; markers/passthrough/
// histogram/ribbon are not single-hue lines.
function monoLine(def: any): boolean {
  return !def.passthrough && def.series.length === 1 && def.series[0].type === 'line';
}
// first palette hue not already used by a LIVE instance's cfg.color (collision-aware) ; exhausted → cycle.
function pickPaletteColor(instances: Instance[]): string {
  const used = new Set(instances.map((x) => x.cfg && x.cfg.color).filter(Boolean));
  for (const c of PALETTE) if (!used.has(c)) return c;
  return PALETTE[instances.length % PALETTE.length];
}

// MULTI-SERIES PALETTE (déféré #1) — a multi-series type (macd line/signal/hist±, vol up/down)
// has `colorVars` but is NOT monoLine. Its 2nd+ instance gets EVERY `*Color` cfg field hue-rotated
// by a per-instance amount so the 2nd plot is VISIBLY DISTINCT (the actual UX win ; the legend
// swatch reflects cfg.*Color so it stays correct for free). Instance #1 (ordinal 0) is untouched →
// registry defaults → DOM-neutral for the common single-instance case.
function multiSeries(def: any): boolean {
  return !!def.colorVars && !monoLine(def);
}
// hex (#rgb / #rrggbb) → {h:0..360, s:0..1, l:0..1}. Non-hex (rgba()/named) → null (left as-is).
function hexToHsl(hex: string): { h: number; s: number; l: number } | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
  if (!m) return null;
  let h = m[1];
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  const r = parseInt(h.slice(0, 2), 16) / 255, g = parseInt(h.slice(2, 4), 16) / 255, b = parseInt(h.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const l = (max + min) / 2;
  let s = 0, hu = 0;
  if (d !== 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) hu = ((g - b) / d) % 6;
    else if (max === g) hu = (b - r) / d + 2;
    else hu = (r - g) / d + 4;
    hu *= 60;
    if (hu < 0) hu += 360;
  }
  return { h: hu, s, l };
}
function hslToHex({ h, s, l }: { h: number; s: number; l: number }): string {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; } else if (h < 120) { r = x; g = c; } else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; } else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
  const to = (v: number) => Math.round((v + m) * 255).toString(16).padStart(2, '0');
  return '#' + to(r) + to(g) + to(b);
}
// rotate a hex colour's HUE by `deg` (keeps S/L) ; non-hex passes through untouched.
function rotateHue(hex: string, deg: number): string {
  const hsl = hexToHsl(hex);
  if (!hsl) return hex;
  hsl.h = ((hsl.h + deg) % 360 + 360) % 360;
  return hslToHex(hsl);
}
// perturb every `*Color` cfg field of a multi-series instance by an ordinal-derived hue offset.
// Golden-angle (137.5°) spread → successive instances land far apart on the wheel. `keepKeys` =
// fields the caller set explicitly (cfg patch) → never overridden (the user's choice always wins).
function perturbMultiColors(cfg: any, ordinal: number, keepKeys: Set<string> | null): void {
  if (ordinal <= 0) return;                         // instance #1 = registry defaults, untouched
  const deg = (ordinal * 137.5) % 360;
  for (const k in cfg) {
    if (!/Color$/.test(k)) continue;
    if (keepKeys && keepKeys.has(k)) continue;      // explicit user *Color wins
    if (typeof cfg[k] === 'string') cfg[k] = rotateHue(cfg[k], deg);
  }
}

/** Drop every instance-keyed series of `key` from IND (called on remove / replace). */
function dropSeries(key: string, def: any): void {
  if (!def || def.passthrough) return;            // passthrough (vol) is never stored in IND
  for (const s of def.series) delete IND[instSeriesKey(key, s.name)];
}

function purgeAssetCache(): void {
  for (const a in IND_BY_ASSET) delete IND_BY_ASSET[a];
}

// ── instance-list primitives — each takes the model M = { _seq, instances } ──

/**
 * Append an instance of `type`. Throws on an unknown type (a typo must be LOUD, not a
 * silently-absent indicator). `cfg` is a shallow patch over the registry defaults; `visible`
 * defaults to true. Returns the live instance (callers that want only the key read `.key`).
 */
function _addInstance(M: Model, type: string, cfg?: any, visible = true): Instance {
  const def = INDICATOR_REGISTRY[type];
  if (!def) throw new Error(`addInstance: type inconnu « ${type} »`);
  const seeded = seedCfg(def, cfg);
  const ordinal = _instancesOfType(M, type).length;     // 0 for the 1st instance, 1 for the 2nd…
  // a single-line type's ADDITIONAL instances get a distinct palette hue (the 1st keeps the
  // canonical color via the --ind-color fallback). An explicit cfg.color always wins (the games
  // pin the historic --ema1..4 hexes on their ema instances).
  let autoHue = false;
  if (monoLine(def) && !(cfg && 'color' in cfg) && ordinal > 0) {
    seeded.color = pickPaletteColor(M.instances);
    autoHue = true;                                     // ours to re-pick if it collides after an undo
  } else if (multiSeries(def) && ordinal > 0) {
    // multi-series (macd/vol) ADDITIONAL instances : hue-rotate every *Color so the 2nd plot is
    // visibly distinct (déféré #1). Fields the caller set explicitly in `cfg` keep the user's value.
    const keep = cfg ? new Set(Object.keys(cfg).filter((k) => /Color$/.test(k))) : null;
    perturbMultiColors(seeded, ordinal, keep);
  }
  const inst: Instance = { key: allocKey(M, type), type, cfg: seeded, visible: !!visible };
  if (autoHue) inst.autoHue = true;
  M.instances.push(inst);
  return inst;
}

/**
 * Remove an instance by key and hand back the UNDO TOKEN — the instance OBJECT and the rank it
 * held — or null if the key was unknown. Its IND series are dropped and the per-asset snapshots
 * purged (a snapshot taken WITH it would restore stale series). This is the SINGLE implementation
 * of removal; removeInstance() is the boolean façade over it.
 */
function _takeInstance(M: Model, key: string): RemovedInstance | null {
  const index = M.instances.findIndex((x) => x.key === key);
  if (index < 0) return null;
  const inst = M.instances[index];
  M.instances.splice(index, 1);
  dropSeries(key, INDICATOR_REGISTRY[inst.type]);
  purgeAssetCache();
  return { inst, index, epoch: M._epoch };
}

/** Remove an instance by key → its IND series are dropped and per-asset snapshots purged
 *  (a snapshot taken WITH it would restore stale series). Returns true iff one was removed.
 *  Callers that may need to UNDO the removal use takeInstance() + restoreInstance() instead. */
function _removeInstance(M: Model, key: string): boolean {
  return _takeInstance(M, key) !== null;
}

/**
 * Put a taken instance back where it was — the exact undo of takeInstance(). The SAME object goes
 * back, so its key, its cfg object identity and its visibility all return with it, at its original
 * rank (clamped: the list may have shrunk meanwhile, and an out-of-range rank must append rather
 * than tear a hole). The key matters beyond identity: _selKey, the MTF lock and saved layouts all
 * hold it.
 *
 * REFUSES (false) a malformed token; one whose key is LIVE again (two instances under one key would
 * make getInstance() and the engine's key-keyed mirror disagree about which exists); and one taken
 * under a PREVIOUS layout epoch.
 * ⚠ THE EPOCH IS NOT BELT-AND-BRACES, it closes a measured hole. add/remove leave `_seq` alone, so
 * a key minted between a take and its restore cannot collide — but `applyLayout` REWINDS `_seq`, and
 * across one the live-key check passes while the key is still re-mintable: take macd#1 → applyLayout
 * without macd → restore (accepted, macd#1 is not live) → addInstance('macd') mints macd#1 AGAIN, and
 * the list carries the key twice. From there getInstance/updateInstance resolve the wrong one,
 * dropSeries wipes the series of both, and the engine mirror gets two specs under one key.
 *
 * The SERIES are not restored here and do not need to be — they are DERIVED, exactly as they are
 * for addInstance(): the chart's engine mirror is key-keyed, so the returning key cold-computes on
 * the next reRender (MEASURED byte-identical to before the removal), and IND — the games' store,
 * chart-unused — is rebuilt by the next precomputeIndicators().
 */
function _restoreInstance(M: Model, taken: RemovedInstance | null | undefined): boolean {
  if (!taken) return false;
  const inst = taken.inst;
  if (!inst || typeof inst.key !== 'string') return false;
  if (taken.epoch !== M._epoch) return false;                          // taken under a previous layout → its key is re-mintable
  for (const x of M.instances) if (x.key === inst.key) return false;   // the key is live again → refuse
  const rank = Math.trunc(Number(taken.index));
  const at = Number.isFinite(rank) ? Math.max(0, Math.min(rank, M.instances.length)) : M.instances.length;
  M.instances.splice(at, 0, inst);
  // ⚠ THE HUE CAN HAVE BEEN GIVEN AWAY WHILE IT WAS GONE. pickPaletteColor only avoids LIVE
  // instances, so an instance added between the take and the restore can be handed the very colour
  // this one is carrying — and two same-type single-line instances in the identical hue is exactly
  // the ambiguity the palette exists to prevent (two lines AND two legend swatches indistinguishable).
  // Only a hue THIS MODULE chose is re-picked: an explicit cfg.color is the caller's (the games pin
  // --ema1..4) and is restored untouched. Multi-series types are knowingly not covered — their
  // collision is a repeated hue ROTATION, visibly milder, and re-deriving it would have to start
  // from the registry defaults and so would clobber any *Color the caller did set.
  if (inst.autoHue && typeof inst.cfg?.color === 'string') {
    for (const x of M.instances) {
      if (x === inst || !x.cfg || x.cfg.color !== inst.cfg.color) continue;
      inst.cfg.color = pickPaletteColor(M.instances.filter((y) => y !== inst));
      break;
    }
  }
  purgeAssetCache();   // a snapshot taken WITHOUT it would restore a chart missing its series
  return true;
}

/** Shallow-merge a cfg patch into an instance (the popup / programmatic param edit). The cfg
 *  object identity is PRESERVED (consumers holding the ref see the change). Returns the
 *  instance, or undefined if the key is unknown. Recompute is the caller's job (dirtyKeys). */
function _updateInstance(M: Model, key: string, patch?: any): Instance | undefined {
  const inst = _getInstance(M, key);
  if (!inst) return undefined;
  if (patch && 'color' in patch) inst.autoHue = false;   // the caller owns this hue now — restore must not touch it
  if (patch) Object.assign(inst.cfg, patch);
  return inst;
}

/** Flip an instance's visibility (the games' pills). Returns the new visibility, or
 *  undefined for an unknown key. cfg is untouched (hide/show never loses the user's edits). */
function _setVisible(M: Model, key: string, on: any): boolean | undefined {
  const inst = _getInstance(M, key);
  if (!inst) return undefined;
  inst.visible = !!on;
  return inst.visible;
}

function _getInstance(M: Model, key: string): Instance | undefined {
  for (const inst of M.instances) if (inst.key === key) return inst;
  return undefined;
}

/** The live instances of a given type, in order (the picker's count, the games' ema group). */
function _instancesOfType(M: Model, type: string): Instance[] {
  return M.instances.filter((x) => x.type === type);
}

/** Public snapshot of the instance list : a fresh ARRAY of fresh wrapper objects (mutating
 *  the returned array or its wrappers never touches the live list). `cfg` is the LIVE instance
 *  cfg by reference — deliberate, so a consumer (e.g. the settings popup) can read it and the
 *  canonical mutation path stays updateInstance(); callers must not mutate it directly. */
function _listInstances(M: Model): Instance[] {
  return M.instances.map((x) => ({ key: x.key, type: x.type, cfg: x.cfg, visible: x.visible }));
}

/**
 * Replace the WHOLE instance set (games boot, future user layouts). Each spec is
 * `{ type, cfg?, visible? }`. Clears IND + per-asset snapshots, RESETS the key counter
 * (deterministic keys per layout), then appends each spec. Returns the live list.
 */
function _applyLayout(M: Model, specs?: any[]): Instance[] {
  M.instances.length = 0;
  M._epoch++;                                     // every outstanding undo token is now void — see _restoreInstance
  for (const k in M._seq) delete M._seq[k];       // deterministic keys for this layout
  for (const k in IND) delete IND[k];             // every prior instance series is now invalid
  purgeAssetCache();
  for (const s of (specs || [])) _addInstance(M, s.type, s.cfg, s.visible !== false);
  return M.instances;
}

/**
 * Mint an ISOLATED instance model — its own ordered list + key counter. One per createChart
 * instance, so two charts on a page never share or overwrite each other's indicators. The
 * registry + colour helpers stay SHARED (immutable / pure); IND/IND_BY_ASSET stay shared
 * (games-only, chart-unused). Returns the public surface (the same shape the named exports expose).
 */
export function createInstanceModel() {
  const M: Model = { _seq: Object.create(null), instances: [], _epoch: 0 };
  return {
    instances: M.instances,
    addInstance: (type: string, cfg?: any, visible?: boolean) => _addInstance(M, type, cfg, visible),
    removeInstance: (key: string) => _removeInstance(M, key),
    takeInstance: (key: string) => _takeInstance(M, key),
    restoreInstance: (taken: RemovedInstance | null | undefined) => _restoreInstance(M, taken),
    updateInstance: (key: string, patch?: any) => _updateInstance(M, key, patch),
    setVisible: (key: string, on: any) => _setVisible(M, key, on),
    getInstance: (key: string) => _getInstance(M, key),
    instancesOfType: (type: string) => _instancesOfType(M, type),
    listInstances: () => _listInstances(M),
    applyLayout: (specs?: any[]) => _applyLayout(M, specs),
  };
}

// DEFAULT singleton model — the historical module-level API. training.js / the games / the tests
// import these names directly (one game per page → one model). The chart mints its OWN model via
// createInstanceModel() (de-globalization), so it never touches this shared list.
const _default = createInstanceModel();
export const instances = _default.instances;
export const addInstance = _default.addInstance;
export const removeInstance = _default.removeInstance;
export const takeInstance = _default.takeInstance;
export const restoreInstance = _default.restoreInstance;
export const updateInstance = _default.updateInstance;
export const setVisible = _default.setVisible;
export const getInstance = _default.getInstance;
export const instancesOfType = _default.instancesOfType;
export const listInstances = _default.listInstances;
export const applyLayout = _default.applyLayout;
