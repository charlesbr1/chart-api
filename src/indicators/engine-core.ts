// src/indicators/engine-core.ts — the PURE indicator compute engine (Phase 5, Step B).
//
// Owns the resident OHLCV + the sparse checkpoint store, and serves the host's windowed pull
// `values(ids, a, b)` by REPLAYING recursive indicators from the nearest checkpoint ≤ a and
// RE-SEEDING windowed indicators from resident OHLCV. It is transport-agnostic: the SAME object
// runs main-thread (the synchronous fallback AND the equivalence oracle — it must match
// `precomputeIndicators` byte-for-byte) and inside the Worker (engine-worker.ts wraps `handle`).
//
// ── Equivalence contract (the gate) ──
// `engine.values([0, n-1])` === `precomputeIndicators(bars) → IND[instSeriesKey(key, name)]`, byte-for-byte,
// per series. Recursive replays reuse the Step-A steppers (bit-identical to the batch lib); windowed re-seeds
// reproduce the batch INDEX ARITHMETIC verbatim; and any type WITHOUT a live form is served by a BATCH
// FALLBACK (`def.compute(cols, cfg)` sliced) — which IS precomputeIndicators' compute, so the engine serves
// EVERY non-passthrough registry type with one uniform pull and goldens stay byte-stable by construction.
// The engine does NOT write IND (the games keep their own path; no dual-writer race).
//
// ── Resident columns (mirror buildCols, precompute.js:37-45) ──
// open/high/low/volume = the f64 store columns (read-only); close = an f32 EXTRACTION (closeF32) — every
// price-input recursive seed AND windowed re-seed reads closeF32, never the f64 c, or ema/macd/cmf drift at
// the f32-rounding bit. timeAt (optional) is threaded to session-anchored types. cfg is pre-clamped via
// clampCfg(def, cfg) exactly as precompute does.
//
// ── Class coverage ──
// recursive f64 (ema/dema/macd), f32-carry (mcginley), 2-lane (rsi), multi-input (atr = smma∘TR1), cumulative
// (obv), windowed (sma/cmf/vortex/bollinger). The descriptor's `advance(sp, state, bundle, i)` is the uniform
// input-extraction hook (a recursive step may read 1–3 resident scalars per bar); `outputs` are the registry
// series names (decoupled from the stepper's internal field names).

import { CheckpointStore } from './engine/checkpoint-store.ts';
import {
  emaStepper, demaStepper, mcginleyStepper, macdStepper, smmaStepper, rsiStepper, obvStepper,
  smaWindowed, cmfWindowed, vortexWindowed, bollingerWindowed,
} from './lib/live/steppers.ts';
import type { Stepper } from './lib/live/stepper.ts';
import { trueRange1 } from './lib/live/cols.ts';
import { instSeriesKey } from './instances.ts';
import { INDICATOR_REGISTRY } from './registry.ts';
import { clampCfg } from './param-bounds.ts';

const TAIL_CAP = 1100;   // live-region headroom (matches live.js TAIL_CAP — ≈92h of 5m, covers a 1d bucket)

// resident input extractors (a recursive step's scalar inputs come from the bundle).
const close = (b: any, i: number) => b.closeF32[i];
const closePrev = (b: any, i: number) => (i > 0 ? b.closeF32[i - 1] : NaN);
const volAt = (b: any, i: number) => (b.volume ? b.volume[i] : NaN);

// descriptor factories. REC = checkpointed (recursive/cumulative); WIN = re-seeded windowed.
const REC = (outputs: any, make: any, advance: any) => ({ kind: 'recursive', outputs, make, advance });
const WIN = (form: any) => ({ kind: 'windowed', outputs: form.outputs, form });

