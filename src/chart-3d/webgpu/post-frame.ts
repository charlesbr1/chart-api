// src/chart-3d/webgpu/post-frame.ts — the MAIN-thread PRODUCER's serializer (drop-SVG PHASE A3c-3). Turns a `GpuFrame`
// (the plain data `drawFrame` consumes) into a `ToWorker` message + its transfer list for the per-page render worker
// (render-worker.ts). Two shapes mirror the producer's two draw sites:
//   • frameMessage  (= renderFull's drawFrame, mode3d.ts ~892) → a HEAVY 'frame' that SEEDS the worker's residency cache
//   • redrawMessage (= redrawCamera's drawFrame, mode3d.ts ~1040) → a LIGHT 'redraw' that REUSES the resident cache
//
// It honours the three A3c-3 requirements the TypeScript types will NOT catch (each silently ships a regression):
//   (C1) a 'redraw' carries the live-tick FLOATS. mode3d's `mainUpload` is `{first,len}` only (renderLive mutated the
//        forming instance in `last.data` in place); the worker's cache is a SEPARATE copy, fed EXCLUSIVELY by these
//        floats. Omit them → every live chart's forming candle FREEZES. We post a right-sized COPY of just that one
//        instance (44 B) and transfer it — strictly better than the handoff's "subarray of last.data, un-transferred":
//        a subarray rides structuredClone, which copies the WHOLE oversized last.data buffer EVERY tick; the copy is
//        44 B + zero-copy, and (being our own buffer, not a view into last.data) is safe to transfer.
//   (C2) a 'frame' posts a right-sized COPY of the candle data (`slice(0, count*INSTANCE_FLOATS)`) and TRANSFERS that
//        copy (zero-copy), NEVER `last.data` itself — `last.data === fullOut` is oversized reused scratch the main
//        thread keeps for the next live-tick + the morph `.slice`. The overlays + panes ride structuredClone (NOT
//        transferred): they're reused main-side via `lastOverlays`/`lastPaneDraws`, and a 'frame' MUST carry dirty=true
//        packs (renderFull re-packs fresh) so the worker uploads them to its own buffers.
//
// PURE + node-testable (no DOM, no `self`, no real postMessage): the test feeds the produced `.msg` straight into the
// dependency-injected worker core and asserts it reconstructs the SAME GpuFrame `drawFrame` would have drawn.

import { INSTANCE_FLOATS } from '../../chart-render/instance-buffer.ts';
import { assertNeverMain, type GpuFrame } from './draw-frame.ts';
import type { ToWorker, ChartId, RedrawMain, RedrawPanes, RedrawCompareGeom, RedrawCore, CellPayload } from './worker-protocol.ts';

/** DP-4 — strip the heavy packs off a redraw's REUSED panes: only the per-pane GEOMETRY travels (the
 *  packs are RESIDENT worker-side, seeded by the last posted frame and matched by key+occurrence; the
 *  fresh `vp` remaps them with the SAME cached origins reusePaneDraws rebuilt it from). This kills BOTH
 *  steady-state costs the harness measured: the per-redraw structuredClone of every pane pack and the
 *  worker-side full re-upload of dirty-cloned packs.
 *  The discriminant is the pack's OWN dirty flag (seal pass-1b/1c findings): a REUSED pack was posted
 *  before (markPaneLanesClean set dirty=false after the post) — its bytes AND its bake-origins are what
 *  the resident copy holds, so geometry-only is exact. A FRESH pack (dirty ≠ false: redrawCamera
 *  re-collected it — the pixel-baked ribbon on any view move, every data-space pane on a slot change,
 *  where an auto-minmax pane's vOrigin moves with the view) MUST ride the wire: the resident copy's bytes
 *  or bake-origins are stale for the fresh vp. */
const redrawPanes = (p: GpuFrame['panes']): RedrawPanes => ({
  flat: p.flat, clip: p.clip, lineDepth: p.lineDepth,
  draws: p.draws.map((d) => (d.pack.dirty === false ? (({ pack: _pack, ...geom }) => geom)(d) : d)),
});

/** L3a — strip the heavy ratio-space packs off a redraw's compares: only the per-compare GEOMETRY ({key, vp})
 *  travels (the packs are RESIDENT worker-side, seeded by the last posted frame + matched by key; color/alpha
 *  are static per full frame ⇒ they ride the resident cache — only the vp is camera-fresh). Absent ⇒ absent
 *  (a no-compare redraw is byte-identical to the pre-L3a message). The DP-4 0-byte camera redraw for compares.
 *  UNLIKE panes there is no dirty-flag discriminant: a compare pack is re-collected only by renderFull (a data
 *  change / add-remove) which always posts a full 'frame' first — so every redraw is safely geometry-only. */
