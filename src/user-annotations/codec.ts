'use strict';
/*
 * user-annotations/codec.js — compact binary persistence for the player's drawings (P4).
 *
 * WHY binary, not JSON: a trendline as JSON is ~120 B; here it is ~8-12 B. At the virtualized engine's
 * design target (thousands of drawings) that is KB vs MB in localStorage / on the wire. Same philosophy as
 * candle-codec.js (VER1 log-quant) and level-format.js terse positional arrays: single-byte tags, deltas,
 * defaults OMITTED, cosmetics bit-packed. Spec: docs/DRAWING-TOOLS-PERSISTENCE.md.
 *
 * DURABILITY: anchors persist as EPOCH-seconds (not bar index), so a drawing survives a reload AND a
 * timeframe switch — it re-resolves to the nearest bar of the active series (the same timestamp-anchor rule
 * the level pipeline uses). Bar positions are continuous (pixelToBarLegacy), so epoch is stored to 1-second
 * resolution = sub-pixel at every realistic zoom; encode/decode use a fractional epoch⇆bar pair built from
 * series.timeAt/idxAt only, correct for uniform (crypto) and gapped (FX) series alike.
 *
 * ROBUSTNESS is first-class: decode() NEVER throws — wrong magic → empty, newer version → refused,
 * truncated input → the valid prefix + a flag, an unknown/corrupt record → skipped via its byte-length
 * prefix (never bleeds into its neighbour). Round-trip is exact within the price tick and 1 epoch-second.
 *
 * PURE + headless: no DOM, no globals. Tests: user-annotations/codec.test.mjs (property/fuzz/size/golden).
 *
 *   encode(lines, series) -> Uint8Array
 *   decode(bytes, series) -> { lines, ok, truncated, skipped }
 *
 * A `series` is the asset-series.js shape: { t0, st, length, timeAt(i)->sec, idxAt(sec)->i, priceDecimals }.
 */

import { LIFE_STATES } from './lifecycle.ts';   // #88: the seenState baseline is persisted as a small index into this (append-only) vocabulary
import { CONVICT_CALLS, CONVICT_CONFIDENCES } from './convict.ts';   // #102: a vline's conviction call/confidence persist as a small index into these (append-only) vocabularies
import { MARKER_VARIANTS } from '../chart-render/drawings/types.ts';   // #annotations marker: the variant byte indexes this (append-only) list — single source with the render

export const DRAW_CODEC_MAGIC = 0xDA;     // 'D'rawing guard byte — non-codec/empty input decodes to []
export const DRAW_CODEC_VERSION = 1;      // bump on a layout change; decode refuses a newer version

// Kind tags are APPEND-ONLY (a new kind takes the next index; old clients skip unknown tags via byteLen).
// Only the kinds that can appear in lines[] today are listed.
const KIND_NAMES = ['trendline', 'hline', 'fib', 'text', 'rect', 'channel', 'pen', 'loupe', 'measure', 'vline', 'position', 'posladder', 'qfib', 'nullodds', 'volcone', 'timeruler', 'levelaudit', 'poly', 'marker', 'callout', 'range3', 'pfcount', 'pftrend'];
const KIND_TAG: Record<string, number> = { trendline: 0, hline: 1, fib: 2, text: 3, rect: 4, channel: 5, pen: 6, loupe: 7, measure: 8, vline: 9, position: 10, posladder: 11, qfib: 12, nullodds: 13, volcone: 14, timeruler: 15, levelaudit: 16, poly: 17, marker: 18, callout: 19, range3: 20, pfcount: 21, pftrend: 22 };
const TAG_COS = 0x80;                      // high bit of the kind byte: a cosmetics block follows
const TAG_KIND = 0x7f;

const TEXT_MIN_PX = 4, TEXT_MAX_PX = 240, TEXT_DEFAULT_PX = 14;
const clampN = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

// ── types (native TS; type-only — no emit — see tsconfig.json) ──────────────────────────────────────────
export type Series = { t0: number, st: number, length: number, priceDecimals: number, timeAt: (i: number) => number, idxAt: (sec: number) => number };
/** A persisted drawing (trendline/hline/fib/text + cosmetics). Loose by design — the per-kind dispatch in
 *  KINDS narrows it at runtime; typing the boundaries (Series/Writer/Reader/encode/decode) is the signal. */
export type Drawing = Record<string, any>;
type DecodeResult = { lines: Drawing[], ok: boolean, truncated: boolean, skipped: number };
/** Running delta cursor: epoch in quantum units + price in ticks. */
type AnchorRef = { epochU: number, ticks: number };
type Writer = { u8: (v: number) => void, varint: (v: number) => void, svarint: (v: number) => void, bytes: (o: Uint8Array) => void, take: () => Uint8Array, len: number };
type Reader = { pos: number, remaining: () => number, u8: () => number, varint: () => number, svarint: () => number };
/** A parsed rgba color (0-255 channels, alpha as a 0-255 byte). */
type Rgba = { r: number, g: number, b: number, a8: number };
/** A per-kind codec entry in KINDS: enc serialises a Drawing into the record writer, dec mutates `d` from the record reader. */
type KindCodec = {
  enc: (w: Writer, d: Drawing, series: Series, ref: AnchorRef, mul: number, q: number) => void,
  dec: (r: Reader, series: Series, ref: AnchorRef, mul: number, q: number, d: Drawing) => void,
};

