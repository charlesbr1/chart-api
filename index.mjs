import { createChart as mountChart } from './src/chart/index.ts';
import { createRadialChart as mountRadialChart } from './src/chart/radial.ts';
import { createTreemapChart as mountTreemapChart } from './src/chart/treemap.ts';
import { attachDatagrid as mountDatagrid } from './src/chart-ui/datagrid.ts';
import { setIndicators } from './src/chart/indicators-registry.ts';
import { applyIndicatorCssVars } from './src/indicators/css-vars.ts';
import { createInstanceModel, instances, instSeriesKey } from './src/indicators/instances.ts';
import { INDICATOR_REGISTRY, INDICATOR_IDS } from './src/indicators/registry.ts';
import './src/user-annotations/index.ts';

setIndicators({ INDICATOR_REGISTRY, INDICATOR_IDS, createInstanceModel, instances, instSeriesKey, applyIndicatorCssVars });

export { buildSeries } from './src/chart/data.ts';
export { tableOf, numericColumn, datetimeColumn, categoricalColumn } from './src/chart-render/table.ts';

export function createChart(host, config) {
  host.classList.add('chart-api-host');
  return mountChart(host, config);
}

export function createRadialChart(host, config) {
  host.classList.add('chart-api-host');
  return mountRadialChart(host, config);
}

export function createTreemapChart(host, config) {
  host.classList.add('chart-api-host');
  return mountTreemapChart(host, config);
}

export function attachDatagrid(host, config) {
  host.classList.add('chart-api-grid');
  return mountDatagrid(host, config);
}
