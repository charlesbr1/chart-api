// src/chart-render/representation.ts — the RepresentationDescriptor CONTRACT (F5 · foundation).
//
// The ONE registry surface the three pillars converge on for price/Wyckoff series types
// (DESIGN-foundation.md L138-147 · DESIGN-price-representations.md §4 · DESIGN-display.md §5/§9):
// five hooks + capabilities, mirroring `arcade/manager.register` and `INDICATOR_REGISTRY` — a
// registry, NOT a framework (no base classes). This module is the strict type surface + the
// minimal defining runtime pieces (canonical A1/A2 reduce · the PrimitivePack structural
// validator · the mangle-reserved key list). It is LIVE contract infra (B1-c/B3-e): the GPU
// full-pack build routes through `pickRepresentation(o.seriesType).renderPrimitive` (mode3d-core
// buildFrameInstances) and the live tail through `updateLastUnit` — kind-tagged end-to-end since
// P4.1 (GpuFrame.main). The SVG side keeps `renderCandles` via the `renderSeries` registry
// (chart-render.ts) for the chrome-only steady layer.
//
// Tier: T0 (src/chart-render/) — imports ONLY sibling T0 leaves. The public app-level `Series`
// (src/chart/chart-api.d.ts, T3) must satisfy `SeriesCore` STRUCTURALLY; T0 cannot import upward,
// so that proof is pinned in src/chart/chart-api.api-check.ts (T3 → T0 is the legal direction).
// The descriptor shape itself is pinned compile-only by representation.api-check.ts.
//
// Determinism firewall (DESIGN-display §2.2/§4): descriptors get NO runtime facade — every hook
// is a PURE function of its inputs (`frame` is the frozen per-frame snapshot, `scope` is data,
// never a live engine handle). GPU types appear in TYPE POSITION only; this module stays
// zero-dep node-testable (representation.test.mjs).

import type { BarStore, SeriesKind } from './bar-store.ts';
import { aggregateBarsColumnar, type ColumnarBars } from './geometry.ts';

// ── The series core ────────────────────────────────────────────────────────────────────────────

/**
 * The structural series core the representation pipeline is typed over — the renderer-facing
 * SUBSET of the public `Series` (src/chart/chart-api.d.ts): every real Series satisfies it
 * structurally (pinned in chart-api.api-check.ts), and the contract never imports upward.
 * `idxAt`/`timeAt` matter to the contract because Class-B columns make them LOSSY (a congestion
 * range collapses to one column epoch) — the drawings re-anchor + persistence scoping hang off
 * that fact (DESIGN-price-representations §3).
 */
export interface SeriesCore {
  readonly bars: BarStore;
  readonly vol: Float64Array | null;
  readonly length: number;
  /** bar/column index at unix seconds (forward re-anchor; lossy for Class B). */
  idxAt(timeSec: number): number;
  /** unix seconds of bar/column `idx` (Class B: the column's commit epoch — lossy). */
  timeAt(idx: number): number;
}

/**
 * Per-type user params (box model/size/reversal, HA smoothing…): serializable scalars only —
 * they enter cache keys (`asset:tf:<type>:<params-hash>`) and the persistence `boxParamHash`,
 * so nothing non-hashable is representable by construction.
 */
export type RepresentationParams = Readonly<Record<string, number | string | boolean>>;

/** The §2 taxonomy: A1 native time bars · A2 derived same-length · B price-event re-binned columns. */
export type RepresentationKlass = 'A1' | 'A2' | 'B';

// ── PrimitivePack — the CPU→GPU contract (DESIGN-display §5, defined there ONCE) ──────────────

/** The GPU kernels a pack can select (§5 kernel table; T4 adds 'pfglyph'). */
export const PACK_KINDS = Object.freeze(['quad', 'ribbon', 'prism', 'polygon', 'grid', 'pfglyph', 'kagi'] as const);   // 'pfglyph' DP-3 T4-P3 X/O marks · 'kagi' DP-3 Kagi: two-stream thin/thick SLAB segments (the line-expand kernel)
export type PackKind = (typeof PACK_KINDS)[number];

