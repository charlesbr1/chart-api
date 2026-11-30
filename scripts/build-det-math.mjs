// Régénère src/indicators/lib/det-math.ts depuis src/indicators/lib/det-transcend.ts (AssemblyScript) :
// compile → .wasm (temp) → base64 → réécrit det-math.ts (module embarqué, instancié sync).
// Nécessite la devDependency `assemblyscript`. Usage : node scripts/build-det-math.mjs
// (À relancer après toute modification de det-transcend.ts.)
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src/indicators/lib/det-transcend.ts');
const OUT = join(ROOT, 'src/indicators/lib/det-math.ts');
const asc = join(ROOT, 'node_modules/.bin/asc');

const tmp = mkdtempSync(join(tmpdir(), 'detwasm-'));
const wasmPath = join(tmp, 'det-transcend.wasm');
execFileSync(asc, [SRC, '-o', wasmPath, '-O3', '--converge', '--noAssert', '--runtime', 'stub', '--exportRuntime'], { stdio: 'inherit' });
const wasm = readFileSync(wasmPath);
const b64 = wasm.toString('base64');
rmSync(tmp, { recursive: true, force: true });

const out = `// src/indicators/lib/det-math.ts — transcendantaux DÉTERMINISTES cross-machine (log/exp/cos/atan/pow).
//
// Pourquoi : Math.log/exp/cos/atan/pow du moteur JS n'est PAS spécifié par IEEE-754 → peut
// différer d'1 ULP entre moteurs/plateformes (V8 vs JSC vs …). Pour un déterminisme cross-machine
// (replay / anti-triche), les ~7 kernels transcendantaux (fisher/chopZone/choppiness/
// historicalVolatility/mcginleyDynamic/alma/hammingMa) passent par CE module : AssemblyScript
// NativeMath (port libm pur WASM) → MÊME bytecode, MÊME résultat sur toute machine.
//
// L'arithmétique IEEE-754 (+ − × ÷ sqrt) est déjà déterministe → les 76 autres kernels restent JS.
//
// ⚙ GÉNÉRÉ par scripts/build-det-math.mjs (source = indicators/lib/det-transcend.ts). NE PAS éditer
// à la main. Le .wasm (AssemblyScript) est EMBARQUÉ en base64 et instancié SYNCHRONEMENT au
// chargement (module minuscule ; pas de fetch, pas de boot async). CSP : 'wasm-unsafe-eval'.
//
// Byte-identité PROUVÉE vs Math.* au niveau kernel (f32) : log (fisher) + atan/exp/cos/pow
// (chopZone/alma/hammingMa/mcginley) = 0 diff. La sortie f32 absorbe l'écart ULP f64 libm-vs-moteur.

const B64 =
  '${b64}';
const _bytes = Uint8Array.from(atob(B64), (c) => c.charCodeAt(0));
const _X: any = (new WebAssembly.Instance(
  new WebAssembly.Module(_bytes),
  { env: { abort() { throw new Error('det-math wasm abort'); } } },
).exports); // any : les exports WASM (WebAssembly.Exports) ne sont pas typés « callable »

let _ptr = 0, _cap = 0;
function _scratch(n: number): Float64Array {
  if (n > _cap) { _ptr = _X.__new(n * 8, 0); _cap = n; } // grow-on-demand (stub runtime : rares allocs)
  return new Float64Array(_X.memory.buffer, _ptr, n);
}

/** Logarithme népérien déterministe (scalaire). Pour les transcendantaux DANS une récursion. */
export const detLog = (x: number): number => _X.detLog(x);
/** Puissance déterministe (scalaire). */
export const detPow = (x: number, y: number): number => _X.detPow(x, y);
/** set I7 complet (§7.2) — scalaires épinglés, jamais Math.* du moteur (Flux P2 étape 3). */
export const detExp = (x: number): number => _X.detExp(x);
export const detSin = (x: number): number => _X.detSin(x);
export const detCos = (x: number): number => _X.detCos(x);
export const detTan = (x: number): number => _X.detTan(x);
export const detAtan = (x: number): number => _X.detAtan(x);
export const detAtan2 = (y: number, x: number): number => _X.detAtan2(y, x);
/** fmod IEEE-exact (P2.1) — ≡ \`%\` JS bit-à-bit, NaN fabriquée CANONICALISÉE dans l'AS
 * (le signe d'une NaN arithmétique est non-déterministe cross-moteur en wasm). */
export const detFmod = (x: number, y: number): number => _X.detFmod(x, y);

/** Exports wasm BRUTS pour la LIAISON DIRECTE wasm→wasm (imports \`detmath\` du module flux) :
 * quand l'import d'une instance est une fonction EXPORTÉE d'une autre instance, le moteur
 * court-circuite le trampoline JS (appel inter-modules direct) — mêmes fonctions que les
 * scalaires detLog/… ci-dessus, mêmes bits, zéro frame JS par appel per-bar. fmod compris
 * depuis P2.1 : le dernier trampoline JS per-bar est mort. */
export const DET_WASM_EXPORTS: {
  log(x: number): number; exp(x: number): number; sin(x: number): number; cos(x: number): number;
  tan(x: number): number; atan(x: number): number; pow(x: number, y: number): number; atan2(y: number, x: number): number;
  fmod(x: number, y: number): number;
} = {
  log: _X.detLog, exp: _X.detExp, sin: _X.detSin, cos: _X.detCos,
  tan: _X.detTan, atan: _X.detAtan, pow: _X.detPow, atan2: _X.detAtan2,
  fmod: _X.detFmod,
};

// Batch IN-PLACE sur un Float64Array (1 seule frontière JS↔WASM par colonne). Les NaN/sentinelles
// traversent (log(NaN)=NaN, etc.). L'appelant tronque ensuite en f32 au stockage (parité Math.*).
function _batch(fn: string, arr: Float64Array): Float64Array {
  const n = arr.length;
  const v = _scratch(n);
  v.set(arr);
  _X[fn](_ptr, n);
  arr.set(v);
  return arr;
}
/** ln en place sur un Float64Array. */
export const detLogArray = (a: Float64Array): Float64Array => _batch('logArray', a);
/** atan en place sur un Float64Array. */
export const detAtanArray = (a: Float64Array): Float64Array => _batch('atanArray', a);
/** exp en place sur un Float64Array. */
export const detExpArray = (a: Float64Array): Float64Array => _batch('expArray', a);
/** cos en place sur un Float64Array. */
export const detCosArray = (a: Float64Array): Float64Array => _batch('cosArray', a);
`;
writeFileSync(OUT, out);
console.log(`det-math.ts régénéré (wasm ${wasm.length} o, b64 ${b64.length} chars).`);