// LIVE_OF[type] → the efficient O(K+window) live form. Output names MATCH the registry series names
// (so instSeriesKey aligns with IND). Types absent here are served by the batch fallback (descFor).
const LIVE_OF: Record<string, any> = {
  ema: REC(['ema'], (c: any) => emaStepper(c.period), (sp: Stepper, st: any, b: any, i: number) => sp.step(st, close(b, i))),
  dema: REC(['dema'], (c: any) => demaStepper(c.period), (sp: Stepper, st: any, b: any, i: number) => sp.step(st, close(b, i))),
  mcginley: REC(['mcginley'], (c: any) => mcginleyStepper(c.period), (sp: Stepper, st: any, b: any, i: number) => sp.step(st, close(b, i))),
  macd: REC(['macd', 'signal', 'hist'], (c: any) => macdStepper(c.fast, c.slow, c.signal), (sp: Stepper, st: any, b: any, i: number) => sp.step(st, close(b, i))),
  rsi: REC(['rsi'], (c: any) => rsiStepper(c.period), (sp: Stepper, st: any, b: any, i: number) => sp.step(st, close(b, i), closePrev(b, i))),
  // atr = smma(trueRange) — the batch materializes TR as a Float32Array BEFORE smma reads it, so the TR1
  // scalar MUST be f32-rounded here (the same f32 seam as the composites; the equivalence gate caught this).
  atr: REC(['atr'], (c: any) => smmaStepper(c.period), (sp: Stepper, st: any, b: any, i: number) => sp.step(st, Math.fround(trueRange1(b.high[i], b.low[i], closePrev(b, i))))),
  obv: REC(['obv'], () => obvStepper(), (sp: Stepper, st: any, b: any, i: number) => sp.step(st, close(b, i), closePrev(b, i), volAt(b, i))),
  sma: WIN(smaWindowed),
  cmf: WIN(cmfWindowed),
  vortex: WIN(vortexWindowed),
  bollinger: WIN(bollingerWindowed),
};

// the descriptor for a registry type: its live form, or a BATCH fallback (def.compute → slice). null for an
// unknown / passthrough type (vol is rendered straight from the source column — never served by the engine).
function descFor(type: string) {
  if (LIVE_OF[type]) return LIVE_OF[type];
  const def = INDICATOR_REGISTRY[type];
  if (!def || def.passthrough) return null;
  // defs enregistrés au runtime (flux étape-6) : un descripteur REC porté par le def
  // lui-même — make(cfg) peut rendre NULL (« module wasm pas prêt pour cette cfg ») et
  // l'instance retombe alors en batch (coldCompute skip + values fallback ci-dessous)
  if (def.live && def.live.kind === 'recursive') return { ...def.live, def };
  return { kind: 'batch', outputs: def.series.map((s: any) => s.name), def };
}

/** Can the engine serve this registry type (live OR batch fallback)? Passthrough/unknown → false. */
export const ENGINE_SUPPORTS = (type: string) => descFor(type) !== null;

/** Does this type read cols.timeAt (session-anchored pivots) OR declare def.inThread (a def registered
 *  at runtime on the MAIN THREAD only — e.g. flux:* whose compute closes over a live DAG — that the
 *  Worker's registry doesn't contain)? Such types MUST be computed in-thread (the Worker can't receive
 *  the timeAt function / the def) — the host client routes them through the sync engine. */
export const NEEDS_TIMEAT = (type: string) => { const def = INDICATOR_REGISTRY[type]; return !!(def && (def.sessionAnchored || def.inThread)); };

/** Registration sequence of a RUNTIME-registered def (flux hot-swap), 0 for static defs. The
 *  engine-client's setInstances SIGNATURE includes it: a def REPLACED under the SAME
 *  (key, type, cfg) — the flux editor's live re-register — was INVISIBLE to the mirror diff,
 *  so the core kept the OLD descriptor and served the PREVIOUS script's columns (probe P2). */
export const REG_SEQ_OF = (type: string) => { const def = INDICATOR_REGISTRY[type]; return def && typeof def.__regSeq === 'number' ? def.__regSeq : 0; };

/**
 * Create a pure engine instance. Stateful (one asset:tf bundle + a per-instance store). `handle(msg)` is the
 * worker dispatch; the named methods are the direct (sync / test) API. K = checkpoint stride (1024 in prod).
 */