const redrawCompares = (compares: GpuFrame['compares']): RedrawCompareGeom[] | undefined =>
  compares && compares.map((c) => ({ key: c.key, vp: c.vp }));

/** The canvas sizing every render message carries (the worker owns surface.resize, so cw/ch/dpr travel WITH the frame). */
export type PostSize = { cw: number; ch: number; dpr: number };
/** A constructed message + the ArrayBuffers to hand to postMessage's transfer list (move, not copy). */
export type Posted = { msg: ToWorker; transfer: Transferable[] };

/** P6 S3 — the seed-frame right-sizing CORE (frameMessage minus its envelope): builds the worker-bound
 *  GpuFrame (main-pack data RIGHT-SIZED per kind + copied → transferable; overlays/panes ride
 *  structuredClone, dirty=true so the worker seeds its residents) + the transfer list. Shared by the
 *  legacy 'frame' message AND a 'cells' seed payload — the C2 discipline lives HERE, once. */
export function seedFrame(f: GpuFrame): { frame: GpuFrame; transfer: Transferable[] } {
  const m = f.main;
  switch (m.kind) {
    case 'prism': {
      const n = Math.max(0, (m.count | 0) * INSTANCE_FLOATS);
      const data = m.data.slice(0, n);                                      // a right-sized COPY (slice always copies) → safe to transfer; main keeps f.main.data (=== last.data) intact for the next live-tick + the morph
      return { frame: { ...f, main: { ...m, data, upload: undefined } }, transfer: [data.buffer] };
    }
    case 'ribbon': {
      const n = Math.max(0, (m.count | 0) * 6);                             // 6 floats per pair instance (LINE_SEGMENT_FLOATS)
      const data = m.data.slice(0, n);
      const transfer: Transferable[] = [data.buffer];
      // P4.3 AREA: the band fill right-sizes at ITS stride (18 floats/quad) and transfers its own copy
      let fill: Extract<GpuFrame['main'], { kind: 'ribbon' }>['fill'];
      if (m.fill) {
        const fillData = m.fill.data.slice(0, Math.max(0, (m.fill.count | 0) * 18));
        fill = { ...m.fill, data: fillData, upload: undefined };
        transfer.push(fillData.buffer);
      }
      // V2-1: the steady dash's arc stream right-sizes at ITS stride (4 floats/segment) + transfers its own copy
      let arc: Extract<GpuFrame['main'], { kind: 'ribbon' }>['arc'];
      if (m.arc) {
        const arcData = m.arc.data.slice(0, Math.max(0, (m.count | 0) * 4));
        arc = { data: arcData, total: m.arc.total };
        transfer.push(arcData.buffer);
      }
      return { frame: { ...f, main: { ...m, data, fill, arc, upload: undefined } }, transfer };
    }
    case 'quad': {
      // DP-3 T2.2 columns — right-size BOTH direction streams at the column stride (3 floats) + transfer each own copy;
      // halfW/upColor/downColor/depth ride the frame's main (structuredClone via {...m}) → the worker's seeded cache.
      const up = { data: m.up.data.slice(0, Math.max(0, (m.up.count | 0) * 3)), count: m.up.count };
      const down = { data: m.down.data.slice(0, Math.max(0, (m.down.count | 0) * 3)), count: m.down.count };
      return { frame: { ...f, main: { ...m, up, down, upload: undefined } }, transfer: [up.data.buffer, down.data.buffer] };
    }
    case 'pfglyph': {
      // DP-3 T4-P3 P&F marks — right-size BOTH cell streams at the column stride (3 floats) + transfer each own
      // copy; halfW/strokePx/upColor/downColor ride the frame's main (structuredClone) -> the worker's seeded cache.
      const x = { data: m.x.data.slice(0, Math.max(0, (m.x.count | 0) * 3)), count: m.x.count };
      const o = { data: m.o.data.slice(0, Math.max(0, (m.o.count | 0) * 3)), count: m.o.count };
      return { frame: { ...f, main: { ...m, x, o, upload: undefined } }, transfer: [x.data.buffer, o.data.buffer] };
    }
    case 'kagi': {
      // DP-3 Kagi — right-size BOTH slab streams at the segment stride (6 floats) + transfer each own copy.
      const thin = { data: m.thin.data.slice(0, Math.max(0, (m.thin.count | 0) * 6)), count: m.thin.count };
      const thick = { data: m.thick.data.slice(0, Math.max(0, (m.thick.count | 0) * 6)), count: m.thick.count };
      return { frame: { ...f, main: { ...m, thin, thick, upload: undefined } }, transfer: [thin.data.buffer, thick.data.buffer] };
    }
    default: return assertNeverMain((m as { kind: never }).kind);
  }
}

