// src/chart-ui/datagrid.ts — the D11 virtualized DOM datagrid (DESIGN-chart-types §6.6, the
// text/mixed density route): a standalone windowed table widget over the columnar Table +
// the pure grid-model. Renders ONLY the window + overscan into a FIXED, recycled pool of row
// nodes moved by ONE translateY on their container; scrolling is NATIVE (the scroller owns
// overflow, a spacer establishes totalH), so 10⁶-row tables stay O(visible) nodes.
//
//   • A11y: role=grid with aria-rowcount/aria-colcount for the FULL size (a plain role=grid
//     over a window misreports it — §6.6), aria-rowindex stamped per WINDOW row (header row
//     is aria-rowindex 1, so aria-rowcount = data rows + 1 per the ARIA APG), keyboard row
//     navigation (Up/Down/PageUp/PageDown) driving aria-activedescendant. Structural divs
//     carry role=presentation so the ax tree stays grid → row → columnheader/gridcell.
//   • Mutations REBUILD, never patch caches: prependRows/removeRow swap in a new Table and
//     re-derive every index from it at render time — zebra parity, aria-rowindex, active row.
//     No row-identity set exists to go stale (the apichart `_uniqueRows` regression class).
//     prependRows keeps the viewport visually stationary (scroll anchoring: scrollTop grows
//     by exactly the prepended height BEFORE the re-render paints).
//   • Look: numeric/datetime columns right-aligned in FONT_NUM + tabular-nums, text columns
//     left in FONT_UI (theme tokens carried as CSS vars — chart.css `.dgrid*` consumes them);
//     zebra/hover/active purely via CSS classes re-derived each render.
//
// Tier T2 (imports chart-render only — never chart/). Proven by tests/datagrid-dom.spec.mjs
// (real Playwright input) over tests/fixtures/datagrid.html.

import {
  buildGridModel, windowOf, offsetOfRow, cellTextAt, removeTableRow, DEFAULT_ROW_H,
  type GridModel, type GridColumnSpec,
} from '../chart-render/grid-model.ts';
import { FONT_NUM, FONT_UI, TEXT_PX } from '../chart-render/chart-theme.ts';
import { isTable, type Table } from '../chart-render/table.ts';

export interface DatagridPort {
  /** Text measurer (px) for content-driven column widths; default = a canvas measurer at
   *  TEXT_PX.sm in FONT_NUM (tabular digits are the widest content — the safe over-estimate). */
  readonly measure?: (text: string) => number;
  /** Uniform row height, px (default DEFAULT_ROW_H). */
  readonly rowHeight?: number;
  /** Extra rows rendered above/below the visible window (default 6). */
  readonly overscan?: number;
  /** Accessible name of the grid (French product voice default). */
  readonly label?: string;
}

export interface DatagridApi {
  /** Bind a table + column descriptors: full rebuild (widths re-measured, scroll reset). */
  setTable(table: Table, columns: readonly GridColumnSpec[]): void;
  /** Scroll data row i to the top of the viewport (just under the sticky header). */
  scrollToRow(i: number): void;
  /** Live prepend: `table` is the CURRENT table with k new rows at the front. The viewport
   *  stays visually stationary (scroll anchoring); widths stay pinned (no re-measure). */
  prependRows(k: number, table: Table): void;
  /** Remove display row i — rebuilds the table (columnar splice), re-derives every index. */
  removeRow(i: number): void;
  dispose(): void;
}

const DEFAULT_OVERSCAN = 6;
/** Header text style the title measurer mirrors — keep in sync with `.dgrid-th` in chart.css
 *  (font-size is carried to CSS via --dgrid-head-text; weight/tracking/uppercase mirrored). */
const HEAD_TEXT_PX = 10;
const HEAD_TRACKING_EM = 0.08;
let gridSeq = 0;   // per-page instance counter — unique aria-activedescendant id space

function canvasMeasure(font: string, fallbackPx: number, transform?: (t: string) => string): (text: string) => number {
  let ctx: CanvasRenderingContext2D | null | undefined;
  return (text: string): number => {
    if (ctx === undefined) {
      ctx = document.createElement('canvas').getContext('2d');
      if (ctx) ctx.font = font;
    }
    const t = transform ? transform(text) : text;
    return ctx ? ctx.measureText(t).width : t.length * fallbackPx * 0.62;   // headless-null fallback
  };
}

