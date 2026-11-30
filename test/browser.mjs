import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';

const root = new URL('../', import.meta.url);
const contentTypes = { js: 'application/javascript', html: 'text/html', css: 'text/css' };

test('browser bundle paints charts, renders the datagrid and disposes', { timeout: 35_000 }, async (t) => {
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (!/^\/(examples|dist)\/[\w.-]+\.(js|html|css)$/.test(path)) {
      res.writeHead(404).end();
      return;
    }
    try {
      const body = await readFile(new URL('.' + path, root));
      res.writeHead(200, { 'Content-Type': contentTypes[path.split('.').at(-1)] }).end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({
    channel: 'chromium',
    args: ['--enable-unsafe-webgpu', '--enable-features=WebGPU'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const failures = [];
  const workerResponses = [];
  page.on('pageerror', (err) => failures.push(err.message));
  page.on('response', (res) => {
    if (res.status() >= 400 && !res.url().endsWith('/favicon.ico')) failures.push(res.url());
    if (/\/dist\/.*-worker\.js$/.test(res.url())) workerResponses.push(res.url());
  });

  await page.goto(url + '/examples/basic.html');
  await page.locator('#grid [role="gridcell"]').filter({ hasText: 'Alpha' }).waitFor({ timeout: 6_000 });
  assert.equal(await page.locator('#chart .chart-svg').evaluate((svg) => getComputedStyle(svg).position), 'absolute');

  const state = await page.evaluate(async () => {
    const { createChart, createRadialChart, createTreemapChart } = await import('/dist/chart-api.js');
    const addHost = () => {
      const el = document.createElement('div');
      el.style.cssText = 'width:480px;height:270px';
      document.body.append(el);
      return el;
    };
    const bars = Array.from({ length: 24 }, (_, i) => ({
      time: 1767225600 + 86400 * i, open: 100 + i, high: 103 + i, low: 99 + i, close: 102 + i,
    }));
    const chartHost = addHost();
    const chart = createChart(chartHost);
    const firstPaint = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('No 3dReady event received')), 15_000);
      const unsubscribe = chart.subscribe('3dReady', () => {
        clearTimeout(timeout);
        unsubscribe();
        resolve();
      });
    });
    chart.setData(bars);
    await firstPaint;
    const candleCount = chart.get3DCandleCount();
    chart.destroy();
    const chartRemoved = chartHost.childElementCount === 0;

    const radialHost = addHost();
    const radial = createRadialChart(radialHost, { type: 'donut', motion: 'off' });
    const radialAccepted = radial.setData([{ label: 'Alpha', value: 30 }, { label: 'Beta', value: 60 }]).ok;
    const deadline = performance.now() + 10_000;
    while (!radial.getState().renderReady && performance.now() < deadline) {
      await new Promise(requestAnimationFrame);
    }
    const radialRendered = radial.getState().renderReady;
    radial.destroy();

    const treeHost = addHost();
    const tree = createTreemapChart(treeHost);
    const treeAccepted = tree.setTree({ id: 'root', label: 'Total', children: [{ id: 'a', label: 'Alpha', value: 30 }] }).ok;
    const treeLeaves = tree.getState().treemap.leaves;
    tree.destroy();
    return { candleCount, chartRemoved, radialAccepted, radialRendered, treeAccepted, treeLeaves };
  });
  assert.ok(state.candleCount > 0, JSON.stringify(state));
  assert.equal(state.chartRemoved, true);
  assert.equal(state.radialAccepted, true);
  assert.equal(state.radialRendered, true);
  assert.equal(state.treeAccepted, true);
  assert.equal(state.treeLeaves, 1);
  assert.ok(workerResponses.some((worker) => worker.endsWith('/render-worker.js')), workerResponses.join(', '));
  assert.deepEqual(failures, []);
});
