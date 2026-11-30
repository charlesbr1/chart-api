// src/chart-3d/webgpu/draw-cells.ts — the P6 S3 MULTI-CELL scene consumer (§3.5): N chart cells drawn as
// sub-viewports of ONE WebGPU pass on ONE canvas. WORKER-CLEAN like draw-frame.ts (no DOM, no closure
// state) — render-worker.ts injects it as deps.drawCells; a future local-path cells caller imports it
// unchanged.
//
// The loop honours the renderer F4 contract (renderer.ts:435) BY CONSTRUCTION:
//   (1) SEED-BEFORE-SKIP is the worker-core's concern (an unseeded delta holes its cell before we run);
//   (2) region() is a LAYOUT-CHANGE message — postMessage ordering lands it between messages, never
//       mid-pass (we only ever setRegion, the per-frame apply);
//   (3) FX are full-screen base-path features — the 'cells' protocol cannot express them, and the loop
//       resets to the base cell (setRegion(null)) before endFrame, so the POST/redirect tail reads the
//       full attachment exactly as the legacy path.
//
// ONE beginFrame/endFrame bracket = ONE pass, ONE submit (§10.2). The bracket is hoisted here (tentacle
// 1): each cell contributes drawCellBody(frame) — the EXACT per-frame body the legacy drawFrame issues —
// under its own viewport+scissor+stream-set (setRegion swaps all three together, shipped F4).
//
// The SPATIAL scene lane (hostCellId-stamped, ≤8 — the P5 discipline) is split per HOST cell here: each
// cell draws ITS subset inside its region (clip = the host cell by construction — a lifted pane is
// visually INSIDE its host's window, the P5 semantic generalized). The subset OVERRIDES any spatial the
// cell's composed frame may carry (the lane rides the MESSAGE, never the cache — the lastPrice
// discipline); an absent subset draws none (spatial: undefined ≡ the no-lane frame, byte-identical).

import { drawCellBody, type GpuFrame, type SpatialDraw } from './draw-frame.ts';
import type { CanvasRenderer } from './renderer.ts';

/** Draw one 'cells' message's scene: every region cell with residency, in REGION ORDER (the solver's
 *  fold order — trap #4; the caller builds `cells` in that order). An EMPTY list still brackets the pass
 *  (beginFrame + endFrame = the clear) so an all-holed paint never leaves stale pixels. */
export function drawCells(
  renderer: CanvasRenderer,
  cells: readonly { cellId: string; frame: GpuFrame }[],
  spatial?: readonly (SpatialDraw & { hostCellId: string })[],
) {
  let byCell: Map<string, (SpatialDraw & { hostCellId: string })[]> | null = null;
  if (spatial !== undefined && spatial.length > 0) {
    byCell = new Map();
    for (const q of spatial) {
      const list = byCell.get(q.hostCellId);
      if (list) list.push(q); else byCell.set(q.hostCellId, [q]);
    }
  }
  // P6 S3 seal p1 (MED) — IMAGE MARKS: the renderer's mark-texture store is SCENE-GLOBAL (setRegion
  // swaps streams, never marks), so (1) each cell's mark ids are PREFIXED at draw time — two cells'
  // 'logo' marks never collide on one texture/version slot — and (2) the per-cell inline prune is
  // DEFERRED (deferMarkPrune) and replaced by ONE union prune after the loop: the keep-set is the
  // union of every FIELD-OWNING drawn cell's prefixed ids (a cell whose composed frame never set the
  // field owns nothing and destroys nothing — the P5 F1 ownership contract, per cell). Without this,
  // any no-marks cell (imageMarks:null) would destroy every other cell's resident textures each
  // message → per-frame re-mint thrash. No owner at all ⇒ no prune call.
  // Seal p2 (NIT paid): the prefix key is LENGTH-PREFIXED (`len:cellId/id`) — injective for EVERY
  // cellId charset (a plain 'cellId/id' would re-collide if an S5-minted cellId contained '/'), so S5
  // inherits zero naming constraint.
  renderer.beginFrame();
  let anyMarkOwner = false;
  const markKeep: string[] = [];
  const markKey = (cellId: string, id: unknown) => cellId.length + ':' + cellId + '/' + String(id);
  for (const c of cells) {
    renderer.setRegion(c.cellId);                        // viewport + scissor + the cell's OWN stream set (shipped F4)
    const subset = byCell !== null ? byCell.get(c.cellId) : undefined;
    const marks = c.frame.imageMarks;
    let cellMarks = marks;
    if (marks !== undefined) {
      anyMarkOwner = true;
      cellMarks = marks === null ? null : marks.map((im) => ({ ...im, id: markKey(c.cellId, (im as { id?: unknown }).id) }));
      if (cellMarks) for (const im of cellMarks) markKeep.push(String((im as { id?: unknown }).id));
    }
    drawCellBody(renderer, { ...c.frame, spatial: subset, imageMarks: cellMarks }, { deferMarkPrune: true });   // the scene lane OVERRIDES the composed frame's (undefined ⇒ none — ≡ absent for drawCellBody)
  }
  renderer.setRegion(null);                              // explicit end-of-loop reset (contract (3): the POST tail reads the full attachment)
  if (anyMarkOwner) renderer.pruneImageMarks?.(markKeep);   // ONE union prune per scene paint (optional-call: structural mocks omit it)
  renderer.endFrame();
}
