import {
  attachDatagrid, categoricalColumn, createChart, createRadialChart, createTreemapChart, datetimeColumn,
  numericColumn, tableOf,
} from '../dist/chart-api.js';
import { feeds, groups, samples } from './gallery-data.mjs';

const query = new URLSearchParams(location.search);
const fr = query.get('lang') === 'fr';
const langIndex = fr ? 1 : 0;
const titleKey = fr ? 'fr' : 'en';
const sample = samples.find(({ id }) => id === query.get('sample')) || samples[0];
const plot = document.querySelector('#plot');
const select = document.querySelector('#sample');
const fault = document.querySelector('#fault');
const capture = query.get('capture') === '1';
document.documentElement.lang = fr ? 'fr' : 'en';
document.documentElement.classList.toggle('capture', capture);
document.querySelector('label[for=sample]').textContent = fr ? 'Type de graphique' : 'Chart type';
document.querySelector('#title').textContent = sample[titleKey];
document.querySelector('#data').textContent = feeds[sample.feed][langIndex];
plot.setAttribute('aria-label', sample[titleKey]);
plot.dataset.kind = sample.factory;

for (const [family, titles] of Object.entries(groups)) {
  const group = document.createElement('optgroup');
  group.label = titles[langIndex];
  for (const entry of samples.filter((entry) => entry.family === family)) {
    const option = document.createElement('option');
    option.value = entry.id;
    option.textContent = entry[titleKey];
    group.append(option);
  }
  select.append(group);
}
select.value = sample.id;
select.addEventListener('change', () => {
  query.set('sample', select.value);
  location.search = query.toString();
});
const lang = document.querySelector('#language');
const alternate = new URLSearchParams(query);
alternate.set('lang', fr ? 'en' : 'fr');
lang.href = '?' + alternate.toString();
lang.textContent = fr ? 'English' : 'Français';
lang.lang = fr ? 'en' : 'fr';

const seq = (count, at) => Array.from({ length: count }, (_, index) => at(index));
const round2 = (n) => Math.round(n * 100) / 100;
const palette = ['#55d8bd', '#6ca9ff', '#ffc86e', '#f48aa6', '#a898ff'];
const names = fr ? ['Nord', 'Ouest', 'Centre', 'Est', 'Sud'] : ['North', 'West', 'Central', 'East', 'South'];
const day = 86400;
const first = 1767225600;

function prices(sample) {
  const count = sample.family === 'transforms' ? 121 : 56;
  const trend = sample.type === 'kagi'
    ? (i) => 101 + 6 * Math.sin(i * 0.47) + 3.6 * Math.cos(i * 0.19) + 0.09 * i
    : (i) => 101 + 9 * Math.sin(i * 0.13) + 4.4 * Math.sin(i * 0.31) + 0.12 * i;
  return seq(count, (i) => {
    const close = trend(i) + 0.95 * Math.sin(i * 1.88);
    const open = trend(i - 1) + 1.2 * Math.cos(i * 1.39);
    return {
      time: first + i * day,
      open: round2(open), high: round2(Math.max(open, close) + 0.8 + 1.1 * (1 + Math.sin(i * 0.81))),
      low: round2(Math.min(open, close) - 0.7 - (1 + Math.cos(i * 0.59))), close: round2(close),
      volume: Math.round(110 + 67 * (1 + Math.sin(i * 0.19)) + 60 * (1 + Math.cos(i * 0.15))),
    };
  });
}

function usesNumericX(sample) {
  return sample.feed === 'xyz' || sample.feed === 'bubble' || sample.type === 'scatter';
}

