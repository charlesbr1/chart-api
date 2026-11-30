// src/chart-3d/webgpu/redirect-table.ts — the §5.3 redirect TABLE (P4-integration I2b, seal
// p2): which charts are redirected + their placement rect on the compositor canvas (DEVICE px,
// boot-measured, carried by the {type:'redirect'} message). Extracted PURE from the worker
// entry (the chart-rect.ts pattern) so the first-key resolution, the null-rect guard and the
// unregister sweep are node-provable — the entry keeps only the GPU texture lookup. v0
// resolves the single gesture chart without a chartId on the pane; palier 6 threads real ids
// through CompPane and this table already answers by id.

export interface RedirectRect { readonly x: number; readonly y: number; readonly w: number; readonly h: number }

export interface RedirectTable {
  /** {type:'redirect'} fact: ON stores the rect (absent ⇒ null — resolve() then serves null
   *  and the splice degrades to the acc base, never the stretched full-canvas blit); OFF
   *  drops the entry. A re-post for an already-ON chart updates the rect IN PLACE — Map
   *  insertion order keeps its slot, the v0 front never rotates under resize re-posts. */
  apply(m: { readonly id: number; readonly on: boolean; readonly rect?: RedirectRect }): void;
  /** {type:'unregister'} sweep (seal I2 p1): a chart unmounting mid-gesture/gel must not
   *  linger — a dead id at the FRONT of the table would shadow every later chart's backdrop
   *  (resolve() serves the first key). Load-bearing at multi-chart; v0-redundant only by the
   *  entry's rendererOf(id) miss — the table stays truthful regardless. */
  sweep(id: number): void;
  /** The chartBackdrop resolution: explicit id (palier 6) or the v0 FIRST key. null ⇔ no
   *  redirected chart / unknown explicit id / geometry never posted (null rect). */
  resolve(chartId?: number): { readonly id: number; readonly rect: RedirectRect } | null;
}

export function createRedirectTable(): RedirectTable {
  const table = new Map<number, RedirectRect | null>();
  return {
    apply(m) {
      if (m.on) table.set(m.id, m.rect ?? null);
      else table.delete(m.id);
    },
    sweep(id) { table.delete(id); },
    resolve(chartId) {
      const id = chartId ?? table.keys().next().value;
      if (id === undefined || !table.has(id)) return null;
      const rect = table.get(id) ?? null;
      return rect === null ? null : { id, rect };
    },
  };
}