/** Cell measurer: TEXT_PX.sm in FONT_NUM — tabular digits are the widest content class, the
 *  safe over-estimate for text cells too. */
const defaultMeasure = (): ((text: string) => number) => canvasMeasure(`${TEXT_PX.sm}px ${FONT_NUM}`, TEXT_PX.sm);

/** Title measurer: the `.dgrid-th` rendering (600 weight, FONT_UI, uppercase + tracking).
 *  canvas measureText ignores CSS letter-spacing; tracking applies to EVERY glyph's advance —
 *  trailing one included (the inline box keeps it), so it counts len×track, not (len-1). */
function defaultTitleMeasure(): (text: string) => number {
  const m = canvasMeasure(`600 ${HEAD_TEXT_PX}px ${FONT_UI}`, HEAD_TEXT_PX, (t) => t.toUpperCase());
  const track = HEAD_TEXT_PX * HEAD_TRACKING_EM;
  return (text: string): number => m(text) + text.length * track;
}

export function attachDatagrid(host: HTMLElement, port: DatagridPort = {}): DatagridApi {
  const rowHeight = port.rowHeight ?? DEFAULT_ROW_H;
  const overscan = port.overscan ?? DEFAULT_OVERSCAN;
  const measure = port.measure ?? defaultMeasure();
  // an INJECTED measure owns titles too (deterministic tests); the default pairs the
  // header-styled measurer with the cell one
  const measureTitle = port.measure ?? defaultTitleMeasure();
  const gid = `dgrid-${++gridSeq}`;

  // ── skeleton: grid > scroller > (sticky header row + spacer > translated window) ──────────
  const grid = document.createElement('div');
  grid.className = 'dgrid';
  grid.setAttribute('role', 'grid');
  grid.setAttribute('aria-label', port.label ?? 'Tableau de données');
  grid.setAttribute('aria-rowcount', '1');
  grid.tabIndex = 0;
  grid.style.setProperty('--dgrid-font-num', FONT_NUM);
  grid.style.setProperty('--dgrid-font-ui', FONT_UI);
  grid.style.setProperty('--dgrid-text', `${TEXT_PX.sm}px`);
  grid.style.setProperty('--dgrid-head-text', `${HEAD_TEXT_PX}px`);
  grid.style.setProperty('--dgrid-row-h', `${rowHeight}px`);

  const scroller = document.createElement('div');
  scroller.className = 'dgrid-scroller';
  scroller.setAttribute('role', 'presentation');
  const head = document.createElement('div');
  head.className = 'dgrid-head';
  head.setAttribute('role', 'row');
  head.setAttribute('aria-rowindex', '1');
  const spacer = document.createElement('div');
  spacer.className = 'dgrid-spacer';
  spacer.setAttribute('role', 'presentation');
  const win = document.createElement('div');
  win.className = 'dgrid-win';
  win.setAttribute('role', 'presentation');
  spacer.appendChild(win);
  scroller.append(head, spacer);
  grid.appendChild(scroller);
  host.appendChild(grid);

  // ── state (no row-identity caches: table + model + scalars only) ──────────────────────────
  let table: Table | null = null;
  let model: GridModel | null = null;
  let colSpecs: readonly GridColumnSpec[] | null = null;   // the ORIGINAL descriptors (font re-measure)
  let active: number | null = null;          // active DATA row (keyboard), re-derived per mutation
  let disposed = false;
  const pool: HTMLDivElement[] = [];         // recycled row nodes (grows to max window, never per-row)

  function makeRow(): HTMLDivElement {
    const m = model as GridModel;
    const row = document.createElement('div');
    row.className = 'dgrid-row';
    row.setAttribute('role', 'row');
    for (const c of m.columns) {
      const td = document.createElement('div');
      td.className = `dgrid-td ${c.numeric ? 'num' : 'txt'}${c.align === 'right' ? ' right' : ''}`;
      td.setAttribute('role', 'gridcell');
      row.appendChild(td);
    }
    win.appendChild(row);
    return row;
  }

  function render(): void {
    if (!model || !table) return;
    const headH = head.offsetHeight;
    spacer.style.height = `${model.totalH}px`;
    const w = windowOf(model, scroller.scrollTop - headH, scroller.clientHeight, overscan);
    win.style.transform = `translateY(${w.offsetY}px)`;
    const need = w.last - w.first + 1;
    while (pool.length < need) pool.push(makeRow());
    for (let p = 0; p < pool.length; p++) {
      const row = pool[p];
      if (p >= need) {
        // D11 p3 LOW: an off slot keeps NO stale identity — at the bottom of a tall table the
        // shrunken window left a hidden row holding an id an ACTIVE slot also carries
        // (duplicate ids; a #id/strict-locator trap)
        row.classList.add('off'); row.removeAttribute('id'); row.removeAttribute('aria-rowindex');
        continue;
      }
      const r = w.first + p;
      row.classList.remove('off');
      row.id = `${gid}-r${r}`;
      row.setAttribute('aria-rowindex', String(r + 2));            // header = 1, data is 1-based after it
      row.classList.toggle('odd', (r & 1) === 1);                  // zebra by DATA parity — stable under scroll
      const isActive = r === active;
      row.classList.toggle('is-active', isActive);
      row.setAttribute('aria-selected', isActive ? 'true' : 'false');
      const cells = row.children;
      for (let c = 0; c < model.columns.length; c++) {
        (cells[c] as HTMLElement).textContent = cellTextAt(model.columns[c].col, r, model.columns[c].decimals);
      }
    }
    if (active !== null && active >= w.first && active <= w.last) {
      grid.setAttribute('aria-activedescendant', `${gid}-r${active}`);
    } else {
      grid.removeAttribute('aria-activedescendant');               // the referenced node must exist
    }
  }

  function rebuildHeader(): void {
    const m = model as GridModel;
    head.replaceChildren(...m.columns.map((c) => {
      const th = document.createElement('div');
      th.className = `dgrid-th${c.align === 'right' ? ' right' : ''}`;
      th.setAttribute('role', 'columnheader');
      th.textContent = c.title;
      return th;
    }));
    grid.style.setProperty('--dgrid-cols', m.columns.map((c) => `${c.width}px`).join(' '));
    grid.setAttribute('aria-colcount', String(m.columns.length));
  }

  /** Swap the bound table/model in place (mutations): counts, clamps, no scroll reset. */
  function adopt(nextTable: Table, nextModel: GridModel): void {
    table = nextTable;
    model = nextModel;
    grid.setAttribute('aria-rowcount', String(nextModel.rowCount + 1));
    if (active !== null) active = nextModel.rowCount === 0 ? null : Math.min(active, nextModel.rowCount - 1);
  }

  /** Bring data row r fully into the viewport (under the sticky header). */
  function ensureRowVisible(r: number): void {
    if (!model) return;
    const headH = head.offsetHeight;
    const viewH = scroller.clientHeight - headH;
    const top = offsetOfRow(model, r);
    if (top < scroller.scrollTop) scroller.scrollTop = top;
    else if (top + rowHeight > scroller.scrollTop + viewH) scroller.scrollTop = top + rowHeight - viewH;
  }

  function setActive(r: number): void {
    if (!model || model.rowCount === 0) return;
    active = Math.max(0, Math.min(model.rowCount - 1, r));
    ensureRowVisible(active);
    render();
  }

  function onKey(e: KeyboardEvent): void {
    if (!model || model.rowCount === 0) return;
    const page = Math.max(1, Math.floor((scroller.clientHeight - head.offsetHeight) / rowHeight));
    let next: number;
    switch (e.key) {
      case 'ArrowDown': next = active === null ? 0 : active + 1; break;
      case 'ArrowUp': next = active === null ? 0 : active - 1; break;
      case 'PageDown': next = active === null ? 0 : active + page; break;   // D11 p3 LOW: a fresh grid's first PageDown LANDS on row 0 (sibling-key parity), never skips the first page
      case 'PageUp': next = active === null ? 0 : active - page; break;
      default: return;
    }
    e.preventDefault();
    setActive(next);
  }

  function onPointerDown(e: PointerEvent): void {
    const row = (e.target as Element | null)?.closest?.('.dgrid-row');
    if (!row) return;
    const idx = Number(row.getAttribute('aria-rowindex')) - 2;
    if (Number.isInteger(idx) && idx >= 0) setActive(idx);
  }

  const onScroll = (): void => render();
  scroller.addEventListener('scroll', onScroll, { passive: true });
  grid.addEventListener('keydown', onKey);
  win.addEventListener('pointerdown', onPointerDown);
  const ro = new ResizeObserver(() => render());   // viewport growth ⇒ the window needs more pool rows
  ro.observe(scroller);

  // FONT-LOAD RACE: content widths measured before the webfonts land use fallback metrics
  // (proven live: 51px vs 66px for the same date string). Once every pending font resolves,
  // re-run the content-driven sizing against the CURRENT table — widths only, scroll/active
  // untouched. All-explicit column sets skip (nothing was measured).
  document.fonts.ready.then(() => {
    if (disposed || !table || !colSpecs || colSpecs.every((c) => c.width !== undefined)) return;
    adopt(table, buildGridModel(table, colSpecs, { rowHeight, measure, measureTitle }));
    rebuildHeader();
    render();
  });

  return {
    setTable(nextTable, columns) {
      if (!isTable(nextTable)) throw new Error('datagrid: setTable needs a tagged Table (tableOf)');
      colSpecs = columns;
      adopt(nextTable, buildGridModel(nextTable, columns, { rowHeight, measure, measureTitle }));
      active = null;
      pool.length = 0;
      win.replaceChildren();
      rebuildHeader();
      scroller.scrollTop = 0;
      render();
    },

    scrollToRow(i) {
      if (!model || model.rowCount === 0) return;
      scroller.scrollTop = offsetOfRow(model, Math.max(0, Math.min(model.rowCount - 1, i)));
      render();
    },

    prependRows(k, nextTable) {
      if (!model || !table) throw new Error('datagrid: prependRows before setTable');
      if (!Number.isInteger(k) || k < 0) throw new Error(`datagrid: prependRows k must be an integer ≥ 0, got ${k}`);
      if (!isTable(nextTable) || nextTable.rowCount !== table.rowCount + k) {
        throw new Error(`datagrid: prependRows(${k}) expects a table of ${table.rowCount + k} rows, got ${isTable(nextTable) ? nextTable.rowCount : 'not-a-table'}`);
      }
      // widths stay PINNED across live prepends (no re-measure jitter): rebuild with explicit px
      const pinned: GridColumnSpec[] = model.columns.map((c) => ({ key: c.key, title: c.title, width: c.width, align: c.align, decimals: c.decimals }));   // D11 p2 MED: decimals rides the pinned rebuild — dropping it reverted fixed-decimals columns to the compact voice on the FIRST live mutation
      if (active !== null) active += k;                    // same data row, k deeper
      adopt(nextTable, buildGridModel(nextTable, pinned, { rowHeight }));
      // scroll ANCHORING: grow the spacer first, then push scrollTop by exactly the added height
      spacer.style.height = `${model!.totalH}px`;
      scroller.scrollTop += k * rowHeight;
      render();
    },

    removeRow(i) {
      if (!model || !table) throw new Error('datagrid: removeRow before setTable');
      // re-derive, never cache: the columnar splice yields a NEW table; every index (zebra,
      // aria-rowindex, active) is recomputed from it at render — nothing stale can survive
      const pinned: GridColumnSpec[] = model.columns.map((c) => ({ key: c.key, title: c.title, width: c.width, align: c.align, decimals: c.decimals }));   // D11 p2 MED: decimals rides the pinned rebuild — dropping it reverted fixed-decimals columns to the compact voice on the FIRST live mutation
      const nextTable = removeTableRow(table, i);
      if (active !== null && active > i) active -= 1;
      adopt(nextTable, buildGridModel(nextTable, pinned, { rowHeight }));
      render();
    },

    dispose() {
      disposed = true;
      ro.disconnect();
      scroller.removeEventListener('scroll', onScroll);
      grid.removeEventListener('keydown', onKey);
      win.removeEventListener('pointerdown', onPointerDown);
      grid.remove();
    },
  };
}