function cartesianTable(sample) {
  const datetime = !usesNumericX(sample);
  const put = (channels) => tableOf(Object.entries(channels).map(([name, values]) =>
    datetime && name === 'x'
      ? datetimeColumn(name, values.map((value) => (first + value * day) * 1000))
      : numericColumn(name, values)));
  const x = sample.type === 'spline' ? seq(11, (i) => i * 4) : seq(39, (i) => i);
  const wave = (i) => 3.7 * Math.sin(i * 0.34) + 3.1 * Math.cos(i * 0.18) + 0.27 * i;
  const y = x.map((i) => round2((sample.type === 'columns' ? -5 : 16) + wave(i) + (sample.type === 'scatter' ? 3.5 * Math.sin(i * 2.17) : 0)));
  if (sample.feed === 'range-band') {
    return [put({
      x, lo: y.map((v, i) => v - 4 - 1.5 * Math.sin(i * 0.22)),
      hi: y.map((v, i) => v + 8 + 3.2 * Math.sin(i * 0.28)),
    }), { x: 'x', lo: 'lo', hi: 'hi' }];
  }
  if (sample.feed === 'bubble') {
    return [put({
      x: x.filter((_, i) => i % 2 === 0),
      y: y.filter((_, i) => i % 2 === 0),
      size: seq(20, (i) => round2(4 + (1 + Math.cos(i * 1.62)) * (9 + i * 2.5))),
    }), { x: 'x', y: 'y', size: 'size' }];
  }
  if (sample.feed === 'xyz') {
    return [put({ x, y, z: seq(x.length, (i) => 30 * Math.sin(i * 0.31) + 0.3 * i) }), { x: 'x', y: 'y', z: 'z' }];
  }
  return [put({ x, y }), { x: 'x', y: 'y' }];
}

function accepted(result) {
  if (!result.ok) throw new Error(result.errors.map((error) => error.message ?? error.code).join(', '));
}

function frames(count) {
  return new Promise((resolve) => {
    const tick = () => --count > 0 ? requestAnimationFrame(tick) : resolve();
    requestAnimationFrame(tick);
  });
}

function once(api, name) {
  return new Promise((resolve, reject) => {
    const off = api.subscribe(name, () => {
      clearTimeout(timeout);
      off();
      resolve();
    });
    const timeout = setTimeout(() => {
      off();
      reject(new Error('No ' + name + ' event'));
    }, 12000);
  });
}

async function openCartesian(sample) {
  const api = createChart(plot, {
    asset: 'DEMO', type: sample.type, typeParams: sample.params, drawings: false,
    gpuDisplay: 'active', indicators: [], priceBadge: false, timeAxis: !usesNumericX(sample),
    localization: { priceFormatter: new Intl.NumberFormat(fr ? 'fr-FR' : 'en-US', { maximumFractionDigits: 1 }).format },
  });
  const rendered = once(api, '3dReady');
  api.setScaleMode('linear');
  if (sample.feed === 'ohlc') {
    api.setData(prices(sample), { asset: 'DEMO', tf: '1d', priceDecimals: 1 });
  } else if (sample.feed === 'heat-grid') {
    const columns = 40, rows = 23;
    const values = seq(columns * rows, (i) => {
      const x = (i % columns) / columns, y = Math.floor(i / columns) / rows;
      const ridge = Math.exp(-Math.pow((y - 0.42 - 0.25 * Math.sin(x * 8)) * 5.2, 2));
      const peak = Math.exp(-39 * (Math.pow(x - 0.73, 2) + Math.pow(y - 0.75, 2)));
      return 0.09 + ridge * 0.58 + peak * 0.51 + 0.11 * Math.sin(x * 29 + y * 18);
    });
    accepted(api.setHeatGrid({ values, columns, rows, level0: 1, pitch: 1, domain: { lo: 0, hi: 1.2 } }));
  } else if (sample.feed === 'boxes') {
    const categories = fr ? ['Lundi', 'Mardi', 'Mercredi', 'Jeudi', 'Vendredi', 'Samedi'] : ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    accepted(api.setBoxes(categories.map((category, i) => {
      const median = [31, 45, 37, 58, 52, 63][i];
      return { category, min: median - 19, q1: median - 8 - i, median, q3: median + 7 + i, max: median + 17 + 2 * i };
    })));
  } else if (sample.feed === 'categories') {
    accepted(api.setTable(tableOf([
      categoricalColumn('region', names), numericColumn('change', [12, -7, 22, 4, -12]),
    ]), { x: 'region', y: 'change' }, { priceDecimals: 0 }));
  } else {
    const [table, binding] = cartesianTable(sample);
    accepted(api.setTable(table, binding, { priceDecimals: 1 }));
  }
  await rendered;
  if (sample.tilt) {
    api.set3DConfig({ depthScale: sample.type === 'surface' ? 0.45 : 0.28 });
    api.set3DRotation(38);
    api.set3DYaw(-12);
  }
  const seriesLength = api.getState().seriesLen;
  if (!(seriesLength > 0) || api.getType() !== sample.type) throw new Error('Unexpected Cartesian render state');
  api.setVisibleRange(0, seriesLength - 1);
  await frames(7);
  return {
    ready: true, type: api.getType(), rowCount: seriesLength, rotation: api.get3DRotation(),
    dispose: () => api.destroy(),
  };
}