// ── byte IO ───────────────────────────────────────────────────────────────────────────────────────
// LEB128 varint over plain Numbers (safe to 2^53 — price-ticks at high decimals can exceed 32 bits, so we
// use %/Math.floor, never bitwise, which would silently truncate to 32 bits). svarint = zigzag for signed
// deltas (epoch/price can go either way).
function makeWriter(): Writer {
  let buf = new Uint8Array(64), len = 0;
  const ensure = (n: number) => { if (len + n > buf.length) { let cap = buf.length * 2; while (cap < len + n) cap *= 2; const nb = new Uint8Array(cap); nb.set(buf); buf = nb; } };
  return {
    u8(v: number) { ensure(1); buf[len++] = v & 0xff; },
    varint(v: number) { v = Math.floor(v); if (!Number.isFinite(v) || v < 0) v = 0; ensure(10); while (v >= 128) { buf[len++] = (v % 128) + 128; v = Math.floor(v / 128); } buf[len++] = v; },   // !Number.isFinite guards ±Infinity (a finite-looking +Inf would loop forever) AND NaN
    svarint(v: number) { v = Math.floor(v); this.varint(v >= 0 ? v * 2 : -v * 2 - 1); },
    bytes(other: Uint8Array) { ensure(other.length); buf.set(other, len); len += other.length; },
    take() { return buf.subarray(0, len); },
    get len() { return len; },
  };
}

const EOF = { eof: true };   // sentinel thrown by the reader on underflow (caught at the record boundary)
function makeReader(bytes: Uint8Array, start: number, end: number): Reader {
  let pos = start;
  const lim = end;
  return {
    get pos() { return pos; },
    set pos(p: number) { pos = p; },
    remaining() { return lim - pos; },
    u8() { if (pos >= lim) throw EOF; return bytes[pos++]; },
    varint() { let shift = 1, result = 0, b, guard = 0; do { b = this.u8(); result += (b & 0x7f) * shift; shift *= 128; if (++guard > 9) throw EOF; } while (b & 0x80); return result; },
    svarint() { const u = this.varint(); return (u % 2 === 0) ? u / 2 : -(u + 1) / 2; },
  };
}

// ── fractional epoch ⇆ bar (uniform + gapped; uses series.timeAt/idxAt only) ────────────────────────
// epochAtFrac: a continuous bar → its epoch, linearly interpolating between the two integer bars it sits
// between (so a trendline endpoint placed mid-candle keeps its exact spot). fracBarAt: the inverse, used on
// decode against the (possibly different-timeframe) active series.
function clampIdx(i: number, len: number): number { return i < 0 ? 0 : i >= len ? len - 1 : i; }
export function epochAtFrac(series: Series, bar: number): number {
  const len = series.length | 0;
  if (len <= 0) return series.t0 || 0;
  if (!Number.isFinite(bar)) return series.timeAt(clampIdx(0, len));
  const i = Math.floor(bar), f = bar - i;
  if (f <= 0) return series.timeAt(clampIdx(i, len));
  if (i + 1 >= len) return series.timeAt(len - 1);
  if (i < 0) return series.timeAt(0);
  const t0 = series.timeAt(i), t1 = series.timeAt(i + 1);
  return t0 + f * (t1 - t0);
}
export function fracBarAt(series: Series, epoch: number): number {
  const len = series.length | 0;
  if (len <= 0) return 0;
  let i = series.idxAt(epoch);                      // nearest integer bar (clamped/binary-searched)
  if (!Number.isFinite(i)) i = 0;
  i = clampIdx(i, len);
  const ti = series.timeAt(i);
  if (epoch === ti) return i;
  if (epoch > ti && i + 1 < len) { const t1 = series.timeAt(i + 1); if (t1 > ti) return i + (epoch - ti) / (t1 - ti); }
  if (epoch < ti && i - 1 >= 0) { const tp = series.timeAt(i - 1); if (ti > tp) return (i - 1) + (epoch - tp) / (ti - tp); }
  return i;
}

// ── price quantization (fixed-decimal ticks from series.priceDecimals) ──────────────────────────────
// Cap at 9 decimals: price·10⁹ stays a safe integer (≤ ~9e15) for any realistic price, so round-trip is
// exact (no float drift). Real series carry ≤8 (crypto 2, FX ~5, sub-1 metals more but tiny prices).
function decimalsOf(series: Series): number { const d = series && series.priceDecimals; return Number.isFinite(d) ? clampN(d | 0, 0, 9) : 2; }