/**
 * One pack buffer slot: the engine-owned GPU handle (null until the engine mints/uploads it)
 * + the CPU shadow the dirty diff ranges over. The descriptor fills `shadow`; only the engine
 * ever touches `gpu` (firewall: CPU/WASM decides, GPU displays).
 */
export interface PackBuffer {
  gpu: GPUBuffer | null;
  shadow: ArrayBufferView;
}

/** The pack's buffer set — every slot optional (a grid computed in-shader carries none). */
export interface PackBuffers {
  vertex?: PackBuffer;
  instance?: PackBuffer;
  index?: PackBuffer;
}

/**
 * Byte-range mutated since the last frame → the partial `writeBuffer` (§7.1): `{start,end}`
 * inclusive byte offsets · `'all'` full re-upload · `null` untouched (camera-only redraw
 * uploads zero bytes).
 */
export type PackDirty = { start: number; end: number } | 'all' | null;

/**
 * Per-pack uniforms: the two rebase origins (§4 — `xRel = bar − packOrigin`,
 * `vRel = value − vOrigin`, one f32 each; vOrigin lives in LOG-price space when the scale does)
 * + open numeric style scalars. `halfW` (half bar-width) is the canonical scalar of the
 * quad/prism candle family and rides the index signature — it is NOT schema-required (a ribbon
 * stroke or a grid has no bar half-width; only the origins are universal).
 */
export interface PackUniforms {
  vOrigin: number;
  packOrigin: number;
  [scalar: string]: number;
}

/**
 * The one structure that crosses the CPU→GPU firewall from a descriptor to the engine
 * (DESIGN-display §5 — schema defined THERE once; price/foundation docs reference it).
 * Stable + versioned via the structural golden (representation.test.mjs) + the api-check pin;
 * the candle pack (DP-2) is the verbatim baseline.
 */
export interface PrimitivePack {
  /** selects the kernel (§5 table). */
  kind: PackKind;
  /** the pack's REPRESENTATION key (kind space, e.g. 'prism:candle') — routes to a renderer via pickRepresentation.
   *  NOT the compiler's pipeline-cache key (that is pipelineKeyOf(descriptor), kernel space — DESIGN-b2 §5). */
  pipelineKey: string;
  /** instance/draw count, CPU-set (no drawIndirect on the trading path — §8). */
  instances: number;
  buffers: PackBuffers;
  dirty: PackDirty;
  uniforms: PackUniforms;
  /** painter's-order key at β=0 (no depth buffer — §7.3); the prism uses real depth at β>0. */
  z?: number;
}

// ── The hook context types (frozen-snapshot inputs — pure data, never engine handles) ─────────

/**
 * The frozen per-frame snapshot `renderPrimitive` reads (DESIGN-display §1/§2.2). The contract
 * commits the eternal core — the inclusive emit range + the autoscaled price band; DP-2 NARROWS
 * this with the worker-side field set (narrowing is additive for consumers: hooks typed against
 * the core keep compiling against any richer frame). Note: the §2 pipeline diagram writes
 * `frame.lodBuckets` — the contract deliberately splits frame = GEOMETRY snapshot vs
 * scope = DATA (the §2.2 role separation); the decimation rides `RenderScope`.
 */
export interface RenderFrame {
  readonly renderStart: number;
  readonly renderEnd: number;
  readonly priceMin: number;
  readonly priceMax: number;
}

/**
 * The data in scope for one `renderPrimitive` emission — pure DATA (§2.2: descriptors get no
 * runtime facade). `lodBuckets` is the `reduce()`-produced decimation at `lodK>1` (null = raw
 * bars are the scope), in the COLUMNAR form reduce() returns — NOT today's SVG-era object-array
 * `frame.lodBuckets` (that cache-materialized form dies with the SVG series path); read-only
 * either way (it aliases the shared LOD cache).
 */
