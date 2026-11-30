// src/chart/panes.ts — the lower-pane STACK MODEL (Tier 2 Phase 5b, PURE). Turns the enabled
// pane-mode indicator defs into (a) the ORDERED `lowerPaneParts` list buildChartFrame
// subtracts SERIALLY from chartH — never pre-summed: IEEE-754 `a-b-c ≠ a-(b+c)` diverges
// 1 ULP at integer H with a fractional pane height, flipping toFixed(1) y-coords (the
// plan's load-bearing caveat) — and (b) each pane's own vertical box for the renderer.
//
// Layout contract (training's MACD pane): every pane sits BELOW the price plot, its GAP
// ABOVE it:  top_k = padT + chartH + Σ_{i<k}(gap_i + h_i) + gap_k.
//
// No DOM, no globals — node-tested in chart/panes.test.mjs.

interface PaneDef { key: string; paneHeight: (H: number) => number; paneGap: number; }
interface Pane { def: PaneDef; h: number; gap: number; }

/**
 * @param defs  the ENABLED pane-mode defs, in registry order
 * @param H  the chart surface height (paneHeight inputs)
 * @returns  parts = [h1, gap1, h2, gap2, …] ORDERED
 */
export function panesFor(defs: PaneDef[], H: number): { parts: number[]; panes: Pane[] } {
  const parts = [], panes = [];
  for (const def of defs) {
    const h = def.paneHeight(H);
    const gap = def.paneGap;
    parts.push(h, gap);
    panes.push({ def, h, gap });
  }
  return { parts, panes };
}

/**
 * Pane k's top edge (the gap sits between the plot/previous pane and this pane).
 * @param panes @param k @param padT @param chartH
 */
export function paneTop(panes: Pane[], k: number, padT: number, chartH: number): number {
  let y = padT + chartH;
  for (let i = 0; i < k; i++) y += panes[i].gap + panes[i].h;
  return y + panes[k].gap;
}
