'use strict';
/*
 * user-annotations/persist.js — durable storage for the player's drawings (P4 adapter).
 *
 * The pure save/load glue between the binary codec (codec.js) and a Storage backend. Dependency-injected
 * (the Storage and the Series are passed in) so it's headless-testable and has no hidden globals; the host
 * (events.js/training.js) supplies the real localStorage + the active (asset, tf) Series. Drawings are
 * keyed by asset+tf and anchored by epoch inside the codec, so they survive a reload AND re-resolve onto a
 * different timeframe. Spec: docs/DRAWING-TOOLS-PERSISTENCE.md §6.3.
 *
 *   drawingsKey(asset, tf) -> 'wos-draw:<asset>:<tf>'
 *   saveDrawings(storage, key, lines, series)   — encode → base64 → setItem (empty set → removeItem)
 *   loadDrawings(storage, key, series) -> Drawing[]   — getItem → decode (absent/corrupt/disabled → [])
 *
 * NEVER throws: a disabled/quota-full Storage or a corrupt value degrades to "not persisted" / "no drawings",
 * never an exception into the host. Base64 at the Storage boundary (localStorage holds strings); btoa/atob
 * are universal in the browser and in Node (the only two runtimes).
 */

type Series = import('./codec.ts').Series;
type Drawing = import('./codec.ts').Drawing;
type StorageLike = { getItem: (k: string) => (string | null), setItem: (k: string, v: string) => void, removeItem: (k: string) => void };

import { encode, decode, hasSentinel } from './codec.ts';

const KEY_PREFIX = 'wos-draw:';
const TYPED_PREFIX = 'wos-drawT:';   // DP-3 T3 (Break #2): the TYPE-SCOPED slot family — a distinct prefix so the
                                     // legacy 2-segment parser stays byte-compatible (shared-A keys never change,
                                     // zero migration) and the typed parse is unambiguous even when `asset` contains ':'.

/** DP-3 T3 — a drawings slot scope. `null`/absent = the shared-A slot (candle + every A1/A2 type — one slot
 *  per (asset, tf), the pre-T3 key VERBATIM). An own-slot (Class B) type carries its id + optionally a
 *  GRID-affecting params hash (`gridHashOf`) so a box-grid change opens a fresh slot while cosmetic params
 *  never re-scope (DESIGN-price-representations §3). Neither segment may contain ':' (type ids are registry
 *  slugs; the hash is hex). */
export type DrawingsScope = { type: string, gridHash?: string } | null;

export function drawingsKey(asset: string, tf: string, scope?: DrawingsScope): string {
  if (!scope) return KEY_PREFIX + asset + ':' + tf;             // shared-A — the legacy key, byte-identical
  const seg = scope.gridHash ? scope.type + '/' + scope.gridHash : scope.type;
  return TYPED_PREFIX + seg + ':' + asset + ':' + tf;           // 'wos-drawT:<type>[/<gridHash>]:<asset>:<tf>'
}

/** FNV-1a 32-bit over a params fingerprint (representation-a2 paramsKey output) → 8 hex chars. The grid
 *  hash must be ':'-free (the typed key's segment separator) and stable — a tiny non-cryptographic hash of
 *  the already-canonical fingerprint is exactly enough (collisions only mix two param-variant slots of the
 *  SAME type on the same symbol — cosmetically wrong drawings, never data loss). */