export interface RenderScope {
  readonly bars: BarStore;
  readonly vol: Float64Array | null;
  readonly lodBuckets: ColumnarBars | null;
}

/** One live tick/bar entering `liveReduce` (the reconciled feed shape; `v` null = no volume). */
export interface LiveTick {
  readonly t: number;
  readonly o: number;
  readonly h: number;
  readonly l: number;
  readonly c: number;
  readonly v: number | null;
}

/**
 * `liveReduce`'s verdict: `extend` = the trailing unit mutated in place (store identity kept —
 * the last-bar fast path stays warm) · `append` = a NEW store (a Class-B reversal commits the
 * column) — the existing `lg.series !== series` identity check then bails the fast path.
 */
export interface LiveReduceResult {
  kind: 'extend' | 'append';
  store: BarStore;
}

// ── Capabilities ───────────────────────────────────────────────────────────────────────────────

/** Break #2 scoping: A1/A2 share the candle drawings slot; B types get their own (+ paramsHash). */
export type PersistenceScope = 'shared-A' | 'own-slot';

/**
 * The gates the host wires up (DESIGN-price-representations §4). Indicator support is NOT
 * carried here — it lives per-indicator as `INDICATOR_REGISTRY[id].unsupportedOn` (one source
 * of truth). Persistence is this FLAG, not a hook — the drawings-host owns the key fn.
 */
export interface RepresentationCapabilities {
  /** drives the LOD reduce gate (Break #1) — matches the displayed store's `BarStore.kind`. */
  seriesKind: SeriesKind;
  /** candle-family only; `setType()` gates on it + the instance's `currentArcadeId`. */
  arcade: boolean;
  persistenceScope: PersistenceScope;
  /**
   * DP-5 P5: 'none' silences the CANDLE-VOICE chrome — the OHLC legend + the last-price
   * badge/snap-line — for types where a single close is meaningless (the heatmap's c is the
   * level-band mid, a packing artifact, not a value). Absent ⇒ the ohlc chrome as ever.
   */
  chromeVoice?: 'none';
  /**
   * D16 p2 MED-1: THIS type's linear band anchors at 0 (a categorical MAGNITUDE chart — the
   * bar grows from the axis). The frame used to key zero-anchoring on `categories` PRESENCE,
   * which conflated the ordinal-axis voice with the zero-baseline semantic: the streamed
   * heatmap (levels 97…137) and the box plot carry categories yet must frame their NATURAL
   * band. Absent ⇒ natural.
   */
  zeroBaseline?: boolean;
  /**
   * DP-3 T3 (Break #2, own-slot types only): the typeParams keys that CHANGE THE GRID a drawing anchors to
   * (box model/size/reversal for P&F, brick size for Renko…). The host hashes exactly these into the typed
   * drawings-slot key (`drawingsKey` scope.gridHash) so a grid change opens a fresh slot while COSMETIC
   * params never re-scope. Absent/empty ⇒ the type's slot is param-independent.
   */
  gridParamKeys?: readonly string[];
  /**
   * Which series the host feeds the INDICATOR engine for this type (chart/index.ts precompute). ABSENT
   * (== `'raw'`) = the instrument OHLC (D3 — line/area/columns feed raw: their displayed o=h=l=c store
   * degenerates ATR/stoch AND the chrome reads raw anyway). `'displayed'` = the TRANSFORMED store: a
   * value-changing type whose derived OHLC is REAL and meaningful (Heikin-Ashi — TradingView computes
   * MAs/ATR on the HA bars). A `'displayed'` store MUST carry the host's live-recompute stamps
   * (`__liveGen`/`__committedSrc`/`__committedN`) — see `refreshDerived` + the heikin transform.
   */
  indicatorSource?: 'raw' | 'displayed';
}

// ── The descriptor — five hooks + capabilities ────────────────────────────────────────────────