function hierarchy() {
  const labels = fr
    ? [['Nord', 'Orion', 'Véga', 'Nova'], ['Centre', 'Lumen', 'Sirius', 'Atlas'], ['Sud', 'Lyra', 'Pulsar', 'Nébuleuse']]
    : [['North', 'Orion', 'Vega', 'Nova'], ['Central', 'Lumen', 'Sirius', 'Atlas'], ['South', 'Lyra', 'Pulsar', 'Nebula']];
  return {
    id: fr ? 'Groupes' : 'Groups', children: labels.map(([label, ...leaves], branch) => ({
      id: label,
      children: leaves.map((leaf, row) => ({
        id: leaf, value: [[32, 17, 9], [19, 15, 7], [17, 8, 5]][branch][row],
      })),
    })),
  };
}

function polarSeries(kind) {
  const thetaDeg = seq(kind === 'points' ? 29 : 49, (i) => i * (kind === 'points' ? 12.4 : 7.5));
  const radius = thetaDeg.map((theta, i) => 48 + 21 * Math.sin(theta * Math.PI / 120) + 8 * Math.cos(i * 1.8));
  if (kind === 'points') return [{ kind, thetaDeg, r: radius, radiusPx: 5, color: palette[2] }];
  if (kind === 'line') return [
    { kind, thetaDeg, r: radius, widthPx: 2.4, curved: true, color: palette[0] },
    { kind, thetaDeg, r: radius.map((value, i) => 52 + 17 * Math.sin(i * 0.35 + 2) - value * 0.17), curved: true, color: palette[4] },
  ];
  if (kind === 'area') return [
    { kind, thetaDeg, rOut: radius.map((value) => value + 10), rIn: radius.map((value) => value * 0.42), curved: true, color: palette[1] },
  ];
  return [
    { kind, fromDeg: 18, toDeg: 83, rInFrac: 0.30, rOutFrac: 0.91, color: palette[1] },
    { kind, fromDeg: 91, toDeg: 178, rInFrac: 0.30, rOutFrac: 0.75, color: palette[0] },
    { kind, fromDeg: 193, toDeg: 292, rInFrac: 0.30, rOutFrac: 0.99, color: palette[2] },
    { kind, fromDeg: 302, toDeg: 371, rInFrac: 0.30, rOutFrac: 0.62, color: palette[3] },
  ];
}

