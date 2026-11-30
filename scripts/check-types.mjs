import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = [
  fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)),
  '--noEmit', '--strict', '--module', 'NodeNext', '--target', 'ES2022',
  fileURLToPath(new URL('../test/public-api.ts', import.meta.url)),
];
execFileSync(process.execPath, args, { stdio: 'inherit' });