// ── color rgba ⇆ bytes (pure; no DOM). Stored as 4 bytes r,g,b,a8 only when a non-default color is set ──
function parseRgba(str: unknown): Rgba | null {
  if (typeof str !== 'string') return null;
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)/.exec(str);
  if (!m) return null;
  const r = clampN(Math.round(+m[1]), 0, 255), g = clampN(Math.round(+m[2]), 0, 255), b = clampN(Math.round(+m[3]), 0, 255);
  const a = m[4] != null ? clampN(+m[4], 0, 1) : 1;
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) return null;
  return { r, g, b, a8: clampN(Math.round(a * 255), 0, 255) };
}
function buildRgba(r: number, g: number, b: number, a8: number): string {
  const a = Math.round((a8 / 255) * 1000) / 1000;   // 3-decimal alpha (matches buildRgba elsewhere; avoids 0.95019…)
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

// ── UTF-8 (pure; for text content). TextEncoder/TextDecoder are universal in the browser and in Node (the
//    only two environments this runs in), so no fallback is needed. ─────────────────────────────────────
const _enc = new TextEncoder();
const _dec = new TextDecoder();
function utf8Encode(s: string): Uint8Array { return _enc.encode(s); }
function utf8Decode(u8: Uint8Array): string { return _dec.decode(u8); }

// ── cosmetics: 1 base byte (+ optional ext byte for text) + optional rgba blocks; ALL omitted when default ─
//   base: b0 hasColor · b1 bold · b2 italic · b3 glow · b4 blink · b5-6 dash(0 none/1 dashed/2 dotted) · b7 hasExt
//   ext: e0 hasBg · e1-2 align(0 left/1 center/2 right) · e3 scaleLock · e4 hidden · e5 sentinel · e6 armRole(résistance)
//       · e7 hasSeen (#88: a Sentinelle « seenState » baseline block follows armEpoch — ADDITIVE: old records
//         leave e7=0 → decode reads no block → byte-compatible, no version bump)
function dashCode(d: unknown): number { return d === 'dashed' ? 1 : d === 'dotted' ? 2 : 0; }
function alignCode(a: unknown): number { return a === 'center' ? 1 : a === 'right' ? 2 : 0; }
function hasCosmetics(d: Drawing, isText: boolean): boolean {
  if (parseRgba(d.color)) return true;
  if (d.bold || d.italic || d.glow || d.blink) return true;
  if (dashCode(d.dashStyle)) return true;
  if (d.hidden) return true;   // #122: a hidden flag rides the cosmetics ext byte (any kind)
  if (d.sentinel) return true; // #88: a sentinel flag (+ armEpoch) rides the ext byte too
  if (isText && (parseRgba(d.bg) || alignCode(d.align) || d.scaleLock)) return true;
  return false;
}
function writeCosmetics(w: Writer, d: Drawing, isText: boolean): void {
  const color = parseRgba(d.color);
  const bg = isText ? parseRgba(d.bg) : null;
  const align = isText ? alignCode(d.align) : 0;
  const scaleLock = isText && d.scaleLock ? 1 : 0;
  const hidden = d.hidden ? 1 : 0;
  const sentinel = d.sentinel ? 1 : 0;
  const armRoleRes = sentinel && d.armRole === 'résistance' ? 1 : 0;   // bit 6: the FROZEN role (1=résistance, 0=support)
  // #88 digest baseline: the lifecycle state the user last SAW (a LIFE_STATES index) + the settled-transition
  // count at that moment. Only when armed AND a real baseline exists (a level just armed, never reviewed, has
  // none). seenState invalid → no block (e7=0).
  const seenIdx = sentinel ? LIFE_STATES.indexOf(d.seenState) : -1;
  const hasSeen = seenIdx >= 0 ? 1 : 0;
  // a 2-EDGE sentinel (rect = top/bottom, channel = base/far) carries a SECOND edge's frozen role + baseline,
  // appended after the edge-0 block. Additive: rect/channel sentinels are brand-new — no legacy data to break.
  const twoEdge = sentinel && (d.kind === 'rect' || d.kind === 'channel');
  const seenIdxB = twoEdge ? LIFE_STATES.indexOf(d.seenStateB) : -1;
  const hasSeenB = seenIdxB >= 0 ? 1 : 0;
  const armRoleResB = twoEdge && d.armRoleB === 'résistance' ? 1 : 0;
  // the ext byte now serves ALL kinds (it carries `hidden`/`sentinel`); text adds bg/align/scaleLock
  const hasExt = (hidden || sentinel || (isText && (bg || align || scaleLock))) ? 1 : 0;
  let base = (color ? 1 : 0) | (d.bold ? 2 : 0) | (d.italic ? 4 : 0) | (d.glow ? 8 : 0) | (d.blink ? 16 : 0) | (dashCode(d.dashStyle) << 5) | (hasExt ? 128 : 0);
  w.u8(base);
  if (hasExt) w.u8((bg ? 1 : 0) | (align << 1) | (scaleLock << 3) | (hidden << 4) | (sentinel << 5) | (armRoleRes << 6) | (hasSeen << 7));   // bit4=hidden, bit5=sentinel, bit6=armRole résistance, bit7=hasSeen
  if (sentinel) {
    w.varint(Math.max(0, Math.round(d.armEpoch) || 0));   // the arm epoch (absolute seconds) — re-resolved to a bar via idxAt on decode
    if (hasSeen) { w.u8(seenIdx); w.varint(Math.max(0, Math.round(d.seenSettled) || 0)); }   // edge-0 « depuis votre absence » baseline (state index + settled count)
    if (twoEdge) { w.u8(armRoleResB | (hasSeenB << 1)); if (hasSeenB) { w.u8(seenIdxB); w.varint(Math.max(0, Math.round(d.seenSettledB) || 0)); } }   // edge-1 (bottom/far): role bit0 + hasSeen bit1, then its baseline
  }
  if (color) { w.u8(color.r); w.u8(color.g); w.u8(color.b); w.u8(color.a8); }
  if (bg) { w.u8(bg.r); w.u8(bg.g); w.u8(bg.b); w.u8(bg.a8); }
}
function readCosmetics(r: Reader, d: Drawing, isText: boolean, kind: string): void {
  const base = r.u8();
  const hasColor = base & 1, dash = (base >> 5) & 3, hasExt = base & 128;
  if (base & 2) d.bold = true;
  if (base & 4) d.italic = true;
  if (base & 8) d.glow = true;
  if (base & 16) d.blink = true;
  if (dash) d.dashStyle = dash === 1 ? 'dashed' : 'dotted';
  let hasBg = 0, align = 0, scaleLock = 0;
  if (hasExt) {
    const ext = r.u8(); hasBg = ext & 1; align = (ext >> 1) & 3; scaleLock = (ext >> 3) & 1; if (ext & 16) d.hidden = true;
    if (ext & 32) {   // sentinel: armEpoch, edge-0 role/baseline, then (rect/channel) the edge-1 role/baseline
      d.sentinel = true; d.armEpoch = r.varint(); if (kind !== 'position') d.armRole = (ext & 64) ? 'résistance' : 'support';   // armRole is a LEVEL edge-role (#88); a #89 position arms by geometry — never stamp a phantom role on it (no level↔plan cross-contamination on reload). armEpoch is read unconditionally (every armed line has one); the role bit is already consumed in `ext`, so the byte stream is unaffected.
      if (ext & 128) { const si = r.u8(); if (LIFE_STATES[si]) d.seenState = LIFE_STATES[si]; d.seenSettled = r.varint(); }
      if (kind === 'rect' || kind === 'channel') { const e1 = r.u8(); d.armRoleB = (e1 & 1) ? 'résistance' : 'support'; if (e1 & 2) { const si2 = r.u8(); if (LIFE_STATES[si2]) d.seenStateB = LIFE_STATES[si2]; d.seenSettledB = r.varint(); } }
    }
  }
  if (hasColor) { const cr = r.u8(), cg = r.u8(), cb = r.u8(), ca = r.u8(); d.color = buildRgba(cr, cg, cb, ca); }
  if (isText) {
    d.align = align === 1 ? 'center' : align === 2 ? 'right' : 'left';
    if (scaleLock) d.scaleLock = true;
    if (hasBg) { const br = r.u8(), bg = r.u8(), bb = r.u8(), ba = r.u8(); d.bg = buildRgba(br, bg, bb, ba); }
  }
}

// ── anchors (running delta: first anchor of a drawing deltas the stream base, later anchors the previous —
//    so a corrupt/skipped record never desyncs its neighbours). Epoch is stored in QUANTUM units (q≈st/64)
//    → ~1 B smaller per anchor on coarse timeframes, precision 1/64 bar (sub-pixel at every realistic zoom),
//    and decode re-resolves to the active series so it stays correct across a timeframe switch. ───────────
// quantum = st/64 → 1/64-bar precision. Load-bearing invariant: series.st ≈ the modal bar spacing (the
// canonical timeframe step — asset-series passes 300/3600/86400). A wildly-off st only loosens precision.
function quantumOf(series: Series): number { const st = Number.isFinite(series && series.st) && series.st > 0 ? series.st : 60; return Math.max(1, Math.round(st / 64)); }
// finiteTicks: a non-finite price (defensive — the reducer validates upstream) encodes as a 0 delta AND does
// not poison the sibling anchor's delta in the same record (ref keeps the last finite value).
function finiteTicks(price: number, mul: number, ref: AnchorRef): number { const t = Math.round(price * mul); return Number.isFinite(t) ? t : ref.ticks; }
function writeAnchor(w: Writer, series: Series, bar: number, price: number, ref: AnchorRef, mul: number, q: number): void {
  const epochU = Math.round(epochAtFrac(series, bar) / q);   // epochAtFrac is always finite → epochU finite
  const ticks = finiteTicks(price, mul, ref);
  w.svarint(epochU - ref.epochU); w.svarint(ticks - ref.ticks);
  ref.epochU = epochU; ref.ticks = ticks;
}
function readAnchor(r: Reader, series: Series, ref: AnchorRef, mul: number, q: number): { bar: number, price: number } {
  ref.epochU += r.svarint(); ref.ticks += r.svarint();
  return { bar: fracBarAt(series, ref.epochU * q), price: ref.ticks / mul };
}
function writePrice(w: Writer, price: number, ref: AnchorRef, mul: number): void { const ticks = finiteTicks(price, mul, ref); w.svarint(ticks - ref.ticks); ref.ticks = ticks; }
function readPrice(r: Reader, ref: AnchorRef, mul: number): number { ref.ticks += r.svarint(); return ref.ticks / mul; }

// position/ladder (#13/#14/#112) risk-% sizing — account size (integer $) + risk % (×100 → 0.01 % resolution).
// Gated by bit 1 of the side byte: absent (the transparent defaults 10000 / 1 %, never user-edited) → 0 extra
// bytes, so a sizing-free record is byte-IDENTICAL to the pre-sizing format (old data + goldens unaffected).
// The 10000/1 fallbacks mirror POS_ACCT_DEFAULT/POS_RISK_DEFAULT (types.js/posladder.js) — defensive only
// (the settings popup always writes BOTH fields, so hasSizing ⇒ both finite).
function writeSizing(w: Writer, d: Drawing): void {
  w.varint(Math.max(0, Math.round(Number.isFinite(d.acct) ? d.acct : 10000)));
  w.varint(Math.max(0, Math.round((Number.isFinite(d.riskPct) ? d.riskPct : 1) * 100)));
}
function readSizing(r: Reader, d: Drawing): void { d.acct = r.varint(); d.riskPct = r.varint() / 100; }

// ── per-kind payloads. enc reads the line; dec MUTATES `d` (which already carries any cosmetics read just
//    before — cosmetics precede the payload in the byte stream, so text can read d.scaleLock here). ───────
const RANGE3_MODES = ['price', 'date', 'both'];   // #49 mode-byte index ↔ name (APPEND-ONLY; out-of-range/missing → 'both')
// DP-3 P5: the ACTIVE displayed store's P&F grid stamp (pf drawings decode ONLY inside the pf slot,
// where getSeries() is the Class-B column wrapper carrying bars.__pf — the T3 pass-7 decode port).
// Absent (defensive: a foreign decode) → the ordinals still decode; the first stamp pass re-hydrates.
function pfStampOfSeries(series: Series): { edgeOf: (k: number) => number; levelOf: (p: number) => number; lo: Float64Array; rows: Float64Array; dir: Int8Array } | null {
  const pf = (series as Series & { bars?: { __pf?: { edgeOf: (k: number) => number; levelOf: (p: number) => number; lo: Float64Array; rows: Float64Array; dir: Int8Array } } }).bars?.__pf;
  return pf || null;
}

const KINDS: Record<string, KindCodec> = {
  trendline: {   // line family: 2 anchors + an OPTIONAL line-flags byte (extend/arrow). Omitted when plain → a
                 // bare trendline (and every pre-fusion golden) is byte-IDENTICAL; the dec reads it only when
                 // the record's byteLen left a trailing byte (forward-compatible: unused bits stay 0).
    enc(w, d, series, ref, mul, q) {
      writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q);
      const lf = (d.extendLeft ? 1 : 0) | (d.extendRight ? 2 : 0) | (d.arrowStart ? 4 : 0) | (d.arrowEnd ? 8 : 0);
      if (lf) w.u8(lf);
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'trendline'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q);
      if (r.remaining() > 0) { const lf = r.u8(); if (lf & 1) d.extendLeft = true; if (lf & 2) d.extendRight = true; if (lf & 4) d.arrowStart = true; if (lf & 8) d.arrowEnd = true; }
    },
  },
  fib: {
    enc(w, d, series, ref, mul, q) { writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q); },
    dec(r, series, ref, mul, q, d) { d.kind = 'fib'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); },
  },
  rect: {   // box family: two diagonal corners + an OPTIONAL shape byte (ellipse). Omitted for a plain rect →
            // byte-IDENTICAL to every pre-fusion golden (read only when the record left a trailing byte).
    enc(w, d, series, ref, mul, q) { writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q); if (d.shape === 'ellipse') w.u8(1); },
    dec(r, series, ref, mul, q, d) { d.kind = 'rect'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); if (r.remaining() > 0 && r.u8() === 1) d.shape = 'ellipse'; },
  },
  measure: {   // two anchors — rect wire shape (_stats is app-stamped, never persisted)
    enc(w, d, series, ref, mul, q) { writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q); },
    dec(r, series, ref, mul, q, d) { d.kind = 'measure'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); },
  },
  range3: {   // #49 two anchors + a mode byte (0 price · 1 date · 2 both). _stats (durée) is app-stamped, never persisted (measure parity).
    enc(w, d, series, ref, mul, q) { writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q); const mi = RANGE3_MODES.indexOf(d.mode); w.u8(mi < 0 ? 2 : mi); },
    dec(r, series, ref, mul, q, d) { d.kind = 'range3'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); d.mode = (r.remaining() > 0 ? RANGE3_MODES[r.u8()] : null) || 'both'; },   // truncated/corrupt → 'both' (graceful, record-bounded)
  },
  qfib: {   // #95 two anchors (impulse origin → extreme) — rect/measure wire shape; the empirical levels (_qfib)
    enc(w, d, series, ref, mul, q) { writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q); },   // are app-stamped + recomputed at restore (never persisted, like measure's _stats); the termination rule is a global constant (no enum byte)
    dec(r, series, ref, mul, q, d) { d.kind = 'qfib'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); },
  },
  nullodds: {   // #94 Cote nulle — entry (p1) + target corner (p2) + stop PRICE; the position wire MINUS the side byte
    enc(w, d, series, ref, mul, q) { writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q); writePrice(w, d.stop, ref, mul); },   // (single tool, side inferred) + no sizing (a stats tool). The race (_nullodds) is app-stamped, never persisted.
    dec(r, series, ref, mul, q, d) { d.kind = 'nullodds'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); d.stop = readPrice(r, ref, mul); },
  },
  volcone: {   // #97 Cône de volatilité — two anchors: p1 = cone anchor (base price @ bar), p2 = horizon (Δbar) + reference
    enc(w, d, series, ref, mul, q) { writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q); },   // level (p2.price). The cone (_volcone) is app-stamped + recomputed at restore (never persisted, like qfib/measure).
    dec(r, series, ref, mul, q, d) { d.kind = 'volcone'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); },
  },
  timeruler: {   // #98 Règle des délais — two anchors: p1 = base anchor (price @ bar), p2 = horizon (Δbar) + target
    enc(w, d, series, ref, mul, q) { writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q); },   // level (p2.price). The KM census (_timeruler) is app-stamped + recomputed at restore (never persisted, like volcone/qfib).
    dec(r, series, ref, mul, q, d) { d.kind = 'timeruler'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); },
  },
  pfcount: {   // DP-3 P5 Wyckoff count (§5): SELF-CONTAINED integer ordinals in the P&F grid space — NO
    // writeAnchor/writePrice (the (columnOrdinal, boxLevel) anchors live OUTSIDE the epoch/price delta
    // base, per the §5 codec clause: a pf drawing only ever decodes inside its own gridHash slot, where
    // the grid — and therefore edgeOf(level) — is identical to the encoding session's). variant 'h'
    // horizontal / 'v' vertical; reversal = the grid reversal AT POSE (an artefact of the count).
    // p1/p2 are HYDRATED from the ordinals through the ACTIVE displayed store's __pf stamp; the derived
    // readouts (targets/boxes) are app-stamped + recomputed at restore (the _timeruler discipline).
    enc(w, d, _series, _ref, _mul, _q) { w.u8(d.variant === 'v' ? 1 : 0); w.svarint(d.col0); w.varint(Math.max(0, (d.col1 ?? d.col0) - d.col0)); w.svarint(d.level); w.varint(Math.max(1, d.reversal || 1)); },
    dec(r, series, _ref, _mul, _q, d) {
      d.kind = 'pfcount'; d.variant = r.u8() === 1 ? 'v' : 'h';
      d.col0 = r.svarint(); d.col1 = d.col0 + r.varint(); d.level = r.svarint(); d.reversal = Math.max(1, r.varint());
      const pf = pfStampOfSeries(series);
      const y = pf ? pf.edgeOf(d.level) : 0;
      d.p1 = { bar: d.col0, price: y }; d.p2 = { bar: d.col1, price: y };   // 'v' refines p1/p2 to the pole at the first stamp pass
    },
  },
  pftrend: {   // DP-3 P5 the 45° grid-locked diagonal — SELF-CONTAINED ordinals (same clause as pfcount).
    enc(w, d, _series, _ref, _mul, _q) { w.u8(d.dir === -1 ? 1 : 0); w.svarint(d.col0); w.svarint(d.level0); w.varint(Math.max(1, d.span || 1)); },
    dec(r, series, _ref, _mul, _q, d) {
      d.kind = 'pftrend'; d.dir = r.u8() === 1 ? -1 : 1;
      d.col0 = r.svarint(); d.level0 = r.svarint(); d.span = Math.max(1, r.varint());
      const pf = pfStampOfSeries(series);
      d.p1 = { bar: d.col0, price: pf ? pf.edgeOf(d.level0) : 0 };
      d.p2 = { bar: d.col0 + d.span, price: pf ? pf.edgeOf(d.level0 + d.dir * d.span) : 0 };
    },
  },
  levelaudit: {   // #92 Mémoire de niveau — two anchors carry the band's two EDGE prices (full-width; the bars are
    enc(w, d, series, ref, mul, q) { writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q); },   // vestigial — the census sweeps ALL bars). The touch Ledger (_levelaudit) is app-stamped + recomputed at restore (never persisted, like volcone/qfib/timeruler).
    dec(r, series, ref, mul, q, d) { d.kind = 'levelaudit'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); },
  },
  channel: {   // base edge (two anchors) + a width PRICE-OFFSET (signed ticks, absolute — not delta-from-ref)
    enc(w, d, series, ref, mul, q) {
      writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q);
      const wt = Math.round((Number.isFinite(d.width) ? d.width : 0) * mul); w.svarint(Number.isFinite(wt) ? wt : 0);
    },
    dec(r, series, ref, mul, q, d) { d.kind = 'channel'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q); d.width = r.svarint() / mul; },
  },
  hline: {
    enc(w, d, series, ref, mul, q) { writePrice(w, d.price, ref, mul); },
    dec(r, series, ref, mul, q, d) { d.kind = 'hline'; d.price = readPrice(r, ref, mul); },
  },
  vline: {   // single bar anchor, epoch-anchored (no price) — the epoch half of writeAnchor. + #102 optional convict byte.
    enc(w, d, series, ref, mul, q) {
      const e = Math.round(epochAtFrac(series, d.bar) / q); w.svarint(e - ref.epochU); ref.epochU = e;
      // #102 Tampon de conviction — OPTIONAL trailing byte, written ONLY when a call is set (a plain vline stays
      // byte-identical → old data + goldens unaffected, no tag/version bump): bits 0-1 call (1 haussier/2 baissier/
      // 3 range), bits 2-3 confidence (1 faible/2 moyen/3 fort, 0 = none). Read on dec via r.remaining() (record-bounded).
      const ci = CONVICT_CALLS.indexOf(d.call);
      if (ci >= 0) { const fi = CONVICT_CONFIDENCES.indexOf(d.confidence); w.u8((ci + 1) | ((fi >= 0 ? fi + 1 : 0) << 2)); }
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'vline'; ref.epochU += r.svarint(); d.bar = fracBarAt(series, ref.epochU * q);
      if (r.remaining() > 0) {                                   // an optional convict byte follows (the kind payload is last in the record)
        const cv = r.u8(); const ci = (cv & 3) - 1;
        if (ci >= 0 && ci < CONVICT_CALLS.length) { d.call = CONVICT_CALLS[ci]; const fi = ((cv >> 2) & 3) - 1; if (fi >= 0 && fi < CONVICT_CONFIDENCES.length) d.confidence = CONVICT_CONFIDENCES[fi]; }
      }
    },
  },
  loupe: {   // span anchors (rect wire shape) + the chosen child-timeframe TOKEN (open grammar → short utf8;
             // empty = auto-pick at restore). The stamped child data (_kids) is NEVER persisted — recomputed.
    enc(w, d, series, ref, mul, q) {
      writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q);
      const u = utf8Encode(typeof d.tf === 'string' ? d.tf : '');
      w.varint(u.length); w.bytes(u);
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'loupe'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q);
      const n = r.varint();
      if (n > r.remaining()) throw EOF;   // declared length beyond the record = corrupt (DoS guard, mirrors text)
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) bytes[i] = r.u8();
      const tf = utf8Decode(bytes);
      if (tf) d.tf = tf;
    },
  },
  pen: {   // variable-length: varint count, then per-point running-delta anchors — consecutive stroke
           // points are near-coincident so each delta pair is tiny (~2-4 B/point typical)
    enc(w, d, series, ref, mul, q) {
      const pts = Array.isArray(d.points) ? d.points : [];
      w.varint(pts.length);
      for (let i = 0; i < pts.length; i++) writeAnchor(w, series, pts[i].bar, pts[i].price, ref, mul, q);
      if (d.style === 'highlighter') w.u8(1);   // optional style byte (omitted for a plain pen → byte-identical)
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'pen';
      const n = r.varint();
      if (n * 2 > r.remaining()) throw EOF;   // each anchor is ≥2 bytes — a count exceeding the record's own bytes is corrupt; refuse to pre-allocate (DoS guard, mirrors text)
      const pts = new Array(n);
      for (let i = 0; i < n; i++) pts[i] = readAnchor(r, series, ref, mul, q);
      d.points = pts;
      if (r.remaining() > 0 && r.u8() === 1) d.style = 'highlighter';   // trailing style byte (surligneur); absent → plain pen
    },
  },
  poly: {   // #formes poly family (tag 17): a `closed` flag byte + a varint vertex count + N running-delta anchors
            // (pen wire shape). closed selects <polygon> (triangle / N-gon) vs <polyline> (open) at render.
    enc(w, d, series, ref, mul, q) {
      const pts = Array.isArray(d.points) ? d.points : [];
      w.u8(d.closed ? 1 : 0);
      w.varint(pts.length);
      for (let i = 0; i < pts.length; i++) writeAnchor(w, series, pts[i].bar, pts[i].price, ref, mul, q);
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'poly';
      d.closed = r.u8() === 1;
      const n = r.varint();
      if (n * 2 > r.remaining()) throw EOF;   // each anchor is >=2 bytes — a count exceeding the record is corrupt (DoS guard, pen parity)
      const pts = new Array(n);
      for (let i = 0; i < n; i++) pts[i] = readAnchor(r, series, ref, mul, q);
      d.points = pts;
    },
  },
  marker: {   // #annotations marker family (tag 18): a variant byte + 1 anchor + an OPTIONAL utf8 text (note only).
    enc(w, d, series, ref, mul, q) {
      const vi = MARKER_VARIANTS.indexOf(d.variant);
      w.u8(vi >= 0 ? vi : 0);   // variant index into MARKER_VARIANTS (default arrowUp=0)
      writeAnchor(w, series, d.bar, d.price, ref, mul, q);
      if (d.variant === 'note' && d.text) { const u = utf8Encode(d.text); w.varint(u.length); w.bytes(u); }   // the note's hover text
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'marker';
      d.variant = MARKER_VARIANTS[r.u8()] || 'arrowUp';
      const a = readAnchor(r, series, ref, mul, q); d.bar = a.bar; d.price = a.price;
      if (d.variant === 'note' && r.remaining() > 0) {
        const n = r.varint();
        if (n > r.remaining()) throw EOF;   // declared length beyond the record = corrupt (DoS guard, mirrors text/loupe)
        const b = new Uint8Array(n);
        for (let i = 0; i < n; i++) b[i] = r.u8();
        d.text = utf8Decode(b);
      }
    },
  },
  callout: {   // #annotations callout family (tag 19): 2 anchors (p1 cible, p2 bulle) + a len-prefixed utf8 text (the bubble body).
    enc(w, d, series, ref, mul, q) {
      writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q);
      const u = utf8Encode(d.text == null ? '' : String(d.text));
      w.varint(u.length); w.bytes(u);
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'callout'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q);
      const n = r.varint();
      if (n > r.remaining()) throw EOF;   // declared length beyond the record = corrupt (DoS guard, mirrors text/loupe/marker)
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) bytes[i] = r.u8();
      d.text = utf8Decode(bytes);
    },
  },
  text: {
    enc(w, d, series, ref, mul, q) {
      writeAnchor(w, series, d.bar, d.price, ref, mul, q);
      const fontPx = clampN(Math.round(Number.isFinite(d.fontPx) ? d.fontPx : TEXT_DEFAULT_PX), TEXT_MIN_PX, TEXT_MAX_PX);
      w.varint(fontPx);
      if (!d.scaleLock) w.varint(Math.max(0, Math.round((Number.isFinite(d.anchorPitch) ? d.anchorPitch : 1) * 16)));   // pitch only matters when the label scales
      const u = utf8Encode(d.text == null ? '' : String(d.text));
      w.varint(u.length); w.bytes(u);
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'text';
      const a = readAnchor(r, series, ref, mul, q); d.bar = a.bar; d.price = a.price;
      d.fontPx = r.varint();
      if (!d.scaleLock) d.anchorPitch = r.varint() / 16; else d.anchorPitch = 1;   // d.scaleLock set by readCosmetics (precedes payload)
      const n = r.varint();
      if (n > r.remaining()) throw EOF;                                            // a declared length > the record's own bytes is corrupt — refuse to pre-allocate (DoS guard)
      const bytes = new Uint8Array(n);
      for (let i = 0; i < n; i++) bytes[i] = r.u8();
      d.text = utf8Decode(bytes);
    },
  },
  position: {   // entry (p1) + target corner (p2) + stop PRICE (delta-from-ref) + side byte (bit0=side,
                // bit1=hasSizing → optional acct/riskPct block, additive: a non-edited position stays byte-minimal).
    enc(w, d, series, ref, mul, q) {
      writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q);
      writePrice(w, d.stop, ref, mul);
      const hasSizing = Number.isFinite(d.acct) || Number.isFinite(d.riskPct);
      w.u8((d.side === 'short' ? 1 : 0) | (hasSizing ? 2 : 0));
      if (hasSizing) writeSizing(w, d);
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'position'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q);
      d.stop = readPrice(r, ref, mul);
      const sb = r.u8(); d.side = (sb & 1) ? 'short' : 'long';
      if (sb & 2) readSizing(r, d);
    },
  },
  posladder: {   // #112 Échelle de sorties: entry (p1) + end-bar/entry-mirror (p2) + stop PRICE + side bit +
                 // N rungs (each = price delta-from-ref + size% u8, integer % in v1). acct/riskPct NOT persisted
                 // yet (defaults until the settings popup lands). Tag append-only; old clients skip via byteLen.
    enc(w, d, series, ref, mul, q) {
      writeAnchor(w, series, d.p1.bar, d.p1.price, ref, mul, q); writeAnchor(w, series, d.p2.bar, d.p2.price, ref, mul, q);
      writePrice(w, d.stop, ref, mul);
      const hasSizing = Number.isFinite(d.acct) || Number.isFinite(d.riskPct);
      w.u8((d.side === 'short' ? 1 : 0) | (hasSizing ? 2 : 0));   // bit1 = optional sizing block (same shape as position)
      if (hasSizing) writeSizing(w, d);
      const tps = Array.isArray(d.tps) ? d.tps : [];
      w.varint(tps.length);
      for (const t of tps) { writePrice(w, t.price, ref, mul); w.u8(Math.max(0, Math.min(255, Math.round(Number.isFinite(t.sizePct) ? t.sizePct : 0)))); }
    },
    dec(r, series, ref, mul, q, d) {
      d.kind = 'posladder'; d.p1 = readAnchor(r, series, ref, mul, q); d.p2 = readAnchor(r, series, ref, mul, q);
      d.stop = readPrice(r, ref, mul);
      const sb = r.u8(); d.side = (sb & 1) ? 'short' : 'long';
      if (sb & 2) readSizing(r, d);
      const n = r.varint();
      if (n * 2 > r.remaining()) throw EOF;   // each rung ≥2 bytes (price varint ≥1 + size u8) — a count exceeding the record is corrupt (DoS guard, mirrors pen/text)
      const tps = new Array(n);
      for (let i = 0; i < n; i++) tps[i] = { price: readPrice(r, ref, mul), sizePct: r.u8() };
      d.tps = tps;
    },
  },
};