export function createEngineCore({ K = 1024 } = {}) {
  let bundle: any = null;
  const insts = new Map<string, { type: string; cfg: any; cfgKey: string; desc: any }>();
  let gen = -1;

  // pre-clamp cfg exactly as precompute does (def.params bounds) → engine and batch see identical cfg.
  function cfgFor(type: string, cfg: any) { const def = INDICATOR_REGISTRY[type]; return def ? clampCfg(def, cfg) : cfg; }
  // grow the reused carry scratch to fit the widest stepper (the only per-asset alloc beyond the store buffers).
  function ensureScratch(W: number) { if (W > bundle.scratch.length) bundle.scratch = new Float64Array(W); }

  // cold-compute a recursive instance's checkpoints over committed history: snapshot the carry RIGHT BEFORE
  // bar c*K (slot c resumes AT bar c*K). Windowed/batch store nothing. O(n) per recursive instance.
  function coldCompute(key: string, inst: any) {
    if (inst.desc.kind !== 'recursive' || !bundle) return;
    // le 2e arg (n courant) est ADDITIF et IGNORÉ par le make flux depuis S4-P2 (il
    // dimensionnait la capacité par l'historique — la compile géante que le régime
    // fenêtré supprime) ; sans 3e arg `need`, le make flux rend le plus petit slot prêt.
    const sp = inst.desc.make(inst.cfg, bundle.n), advance = inst.desc.advance;
    if (!sp) return; // make null (flux : module pas prêt) → pas de checkpoints, values() servira en batch
    ensureScratch(sp.stateWidth);
    const rec = bundle.store.alloc(key, sp.stateWidth);
    const state = sp.seed0();
    const store = bundle.store, n = store.committedN, scratch = bundle.scratch;
    // #12(d) câblage warmupRange (flux É6) : nourrissage PAR PLAGE entre frontières K —
    // le descripteur peut exposer feedRange(sp, st, b, i0, i1) → index atteint (i1 = chunk
    // pris en un passage wasm ; i0 = non-applicable ⇒ retombée PAR-BARRE, chemin natif
    // historique inchangé). Les chunks s'ARRÊTENT à chaque frontière K : le snapshot y est
    // pris exactement comme avant (mêmes barres, mêmes octets — parité loi É6).
    const feedRange = inst.desc.feedRange;
    for (let i = 0; i < n; ) {
      if (i % K === 0) { sp.snapshot(state, scratch, 0); store.put(rec, i / K, scratch, i, sp.isWarm(state)); }
      if (feedRange) {
        const stop = Math.min(n, i - (i % K) + K); // prochaine frontière K (ou fin) — densité PINÉE par le jumeau (M-WR4)
        const j = feedRange(sp, state, bundle, i, stop);
        if (j > i) { i = j; continue; }
      }
      // S4-P2 : 5e arg emit=false — le coldCompute NOURRIT (il ne lit jamais de sorties).
      // Un stepper natif (4 args) l'ignore ; l'adaptateur flux avance l'état SEUL (warmup,
      // aucune écriture colonne ⇒ aucune borne de capacité : le petit bucket marche tout
      // l'historique).
      advance(sp, state, bundle, i, false);
      i++;
    }
  }

  // (re)derive the LOGICAL-length views the forms read (subarrays of the headroom raw arrays). Cheap (views,
  // no copy) — re-run on every tick when bundle.n grows. closeF32 is the f32 extraction (= buildCols.close).
  function viewBundle(b: any) {
    const n = b.n, r = b.raw;
    b.high = r.h.subarray(0, n); b.low = r.l.subarray(0, n); b.closeF32 = r.closeF32.subarray(0, n);
    b.volume = r.vol ? r.vol.subarray(0, n) : null;
    b.cols = { open: r.o.subarray(0, n), high: b.high, low: b.low, close: b.closeF32, volume: b.volume, timeAt: b.timeAt, length: n };
    touch(b);
  }

  // RÉVISION des colonnes (étape 6) : cols.rev bumpé à CHAQUE mutation du bundle — le
  // cache de run partagé des defs flux (indicator.ts runFor) est OPT-IN par cette
  // discipline (l'identité d'objet ne suffit pas : un tick live écrit DANS les vues).
  function touch(b: any) {
    b.rev = (b.rev ?? 0) + 1;
    if (b.cols) b.cols.rev = b.rev;
  }

  // Load the committed series (history). `committedN` (default n) = the STABLE prefix that gets checkpointed;
  // bars [committedN, n) are the LIVE region (the still-open seam + forming buckets), never checkpointed —
  // tick() extends/replaces it and values() replays it fresh from the last committed checkpoint. Raw columns
  // are allocated with TAIL_CAP headroom so tick() appends without realloc; the committed+live span is copied
  // in (never aliased — the host's live store mutates its columns in place).
  function setSeries(msg: any) {
    gen = msg.gen;
    const n = msg.c.length;
    const committedN = Number.isInteger(msg.committedN) ? Math.min(Math.max(0, msg.committedN), n) : n;
    const cap = Math.max(committedN + TAIL_CAP, n);
    const o = new Float64Array(cap), h = new Float64Array(cap), l = new Float64Array(cap), closeF32 = new Float32Array(cap);
    o.set(msg.o.subarray(0, n)); h.set(msg.h.subarray(0, n)); l.set(msg.l.subarray(0, n));
    for (let i = 0; i < n; i++) closeF32[i] = msg.c[i];   // f32 extraction (precompute.js:42-43)
    let vol = null;
    if (msg.vol) { vol = new Float64Array(cap); vol.set(msg.vol.subarray(0, n)); }
    bundle = {
      asset: msg.asset, tf: msg.tf, baseGen: msg.gen, n, committedN, cap,
      raw: { o, h, l, closeF32, vol }, timeAt: msg.timeAt || null,
      store: new CheckpointStore(committedN, K), scratch: new Float64Array(8),
    };
    viewBundle(bundle);
    for (const [key, inst] of insts) coldCompute(key, inst);   // re-cold-compute existing recursive instances (over [0, committedN))
    return { gen, ok: true, n };
  }

  // LIVE tick: extend (or replace) the live region [committedN, n). Zero checkpoint work — values() replays
  // the bounded live region from the last committed checkpoint. `replace` overwrites the forming last bar
  // (live.js same-bucket replace + seam completion); else appends a new live bucket. O(1) per bar.
  function tick(msg: any) {
    if (!bundle || msg.gen !== gen) return { gen: msg.gen, ok: false };
    const bar = msg.bar, r = bundle.raw;
    let idx = msg.replace ? bundle.n - 1 : bundle.n;
    // committedN = the FIRST LIVE bar (bars [0, committedN) are committed/checkpointed; the seam = committedN−1
    // is the last committed bar and is NEVER live-mutated). The B.3 host MUST pass committedN = histLen − 1 so
    // live.js's still-open seam bar becomes the first live bar (design §9 / checkpoint-store.js header).
    if (idx < bundle.committedN) idx = bundle.committedN;        // the live region starts at committedN — never overwrite committed history
    if (idx >= bundle.cap) {                                     // headroom exhausted (host normally re-commits first) → grow
      const cap = idx + TAIL_CAP;
      for (const k of ['o', 'h', 'l', 'closeF32']) { const old = r[k]; const next = new (old.constructor)(cap); next.set(old); r[k] = next; }
      if (r.vol) { const next = new Float64Array(cap); next.set(r.vol); r.vol = next; }
      bundle.cap = cap;
    }
    r.o[idx] = bar.o; r.h[idx] = bar.h; r.l[idx] = bar.l; r.closeF32[idx] = Math.fround(bar.c);
    if (r.vol) r.vol[idx] = (bar.v != null ? bar.v : NaN);
    if (idx + 1 > bundle.n) { bundle.n = idx + 1; viewBundle(bundle); }   // re-derive views only when n GROWS; a same-bucket replace writes in place (views stay valid) — zero-alloc on the common live tick
    else touch(bundle);   // écriture IN-PLACE : les vues ne bougent pas mais leur CONTENU si — rev++ (cache de run flux)
    return { gen, ok: true, n: bundle.n };
  }

  // LIVE re-sync (the incremental forming-tick update): overwrite the WHOLE live region [committedN, n) from the
  // msg's live-region slice, KEEPING the committed checkpoints [0, committedN). Cost O(live-region ≤ TAIL_CAP) —
  // NO committed re-cold-compute (unlike setSeries, which re-checkpoints [0, committedN) every call). The CALLER
  // GUARANTEES the contract: the committed history [0, committedN) is UNCHANGED since the last setSeries/setLive
  // (live.js only ever rewrites [committedN, n) — the seam + forming buckets — never the committed prefix), so the
  // committed checkpoints stay valid and values() replays the freshly-overwritten live region from the last
  // committed checkpoint. Interior-revision-safe over the entire live region (the reason this is NOT tick(n−1):
  // a worker re-snapshot can revise an INTERIOR live bucket < n−1 while keeping the shape — B.2b review). msg = {
  // gen, committedN, n, o,h,l,c,vol } where o/h/l/c(/vol) are the LIVE SLICE [committedN, n) (length n−committedN):
  // the client passes subarray VIEWS in-thread (zero-copy) and transferred COPIES to the worker (same shape both
  // sides → ONE byte-identical path). Returns ok:false WITHOUT mutating on a gen/committedN mismatch (a stale
  // post after an asset switch, or a contract violation) — the caller must setSeries instead.
  function setLive(msg: any) {
    if (!bundle || msg.gen !== gen) return { gen: msg.gen, ok: false };
    const committedN = bundle.committedN;
    if (msg.committedN !== committedN) return { gen, ok: false };   // CONTRACT: the committed frontier must match — else the kept checkpoints would be wrong → fall back to setSeries
    const n = Math.max(committedN, msg.n | 0);
    const live = n - committedN;
    const r = bundle.raw;
    if (n > bundle.cap) {                                           // the live region outgrew the headroom → realloc, PRESERVING the committed prefix [0, committedN) verbatim (the stale live tail is dropped — fully overwritten below)
      const cap = n + TAIL_CAP;
      for (const k of ['o', 'h', 'l', 'closeF32']) { const old = r[k]; const next = new (old.constructor)(cap); next.set(old.subarray(0, committedN)); r[k] = next; }
      if (r.vol) { const next = new Float64Array(cap); next.set(r.vol.subarray(0, committedN)); r.vol = next; }
      bundle.cap = cap;
    }
    const mo = msg.o, mh = msg.h, ml = msg.l, mc = msg.c, mv = msg.vol;
    for (let j = 0; j < live; j++) {                               // overwrite the live region from the slice (j=0 ⇒ the seam bar committedN)
      const i = committedN + j;
      r.o[i] = mo[j]; r.h[i] = mh[j]; r.l[i] = ml[j]; r.closeF32[i] = mc[j];   // closeF32 (Float32Array) assignment auto-f32-rounds — identical to setSeries' closeF32[i] = msg.c[i]
      if (r.vol) r.vol[i] = (mv && mv[j] != null) ? mv[j] : NaN;
    }
    if (bundle.n !== n) { bundle.n = n; viewBundle(bundle); }      // re-derive the logical-length views only when n CHANGES (a same-shape forming tick keeps n → writes land in the existing views)
    else touch(bundle);   // même forme : contenu réécrit in-place — rev++ (cache de run flux)
    return { gen, ok: true, n };
  }

  // idempotent mirror of the visible instance list. New/changed instances cold-compute; dropped ones free.
  function setInstances(msg: any) {
    gen = msg.gen;
    const seen = new Set<string>();
    for (const spec of msg.specs) {
      const desc = descFor(spec.type);
      if (!desc) continue;                                  // passthrough / unknown → host renders it directly
      seen.add(spec.key);
      const cfg = cfgFor(spec.type, spec.cfg);
      // cfgKey inclut REG_SEQ_OF : un def RE-REGISTRÉ sous le même type (hot-reload flux)
      // doit re-résoudre son descripteur — sans le seq, l'ancien desc servait l'ancien script
      const cfgKey = spec.type + ':' + REG_SEQ_OF(spec.type) + ':' + JSON.stringify(cfg);
      const prev = insts.get(spec.key);
      if (prev && prev.cfgKey === cfgKey) continue;          // unchanged
      const inst = { type: spec.type, cfg, cfgKey, desc };
      insts.set(spec.key, inst);
      if (bundle) { bundle.store.free(spec.key); coldCompute(spec.key, inst); }
    }
    for (const key of [...insts.keys()]) if (!seen.has(key)) { insts.delete(key); if (bundle) bundle.store.free(key); }
    return { gen, ok: true };
  }

  // serve the visible window [a,b] for the requested keys. Returns { cols, transfer }: cols keyed by
  // instSeriesKey(key, seriesName), each a FRESH Float32Array(b-a+1) — fresh per pull (the host mip WeakMap is
  // keyed on array identity → a reused buffer returns a stale mip) and the transfer payload. a/b in-bounds.
  function values(msg: any) {
    const { ids, a, b } = msg;
    if (!bundle || msg.gen !== gen) return { gen: msg.gen, reqId: msg.reqId, cols: null as Record<string, Float32Array> | null, transfer: [] as ArrayBufferLike[] };
    const cols: Record<string, Float32Array> = {}, transfer: ArrayBufferLike[] = [], len = b - a + 1;
    for (const key of ids) {
      const inst = insts.get(key);
      if (!inst) continue;
      const desc = inst.desc;
      if (desc.kind === 'windowed') {
        const out = desc.form.seedWindow(bundle.cols, a, b, inst.cfg);          // { [name]: Float32Array(len) }
        for (const name in out) { const k = instSeriesKey(key, name); cols[k] = out[name]; transfer.push(out[name].buffer); }
        continue;
      }
      if (desc.kind === 'batch') {
        const full = desc.def.compute(bundle.cols, inst.cfg);                   // full { [name]: Float32Array(n) } = precompute's compute
        for (const name in full) { const sl = full[name].slice(a, b + 1); const k = instSeriesKey(key, name); cols[k] = sl; transfer.push(sl.buffer); }
        continue;
      }
      // recursive / cumulative replay from the nearest checkpoint ≤ a
      // S4-P2 : make reçoit le BESOIN D'ÉMISSION (la longueur de fenêtre) en 3e arg — un
      // stepper flux dimensionne son module par la FENÊTRE (jamais par l'historique) ; les
      // makes natifs (1-2 args) l'ignorent.
      const sp = desc.make(inst.cfg, bundle.n, b - a + 1), advance = desc.advance, outNames = desc.outputs, single = outNames.length === 1;
      if (!sp) { // make null (flux : module pas prêt pour CETTE cfg) → batch pour CETTE instance — mêmes octets par I7, upgrade invisible au prochain pull
        const def = desc.def ?? INDICATOR_REGISTRY[inst.type];
        if (!def) continue;
        const full = def.compute(bundle.cols, inst.cfg);
        for (const name in full) { const sl = full[name].slice(a, b + 1); const k2 = instSeriesKey(key, name); cols[k2] = sl; transfer.push(sl.buffer); }
        continue;
      }
      ensureScratch(sp.stateWidth);
      let rec = bundle.store.get(key);
      const c = rec ? bundle.store.nearest(rec, a) : -1;
      let state, startBar;
      if (c < 0) { state = sp.seed0(); startBar = 0; }
      else { bundle.store.load(rec, c, bundle.scratch); state = sp.restore(bundle.scratch, 0); startBar = bundle.store.barAt(rec, c); }
      // S4-P2 — persistance PARESSEUSE au cold-seed (revue design F1) : quand le replay part
      // de 0 SANS checkpoint utilisable, il marche déjà tout l'historique — on persiste ce
      // qu'il marche (la discipline exacte de coldCompute : snapshot AVANT la barre c·K,
      // préfixe committed seul). Ça clôt le flux de chargement courant : setInstances a
      // tourné PENDANT la compile du module (make null ⇒ aucun rec) et rien ne rejoue
      // coldCompute au ready — le premier render d'après paie la marche une fois et la
      // PERSISTE ; les pulls suivants repartent du checkpoint. Générique (un natif dans le
      // même ordre en profite) et idempotent (un coldCompute ultérieur ré-alloue/écrase).
      // persist SEULEMENT quand AUCUN record n'existe (revue P2 passe-2, HIGH) : le vrai cas
      // froid F1 (flux compilé après setInstances — coldCompute n'a rien bâti). Un rec PRÉSENT
      // avec nearest=-1 = le préfixe warm-up d'un NATIF (slot0 non-warm, validFrom>0) : ses
      // checkpoints committed sont DÉJÀ complets — re-persister serait redondant, et la marche
      // prolongée walkEnd transformerait chaque pull near-start en O(committedN) (mesuré :
      // 200k advances/frame sur ema@200k barres). rec présent ⇒ cold-seed borné par b, comme
      // avant S4-P2.
      const persist = c < 0 && !rec;
      if (persist) rec = bundle.store.alloc(key, sp.stateWidth);
      const outs: Record<string, Float32Array> = {};
      for (const name of outNames) outs[name] = new Float32Array(len);
      // borne de la marche : au cold-seed on POURSUIT le nourrissage au-delà de b jusqu'à
      // committedN (revue P2 passe-1) — sinon seuls [0, b] seraient persistés et un pan
      // vers la DROITE re-marcherait l'historique à chaque pull jusqu'au prochain
      // coldCompute. Le coût est celui que le design promettait déjà (UNE marche complète) ;
      // les barres au-delà de b sont nourries-seules (emit=false), jamais lues.
      const walkEnd = persist ? Math.max(b, bundle.committedN - 1) : b;
      // #12(d) : nourrissage PAR PLAGE des segments HORS-FENÊTRE ([startBar, a) et (b,
      // walkEnd]) — chunks bornés à la prochaine frontière K ET à la fenêtre d'émission
      // (les barres [a, b] restent PAR-BARRE : elles émettent). Natifs : feedRange
      // undefined ⇒ boucle historique inchangée.
      const feedRange = inst.desc.feedRange;
      for (let i = startBar; i <= walkEnd; ) {
        if (persist && i % K === 0 && i < bundle.committedN) { sp.snapshot(state, bundle.scratch, 0); bundle.store.put(rec, i / K, bundle.scratch, i, sp.isWarm(state)); }
        if (feedRange && (i < a || i > b)) {
          const nextK = i - (i % K) + K;
          const stop = Math.min(walkEnd + 1, nextK, i < a ? a : walkEnd + 1);
          const j = feedRange(sp, state, bundle, i, stop);
          if (j > i) { i = j; continue; }
        }
        // S4-P2 : emit = i ≥ a — les barres < a NOURRISSENT (flux : warmup, état seul),
        // la fenêtre ÉMET (flux : beginWindow puis advance+current). Les steppers natifs
        // (4 args) ignorent le flag — nourrir EST avancer pour eux.
        const ret = advance(sp, state, bundle, i, i >= a && i <= b);
        if (i >= a && i <= b) {
          if (single) outs[outNames[0]][i - a] = ret;
          else for (const name of outNames) outs[name][i - a] = state[name];
        }
        i++;
      }
      for (const name of outNames) { const k = instSeriesKey(key, name); cols[k] = outs[name]; transfer.push(outs[name].buffer); }
    }
    return { type: 'values', gen: msg.gen, reqId: msg.reqId, cols, transfer };   // `type` so the host distinguishes values from setSeries/setInstances acks (SF-2)
  }

  // Worker dispatch: returns { reply, transfer }. Direct callers use the named methods.
  function handle(msg: any) {
    switch (msg.type) {
      case 'setSeries': return { reply: setSeries(msg), transfer: [] as ArrayBufferLike[] };
      case 'setInstances': return { reply: setInstances(msg), transfer: [] as ArrayBufferLike[] };
      case 'values': { const r: Omit<ReturnType<typeof values>, 'transfer'> & { transfer?: ArrayBufferLike[] } = values(msg); const t = r.transfer; delete r.transfer; return { reply: r, transfer: t }; }
      case 'tick': return { reply: tick(msg), transfer: [] as ArrayBufferLike[] };
      case 'setLive': return { reply: setLive(msg), transfer: [] as ArrayBufferLike[] };
      default: return { reply: { gen: msg.gen, error: 'unknown message type ' + msg.type }, transfer: [] as ArrayBufferLike[] };
    }
  }

  return {
    handle, setSeries, setInstances, values, tick, setLive,
    _bundle: () => bundle, _insts: () => insts, _gen: () => gen,
  };
}