/** HEAVY seed (= renderFull). The full GpuFrame, but the main-pack data is RIGHT-SIZED + TRANSFERRED (C2); overlays/
 *  panes ride structuredClone (reused main-side). Right-sizing is PER-KIND (the stride is the kind's — prism =
 *  INSTANCE_FLOATS per candle instance; a P4.2 ribbon right-sizes by its segment stride). `upload` is meaningless on
 *  a fresh seed (the worker full-writes the slice into its buffer + caches it for the next redraw), so it is dropped.
 *  `epoch` = the main thread's current cache generation → the worker stamps it on the seeded cache (a later 'redraw'
 *  whose epoch differs is dropped). */
export function frameMessage(id: ChartId, sz: PostSize, f: GpuFrame, epoch: number): Posted {
  const { frame, transfer } = seedFrame(f);
  return { msg: { type: 'frame', id, cw: sz.cw, ch: sz.ch, dpr: sz.dpr, epoch, frame }, transfer };
}

/** P6 S3 — the redraw CORE serializer (redrawMessage minus its envelope): the kind-tagged `main` delta
 *  (C1: a live-tick {first,len} carries the mutated unit as a right-sized transferred COPY; 'skip'/
 *  undefined carries nothing) + the shared per-pass fields (panes geometry-only, lastPrice whole, compares
 *  geometry-only). Shared by the legacy 'redraw' message AND a 'cells' delta payload — the C1 discipline
 *  lives HERE, once. `spatial` is NOT part of the core (it rides each envelope). */
export function redrawCore(f: GpuFrame): { core: RedrawCore; transfer: Transferable[] } {
  const m = f.main;
  const transfer: Transferable[] = [];
  let main: RedrawMain;
  switch (m.kind) {
    case 'prism': {
      const cu = m.upload;
      let upload: Extract<RedrawMain, { kind: 'prism' }>['upload'];
      if (cu && typeof cu === 'object') {
        const floats = m.data.slice(cu.first, cu.first + cu.len);           // a right-sized COPY of just the forming instance (44 B own buffer) — last.data untouched, tiny structured-clone / zero-copy transfer
        upload = { first: cu.first, len: cu.len, floats };
        transfer.push(floats.buffer);
      } else {
        upload = cu;                                                        // 'skip' (reuse) or undefined
      }
      main = { kind: 'prism', viewport: m.viewport, widthMode: m.widthMode, upload };
      break;
    }
    case 'ribbon': {
      const cu = m.upload;
      let upload: Extract<RedrawMain, { kind: 'ribbon' }>['upload'];
      if (cu && typeof cu === 'object') {
        const floats = m.data.slice(cu.first, cu.first + cu.len);           // the trailing SEGMENT's 6 floats (24 B copy, transferred)
        upload = { first: cu.first, len: cu.len, floats };
        transfer.push(floats.buffer);
      } else {
        upload = cu;
      }
      // P4.3 AREA: the fill's own live partial rides the same C1 discipline (right-sized copy, transferred)
      let fillUpload: Extract<RedrawMain, { kind: 'ribbon' }>['fillUpload'];
      const fu = m.fill && m.fill.upload;
      if (fu && typeof fu === 'object' && m.fill) {
        const floats = m.fill.data.slice(fu.first, fu.first + fu.len);      // the trailing QUAD's 18 floats (72 B copy, transferred)
        fillUpload = { first: fu.first, len: fu.len, floats };
        transfer.push(floats.buffer);
      } else {
        fillUpload = fu;
      }
      main = { kind: 'ribbon', viewport: m.viewport, upload, fillUpload };  // halfW/color/lineAlpha + the fill's color/alpha ride the worker's SEEDED cache (static per full frame) — NB the prism's colors ride EVERY redraw's drawColors instead; the asymmetry is safe while mode3d's `colors` is activation-scoped, but a per-frame theme re-read would need the ribbon style to move onto the redraw too
      break;
    }
    case 'quad': {
      // DP-3 T2.2 columns — halfW rides EVERY redraw (zoom-dependent px-per-bar); the up/down streams + colours + depth
      // ride the seeded cache. columns full-render each tick ⇒ no live partial: normalise any (defensive) partial to
      // 'skip' (reuse the cached streams), so the worker never hits a data.set on a cache with no single `.data`.
      const cu = m.upload;
      main = { kind: 'quad', viewport: m.viewport, halfW: m.halfW, upload: (cu && typeof cu === 'object') ? 'skip' : cu };
      break;
    }
    case 'pfglyph': {
      // DP-3 T4-P3 P&F marks — halfW rides EVERY redraw (zoom-dependent px-per-bar); the X/O streams + colours
      // + strokePx ride the seeded cache. Marks full-render each tick => normalise any partial to 'skip'.
      const cu = m.upload;
      main = { kind: 'pfglyph', viewport: m.viewport, halfW: m.halfW, upload: (cu && typeof cu === 'object') ? 'skip' : cu };
      break;
    }
    case 'kagi': {
      // DP-3 Kagi — the half-widths ride EVERY redraw (zoom-dependent); the thin/thick streams + colours ride
      // the seeded cache. Kagi full-renders each tick => normalise any partial to 'skip'.
      const cu = m.upload;
      main = { kind: 'kagi', viewport: m.viewport, thinHalfW: m.thinHalfW, thickHalfW: m.thickHalfW, upload: (cu && typeof cu === 'object') ? 'skip' : cu };
      break;
    }
    default: return assertNeverMain((m as { kind: never }).kind);
  }
  return {
    core: {
      camParams: f.camParams, clip: f.clip,
      main,
      drawColors: f.drawColors, ovVp: f.ovVp, lineDepth: f.lineDepth,
      panes: redrawPanes(f.panes),   // DP-4: geometry only — the packs are worker-resident
      lastPrice: f.lastPrice ?? null,   // W3-3: tiny — rides every redraw so the worker copy tracks live ticks
      compares: redrawCompares(f.compares),   // L3a: geometry only (the packs are worker-resident); absent ⇒ absent
      // S-D.1: the chrome-text labels ride the CORE — the legacy redraw AND the cells delta
      // carry them from this ONE site (re-posted whole per gesture; atlas worker-resident).
      ...(f.text !== undefined && f.text !== null ? { text: f.text } : {}),
      // ② AXIS-BANDS — same one-site discipline (re-posted whole; tiny).
      ...(f.annotationBands !== undefined && f.annotationBands !== null ? { annotationBands: f.annotationBands } : {}),
    },
    transfer,
  };
}

