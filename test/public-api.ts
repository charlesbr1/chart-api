import {
  attachDatagrid, categoricalColumn, createChart, createRadialChart, createTreemapChart,
  numericColumn, tableOf, type ChartApi, type Table,
} from 'chart-api';

declare const host: HTMLElement;
const chart: ChartApi = createChart(host);
chart.setData([{ time: 1_767_225_600, open: 100, high: 104, low: 99, close: 103 }]);
chart.destroy();
const table: Table = tableOf([categoricalColumn('name', ['A']), numericColumn('value', [12])]);
const radial = createRadialChart(host, { type: 'pie' });
radial.setTable(table, { label: 'name', value: 'value' });
radial.destroy();
createTreemapChart(host).destroy();
attachDatagrid(host).dispose();
