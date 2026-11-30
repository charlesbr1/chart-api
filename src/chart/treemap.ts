// src/chart/treemap.ts — the TREEMAP container (DESIGN-chart-types §6.1 / D6): the fifth
// container on the family shell (radial.ts is the precedent — same device/surface/renderer
// boot, same theme tokens, same loud-door + ARIA + tooltip discipline, NO BarStore/axes: a
// treemap has no cartesian frame; its categories are cell labels, §8). Scope: the D6 layout
// core (treemap-layout.ts — squarify default, ordered slice-dice/strip opt, others-bucket
// PRIMARY, header inset OWNED by the core) rendered as ONE flat px-space triangle-list
// (drawTriList — every cell is an axis-aligned rect = 2 triangles, batched per fill color),
// gap-separated fills (gaps ARE the separation — the pie precedent; NO cell strokes), SVG
// label chrome (branch headers top-left in the core's header band + centered leaf labels,
// ellipsized, hidden-when-tiny — the funnel precedent), CPU hit via treemapHit (the layout
// tree IS the spatial index — §6.1, never GPU picking), tooltip + French ARIA mirror, resize,
// destroy. NAMED NEXT (§9.3 polish, deliberately NOT wired): rounded/cushion cells, nesting
// padding, hover-highlight, zoom-into-subtree + the GPU rect-tween.
//
// AA policy (F-c): treemap cells are AXIS-ALIGNED rects — horizontal/vertical edges rasterize
// straight at any fractional coordinate, so the AA-less `line` kernel cannot staircase them
// and the surface stays on the flat msaa:1 default (the funnel's ensureMsaa rationale is its
// SLANTED trapezoid edges; it does not apply here).
//
// COLOR: leaves fill categorical BY TOP-LEVEL BRANCH (the depth-1 ancestor's input index);
// deeper leaves take depthShade's OKLab ramp toward the raised surface (treemap-chrome.ts —
// the sunburst depthColor semantic, perceptually re-expressed; the documented pick where the
// design doc says "depth-shading" without a method). Others buckets = OTHER_BUCKET_COLOR at
// any depth (the family's 'autres' voice). Label ink = labelTextColor's WCAG argmax.

import { createDevice } from '../chart-3d/webgpu/device.ts';
import { createSurface } from '../chart-3d/webgpu/surface.ts';
import { createRenderer } from '../chart-3d/webgpu/renderer.ts';
import { makeCamera } from '../chart-3d/camera.ts';
import { treemapLayout, treemapHit, treemapParentIndex, type TreemapNode, type TreemapCell, type Tiling } from '../chart-render/treemap-layout.ts';
import { categoricalColor, hexToRgb, OTHER_BUCKET_COLOR, SITE_TOKENS, FONT_UI } from '../chart-render/chart-theme.ts';
import { formatQty } from '../chart-render/interaction-registry.ts';
import { bindTable, type Table, type CategoricalColumn, type NumericColumn } from '../chart-render/table.ts';
import { ellipsizeToWidth } from '../chart-render/radial-chrome.ts';
import { depthShade, labelTextColor, gapInsetRect } from '../chart-render/treemap-chrome.ts';

export interface TreemapConfig {
  /** Cell packing: 'squarify' (best aspect, static default) | 'slice-dice' | 'strip' (the
   *  ordered, update-stable tilings — input order preserved). */
  tiling?: Tiling;
  /** Leaves whose DISPLAY area lands under this (px²) fold into a per-parent "autres" bucket
   *  (the D6 primary answer to sub-pixel cells — proportionality + exact tiling stay exact).
   *  0 disables. Default 64 (an 8×8 px floor). */
  othersMinAreaPx?: number;
  a11y?: boolean;
}

export interface TreemapHitInfo { depth: number; index: number; label: string; value: number; tip: string }