// ── public: encode ──────────────────────────────────────────────────────────────────────────────────
export function encode(lines: Drawing[], series: Series): Uint8Array {
  const w = makeWriter();
  const arr = Array.isArray(lines) ? lines.filter((d) => d && KIND_TAG[d.kind] !== undefined) : [];
  const decimals = decimalsOf(series), mul = Math.pow(10, decimals), q = quantumOf(series);

  // bases: the first anchor's epoch(in quantum units)/ticks → small per-drawing deltas (each drawing deltas
  // FROM the base, so it stays independently decodable). hline-only sets have no epoch → base 0.
  let baseEpochU = 0, baseTicks = 0, seededE = false, seededT = false;
  for (const d of arr) {
    const f = (d.kind === 'pen' || d.kind === 'poly') ? (d.points && d.points[0]) : null;   // pen/poly first anchor is points[0]
    if (!seededT) { const p = d.kind === 'hline' ? d.price : (d.kind === 'text' || d.kind === 'marker') ? d.price : f ? f.price : d.p1 && d.p1.price; if (Number.isFinite(p)) { baseTicks = Math.round(p * mul); seededT = true; } }   // marker carries a bare bar/price like text → seed off it so a marker-first (stacking) set deltas tightly
    if (!seededE && d.kind !== 'hline') { const b = (d.kind === 'text' || d.kind === 'vline' || d.kind === 'marker') ? d.bar : f ? f.bar : d.p1 && d.p1.bar; if (Number.isFinite(b)) { baseEpochU = Math.round(epochAtFrac(series, b) / q); seededE = true; } }
    if (seededT && seededE) break;
  }

  w.u8(DRAW_CODEC_MAGIC); w.u8(DRAW_CODEC_VERSION); w.u8(0 /* flags reserved */); w.u8(decimals);
  w.varint(q); w.svarint(baseEpochU); w.svarint(baseTicks); w.varint(arr.length);

  for (const d of arr) {
    const isText = d.kind === 'text';
    const rec = makeWriter();                                   // encode the record, then length-prefix it (skip-tolerant)
    const cos = hasCosmetics(d, isText);
    rec.u8(KIND_TAG[d.kind] | (cos ? TAG_COS : 0));
    if (cos) writeCosmetics(rec, d, isText);
    const ref = { epochU: baseEpochU, ticks: baseTicks };
    KINDS[d.kind].enc(rec, d, series, ref, mul, q);
    const body = rec.take();
    w.varint(body.length); w.bytes(body);
  }
  return w.take().slice();                                       // detach from the growable backing buffer
}