/** LIGHT delta (= redrawCamera). NO main-pack data, NO overlay packs (the worker reuses its resident cache, seeded by
 *  the last 'frame'); only the per-pass scalars + the kind-tagged `main` delta + the small re-posted panes. A live-tick
 *  `{first,len}` upload (C1) carries the mutated unit as a right-sized COPY (transferred); a 'skip'/undefined upload
 *  carries nothing (the worker reuses the cached main bytes unchanged → 0 main-pack bytes re-streamed). `epoch` = the
 *  current generation → the worker drops this redraw if it ≠ the resident cache's epoch (a re-seed is pending). */
export function redrawMessage(id: ChartId, sz: PostSize, f: GpuFrame, epoch: number): Posted {
  const { core, transfer } = redrawCore(f);
  const msg: ToWorker = {
    type: 'redraw', id, cw: sz.cw, ch: sz.ch, dpr: sz.dpr, epoch,
    ...core,   // S-D.1: `text` rides the core now (one site for legacy + cells) — same wire shape
    ...(f.spatial !== undefined ? { spatial: f.spatial } : {}),   // P5: re-posted WHOLE (the lastPrice discipline; textures worker-resident by paneId)
  };
  return { msg, transfer };
}

/** P6 S3 §3.4 — ONE cell's SEED payload for a 'cells' message (= this cell's renderFull): the seedFrame
 *  right-sizing + transfer discipline (C2), wrapped at the cell envelope. `epoch` = the CELL chart's own
 *  cache generation (per-cell epochs — each view owns its generation). */
export function cellSeedPayload(cellId: string, epoch: number, f: GpuFrame): { cell: CellPayload; transfer: Transferable[] } {
  const { frame, transfer } = seedFrame(f);
  return { cell: { cellId, epoch, payload: { kind: 'seed', frame } }, transfer };
}

/** P6 S3 §3.4 — ONE cell's DELTA payload for a 'cells' message (= this cell's redrawCamera): the
 *  redrawCore stripping + C1 live-partial discipline, wrapped at the cell envelope. The worker recomposes
 *  it against THIS cell's residency (stale epoch/kind/unseeded ⇒ a transparent hole, never a stale draw). */
export function cellDeltaPayload(cellId: string, epoch: number, f: GpuFrame): { cell: CellPayload; transfer: Transferable[] } {
  const { core, transfer } = redrawCore(f);
  return { cell: { cellId, epoch, payload: { kind: 'delta', redraw: core } }, transfer };
}
