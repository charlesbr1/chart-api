// src/indicators/lib/det-transcend.ts — SOURCE AssemblyScript du module WASM transcendantaux déterministes.
//
// ⚠ Ce N'EST PAS du TypeScript : c'est de l'AssemblyScript (types usize/i32/f64, load/store<T>).
//   Exclu de `tsc` (tsconfig.exclude) ; non importé par le bundle JS.
//
// Rôle : exposer log/exp/cos/atan + pow DÉTERMINISTES (AssemblyScript NativeMath = port libm pur
//   WASM → MÊME bytecode, MÊME résultat sur toute machine). Consommé par indicators/lib/det-math.ts
//   (qui embarque le .wasm compilé en base64 et l'instancie synchronement). Voir det-math.ts.
//
// RÉGÉNÉRER après modification :
//   npm i -D assemblyscript            # (si absent)
//   node scripts/build-det-math.mjs    # compile ce .ts → .wasm → base64 → réécrit det-math.ts
//
// ABI : pointeurs en OCTETS. Batch in-place sur des tableaux f64 (1 frontière JS↔WASM/colonne) +
//   scalaires (transcendantaux DANS une récursion : fisher ln, mcginley pow).

@inline function ld(p: usize, i: i32): f64 { return load<f64>(p + (<usize>i << 3)); }
@inline function st(p: usize, i: i32, v: f64): void { store<f64>(p + (<usize>i << 3), v); }

export function logArray(ptr: usize, n: i32): void { for (let i = 0; i < n; i++) st(ptr, i, Math.log(ld(ptr, i))); }
export function atanArray(ptr: usize, n: i32): void { for (let i = 0; i < n; i++) st(ptr, i, Math.atan(ld(ptr, i))); }
export function expArray(ptr: usize, n: i32): void { for (let i = 0; i < n; i++) st(ptr, i, Math.exp(ld(ptr, i))); }
export function cosArray(ptr: usize, n: i32): void { for (let i = 0; i < n; i++) st(ptr, i, Math.cos(ld(ptr, i))); }
export function detLog(x: f64): f64 { return Math.log(x); }
export function detPow(x: f64, y: f64): f64 { return Math.pow(x, y); }
// set I7 COMPLET (§7.2 : « log/exp/sin/cos/tan/atan/atan2/pow » — énoncé générique pour
// qu'aucun transcendantal ajouté plus tard ne contourne la gate) — Flux P2 étape 3
export function detExp(x: f64): f64 { return Math.exp(x); }
export function detSin(x: f64): f64 { return Math.sin(x); }
export function detCos(x: f64): f64 { return Math.cos(x); }
export function detTan(x: f64): f64 { return Math.tan(x); }
export function detAtan(x: f64): f64 { return Math.atan(x); }
export function detAtan2(y: f64, x: f64): f64 { return Math.atan2(y, x); }
/** fmod IEEE-exact (P2.1 flux) : le `%` f64 d'AssemblyScript = NativeMath.mod (port musl,
 * algorithme ENTIER — exact, zéro arrondi) ≡ le `%` JS bit-à-bit… SAUF la NaN FABRIQUÉE
 * (x = ±Inf, ou y = ±0 : musl la produit par une arithmétique dont le SIGNE est
 * non-déterministe cross-moteur en wasm) — canonicalisée ICI (r ≠ r ⇒ NaN 0x7ff8…).
 * Mesuré au spike P2.1 : 2 divergences / 1 000 945 paires SANS cette garde (x = −Inf),
 * 0 divergence AVEC. La garde coûte un f64.eq + select par appel — négligeable. */
export function detFmod(x: f64, y: f64): f64 {
  const r = x % y;
  return r == r ? r : NaN;
}