/**
 * The representation descriptor (DESIGN-price-representations §4 · DESIGN-display §9). Every
 * hook is PURE + deterministic. Generic over the per-type shapes so implementations bind precise
 * types while the T0 contract stays app-agnostic:
 *  · `S` — the app-level series (must expose the `SeriesCore` structural subset);
 *  · `Unit` — the trailing unit's renderer incarnation (SVG-era candle: the `.cdl` element;
 *    post-flip: the pack slot);
 *  · `LiveCtx` — what `updateLastUnit` needs to recompute the unit (maps/snap quanta; post-flip
 *    the pack + frozen frame for a partial writeBuffer §7.1);
 *  · `LiveState` — the per-type live-reducer state (Class B: the running column);
 *  · `F`/`Sc` — the DP-2 frame/scope NARROWINGS (additive on the core: an implementation that
 *    reads richer per-type fields declares them HERE instead of downcasting inside the hook —
 *    a bare `renderPrimitive(frame: RenderFrame…)` signature would make a narrowing-required
 *    implementation a contravariance lie only a cast could paper over; the defaults keep every
 *    core-typed consumer compiling unchanged).
 */
export interface RepresentationDescriptor<
  S extends SeriesCore = SeriesCore,
  Unit = unknown,
  LiveCtx = unknown,
  LiveState = unknown,
  F extends RenderFrame = RenderFrame,
  Sc extends RenderScope = RenderScope,
> {
  readonly id: string;
  readonly klass: RepresentationKlass;
  /**
   * (1) DATA — produce the displayed Series. A1: identity. A2: derived same-length store.
   * B: derived COLUMN series (cached + FIFO, keyed `asset:tf:id:paramsHash`).
   */
  transform(rawSeries: S, params: RepresentationParams): S;
  /**
   * (1b) LIVE REFRESH of a COMPUTED derived store — the live counterpart of `transform` for A2 value
   * transforms whose columns do NOT alias the raw (Heikin-Ashi's recurrence forbids aliasing). ABSENT ⇒
   * the transform ALIASES the raw columns (line/area/columns: the derived store's tail follows an in-place
   * live tick for free — representation-a2 keeps its cached wrapper untouched). PRESENT ⇒ representation-a2
   * calls this on a live-gen advance (a same-identity in-place tick) to recompute `cached`'s columns IN
   * PLACE from `raw` — the SAME wrapper + column identities, fresh values (exactly the aliased-store live
   * contract), so `applyLiveBar`/`renderLive` read a fresh forming bar WITHOUT minting a new wrapper (the
   * identity-keyed fast paths stay warm). Pure w.r.t. `raw`; the only side effect is writing `cached`'s columns.
   */
  refreshDerived?(cached: S, raw: S, params: RepresentationParams): void;
  /**
   * (2) LOD — how to decimate at K>1. A1/A2: `reduceOhlcColumnar` (byte-identical to the
   * engine's mip builder). AS-BUILT (DP-3 T3-D): a 'column' store NEVER decimates — chart-frame pins
   * lodK=1 at the source (Break #1 made structural; column counts are bounded at each B transform),
   * so this hook currently has no Class-B caller. It stays the DECLARED decimation contract: a future
   * dense-B decimator (one that PRESERVES direction — never min/max across X/O columns,
   * DESIGN-price-representations §3) plugs here, gated at chart-frame's lodK derivation.
   */
  reduce(bars: BarStore, vol: Float64Array | null, K: number, renderStart: number, renderEnd: number): ColumnarBars;
  /**
   * (3) RENDER — emit a GPU primitive pack (kernels + schema §5), NOT SVG. Candle == the
   * committed pack (the DP-2 body lives in candle-representation.ts; F5 pinned the hook + schema).
   */
  renderPrimitive(frame: F, scope: Sc): PrimitivePack;
  /**
   * (4) LIVE in-place mutation of the trailing unit (Class A last candle, B trailing column).
   * `applyLiveBar` dispatches HERE → a partial writeBuffer (§7.1); `false` → full render.
   */
  updateLastUnit(unit: Unit, ctx: LiveCtx): boolean;
  /** (5) LIVE reducer — A: in-place last-unit. B: extend-current-column | reverse→append. */
  liveReduce(state: LiveState, tick: LiveTick): LiveReduceResult;
  /** (6) the gates the host wires up. */
  readonly capabilities: RepresentationCapabilities;
}