const TILINGS: readonly Tiling[] = ['squarify', 'slice-dice', 'strip'];
const TREEMAP_HEADER_PX = 18;      // branch band: one 11px FONT_UI line + padding (the dossier mined apichart's 25px; ours is tighter — no drill affordance in v1)
const GAP_PX = 2;                  // inter-cell gap (2·halfGap via gapInsetRect) — display-only; hits keep the exact tiling
const LEAF_FONT_PX = 11;
const LEAF_LABEL_MIN_W_PX = 24;    // hide-when-tiny (the funnel precedent, both axes): under ~3 glyphs a lone ellipsis is noise
const LEAF_LABEL_MIN_H_PX = 14;
const UI_ADVANCE_EM = 0.58;        // FONT_UI advance estimate (the funnel labels' value)
const MIRROR_MAX_ROWS = 48;        // the D6 a11y summarization cap — a 10⁴-cell ARIA mirror is a DOM bomb (dossier)
const SVG_NS = 'http://www.w3.org/2000/svg';

const TREEMAP_DATA_SPEC = {
  type: 'treemap',
  channels: [
    { channel: 'label', kinds: ['categorical'] as const, required: true },
    { channel: 'value', kinds: ['numeric'] as const, required: true, constraint: 'nonNegative' as const },
  ],
};

interface TreeState {
  root: TreemapNode;
  /** Table-door display labels by depth-1 input index (null = tree mode: ids ARE the labels). */
  tableLabels: string[] | null;
  leaves: number;      // INPUT leaves (the data truth — display folding is size-dependent)
  branches: number;    // internal nodes excluding the root
  total: number;
  hasBranches: boolean;
}

interface Laid {
  cells: TreemapCell[];
  byId: Map<string, TreemapCell>;
  byParent: Map<string, TreemapCell[]>;   // treemapHit's descent index (D6 p1 LOW-4: cached here, never rebuilt per pointermove)
  leaves: TreemapCell[];      // painted cells (others buckets included)
  internals: TreemapCell[];   // header-band carriers (root included)
  fillOf: Map<string, string>;
}