export function gridHashOf(fingerprint: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < fingerprint.length; i++) { h ^= fingerprint.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Enumerate every persisted drawing set as { asset, tf, key[, type, gridHash] } (the #88 cross-symbol scan
 * walks these). Legacy `wos-draw:<asset>:<tf>` — asset is everything between the prefix and the LAST ':'.
 * Typed `wos-drawT:<type>[/<gridHash>]:<asset>:<tf>` — the first ':' bounds the scope segment (':'-free by
 * construction), the remainder parses like legacy. Malformed keys are skipped. Storage may throw (disabled) → []. */
export function listDrawingKeys(storage: StorageLike & { length?: number, key?: (i: number) => string }): { asset: string, tf: string, key: string, type?: string, gridHash?: string }[] {
  const out: { asset: string, tf: string, key: string, type?: string, gridHash?: string }[] = [];
  let keys;
  try {
    // Capture `key` into a const before the Array.from callback: TS drops the `typeof === 'function'`
    // narrowing of a (mutable) property inside a nested closure, but it keeps it on a const binding.
    const keyFn = storage && typeof storage === 'object' ? storage.key : undefined;
    // `'length' in storage` proves the key is present but not that it's a number (declared `length?:number`),
    // so it stays `number|undefined`; `?? 0` makes it a number with no behavior change — a present numeric
    // length is kept untouched, and a missing one would coerce to 0 inside Array.from anyway.
    keys = (storage && typeof storage === 'object' && 'length' in storage && typeof keyFn === 'function')
      ? Array.from({ length: storage.length ?? 0 }, (_, i) => keyFn(i))
      : Object.keys(storage);
  } catch (e) { return out; }
  for (const k of keys) {
    if (typeof k !== 'string') continue;
    if (k.indexOf(TYPED_PREFIX) === 0) {                         // typed slot — parse the scope segment first
      const rest = k.slice(TYPED_PREFIX.length);
      const segEnd = rest.indexOf(':');
      if (segEnd <= 0 || segEnd >= rest.length - 1) continue;    // need a non-empty scope AND a remainder
      const seg = rest.slice(0, segEnd);
      const slash = seg.indexOf('/');
      const type = slash < 0 ? seg : seg.slice(0, slash);
      const gridHash = slash < 0 ? undefined : seg.slice(slash + 1);
      if (!type || (slash >= 0 && !gridHash)) continue;          // 'wos-drawT:/h:…' or a trailing '/' is malformed
      const tail = rest.slice(segEnd + 1);
      const colon = tail.lastIndexOf(':');
      if (colon <= 0 || colon >= tail.length - 1) continue;      // need a non-empty asset AND tf
      out.push({ asset: tail.slice(0, colon), tf: tail.slice(colon + 1), key: k, type, ...(gridHash ? { gridHash } : {}) });
      continue;
    }
    if (k.indexOf(KEY_PREFIX) !== 0) continue;
    const rest = k.slice(KEY_PREFIX.length);
    const colon = rest.lastIndexOf(':');
    if (colon <= 0 || colon >= rest.length - 1) continue;        // need a non-empty asset AND tf
    out.push({ asset: rest.slice(0, colon), tf: rest.slice(colon + 1), key: k });
  }
  return out;
}

/** Series-independent peek: does this stored set contain an armed Sentinelle? Lets the cross-scan skip
 * loading a symbol's series for sentinel-free sets. Never throws. */
export function hasSentinelAt(storage: StorageLike, key: string): boolean {
  try {
    const b64 = storage.getItem(key);
    if (!b64) return false;
    return hasSentinel(base64ToBytes(b64));
  } catch (e) { return false; }
}

/** Uint8Array → base64 (chunked so a large payload can't blow the call stack via spread). */
function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const CH = 0x8000;   // chunk to keep String.fromCharCode arg count bounded
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH) as unknown as number[]);
  return btoa(s);
}
/** base64 → Uint8Array. */
function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64), out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/**
 * Persist a chart's drawings. An empty set REMOVES the key (so a cleared chart leaves no stale value).
 * Silent on any Storage failure (quota / disabled / serialization) — drawings simply aren't persisted.
 * @returns saved?
 */
export function saveDrawings(storage: StorageLike, key: string, lines: Drawing[], series: Series): boolean {
  try {
    const arr = Array.isArray(lines) ? lines : [];
    if (!arr.length) { storage.removeItem(key); return true; }
    storage.setItem(key, bytesToBase64(encode(arr, series)));
    return true;
  } catch (e) { return false; }
}

/**
 * Restore a chart's drawings. Absent key, disabled Storage, or a corrupt/unparseable value all yield [].
 */
export function loadDrawings(storage: StorageLike, key: string, series: Series): Drawing[] {
  try {
    const b64 = storage.getItem(key);
    if (!b64) return [];
    return decode(base64ToBytes(b64), series).lines;
  } catch (e) { return []; }
}
