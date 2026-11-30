import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { samples } from '../examples/gallery-data.mjs';

const root = new URL('../', import.meta.url);
const output = new URL('docs/gallery/', root);
const requested = new Set(process.argv.slice(2));
const queue = requested.size ? samples.filter((sample) => requested.has(sample.id)) : samples;
for (const id of requested) assert.ok(queue.some((sample) => sample.id === id), 'Unknown gallery sample: ' + id);

async function assertCompleteCatalog() {
  const read = (file) => readFile(new URL(file, root), 'utf8');
  const typeSource = (await read('src/chart/chart-api.d.ts')).replace(/\/\/[^\n]*/g, '');
  const radialSource = await read('src/chart/radial.ts');
  const treemapSource = await read('src/chart-render/treemap-layout.ts');
  const polarSource = radialSource.split('export type PolarSeriesSpec =')[1].split('export interface PolarSeriesOpts')[0];
  const ids = (union) => [...union.replace(/\/\/[^\n]*/g, '').matchAll(/'([^']+)'/g)].map((match) => match[1]).sort();
  const shown = (factory) => [...new Set(samples
    .filter((sample) => sample.factory === factory && sample.family !== 'internal')
    .map((sample) => sample.type))].sort();
  assert.equal(new Set(samples.map((sample) => sample.id)).size, samples.length, 'Duplicate gallery sample ID');
  assert.deepEqual(shown('chart'), ids(typeSource.match(/export type SeriesTypeId =([\s\S]*?);/)[1]));
  assert.deepEqual(shown('radial'), ids(radialSource.match(/export interface RadialConfig \{\s*type:([^;]+);/)[1]));
  assert.deepEqual(samples.filter((sample) => sample.tiling).map((sample) => sample.tiling).sort(),
    ids(treemapSource.match(/export type Tiling =([^;]+);/)[1]));
  assert.deepEqual(samples.filter((sample) => /^polar-(area|line|points|sector)$/.test(sample.id)).map((sample) => sample.id.slice(6)).sort(),
    [...polarSource.matchAll(/kind: '([^']+)'/g)].map((match) => match[1]).sort());
  assert.ok(samples.some((sample) => sample.factory === 'grid'), 'Missing datagrid');
}

const MIME = { css: 'text/css', html: 'text/html', js: 'application/javascript', mjs: 'application/javascript' };
const server = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://127.0.0.1').pathname;
  const match = /^\/(dist|examples)\/[\w.-]+\.(css|html|js|mjs)$/.exec(path);
  if (match) {
    try {
      const body = await readFile(new URL('.' + path, root));
      response.writeHead(200, { 'Content-Type': MIME[match[2]] }).end(body);
      return;
    } catch {
      // Report missing local build products to the browser.
    }
  }
  response.writeHead(404).end();
});

async function visiblePlotPixels(page, plot, hasCanvas) {
  const active = await plot.screenshot({ animations: 'disabled' });
  let withoutCanvas;
  if (hasCanvas) {
    const canvases = plot.locator('canvas');
    const visibility = await canvases.evaluateAll((nodes) => nodes.map((canvas) => {
      const previous = canvas.style.visibility;
      canvas.style.visibility = 'hidden';
      return previous;
    }));
    withoutCanvas = await plot.screenshot({ animations: 'disabled' });
    await canvases.evaluateAll((nodes, previous) => nodes.forEach((canvas, i) => {
      canvas.style.visibility = previous[i];
    }), visibility);
  }
  return page.evaluate(async ([active, withoutCanvas]) => {
    const pixelsOf = async (base64) => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + base64;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d', { willReadFrequently: true });
      context.drawImage(image, 0, 0);
      const trim = 18;
      return context.getImageData(trim, trim, image.width - trim * 2, image.height - trim * 2).data;
    };
    const pixels = await pixelsOf(active);
    const background = withoutCanvas ? await pixelsOf(withoutCanvas) : null;
    let painted = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      if (background) {
        const difference = Math.abs(pixels[i] - background[i]) + Math.abs(pixels[i + 1] - background[i + 1])
          + Math.abs(pixels[i + 2] - background[i + 2]);
        if (difference > 16) painted++;
      } else if (Math.min(pixels[i], pixels[i + 1], pixels[i + 2]) > 145) painted++;
    }
    return painted;
  }, [active.toString('base64'), withoutCanvas?.toString('base64')]);
}

await assertCompleteCatalog();
await mkdir(output, { recursive: true });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const temporary = await mkdtemp(join(tmpdir(), 'chart-api-gallery-'));
const input = join(temporary, 'capture.png');
let browser;
try {
  browser = await chromium.launch({
    channel: 'chromium',
    args: ['--enable-unsafe-webgpu', '--enable-features=WebGPU'],
  });
  const page = await browser.newPage({
    viewport: { width: 840, height: 450 },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
    locale: 'en-US',
    timezoneId: 'UTC',
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (response.status() >= 400 && !response.url().endsWith('/favicon.ico')) {
      errors.push(response.status() + ' ' + response.url());
    }
  });

  for (const sample of queue) {
    errors.length = 0;
    await page.goto(origin + '/examples/gallery.html?capture=1&sample=' + encodeURIComponent(sample.id));
    await page.waitForFunction(() => window.galleryState, null, { timeout: 15000 });
    const state = await page.evaluate(() => window.galleryState);
    assert.equal(state.ready, true, sample.id + ': ' + (state.error ?? errors.join('; ')));
    assert.equal(state.type, sample.type);
    if (sample.tilt) assert.ok(state.rotation > 20, sample.id + ': tilt was not applied');
    const plot = page.locator('#plot');
    if (sample.factory === 'grid') {
      assert.ok(await plot.locator('[role="gridcell"]').count() >= 20, 'Datagrid has no visible rows');
    } else {
      await plot.locator('canvas').first().waitFor({ state: 'visible' });
    }
    const pixels = await visiblePlotPixels(page, plot, sample.factory !== 'grid');
    assert.ok(pixels > 300, sample.id + ': drawing has only ' + pixels + ' verified pixels');
    assert.deepEqual(errors, [], sample.id + ': browser error');
    const png = await page.locator('#preview').screenshot({ animations: 'disabled' });
    const path = fileURLToPath(new URL(sample.id + '.webp', output));
    await writeFile(input, png);
    execFileSync('cwebp', ['-quiet', '-q', '88', '-m', '6', '-sharp_yuv', '-metadata', 'none', input, '-o', path]);
    console.log(sample.id + ' · ' + (await readFile(path)).length + ' bytes · ' + pixels + ' verified pixels');
  }
} finally {
  await browser?.close();
  server.close();
  await rm(temporary, { recursive: true, force: true });
}
