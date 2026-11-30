// src/indicators/lib/util.ts — helpers numériques partagés de la lib indicateurs.
//
// fmax / fmin reproduisent la sémantique de `f32::max` / `f32::min` de Rust :
// ils IGNORENT un opérande NaN (résultat NaN seulement si les DEUX le sont).
// `Math.max` / `Math.min` natifs PROPAGENT NaN — donc un seul NaN d'entrée
// (barre manquante / gap) empoisonnerait toute la suite d'une série (ATR, etc.).
// On calcule en f64 (la valeur n'est arrondie qu'au stockage f32) : ces helpers
// ne touchent QUE la sémantique NaN, pas la précision.
/** max NaN-ignorant (≡ `f32::max` Rust). */
export const fmax = (a: number, b: number): number => (Number.isNaN(a) ? b : (Number.isNaN(b) ? a : (a > b ? a : b)));
/** min NaN-ignorant (≡ `f32::min` Rust). */
export const fmin = (a: number, b: number): number => (Number.isNaN(a) ? b : (Number.isNaN(b) ? a : (a < b ? a : b)));