export function createTreemapChart(el: HTMLElement, config: TreemapConfig = {}) {
  // malformed CONFIG throws at the door (the family style — data errors return, config errors throw)
  const tiling: Tiling = config.tiling ?? 'squarify';
  if (!TILINGS.includes(tiling)) throw new Error(`treemap: tiling must be one of ${TILINGS.join('/')} (got ${String(config.tiling)})`);
  const othersMinAreaPx = config.othersMinAreaPx ?? 64;
  if (!Number.isFinite(othersMinAreaPx) || othersMinAreaPx < 0) throw new Error(`treemap: othersMinAreaPx must be finite ≥ 0 (got ${config.othersMinAreaPx})`);

  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;';
  el.appendChild(canvas);
  const tooltip = document.createElement('div');
  tooltip.className = 'series-tooltip-card';
  tooltip.style.cssText = 'position:absolute;left:0;top:0;display:none;pointer-events:none;z-index:6;';
  el.appendChild(tooltip);
  const mirror = document.createElement('div');
  mirror.style.cssText = 'position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;';
  el.appendChild(mirror);

  let device: GPUDevice | null = null;
  let surface: ReturnType<typeof createSurface> = null;
  let renderer: ReturnType<typeof createRenderer> | null = null;
  let destroyed = false;
  let raf = 0;
  let chrome: SVGSVGElement | null = null;   // the SVG label layer (client px, above the canvas)

  // ── tree state: the INPUT spec only — the layout re-derives per size through layoutFor
  //    below (resize-true; no stored-snapshot staleness). Unlike the radial geoms (O(1)),
  //    a treemap layout is O(N log N), so the derivation memoizes on (tree, w, h): still the
  //    one-source rule (render AND hit read the same pure fn of spec × size), and a hit
  //    BEFORE the first frame still answers (CPU-pure, independent of the GPU boot). ──
  let treeState: TreeState | null = null;
  let laidCache: { w: number; h: number; laid: Laid } | null = null;

  function layoutFor(w: number, h: number): Laid | null {
    const st = treeState;
    if (!st) return null;
    if (laidCache && laidCache.w === w && laidCache.h === h) return laidCache.laid;
    const res = treemapLayout(st.root, { x: 0, y: 0, w, h }, {
      tiling,
      headerPx: st.hasBranches ? TREEMAP_HEADER_PX : 0,   // a FLAT tree gets no bands (nothing to caption)
      othersMinAreaPx,
    });
    if (!res.ok) throw new Error('treemap: layout failed after door validation — unreachable (validation is size-independent)');
    const byId = new Map<string, TreemapCell>();
    for (const c of res.cells) byId.set(c.id, c);
    const isParent = new Set<string>();
    for (const c of res.cells) if (c.parentId != null) isParent.add(c.parentId);
    // cells arrive DFS pre-order (parent before descendants) — one forward pass resolves the
    // top-level ancestor index every deeper cell colors by.
    const topIndex = new Map<string, number>();
    const leaves: TreemapCell[] = [];
    const internals: TreemapCell[] = [];
    const fillOf = new Map<string, string>();
    for (const c of res.cells) {
      if (c.depth === 0) { internals.push(c); continue; }
      topIndex.set(c.id, c.depth === 1 ? c.index : topIndex.get(c.parentId!)!);
      if (isParent.has(c.id)) { internals.push(c); continue; }
      leaves.push(c);
      fillOf.set(c.id, c.othersIds
        ? OTHER_BUCKET_COLOR                                 // 'autres' is the faint bucket at ANY depth (the radial family voice)
        : depthShade(categoricalColor(topIndex.get(c.id)!), Math.max(0, c.depth - 2)));   // depth 2 = the exact branch token (the first fill level under the headers); deeper steps quiet
    }
    const laid: Laid = { cells: res.cells, byId, byParent: treemapParentIndex(res.cells), leaves, internals, fillOf };
    laidCache = { w, h, laid };
    return laid;
  }

  /** Display label of a laid cell: the others bucket voices 'autres'; the table door maps
   *  synthetic row ids back to their column labels; tree ids ARE the labels. */
  function labelOf(c: TreemapCell): string {
    if (c.othersIds) return 'autres';
    const t = treeState;
    return t && t.tableLabels ? (t.tableLabels[c.index] ?? '—') : c.id;
  }

  function ensureChrome(): SVGSVGElement {
    if (!chrome) {
      chrome = document.createElementNS(SVG_NS, 'svg');
      chrome.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;overflow:visible;pointer-events:none;z-index:5;';
      el.insertBefore(chrome, tooltip);
    }
    return chrome;
  }
  function svgNode(tag: string, attrs: Record<string, string>, text?: string): SVGElement {
    const n = document.createElementNS(SVG_NS, tag);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    if (text !== undefined) n.textContent = text;
    return n;
  }
  const fq = formatQty;

  const ready = createDevice().then((res) => {
    if (!res || destroyed) return false;
    surface = createSurface(canvas, res.device, res.format);
    if (!surface) { res.device.destroy(); return false; }
    try { renderer = createRenderer(res.device, surface); } catch { surface.dispose(); res.device.destroy(); return false; }
    device = res.device;
    schedule();
    return true;
  });

  function geo() {
    return { w: el.clientWidth || 300, h: el.clientHeight || 300 };
  }

  function schedule() {
    if (raf || destroyed) return;
    raf = requestAnimationFrame(() => { raf = 0; render(); });
  }

  function render() {
    if (destroyed || !renderer || !surface) return;
    const { w, h } = geo();
    const dpr = Math.max(1, Math.min(3, (globalThis.devicePixelRatio || 1)));
    surface.resize(w, h, dpr);
    // NO ensureMsaa — see the header AA-policy note (axis-aligned edges cannot staircase).
    const cam = makeCamera({ cw: w, ch: h, padX: 0, padR: 0, padT: 0, chartH: h, betaDeg: 0, yawDeg: 0 });
    renderer.beginFrame();
    renderTreemap(renderer, cam, w, h);
    renderer.endFrame();
  }

  type Rend = NonNullable<ReturnType<typeof createRenderer>>;
  type Cam = ReturnType<typeof makeCamera>;

  /** One flat scene: leaf fills = ONE drawTriList pack (2 triangles per cell, one range per
   *  fill color — cells never overlap, so batch order is free), labels = SVG chrome derived
   *  from the SAME layoutFor snapshot (the one-snapshot constraint). */
  function renderTreemap(rend: Rend, cam: Cam, w: number, h: number): void {
    const svg = ensureChrome();
    const laid = layoutFor(w, h);
    if (!laid) { svg.replaceChildren(); return; }
    const frag: SVGElement[] = [];

    // ── header labels: every internal cell owns its core-carved band. The root band doubles
    //    as the chart caption (muted — it is frame, not data; hits there answer null).
    const hasBands = treeState!.hasBranches;
    if (hasBands) {
      for (const node of laid.internals) {
        const r = node.rect;
        if (r.h < 12 || r.w < 16) continue;                  // band too small for one line: hide (the tiny-cell label policy)
        const isRoot = node.depth === 0;
        const label = ellipsizeToWidth(isRoot ? node.id : labelOf(node), r.w - 8, LEAF_FONT_PX, UI_ADVANCE_EM);
        if (!label) continue;
        frag.push(svgNode('text', {
          x: String(r.x + 4), y: String(r.y + TREEMAP_HEADER_PX / 2), 'text-anchor': 'start', dy: '0.35em',
          'font-family': FONT_UI, 'font-size': String(LEAF_FONT_PX),
          fill: isRoot ? SITE_TOKENS.muted : SITE_TOKENS.text, opacity: isRoot ? '0.9' : '0.85',
        }, label));
      }
    }

    // ── leaf fills grouped by color (insertion order — deterministic) + centered leaf labels.
    const groups = new Map<string, Array<{ x: number; y: number; w: number; h: number }>>();
    for (const leaf of laid.leaves) {
      const r = gapInsetRect(leaf.rect, GAP_PX / 2);
      if (!(r.w > 0 && r.h > 0)) continue;                   // gap-eaten sliver paints nothing (defined; the layout rect still answers hits)
      const hex = laid.fillOf.get(leaf.id)!;
      let bucket = groups.get(hex);
      if (!bucket) { bucket = []; groups.set(hex, bucket); }
      bucket.push(r);
      if (r.h >= LEAF_LABEL_MIN_H_PX && r.w >= LEAF_LABEL_MIN_W_PX) {
        const label = ellipsizeToWidth(labelOf(leaf), r.w - 6, LEAF_FONT_PX, UI_ADVANCE_EM);
        if (label) {
          frag.push(svgNode('text', {
            x: String(r.x + r.w / 2), y: String(r.y + r.h / 2), 'text-anchor': 'middle', dy: '0.35em',
            'font-family': FONT_UI, 'font-size': String(LEAF_FONT_PX),
            fill: labelTextColor(hex), opacity: '0.92',      // contrast-picked ink (deep shades go light — the funnel's fixed dark ink can't)
          }, label));
        }
      }
    }
    let nRects = 0;
    for (const rs of groups.values()) nRects += rs.length;
    // one pack, one draw: 3 floats/vertex (z = 0 — the flat px plane), one range per color,
    // vertex order per rect [TL, TR, BL, TR, BR, BL] (the trapezoidTris pin)
    const buf = new Float32Array(nRects * 6 * 3);
    const ranges: Array<{ first: number; count: number }> = [];
    const batchU: Array<{ color: number[] }> = [];
    let vtx = 0;
    for (const [hex, rs] of groups) {
      ranges.push({ first: vtx, count: rs.length * 6 });
      const c = hexToRgb(hex);
      batchU.push({ color: [c.r / 255, c.g / 255, c.b / 255, 1] });
      for (const r of rs) {
        const x0 = r.x, y0 = r.y, x1 = r.x + r.w, y1 = r.y + r.h;
        const quad = [x0, y0, x1, y0, x0, y1, x1, y0, x1, y1, x0, y1];
        for (let i = 0; i < 6; i++) { buf[vtx * 3] = quad[i * 2]; buf[vtx * 3 + 1] = quad[i * 2 + 1]; buf[vtx * 3 + 2] = 0; vtx++; }
      }
    }
    rend.drawTriList(cam, { buf, ranges, batchU, dirty: true }, 0);
    svg.replaceChildren(...frag);
  }

  function refreshMirror(title: string, rows: string[]): void {
    if (config.a11y === false) { mirror.textContent = ''; return; }
    const tbl = document.createElement('table');
    const cap = document.createElement('caption');
    cap.textContent = title;
    tbl.appendChild(cap);
    for (const r of rows) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.textContent = r;
      tr.appendChild(td); tbl.appendChild(tr);
    }
    mirror.replaceChildren(tbl);
    el.setAttribute('role', 'figure');
    el.setAttribute('aria-label', `Graphique ${title}`);
  }

  /** The shared commit: duplicate-id door (container-level — treemapHit's parent index and
   *  the fill/label maps key by id, so a duplicate silently corrupts the descent), then the
   *  core's OWN validation on a PROBE rect (size-independent — the funnel's probe stance, so
   *  a 0×0 container can't mask value errors), then counts + mirror. */
  function commit(root: TreemapNode, tableLabels: string[] | null): { ok: true } | { ok: false; errors: ReadonlyArray<{ code: string; ids: string[] }> } {
    const seen = new Set<string>();
    const dup = new Set<string>();
    let leaves = 0, branches = 0, hasBranches = false;
    const walk = (n: TreemapNode, depth: number): void => {
      if (seen.has(n.id)) dup.add(n.id);
      seen.add(n.id);
      if (n.children && n.children.length) {
        if (depth > 0) { branches++; hasBranches = true; }
        for (const c of n.children) walk(c, depth + 1);
      } else leaves++;
    };
    walk(root, 0);
    if (dup.size) return { ok: false, errors: [{ code: 'duplicate-id', ids: [...dup] }] };
    const probe = treemapLayout(root, { x: 0, y: 0, w: 1000, h: 1000 });   // no folding: the probe voices DATA, not display
    if (!probe.ok) {
      // D6 p3 LOW-4: the table door's synthetic row ids (r0, r1…) mean nothing to the caller
      // — translate them to `row N (label)` so a NaN/∞ cell reports as legibly as a negative
      // one (which the bind constraint catches with row+column). Tree ids pass untouched —
      // they ARE the caller's ids.
      const errors = tableLabels
        ? probe.errors.map((e) => ({ ...e, ids: e.ids.map((id) => { const m = /^r(\d+)$/.exec(id); return m ? `row ${m[1]} (${tableLabels[+m[1]] ?? '—'})` : id; }) }))
        : probe.errors;
      return { ok: false, errors };
    }
    const byId = new Map(probe.cells.map((c) => [c.id, c] as const));
    const total = byId.get(root.id)!.value;
    treeState = { root, tableLabels, leaves, branches, total, hasBranches };
    laidCache = null;

    // ── mirror: INPUT order (the data voice — the display's value-desc squarify order is a
    //    visual concern), depth ≤ 2, capped (the D6 DOM-bomb rule).
    const rows: string[] = [];
    let omitted = 0;
    const push = (row: string): void => { if (rows.length < MIRROR_MAX_ROWS) rows.push(row); else omitted++; };
    (root.children ?? []).forEach((child, i) => {
      const v = byId.get(child.id)!.value;
      const pct = total > 0 ? fq((v / total) * 100) : '0';
      push(`${tableLabels ? (tableLabels[i] ?? '—') : child.id} : ${fq(v)} (${pct} %)`);
      for (const kid of child.children ?? []) push(`· ${kid.id} : ${fq(byId.get(kid.id)!.value)}`);
    });
    if (omitted) rows.push(`… et ${omitted} autres lignes`);   // D6 p1 LOW-3: the ONE family cap voice (radial's universal mirror cap says "lignes" — both count omitted mirror ROWS, not tree nodes)
    refreshMirror(`treemap, ${leaves} feuilles, total ${fq(total)}`, rows);
    void ready.then(() => schedule());
    schedule();
    return { ok: true };
  }

  const api = {
    /** The tree door: a TreemapNode root (leaf values; parents = Σchildren — the core's
     *  contract, parent-own-value LOUD). Node ids double as display labels and must be
     *  UNIQUE tree-wide (duplicate-id is a container door error). Depth is unbounded (the
     *  core recurses the whole tree — no supported-depth cap to enforce). */
    setTree(root: TreemapNode) {
      if (root == null || typeof root !== 'object') throw new Error('treemap: setTree needs a TreemapNode root');
      return commit(root, null);
    },
    /** The Table door: {label: categorical, value: numeric nonNegative} (family contract —
     *  negatives are BIND errors, never abs), mirrored FLAT from the radial door → a
     *  one-level treemap (no bands; a parent-ref hierarchical binding is a later door). */
    setTable(table: Table, binding: { label: string; value: string }) {
      const bound = bindTable(table, TREEMAP_DATA_SPEC, binding);
      if (!bound.ok) return { ok: false as const, errors: bound.errors };
      const lab = bound.bound.label as CategoricalColumn;
      const val = bound.bound.value as NumericColumn;
      const labels: string[] = [];
      const children: TreemapNode[] = [];
      for (let i = 0; i < table.rowCount; i++) {
        labels.push(lab.dict[lab.codes[i]] ?? '—');
        children.push({ id: `r${i}`, value: val.values[i] });   // synthetic UNIQUE ids: duplicate column labels stay legal (the radial stance)
      }
      return commit({ id: 'table', children }, labels);
    },
    /** The CPU hit voice: the DEEPEST cell under a client point via treemapHit (the layout
     *  descent — pure, so a hit BEFORE the first frame answers). A branch header band voices
     *  the BRANCH (children only tile the band's remainder); the root frame answers null.
     *  Gaps are display-only — the exact tiling answers, never a dead 2px seam. */
    hitTest(clientX: number, clientY: number): TreemapHitInfo | null {
      const st = treeState;
      if (!st) return null;
      const rect = el.getBoundingClientRect();
      const { w, h } = geo();
      const laid = layoutFor(w, h)!;
      const c = treemapHit(laid.cells, clientX - rect.left, clientY - rect.top, laid.byParent);
      if (!c || c.depth === 0) return null;
      const path: string[] = [];
      for (let cur: TreemapCell | undefined = c; cur && cur.parentId != null; cur = laid.byId.get(cur.parentId)) path.unshift(labelOf(cur));
      const pct = st.total > 0 ? fq((c.value / st.total) * 100) : '0';
      return { depth: c.depth, index: c.index, label: labelOf(c), value: c.value, tip: `${path.join(' › ')} : ${fq(c.value)} (${pct} %)` };
    },
    getState() {
      return {
        type: 'treemap' as const,
        treemap: {
          leaves: treeState ? treeState.leaves : 0,
          branches: treeState ? treeState.branches : 0,
          tiling,
        },
      };
    },
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      ro.disconnect();
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerleave', onLeave);
      tooltip.remove(); mirror.remove();
      if (chrome) chrome.remove();
      if (renderer) renderer.dispose();
      if (surface) surface.dispose();
      if (device) { try { device.destroy(); } catch { /* already lost */ } }
      canvas.remove();
    },
  };

  function onMove(e: PointerEvent): void {
    const hit = api.hitTest(e.clientX, e.clientY);
    if (!hit) { tooltip.style.display = 'none'; return; }
    tooltip.textContent = hit.tip;
    const rect = el.getBoundingClientRect();
    tooltip.style.display = 'block';
    tooltip.style.transform = `translate(${(e.clientX - rect.left + 12).toFixed(0)}px, ${(e.clientY - rect.top - 10).toFixed(0)}px)`;
  }
  function onLeave(): void { tooltip.style.display = 'none'; }
  el.addEventListener('pointermove', onMove);
  el.addEventListener('pointerleave', onLeave);
  const ro = new ResizeObserver(() => schedule());
  ro.observe(el);

  return api;
}
