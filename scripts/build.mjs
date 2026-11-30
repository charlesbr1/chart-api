import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const entryPoints = {
  'chart-api': 'index.mjs',
  'path-worker': 'src/chart-render/path-worker.ts',
  'indicator-worker': 'src/indicators/engine-worker.ts',
  'render-worker': 'src/chart-3d/webgpu/render-worker.ts',
  'stats-worker': 'src/chart/stats-worker.ts',
};
const workerNames = new Map(
  Object.entries(entryPoints).slice(1).map(([output, source]) => [source.split('/').at(-1), output]),
);

await rm(dist, { recursive: true, force: true });
await mkdir(dist);
await build({
  absWorkingDir: root,
  entryPoints,
  outdir: dist,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  define: { __DEV__: 'false' },
  plugins: [{
    name: 'browser-worker-urls',
    setup(builder) {
      builder.onLoad({ filter: /\.ts$/ }, async ({ path }) => {
        const source = await readFile(path, 'utf8');
        const contents = source.replace(
          /new URL\(['"](?:[^'"]*\/)?([\w-]+-worker\.ts)['"], import\.meta\.url\)/g,
          (expression, filename) => {
            const worker = workerNames.get(filename);
            if (!worker) throw new Error(`Missing worker entry for ${expression} in ${path}`);
            return `new URL('./${worker}.js', import.meta.url)`;
          },
        );
        return { contents, loader: 'ts' };
      });
    },
  }],
});

execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', join(root, 'tsconfig.json')], { stdio: 'inherit' });
await Promise.all([
  copyFile(join(root, 'index.d.ts'), join(dist, 'index.d.ts')),
  copyFile(join(root, 'src/chart/chart-api.d.ts'), join(dist, 'src/chart/chart-api.d.ts')),
  copyFile(join(root, 'src/chart/chart-internal.d.ts'), join(dist, 'src/chart/chart-internal.d.ts')),
  copyFile(join(root, 'chart.css'), join(dist, 'chart.css')),
]);
