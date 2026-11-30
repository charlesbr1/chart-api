// src/indicators/color-split.ts — S11 (§10) : le transport SANS PERTE d'une couleur u32 par les
// colonnes f32 du moteur. Détail ÉPINGLÉ, source UNIQUE (patron `chart-render/rgba-css.ts`).
//
// POURQUOI CE FICHIER EXISTE. Le canal `{ color: }` de flux produit un 0xRRGGBBAA (u32) ; le
// transport de colonnes du moteur est en Float32Array, dont la mantisse fait 24 bits — un u32
// n'y round-trip pas. C'est LA raison pour laquelle la couleur vivait hors ECOLS, au prix d'un
// run du dag sur TOUT l'historique à chaque révision de données (mesuré : linéaire, ~450 ms à
// 100 k barres, quand le chemin fenêtré du moteur coûte 1,11 ms — PLAT).
//
// Le découpage lève l'obstacle sans rien coûter : DEUX colonnes dont chacune est un entier
// exactement représentable en f32 (tout entier ≤ 2²⁴ l'est).
//     rgb = c >>> 8   ≤ 0xFFFFFF = 16 777 215 < 2²⁴ = 16 777 216
//     a   = c & 255   ≤ 255
//
// POURQUOI 24/8 ET PAS 16/16 — la vraie raison, après vérification. Ce n'est PAS l'exactitude :
// un découpage 16/16 serait exact lui aussi (chaque moitié ≤ 65 535 < 2²⁴). La première version
// de ce commentaire affirmait le contraire — le test de borne l'a réfutée sur-le-champ, et le
// mutant « 16/16 » est donc un ÉQUIVALENT, consigné ici et TENU HORS DU CATALOGUE.
// La raison est SÉMANTIQUE : le test « y a-t-il un override ? » du rendu est `(c & 255) === 0`,
// et il se lit DIRECTEMENT sur la colonne alpha, sans recombiner. Deux moitiés arbitraires
// n'auraient rien porté ; celles-ci portent les deux notions que le rendu manipule vraiment.
//
// CE QU'ON N'ÉCRIT PAS : réinterpréter le u32 comme un motif de bits f32 (une seule colonne).
// L'affectation `outs[name][i] = state[name]` du moteur est une CONVERSION f64→f32, pas un
// transtypage, et les charges utiles de NaN n'y survivent pas — beaucoup de couleurs tombent sur
// un motif NaN. Astucieux, et faux.

/** noms des deux colonnes de sortie. Les noms de séries flux sont des identifiants, ou `v`/`v<j>`,
 *  et la dédup produit `<nom>#<indice>` : AUCUN ne peut COMMENCER par `#`. La collision est donc
 *  structurellement impossible, pas seulement improbable. */
export const COLOR_RGB = '#c.rgb';
export const COLOR_A = '#c.a';

/** partie RGB (24 bits) d'un 0xRRGGBBAA. `na` (NaN) → 0 : `NaN >>> 8` vaut 0, donc une couleur
 *  absente se transporte en transparent SANS garde — exactement le `na → 0` du canal plein. */
export const colorRgbOf = (c: number): number => c >>> 8;

/** canal alpha (8 bits). Idem : NaN → 0 ⇒ « pas d'override », le prédicat du rendu. */
export const colorAlphaOf = (c: number): number => c & 255;

/** recompose le u32 depuis les deux colonnes. `>>> 0` rend un u32 non signé même si les colonnes
 *  portent du NaN (colonne absente / barre hors fenêtre) : `NaN * 256 + NaN >>> 0` = 0 = transparent. */
export const colorJoin = (rgb: number, a: number): number => (rgb * 256 + a) >>> 0;