async function openRadial(sample) {
  const api = createRadialChart(plot, { type: sample.type, motion: 'off', ...sample.config });
  if (sample.feed === 'slices') {
    accepted(api.setData(names.map((label, i) => ({ label, value: [32, 24, 19, 15, 10][i] }))));
  } else if (sample.feed === 'tree') {
    accepted(api.setTree(hierarchy()));
  } else if (sample.feed === 'gauge') {
    accepted(api.setGauge({
      value: 73, min: 0, max: 100, unit: '%', thresholds: [35, 70],
      zones: [{ from: 0, to: 35, color: palette[3] }, { from: 35, to: 70, color: palette[2] }, { from: 70, to: 100, color: palette[0] }],
    }));
  } else if (sample.feed === 'stages') {
    const labels = fr ? ['Visites', 'Intérêt', 'Essais', 'Commandes', 'Abonnements'] : ['Visits', 'Interest', 'Trials', 'Orders', 'Subscriptions'];
    accepted(api.setStages(labels.map((label, i) => ({
      label, value: (sample.type === 'pyramid' ? [115, 290, 520, 840, 1250] : [1250, 840, 520, 290, 115])[i],
    }))));
  } else if (sample.feed === 'spider') {
    accepted(api.setSpider({
      axes: fr ? ['Vitesse', 'Portée', 'Qualité', 'Coût', 'Impact', 'Fiabilité'] : ['Speed', 'Reach', 'Quality', 'Cost', 'Impact', 'Reliability'],
      series: [
        { label: 'Atlas', values: [84, 61, 89, 50, 72, 65], color: palette[0] },
        { label: 'Nova', values: [45, 81, 64, 88, 50, 92], color: palette[4] },
      ],
    }));
  } else if (sample.feed === 'polar-grid') {
    const sectors = 32, rings = 12;
    accepted(api.setPolarGrid({
      sectors, rings, rInFrac: 0.12, domain: { lo: 0, hi: 1.5 },
      values: seq(sectors * rings, (i) => {
        const angle = (i % sectors) * Math.PI / 16, radius = Math.floor(i / sectors) / rings;
        return 0.75 + 0.48 * Math.cos(angle * 2.5 - radius * 10) + 0.22 * Math.sin(angle * 3 + radius * 8);
      }),
    }));
  } else {
    accepted(api.setPolarSeries(polarSeries(sample.feed.slice(6)), { domain: { max: 100 } }));
  }
  const deadline = performance.now() + 12000;
  while (!api.getState().renderReady && performance.now() < deadline) await frames(1);
  const { type, renderReady } = api.getState();
  if (!renderReady || type !== sample.type) throw new Error('Radial WebGPU renderer unavailable');
  await frames(5);
  return { ready: true, type, dispose: () => api.destroy() };
}

async function openTreemap(sample) {
  const api = createTreemapChart(plot, { tiling: sample.tiling });
  accepted(api.setTree(hierarchy()));
  await frames(10);
  const { type, treemap } = api.getState();
  if (treemap.tiling !== sample.tiling || treemap.leaves !== 9) throw new Error('Unexpected treemap state');
  return { ready: true, type, dispose: () => api.destroy() };
}

function openGrid() {
  const labels = fr ? ['Région', 'Demandes', 'Conversion', 'Score'] : ['Region', 'Requests', 'Conversion', 'Score'];
  const keys = ['region', 'requests', 'conversion', 'score'];
  const api = attachDatagrid(plot, { label: sample[titleKey], rowHeight: 31 });
  api.setTable(tableOf([
    categoricalColumn(keys[0], seq(40, (i) => names[i % names.length] + ' · ' + (1 + Math.floor(i / names.length)))),
    numericColumn(keys[1], seq(40, (i) => 1403 + i * 17 + (i % 7) * 55)),
    numericColumn(keys[2], seq(40, (i) => round2(14 + ((i * 29) % 98) * 0.1))),
    numericColumn(keys[3], seq(40, (i) => round2(71 + (i * 28 % 91) * 0.23))),
  ]), keys.map((key, i) => ({ key, title: labels[i], width: [180, 148, 148, 138][i], ...(i > 0 ? { decimals: i === 1 ? 0 : 2 } : {}) })));
  return { ready: true, type: 'datagrid', dispose: () => api.dispose() };
}

try {
  const renderers = { chart: openCartesian, radial: openRadial, treemap: openTreemap, grid: openGrid };
  const { dispose, ...state } = await renderers[sample.factory](sample);
  window.galleryState = state;
  window.addEventListener('pagehide', dispose, { once: true });
} catch (error) {
  fault.textContent = error.message;
  fault.hidden = false;
  window.galleryState = { ready: false, error: error.message };
  throw error;
}