/**
 * The canonical A1/A2 `reduce` — the descriptor-shaped alias of the engine's pure LOD mip
 * builder, so A1/A2 descriptors are BYTE-IDENTICAL to today's decimation by construction
 * (same function object). The typed alias doubles as a compile-time pin: if either signature
 * drifts, this line stops compiling.
 */
export const reduceOhlcColumnar: RepresentationDescriptor['reduce'] = aggregateBarsColumnar;

// ── The SVG-era renderSeries registry (pre-flip dispatch surface) ─────────────────────────────

/**
 * What a registered series renderer returns to the shared render pass — the EXISTING candle
 * engine shape, verbatim (member names are candle-era legacy; the SVG series path — and this
 * result with it — dies at the GPU-default flip, DESIGN-display §2.3). `arcadeCandles`/
 * `arcadeWicks` anchor the arcades and are candle-family only: a non-candle renderer returns
 * them EMPTY (arcade and non-candle never co-occur — §3 gate).
 */
export interface RenderSeriesResult {
  candlesEls: string;
  arcadeCandles: Array<{ x: number; y: number; w: number; h: number; kind: string }>;
  arcadeWicks: Array<{ x: number; y1: number; y2: number }>;
}

/**
 * The SVG-era args bag (the shared render pass's literal, src/chart/render.ts). Deliberately
 * untyped-loose: this legacy surface is replaced by `renderPrimitive(frame,scope)` at the flip —
 * pinning ~60 dying fields would be contract debt, not safety.
 */
export type RenderSeriesArgs = Record<string, unknown>;

export type RenderSeriesFn = (args: RenderSeriesArgs) => RenderSeriesResult;

/**
 * The keyed-dispatch registry each candle-engine instance owns (`renderSeries[type]` —
 * chart-render.ts). `undefined` is part of the value type: lookup of an unregistered type is
 * an expected miss the call site falls back from (`|| renderCandles`).
 */
export type RenderSeriesRegistry = Record<string, RenderSeriesFn | undefined>;

/**
 * The registry keys reserved so far — string-literal keys + bracket access keep the dispatch
 * mangle-safe by construction; this list is the allowlist feed for the gated mangleProps
 * end-step (docs/DESIGN-foundation.md enforcement). Grows one literal per shipped type.
 */
// NB deliberately WITHOUT 'line'/'area': this list is scoped to the SVG-era `renderSeries` registry
// (its invariant — pinned in representation.test — is "every reserved key IS registered on every
// engine"), and non-candle types never get an SVG series emitter (empty `.candles`, chrome-only —
// DESIGN-display §2.3). The GPU registry's ids are mangle-safe by construction (string-literal ids
// through registerRepresentation + bracket access in pickRepresentation).
export const RENDER_SERIES_RESERVED = Object.freeze(['candle'] as const);

/**
 * Resolve the series renderer for a render pass: keyed registry dispatch with the `'candle'`
 * default + the verbatim-candle fallback (an engine without the registry, or an unregistered
 * type id, renders candles — a mid-frame render never throws on a bad type). This IS the
 * call-site semantics (src/chart/render.ts), extracted pure so the dispatch itself is
 * unit-gated — the goldens only ever exercise the default path, so a dropped `|| 'candle'`
 * default or a dropped registry guard would be invisible to them.
 */
export function pickSeriesRenderer(
  engine: { renderSeries?: RenderSeriesRegistry | undefined; renderCandles: RenderSeriesFn },
  seriesType?: string,
): RenderSeriesFn {
  return (engine.renderSeries && engine.renderSeries[seriesType || 'candle']) || engine.renderCandles;
}