// ── public: hasSentinel — SERIES-INDEPENDENT peek (#88 cross-symbol scan) ──────────────────────────────
// Walk records reading ONLY the kind tag + cosmetics base/ext bytes (the sentinel flag lives in ext bit 5,
// series-agnostic); skip each payload via its byteLen prefix. Lets the cross-scan avoid LOADING a symbol's
// series just to discover it has no armed level. NEVER throws (mirrors decode's robustness).
export function hasSentinel(bytes: Uint8Array): boolean {
  if (!bytes || bytes.length < 4) return false;
  const head = makeReader(bytes, 0, bytes.length);
  try {
    if (head.u8() !== DRAW_CODEC_MAGIC) return false;
    if (head.u8() > DRAW_CODEC_VERSION) return false;
    head.u8(); head.u8();                                         // flags, decimals
    head.varint(); head.svarint(); head.svarint();               // quantum, baseEpochU, baseTicks
    const count = head.varint();
    for (let k = 0; k < count; k++) {
      let byteLen, recStart;
      try { byteLen = head.varint(); recStart = head.pos; } catch (e) { break; }
      const recEnd = recStart + byteLen;
      if (recEnd > bytes.length) break;
      const r = makeReader(bytes, recStart, recEnd);
      try {
        const tag = r.u8();
        if (tag & TAG_COS) { const base = r.u8(); if ((base & 0x80) && (r.u8() & 0x20)) return true; }   // base bit7 hasExt → ext bit5 sentinel
      } catch (e) { /* corrupt record → skip */ }
      head.pos = recEnd;                                          // advance to the declared boundary
    }
  } catch (e) { return false; }
  return false;
}

// ── public: decode (NEVER throws) ─────────────────────────────────────────────────────────────────────
export function decode(bytes: Uint8Array, series: Series): DecodeResult {
  const out: DecodeResult = { lines: [], ok: true, truncated: false, skipped: 0 };
  if (!bytes || bytes.length < 4) return out;                   // too short / empty → "no drawings"
  const head = makeReader(bytes, 0, bytes.length);
  let magic, version, decimals, quantum, baseEpochU, baseTicks, count;
  try {
    magic = head.u8();
    if (magic !== DRAW_CODEC_MAGIC) return out;                 // not our format → treat as empty (no error)
    version = head.u8();
    if (version > DRAW_CODEC_VERSION) { out.ok = false; return out; }   // newer than we know → refuse, don't misparse
    head.u8();                                                  // flags (reserved)
    decimals = clampN(head.u8(), 0, 9);                        // match encode's cap (decimalsOf) — keeps mul a safe integer
    quantum = head.varint(); if (!(quantum >= 1)) quantum = 1; // guard a corrupt 0
    baseEpochU = head.svarint(); baseTicks = head.svarint(); count = head.varint();
  } catch (e) { out.truncated = true; out.ok = false; return out; }
  const mul = Math.pow(10, decimals);

  for (let k = 0; k < count; k++) {
    let byteLen, recStart;
    try { byteLen = head.varint(); recStart = head.pos; } catch (e) { out.truncated = true; break; }
    const recEnd = recStart + byteLen;
    if (recEnd > bytes.length) { out.truncated = true; break; }  // record claims more than we have
    const r = makeReader(bytes, recStart, recEnd);
    try {
      const tag = r.u8();
      const name = KIND_NAMES[tag & TAG_KIND];
      if (!name) { out.skipped++; head.pos = recEnd; continue; } // unknown (newer) kind → skip forward-compat
      const d: Drawing = {};
      const isText = name === 'text';
      if (tag & TAG_COS) readCosmetics(r, d, isText, name);      // cosmetics first → d.scaleLock ready for text payload; `name`=kind for the 2-edge sentinel block
      KINDS[name].dec(r, series, { epochU: baseEpochU, ticks: baseTicks }, mul, quantum, d);
      out.lines.push(d);
    } catch (e) {
      out.skipped++;                                             // record under-runs its own byteLen (corrupt) → skip, never fatal
    }                                                            // (a buffer that ends mid-record is caught by recEnd>length above → truncated)
    head.pos = recEnd;                                           // always advance to the declared boundary
  }
  return out;
}