// ── PrimitivePack structural validation (the schema guard the golden pins) ───────────────────

/** The exact top-level pack field set — a renamed/added field fails the structural golden. */
export const PACK_FIELDS = Object.freeze(['kind', 'pipelineKey', 'instances', 'buffers', 'dirty', 'uniforms', 'z'] as const);
/** The exact buffer slots. */
export const PACK_BUFFER_SLOTS = Object.freeze(['vertex', 'instance', 'index'] as const);
/** The uniforms every pack must carry — the §4 rebase origins only (style scalars are per-kernel). */
export const PACK_UNIFORMS_REQUIRED = Object.freeze(['vOrigin', 'packOrigin'] as const);

// Set-membership with the narrowing captured once (the single widening upcast lives here).
const inSet = <T extends string>(set: readonly T[], v: unknown): v is T =>
  typeof v === 'string' && (set as readonly string[]).includes(v);
const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

const isPackBuffer = (v: unknown): v is PackBuffer => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const b = v as Record<string, unknown>;
  const keys = Object.keys(b);
  if (keys.length !== 2 || !('gpu' in b) || !('shadow' in b)) return false;
  if (b.gpu !== null && typeof b.gpu !== 'object') return false;   // a GPUBuffer handle is opaque-object; node never holds one
  return ArrayBuffer.isView(b.shadow);
};

const isPackBuffers = (v: unknown): v is PackBuffers => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const b = v as Record<string, unknown>;
  for (const k of Object.keys(b)) {
    if (!inSet(PACK_BUFFER_SLOTS, k) || !isPackBuffer(b[k])) return false;
  }
  return true;
};

const isPackDirty = (v: unknown): v is PackDirty => {
  if (v === null || v === 'all') return true;
  if (typeof v !== 'object' || Array.isArray(v)) return false;
  const d = v as Record<string, unknown>;
  if (Object.keys(d).length !== 2) return false;
  return isFiniteNumber(d.start) && Number.isInteger(d.start) && d.start >= 0
    && isFiniteNumber(d.end) && Number.isInteger(d.end) && d.end >= d.start;
};

const isPackUniforms = (v: unknown): v is PackUniforms => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const u = v as Record<string, unknown>;
  for (const req of PACK_UNIFORMS_REQUIRED) if (!(req in u)) return false;
  for (const k of Object.keys(u)) if (!isFiniteNumber(u[k])) return false;
  return true;
};

/**
 * Strict structural check of a PrimitivePack (the §5 schema, CLOSED: unknown top-level fields
 * reject — that is what freezes the schema). Pure + node-safe (no GPU API touched): the golden
 * suite drives it over the candle-shaped baseline + a corruption matrix, and DP-2's real candle
 * pack must pass the SAME predicate. CROSS-FIELD invariants (e.g. instances>0 ⇒ an instance
 * buffer) are deliberately ABSENT: they are kernel-dependent (a ribbon draws 1 instance off a
 * vertex stream; a grid computes in-shader with no buffers at all) — §5 pins the STRUCTURE,
 * DP-2 pins per-kernel semantics.
 */
export function validatePrimitivePack(p: unknown): p is PrimitivePack {
  if (typeof p !== 'object' || p === null || Array.isArray(p)) return false;
  const r = p as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!inSet(PACK_FIELDS, k)) return false;
  if (!inSet(PACK_KINDS, r.kind)) return false;
  if (typeof r.pipelineKey !== 'string' || r.pipelineKey.length === 0) return false;
  if (!isFiniteNumber(r.instances) || !Number.isInteger(r.instances) || r.instances < 0) return false;
  if (!isPackBuffers(r.buffers)) return false;
  if (!isPackDirty(r.dirty)) return false;
  if (!isPackUniforms(r.uniforms)) return false;
  if ('z' in r && !isFiniteNumber(r.z)) return false;
  return true;
}
