// src/chart-3d/webgpu/shaders/scene.wgsl.ts — the FLUX SCENE primitive kernels (P3-T3.b1).
//
// Two tiny instanced SDF programs paint the flux-canvas RETAINED SCENE (draw-list runtime,
// flux display §7.2 "per-barre → packInstances = 1 instanced draw"): the renderer stays
// BLIND to flux — it consumes neutral instance streams the flux overlay (T3.c) packs from
// its materialized draw-list. The pfglyph idiom throughout: a ±1 unit quad (particleQuad
// template) expanded per instance, analytic 1-px feather (no MSAA dependence — correct on
// the flat1x single-sample path), premultiplied output, painter's order (no depth write).
//
// · SCENE_SHAPE_WGSL — one pipeline for every CLOSED shape of the scene vocabulary:
//     kind 0 = disc (dot)            — sd = |p| − r                (half.x = r)
//     kind 1 = annulus (ring)        — sd = max(|p|−r, inner−|p|)  (param = inner radius px)
//     kind 2 = round box (rect/square) — iq round-box              (param = corner radius px)
//     kind 3 = equilateral triangle  — iq exact                    (half.x = r)
//     kind 4 = regular n-gon (poly)  — iq exact                    (param = n sides ≥ 3)
//   The KIND is a PER-DRAW uniform (a scene NODE's instances share one shape — the
//   per-node instanced-draw model), so the fs branch is uniform per draw. Fill AND stroke
//   composite in one pass: stroke (±sw/2 band on the SDF zero-set) SOURCE-OVER fill.
//   `circle` (stroke-only) = fill alpha 0 + stroke; `dot` = fill only. Instance colors ride
//   unorm8x4 (bytes r,g,b,a in buffer order — the CPU packs a u32 view little-endian
//   0xAABBGGRR, i.e. r = low byte); straight alpha in memory, premultiplied in the fs.
//   Rotation spins the QUAD while the fs keeps the shape's own frame (the interpolated
//   local point is linear under the rotated mapping — exact, zero fs cost).
//
// · SCENE_SEG_WGSL — capsule segments (line 2-points, trend/level lines): per instance
//   p0→p1 (data-space via the vp affine, identity for px draws), width px, color.
//   Round caps are the capsule SDF's natural end (zero-length segments degrade to discs —
//   the guarded dir keeps NaN out).
//
// Uniform block (both): mat4 matrix ; p0 = (shapeKind|alphaMul, alphaMul|spare, …) ;
// vp = (sxX, txX, syY, tyY) data→px affine — the pfglyph contract verbatim.
//
// ── T5.b — le COMPOSITEUR (P3-T5, DESIGN-flux-scene-anim.md §4) ─────────────
// L'uniform gagne 3 SLOTS DE PROGRAMME + une méta (anim[3] + meta — push 24 → 40 floats,
// 160 o ≤ stride 256 de l'arena ; AUCUN layout d'instance ne change, AUCUN pipeline neuf).
// Un slot = {sel, K, clock, stag} : sel = ease·256 + kind·16 + canal (packSel de
// scene-anim.ts — LE contrat de fil, sel 0 = slot inerte) ; clock = u (finies) ou φ
// (périodiques), calculé CPU per-draw ; clock_i = clock − stag·i (la stagger-clock de
// columnProgress, per-instance via instance_index). meta = {targetRow, maskCiblé, 0, 0} :
// le bit s de mask restreint le slot s à l'instance targetRow (les effets frappent UNE
// instance — bounce/pulse ; les gens visent toutes). Les deltas x/y sont en PX
// POST-PROJECTION (le CPU convertit data→px à l'écriture — le shader reste vp-découplé).
// Le canal alpha est MULTIPLICATIF (clampé [0,1] par programme, composé avec l'alphaMul
// existant) ; half/rot/segW sont additifs, half clampé ≥ 0 (dégénéré = invisible propre).
// DÉFAUT INERTE PROUVÉ : sel = 0 ⇒ deltas 0 + alpha ×1 = arithmétique IDENTIQUE à T3/T4
// (les goldens gpu-oracle existants restent BYTE-STABLES — la gate T5.b).
// curveEval ≡ curveValue (scene-anim.ts) : mêmes formes, mêmes constantes — la parité se
// juge aux brackets des stills à phase injectée (les valeurs sont strate-b, hors-oracle).
const ANIM_WGSL = /* wgsl */ `
fn animEase(e : u32, t : f32) -> f32 {
  if (e == 1u) { return t * t * (3.0 - 2.0 * t); }                       // smooth
  if (e == 2u) {                                                        // inOutCubic
    if (t < 0.5) { return 4.0 * t * t * t; }
    let w = -2.0 * t + 2.0;
    return 1.0 - w * w * w / 2.0;
  }
  if (e == 3u) {                                                        // outBack (s défaut)
    let c1 = 1.70158;
    let c3 = c1 + 1.0;
    let v = t - 1.0;
    return 1.0 + c3 * v * v * v + c1 * v * v;
  }
  return t;                                                             // linear / pre (déjà easé CPU)
}
fn animHash(i : i32) -> f32 {
  // le hash mulberry-mix de scene-anim.ts BIT-À-BIT (u32 wrapping ≡ Math.imul) —
  // seed doré : hash(0) sans lui = −1 dégénéré (toute courbe noise naissait à −K)
  var x = u32(i) ^ 0x9e3779b9u;
  x = (x ^ (x >> 15u)) * 0x2c1b3c6du;
  x = (x ^ (x >> 12u)) * 0x297a2d39u;
  x = x ^ (x >> 15u);
  return (f32(x) / 4294967296.0) * 2.0 - 1.0;
}
fn animCurve(kind : u32, e : u32, clock : f32) -> f32 {
  let TAU = 6.283185307179586;
  if (kind == 1u) {                                                     // fin (ramp/sweep/tween)
    if (e == 15u) { return clock; }                                     // T7.d #6 — pre : valeur CPU EXACTE (overshoot springCurve pic 1,164 / anticipation bezier <0), NON-clampée ; le CPU clampe le TEMPS d'entrée [0,1] (overlay:498), le settle reste baké au repos ⇒ pas de crush du dépassement
    let uu = clamp(clock, 0.0, 1.0);
    if (uu <= 0.0) { return 0.0; }                                      // départ EXACT (bake packé)
    if (uu >= 1.0) { return 1.0; }                                      // settle EXACT (loi §2)
    return animEase(e, uu);
  }
  if (kind == 2u) { return (1.0 - cos(TAU * fract(clock))) * 0.5; }     // throb ∈ [0,1]
  if (kind == 3u) { return sin(TAU * fract(clock)); }                   // wave sin ∈ [−1,1]
  if (kind == 4u) { return 1.0 - 4.0 * abs(fract(clock + 0.25) - 0.5); } // wave tri
  if (kind == 5u) { return 2.0 * fract(clock) - 1.0; }                  // wave saw
  if (kind == 6u) {                                                     // spring 1−e^(−8u)cos(4πu)
    if (clock >= 1.0) { return 1.0; }
    let uu = max(clock, 0.0);
    return 1.0 - exp(-8.0 * uu) * cos(12.566370614359172 * uu);
  }
  if (kind == 7u) { return select(0.0, 1.0, clock >= 0.0 && clock <= 1.0); } // hold créneau
  if (kind == 8u) {                                                     // noise value-1D
    let i = i32(floor(clock));
    let f = fract(clock);
    let s = f * f * (3.0 - 2.0 * f);
    let a = animHash(i);
    return a + (animHash(i + 1) - a) * s;
  }
  if (kind == 9u) {                                                     // bounce (1−u)·sin 3πu
    let uu = clamp(clock, 0.0, 1.0);
    if (uu >= 1.0) { return 0.0; }
    return (1.0 - uu) * sin(9.42477796076938 * uu);
  }
  if (kind == 10u) {                                                    // pulse (1−u)·sin πu
    let uu = clamp(clock, 0.0, 1.0);
    if (uu >= 1.0) { return 0.0; }
    return (1.0 - uu) * sin(3.141592653589793 * uu);
  }
  if (kind == 11u) {                                                    // shake (1−u)·sin 8πu (CYC 4)
    let uu = clamp(clock, 0.0, 1.0);
    if (uu >= 1.0) { return 0.0; }
    return (1.0 - uu) * sin(TAU * 4.0 * uu);
  }
  if (kind == 12u) { return clock; }                                    // T7.j.1 now : IDENTITÉ raw-clock (slot.z = secondes écoulées wrappées NOW_WRAP — spin continu K·t)
  if (kind == 13u) { return (animHash(i32(floor(clock))) + 1.0) * 0.5; } // T7.j.1 rand : HASH-FLICKER ∈ [0,1] (slot.z = ms écoulées [⊕ seed CPU] — nouvelle valeur chaque frame, miroir curveValue/noiseHash)
  if (kind == 14u) { return 1.0; }                                      // T7.j.1b pick : CONST 1 — la sélection vit CPU-side (l'overlay écrit K = k·args[idx] per-frame, delta = K·1 = la valeur ; miroir curveValue(pick))
  return 0.0;                                                           // none / inconnu = inerte
}
// delta ADDITIF du canal ch pour l'instance i (somme des slots du canal, gate per-slot).
// T7.d #10 — iAmp = amplitude PER-INSTANCE (amp:feed) : MULTIPLICATIVE, gate par le bit sel 12
// (« amp-fed »). iAmp = 1 (défaut shape/seg, littéral tex/mesh) ⇒ select(1, 1, ·) = 1 ⇒ arithmétique
// IDENTIQUE à l'avant-T7.d (byte-stable). Le bit 12 EXIGE de MASQUER l'ease à &15u (elle était nue
// "sel >> 8u" : le bit 12 la corromprait en ease+16 → animEase(≥16)=linear ; obstacle B).
fn animDelta(ch : u32, i : u32, tk : f32, iAmp : f32) -> f32 {
  var acc = 0.0;
  for (var s = 0u; s < 3u; s++) {
    let slot = u.anim[s];
    let sel = u32(slot.x);
    if (sel == 0u || (sel & 15u) != ch) { continue; }
    if (tk < 0.0 && ((sel >> 4u) & 15u) == 1u) { continue; }            // c2.b — SENTINELLE settled (a_t0 = −1, batchés seuls), PAR-SLOT kind fin : l'instance est au repos, octets au genBase — re-poser K·c(1) doublerait. Les TRANSITOIRES (bounce/pulse/shake — c(u≥1)=0) passent : un effet ciblé ops/scene doit jouer sur un pool settled. Legacy inerte (tk = f32(i) >= 0).
    if ((((u32(u.animMeta.y) >> s) & 1u) != 0u) && (u.animMeta.x < 0.0 || i != u32(u.animMeta.x))) { continue; } // garde < 0 DÉFENSIVE-pure (RECORD r2-B : u32(f32<0) SATURE à 0 per spec W3C §15.7.6 [seul NaN est indeterminate] et && EST court-circuitant — l'invariant writer mask≠0⇒targetRow≥0 suffisait déjà ; coût nul, gardée)
    acc += select(1.0, iAmp, ((sel >> 12u) & 1u) != 0u) * slot.y * animCurve((sel >> 4u) & 15u, (sel >> 8u) & 15u, slot.z - slot.w * tk);
  }
  return acc;
}
// alpha MULTIPLICATIF (canal 0) — clampé [0,1] par programme, composé à l'alphaMul.
// T7.d #10 — même iAmp per-instance (amp:feed, gate bit sel 12) + même masque d'ease &15u.
fn animAlpha(i : u32, tk : f32, iAmp : f32) -> f32 {
  var m = 1.0;
  for (var s = 0u; s < 3u; s++) {
    let slot = u.anim[s];
    let sel = u32(slot.x);
    if (sel == 0u || (sel & 15u) != 0u) { continue; }
    if (tk < 0.0 && ((sel >> 4u) & 15u) == 1u) { continue; }            // c2.b — même sentinelle PAR-SLOT kind fin, neutre MULTIPLICATIF (skip ≡ ×1) : l'opacité naturelle de la rangée settlée est RE-FOLDÉE aux couleurs (bake.rows per-case)
    if ((((u32(u.animMeta.y) >> s) & 1u) != 0u) && (u.animMeta.x < 0.0 || i != u32(u.animMeta.x))) { continue; } // même garde défensive-pure (animAlpha — voir le record animDelta)
    if (((sel >> 14u) & 1u) != 0u) {                                    // T7.j.3 — WHEN-ALPHA-GATE (bit 14) : m ×= (curve cmp_dir K) ? 1 : 0 — K (slot.y) = SEUIL normalisé, dir = bit 15 (SET = '>', UNSET = '<') ; la base animMeta.z et iAmp ne s'appliquent JAMAIS à un gate (0/1 pur, jamais clampé-composé)
      let cg = animCurve((sel >> 4u) & 15u, (sel >> 8u) & 15u, slot.z - slot.w * tk);
      m *= select(select(0.0, 1.0, cg < slot.y), select(0.0, 1.0, cg > slot.y), ((sel >> 15u) & 1u) != 0u);
      continue;
    }
    m *= clamp(u.animMeta.z + select(1.0, iAmp, ((sel >> 12u) & 1u) != 0u) * slot.y * animCurve((sel >> 4u) & 15u, (sel >> 8u) & 15u, slot.z - slot.w * tk), 0.0, 1.0); // d4 — terme de BASE alpha (fa[14] : 0 legacy ≡ clamp(K·c) ; sweep/tween a→b : k·a + k·(b−a)·c — u=1 rend k·b EXACT, la continuité du settle-refold)
  }
  return m;
}
// ── T7.e #8 — colorMix OKLab (canaux 8 = mixFill / 9 = mixStroke, SHAPES seuls) ──
// Port de color-value.ts (constantes Ottosson 2020) : sRGB↔linéaire gamma EXACT par
// morceaux, cbrt IMPAIRE (sign·pow(|x|,⅓) — LMS légèrement négatif hors-gamut = total).
// GPU pow ≠ detPow ⇒ mix GPU ≈ CPU (jamais bit-exact) ; le settle-rebake CPU
// (scene-pack → oklabMix color-value, LA référence) retombe < 1 LSB (classe settles).
fn sceneSrgbLin(c : f32) -> f32 {
  return select(pow((c + 0.055) / 1.055, 2.4), c / 12.92, c <= 0.04045);
}
fn sceneLinSrgb(c : f32) -> f32 {
  return select(1.055 * pow(max(c, 0.0), 1.0 / 2.4) - 0.055, 12.92 * c, c <= 0.0031308);
}
fn sceneCbrt(x : f32) -> f32 {
  return sign(x) * pow(abs(x), 1.0 / 3.0);
}
fn sceneLinOklab(c : vec3<f32>) -> vec3<f32> {
  let l = sceneCbrt(0.4122214708 * c.x + 0.5363325363 * c.y + 0.0514459929 * c.z);
  let m = sceneCbrt(0.2119034982 * c.x + 0.6806995451 * c.y + 0.1073969566 * c.z);
  let s = sceneCbrt(0.0883024619 * c.x + 0.2817188376 * c.y + 0.6299787005 * c.z);
  return vec3<f32>(
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s);
}
fn sceneOklabLin(lab : vec3<f32>) -> vec3<f32> {
  let l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
  let m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
  let s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
  let l = l_ * l_ * l_;
  let m = m_ * m_ * m_;
  let s = s_ * s_ * s_;
  return vec3<f32>(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s);
}
// mélange PERCEPTUEL de deux rgba STRAIGHT [0,1] : rgb par le lerp DANS OKLab (jamais un
// lerp sRGB naïf — le milieu rouge↔vert reste CLAIR, pas olive), alpha = lerp LINÉAIRE ;
// octets clampés en sortie (hors-gamut). t arrive déjà clampé [0,1] (animMix).
fn oklabMix(ca : vec4<f32>, cb : vec4<f32>, t : f32) -> vec4<f32> {
  let A = sceneLinOklab(vec3<f32>(sceneSrgbLin(ca.r), sceneSrgbLin(ca.g), sceneSrgbLin(ca.b)));
  let B = sceneLinOklab(vec3<f32>(sceneSrgbLin(cb.r), sceneSrgbLin(cb.g), sceneSrgbLin(cb.b)));
  let lab = A + t * (B - A);
  let lin = sceneOklabLin(lab);
  let rgb = clamp(vec3<f32>(sceneLinSrgb(lin.x), sceneLinSrgb(lin.y), sceneLinSrgb(lin.z)), vec3<f32>(0.0, 0.0, 0.0), vec3<f32>(1.0, 1.0, 1.0));
  return vec4<f32>(rgb, clamp(ca.a + t * (cb.a - ca.a), 0.0, 1.0));
}
// la couleur B per-draw (u32 LE, MÊME ordre d'octets que i_fill unorm8x4) réinterprétée
// depuis un float SPARE de p0 — les bits sont posés côté CPU en bit-copy (pokeU32 de
// l'arena : un hop number JS canonicaliserait un pattern NaN, p.ex. bleu opaque 0xFFFF0000).
fn unpackU(f : f32) -> vec4<f32> { return unpack4x8unorm(bitcast<u32>(f)); }
// t du canal MIX (8 = fill, 9 = stroke) — la 3e CLASSE d'accumulateur (ni le delta
// ADDITIF animDelta, ni le produit animAlpha) : le PREMIER slot actif du canal rend
// clamp(base + K·animCurve, 0, 1) ; SENTINELLE −1.0 = AUCUN slot actif ⇒ le VS garde
// i_fill/i_stroke BIT-EXACTS (select — non-mix byte-identique). Mêmes gates que
// animDelta : slot inerte, sentinelle settled per-instance (tk < 0 ∧ kind fin,
// batchés EphA), masque targetRow (animMeta.x/y).
// T7.e (dernier volet) — TERME DE BASE gaté bit sel 13 (« sweep-du-t-de-mix ») : la base du
// facteur t vient de animMeta.w (deux bases unorm16 packées, .x fill / .y stroke) ; bit 13
// UNSET (défaut #8) ⇒ base 0 ⇒ clamp(K·c) IDENTIQUE (byte-stable). La sentinelle −1 INCHANGÉE.
fn animMix(ch : u32, i : u32, tk : f32) -> f32 {
  let auxPair = unpack2x16unorm(bitcast<u32>(u.animMeta.w));           // .x = base fill, .y = base stroke (0 sans utilisateur aux)
  for (var s = 0u; s < 3u; s++) {
    let slot = u.anim[s];
    let sel = u32(slot.x);
    if (sel == 0u || (sel & 15u) != ch) { continue; }
    if (tk < 0.0 && ((sel >> 4u) & 15u) == 1u) { continue; }
    if ((((u32(u.animMeta.y) >> s) & 1u) != 0u) && (u.animMeta.x < 0.0 || i != u32(u.animMeta.x))) { continue; }
    let base = select(0.0, select(auxPair.y, auxPair.x, (ch & 1u) == 0u), ((sel >> 13u) & 1u) == 1u); // fill (ch pair) = .x, stroke (ch impair) = .y ; bit 13 unset ⇒ 0
    return clamp(base + slot.y * animCurve((sel >> 4u) & 15u, (sel >> 8u) & 15u, slot.z - slot.w * tk), 0.0, 1.0);
  }
  return -1.0;
}
// alpha PER-JAMBE du canal ch (T7.e #9 — 10 = alphaFillLeg / 11 = alphaStrokeLeg, fade) :
// la sœur MULTIPLICATIVE d'animAlpha (ch0) mais par jambe. TERME DE BASE per-jambe, source
// SÉLECTIONNÉE PAR SLOT (bit sel 13) : clamp(base + K·c) — sweep/tween a→b rend base k·a, à
// u=1 exactement k·b (miroir de ch0/animMeta.z, qui reste le canal 0 SEUL) ; fade-in (base 0)
// ≡ clamp(K·c) byte-identique.
//   · bit 13 UNSET (#9-out, fade SANS mix sur la jambe) ⇒ base = p0.z (fill) / p0.w (stroke) :
//     l'emplacement colorB #8 est LIBRE (mix XOR fade), les bits f32 y sont posés par pokeU32 ;
//   · bit 13 SET (dernier volet — fade(mix) : la jambe MIXE et fade) ⇒ base = animMeta.w
//     (deux bases unorm16 packées, .x fill / .y stroke) car p0.z/w tient le colorB DU MIX.
// Pas de iAmp (l'extraction refuse amp:feed — fadePaintProg). DÉFAUT 1.0 : aucun
// slot du canal ⇒ ×1 ⇒ fillA/strokeA INCHANGÉS (non-fade byte-identique — PAS la sentinelle
// −1 d'animMix : ici le facteur multiplie directement, le neutre est 1). Le facteur module
// la jambe AVANT le composite ; l'opacité-draw partagée (ch0) reste ×(u.p0.y·animA) sur le
// COMPOSITE (preuve compositing : la déplacer dans les jambes change le terme croisé
// cf·cs.a·A → A²). Mêmes gates que animDelta : slot inerte, sentinelle settled per-instance
// (tk < 0 ∧ kind fin, batchés EphA), masque targetRow (animMeta.x/y).
fn animAlphaLeg(ch : u32, i : u32, tk : f32) -> f32 {
  var m = 1.0;
  let auxPair = unpack2x16unorm(bitcast<u32>(u.animMeta.w));            // bases aux unorm16 : .x = fill, .y = stroke (fade(mix) — bit 13)
  let legAux = select(auxPair.y, auxPair.x, (ch & 1u) == 0u);          // fill (ch pair 10) = .x, stroke (ch impair 11) = .y
  let pzw = select(u.p0.w, u.p0.z, ch == 10u);                         // #9-out — base p0.z/w (fade SANS mix : l'emplacement colorB libre, bits f32 posés par pokeU32)
  for (var s = 0u; s < 3u; s++) {
    let slot = u.anim[s];
    let sel = u32(slot.x);
    if (sel == 0u || (sel & 15u) != ch) { continue; }
    if (tk < 0.0 && ((sel >> 4u) & 15u) == 1u) { continue; }
    if ((((u32(u.animMeta.y) >> s) & 1u) != 0u) && (u.animMeta.x < 0.0 || i != u32(u.animMeta.x))) { continue; }
    let base = select(pzw, legAux, ((sel >> 13u) & 1u) == 1u);         // bit 13 SET ⇒ animMeta.w (jambe mixée) ; unset ⇒ pzw = #9-out IDENTIQUE (byte-stable)
    m *= clamp(base + slot.y * animCurve((sel >> 4u) & 15u, (sel >> 8u) & 15u, slot.z - slot.w * tk), 0.0, 1.0);
  }
  return m;
}
// ── T7.f.3 (#7) — l'affine de CONTENEUR autour de P (canaux 12 = containerRot / 13 = containerScale) ──
// pxpoint' = P + R(θ(t))·S(s(t))·(pxpoint − P), appliquée au point px FINAL de CHAQUE vertex
// AVANT u.matrix : le QUAD ENTIER tourne/scale (position + orientation + taille — la levée VS
// du xfPoint CPU [scene-pack] : p' = pivot + R·S·(p − pivot), le même patron). P = u.parent.xy,
// STATIQUE baké per-draw (le pivot at du groupe animé en px, ou le centre propre de la
// feuille sans at). θ = somme ADDITIVE des slots ch12 (défaut 0 — la loi rotI) ; s = produit
// MULTIPLICATIF des slots ch13 (défaut 1 — la loi scaleI ; PAS de clamp : s > 1 / négatif
// [miroir] sont légaux comme au CPU, la finitude est gardée côté pack [f32z]). Mêmes gates que
// animDelta : slot inerte (sel 0 / canal ≠), sentinelle settled (tk < 0 ∧ kind fin), masque
// targetRow (animMeta.x/y). Pas d'iAmp : l'extraction REFUSE amp:feed sur un prog de conteneur
// (le bit sel 12 n'est jamais posé sur un sel ch12/13). INERTE (θ = 0 ∧ s = 1 — aucun slot
// armé, ou tous gatés) ⇒ retourne pxpoint BIT-EXACT (le contrat animDelta « un slot gaté
// contribue EXACTEMENT rien » — les 99 goldens sans conteneur animé restent byte-stables).
// T7.j.4-text — BASE AUX d'un ch13 de FEUILLE texte (bit sel 13, le MIX size) : le facteur
// devient base + K·c = s(t) = size(t)/M (base = a/M, lane FILL unorm16 .x d'animMeta.w —
// LIBRE sur tex ; le pack cuit les glyphes à M = max(a,b) ⇒ s ≤ 1 : MINIFY, net les 2 sens).
// Bit 13 UNSET (tout ch13 de CONTENEUR — jamais de base) ⇒ select 0.0 ⇒ sc *= (0.0 + v)
// ≡ sc *= v BIT-EXACT (+0.0 n'altère que −0.0 → +0.0 : d = ±0·(px−P) ⇒ P ± 0 = P — les
// goldens group-spin/102 restent byte-stables).
fn containerAffine(pxpoint : vec2<f32>, i : u32, tk : f32) -> vec2<f32> {
  var th = 0.0;
  var sc = 1.0;
  let auxSize = unpack2x16unorm(bitcast<u32>(u.animMeta.w)).x;
  for (var s = 0u; s < 3u; s++) {
    let slot = u.anim[s];
    let sel = u32(slot.x);
    let ch = sel & 15u;
    if (sel == 0u || (ch != 12u && ch != 13u)) { continue; }
    if (tk < 0.0 && ((sel >> 4u) & 15u) == 1u) { continue; }
    if ((((u32(u.animMeta.y) >> s) & 1u) != 0u) && (u.animMeta.x < 0.0 || i != u32(u.animMeta.x))) { continue; }
    let v = slot.y * animCurve((sel >> 4u) & 15u, (sel >> 8u) & 15u, slot.z - slot.w * tk);
    if (ch == 12u) { th += v; } else { sc *= (select(0.0, auxSize, ((sel >> 13u) & 1u) == 1u) + v); }
  }
  if (th == 0.0 && sc == 1.0) { return pxpoint; }                      // identité BIT-EXACTE (byte-stable)
  let d = (pxpoint - u.parent.xy) * sc;
  let cr = cos(th);
  let sr = sin(th);
  return u.parent.xy + vec2<f32>(cr * d.x - sr * d.y, sr * d.x + cr * d.y);
}
// ── T7.j.4 — GLOW (canal 14) : halo lumineux ADDITIF sur les 4 kernels ─────────
// g = BASE per-draw (u.parent.w — la lane SPARE T7.f.3 : la valeur STATIQUE du prop
// glow packée, 0 sans glow) + Σ ADDITIVE des slots ch14 (animDelta — mêmes gates :
// slot inerte, sentinelle settled, targetRow, amp-feed bit 12), clampé ≥ 0 (jamais un
// halo négatif — miroir du clamp pack). g = 0 ⇒ le VS n'étend PAS le quad (select 0.0), le
// FS ajoute +0.0 EXACT ⇒ pixels BYTE-IDENTIQUES (les goldens sans glow ne bougent pas).
// GLOW_PX = rayon de chute exp (constante v1 — pas de canal rayon) ; GLOW_EXT = SUPPORT
// FINI (l'expansion conditionnelle du quad ET le zéro exact de la fenêtre w² : exp seul
// vaudrait encore ~5 % à 3·GLOW_PX — un bord de quad visible). Miroirs scene-anim.ts.
const GLOW_PX : f32 = 6.0;
const GLOW_EXT : f32 = 18.0;
fn glowAmount(i : u32, tk : f32, iAmp : f32) -> f32 {
  return max(u.parent.w + animDelta(14u, i, tk, iAmp), 0.0);
}
// profil du halo : exp(−d/GLOW_PX) FENÊTRÉ w² (w → 0 EXACT à GLOW_EXT — support fini,
// jamais un bord) × g ; d = la distance SDF px EXISTANTE du kernel (> 0 dehors, ≤ 0
// dedans ⇒ max(d,0) = 0 ⇒ halo = g : la forme elle-même s'illumine, la loi du brief).
fn glowHalo(d : f32, g : f32) -> f32 {
  let dp = max(d, 0.0);
  let w = clamp(1.0 - dp / GLOW_EXT, 0.0, 1.0);
  return exp(-dp / GLOW_PX) * w * w * g;
}
`;

const sceneShapeSrc = (EPHA: boolean): string => /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x = shape kind (0 disc, 1 ring, 2 box, 3 tri, 4 ngon), y = alphaMul, z/w = colorMix B fill/stroke (T7.e #8 — bits u32 LE via pokeU32 ; 0 = pas de mix, jamais lu : sentinelle animMix)
  vp : vec4<f32>,            // data→px affine (sxX, txX, syY, tyY)
  anim : array<vec4<f32>, 3>, // T5.b — slots de programme {sel, K, clock, stag} (0 = inerte)
  animMeta : vec4<f32>,          // T5.b — {targetRow, maskSlotsCiblés, z = base alpha ch0 (d4), w = bases aux packées unorm16 fill|stroke (T7.e dernier volet — bit sel 13 : sweep-du-t-de-mix / fade(mix) ; 0 = aucune, jamais lu sans bit 13)}
  parent : vec4<f32>,        // T7.f.3 — {P.x, P.y, flags, spare} : le P de l'affine-conteneur en px (0 = identité, jamais lu sans slot ch12/13)
};
@group(0) @binding(0) var<uniform> u : U;
${ANIM_WGSL}

struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) l : vec2<f32>,                          // px-local point, SHAPE frame (pre-rotation)
  @location(1) @interpolate(flat) halfe : vec2<f32>,   // half extents px
  @location(2) @interpolate(flat) fill : vec4<f32>,    // straight rgba
  @location(3) @interpolate(flat) stroke : vec4<f32>,
  @location(4) @interpolate(flat) swp : f32,           // stroke width px (0 = none)
  @location(5) @interpolate(flat) param : f32,         // ring inner px | box corner px | ngon sides
  @location(6) @interpolate(flat) animA : f32,         // T5.b — alpha compositeur per-instance (vs : le fs n'a pas instance_index)
  @location(7) @interpolate(flat) animAFill : f32,     // T7.e #9 — alpha per-jambe FILL (canal 10, défaut 1 : sans fade = ×1 byte-identique)
  @location(8) @interpolate(flat) animAStroke : f32,   // T7.e #9 — alpha per-jambe STROKE (canal 11)
  @location(9) @interpolate(flat) glow : f32,          // T7.j.4 — montant glow per-instance (canal 14 + base parent.w ; 0 = inerte byte-identique)
};

@vertex
fn vs(
  @builtin(instance_index) ii : u32,   // T5.b — la stagger-clock + le gate targetRow
  @location(0) a_corner : vec2<f32>,   // ±1 unit quad (particleQuad template)
  @location(1) i_pos : vec2<f32>,      // center — data space, mapped by vp (identity ⇒ px)
  @location(2) i_half : vec2<f32>,     // half extents px
  @location(3) i_rot : f32,            // radians
  @location(4) i_fill : vec4<f32>,     // unorm8x4
  @location(5) i_stroke : vec4<f32>,   // unorm8x4
  @location(6) i_sw : f32,             // stroke width px
  @location(7) i_param : f32,
  @location(8) i_amp : f32,            // T7.d #10 — amplitude per-instance (amp:feed ; défaut 1 = inerte)
${EPHA ? '  @location(9) a_t0 : f32,   // c2.b — offset horloge per-instance (ms depuis t0Ref ; slot.w = 1/ms ; T7.d #10 : loc 8→9, i_amp prend loc 8)' : ''}
) -> VOut {
  let TK = ${EPHA ? 'a_t0' : 'f32(ii)'};  // c2.b : l'opérande de clock_i = slot.z − slot.w·TK (stag legacy | msInv batché)
  // T5.b — le quartet compositeur : deltas per-draw (uniforms) évalués per-instance.
  // half : le canal 1 nourrit les DEUX demi-étendues, 2/3 chacune la sienne ; clamp ≥ 0
  // (dégénéré = invisible propre). Deltas x/y en PX POST-PROJECTION. rot AVANT cos/sin.
  let dHalf = animDelta(1u, ii, TK, i_amp);
  let half = max(i_half + vec2<f32>(dHalf + animDelta(2u, ii, TK, i_amp), dHalf + animDelta(3u, ii, TK, i_amp)), vec2<f32>(0.0, 0.0));
  let rot = i_rot + animDelta(6u, ii, TK, i_amp);
  let cx = u.vp.x * i_pos.x + u.vp.y + animDelta(4u, ii, TK, i_amp);
  let cy = u.vp.z * i_pos.y + u.vp.w + animDelta(5u, ii, TK, i_amp);
  // expand by stroke half-width + 1.5 px analytic-AA margin so the feather never clips
  // T7.j.4 — + GLOW_EXT CONDITIONNEL (gw > 0 seul — un draw sans glow ne paie ZÉRO
  // fill-rate ; gw = 0 ⇒ gx = 0.0 ⇒ ext BIT-IDENTIQUE, byte-stable) : le halo loge
  // dans le quad (support fini — glowHalo s'éteint EXACTEMENT à GLOW_EXT, jamais clippé).
  let gw = glowAmount(ii, TK, i_amp);
  let gx = select(0.0, GLOW_EXT, gw > 0.0);
  let ext = half + vec2<f32>(i_sw * 0.5 + 1.5 + gx, i_sw * 0.5 + 1.5 + gx);
  let l = a_corner * ext;
  let cr = cos(rot);
  let sr = sin(rot);
  let w = vec2<f32>(cr * l.x - sr * l.y, sr * l.x + cr * l.y);
  var out : VOut;
  // T7.f.3 — l'affine-conteneur enveloppe le QUAD ENTIER (pxpoint inclut le coin rotaté w) ;
  // identité bit-exacte sans slot ch12/13 (out.pos INCHANGÉ — byte-stable).
  out.pos = u.matrix * vec4<f32>(containerAffine(vec2<f32>(cx + w.x, cy + w.y), ii, TK), 0.0, 1.0);
  out.l = l;
  out.halfe = half;
  // T7.e #8 — colorMix ANIMÉ (canaux 8 fill / 9 stroke) : t < 0 (sentinelle animMix,
  // aucun slot) ⇒ select garde i_fill/i_stroke BIT-EXACTS (non-mix byte-identique —
  // l'oklabMix est évalué mais JETÉ, flux uniforme sans divergence) ; t ∈ [0,1] ⇒
  // mélange OKLab per-frame vers B (u.p0.z/u.p0.w). Le FS est INCHANGÉ (in.fill/in.stroke).
  let tF = animMix(8u, ii, TK);
  out.fill = select(i_fill, oklabMix(i_fill, unpackU(u.p0.z), tF), tF >= 0.0);
  let tS = animMix(9u, ii, TK);
  out.stroke = select(i_stroke, oklabMix(i_stroke, unpackU(u.p0.w), tS), tS >= 0.0);
  out.swp = i_sw;
  out.param = i_param;
  out.animA = animAlpha(ii, TK, i_amp);
  // T7.e #9 — fade PER-JAMBE (canaux 10 fill / 11 stroke) : facteur multiplicatif posé
  // AVANT le composite du FS (fillA/strokeA) ; défaut 1 (aucun slot) = l'actuel EXACT.
  out.animAFill = animAlphaLeg(10u, ii, TK);
  out.animAStroke = animAlphaLeg(11u, ii, TK);
  out.glow = gw; // T7.j.4 — le FS n'a pas instance_index (le patron animA)
  return out;
}

const PI : f32 = 3.141592653589793;

fn sdRoundBox(p : vec2<f32>, b : vec2<f32>, rad : f32) -> f32 {
  let q = abs(p) - b + vec2<f32>(rad, rad);
  return length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - rad;
}

fn sdEquilateralTriangle(pin : vec2<f32>, r : f32) -> f32 {
  let k = sqrt(3.0);
  var p = vec2<f32>(abs(pin.x) - r, pin.y + r / k);
  if (p.x + k * p.y > 0.0) {
    p = vec2<f32>(p.x - k * p.y, -k * p.x - p.y) * 0.5;
  }
  p.x -= clamp(p.x, -2.0 * r, 0.0);
  return -length(p) * sign(p.y);
}

fn sdRegularNgon(p : vec2<f32>, r : f32, n : f32) -> f32 {
  let an = PI / n;
  let acs = vec2<f32>(cos(an), sin(an));
  // floor-mod (WGSL % is trunc — wrong side for negatives)
  let ang = atan2(p.x, p.y);
  let two = 2.0 * an;
  let bn = ang - two * floor(ang / two) - an;
  var q = length(p) * vec2<f32>(cos(bn), abs(sin(bn)));
  q -= r * acs;
  q.y += clamp(-q.y, 0.0, r * acs.y);
  return length(q) * sign(q.x);
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let kind = u.p0.x;
  var d : f32;
  if (kind < 0.5) {
    d = length(in.l) - in.halfe.x;
  } else if (kind < 1.5) {
    let r = length(in.l);
    d = max(r - in.halfe.x, in.param - r);
  } else if (kind < 2.5) {
    d = sdRoundBox(in.l, in.halfe, clamp(in.param, 0.0, min(in.halfe.x, in.halfe.y)));
  } else if (kind < 3.5) {
    // y NÉGATIF : le repère écran est y-bas (la formule iq est y-haut) — le marqueur
    // triangle pointe en HAUT par défaut (rotate le retourne). ×√3/2 : le r d'iq est
    // l'APOTHÈME-mixte (sommet à 1,1547·r) — l'échelle fait de half.x le CIRCUMRADIUS,
    // comme disc/annulus/n-gon, et le sommet tient dans le quad (purge A-F1 r1 t3.b :
    // sans elle, toute pointe à half > ~9,7 px sortait de l'expansion = pointe plate).
    d = sdEquilateralTriangle(vec2<f32>(in.l.x, -in.l.y), in.halfe.x * 0.8660254);
  } else {
    d = sdRegularNgon(in.l, in.halfe.x, max(in.param, 3.0));
  }
  let aa = max(fwidth(d), 1e-4);
  // T7.e #9 — ×animAFill/×animAStroke : l'alpha per-jambe (fade) module CHAQUE jambe
  // AVANT le composite (défaut 1 = byte-identique) ; le ×(u.p0.y·animA) partagé reste
  // sur le COMPOSITE, INCHANGÉ (preuve compositing — jamais déplacé dans les jambes).
  let fillA = clamp(0.5 - d / aa, 0.0, 1.0) * in.fill.a * in.animAFill;
  var strokeA = 0.0;
  if (in.swp > 0.0) {
    strokeA = clamp(0.5 - (abs(d) - in.swp * 0.5) / aa, 0.0, 1.0) * in.stroke.a * in.animAStroke;
  }
  // stroke SOURCE-OVER fill, premultiplied
  let cf = vec4<f32>(in.fill.rgb * fillA, fillA);
  let cs = vec4<f32>(in.stroke.rgb * strokeA, strokeA);
  // T7.j.4 — HALO ADDITIF (canal 14) : rgb += fill.rgb · glowHalo(d, g) PAR-DESSUS le
  // composite net (lumière pure — alpha INCHANGÉ : le halo s'ajoute au fond, painter's
  // order), puis le ×(p0.y·animA) partagé (le halo suit l'opacité du draw). glowColor =
  // le rgb du FILL (décision v1 — un stroke-only à fill 0x00000000 ajoute du noir = rien).
  // g = 0 ⇒ halo = 0 ⇒ + vec4(0) = arithmétique IDENTIQUE (goldens sans glow byte-stables).
  let halo = in.fill.rgb * glowHalo(d, in.glow);
  return (cs + cf * (1.0 - cs.a) + vec4<f32>(halo, 0.0)) * (u.p0.y * in.animA);
}
`;
export const SCENE_SHAPE_WGSL = sceneShapeSrc(false);
export const SCENE_SHAPE_EPHA_WGSL = sceneShapeSrc(true);

// · SCENE_TEX_WGSL — textured quad instances (P3-T3.b2) : text glyph runs (the host bakes
//   a glyph atlas — browser OffscreenCanvas quality — and packs one instance per glyph),
//   image/svg (one instance, the host resolves the asset KEY to a texture — never an
//   inline SVG string, ocap §10.6). group(0) = the standard dynamic uniform ; group(1) =
//   texture + sampler (per-texture bind group, renderer-cached). Textures are STRAIGHT
//   alpha RGBA ; the fs multiplies by the straight tint then premultiplies.
// T5V.a — sections PARTAGÉES du kernel tex et de sa variante texture_external (sceneTexExt,
// vidéo zéro-copie) : uniformes (struct U + binding + ANIM) et VS (VOut + vs) interpolés
// VERBATIM dans les DEUX modules — l'idiome ANIM_WGSL : le jumeau ne peut pas dériver par
// construction. Seuls diffèrent le group(1) (texture_2d vs texture_external) et le fs
// (branche image/SDF vs échantillon clampé bord). L'assemblage de SCENE_TEX_WGSL est
// BYTE-IDENTIQUE au module pré-extraction (pinné shaders.test).
const SCENE_TEX_UNIFORMS = /* wgsl */ `struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x = alphaMul, y = mode (0 = image, 1 = glyphe SDF — uniform branch, taxonomie 3-tiers)
  vp : vec4<f32>,            // data→px affine
  anim : array<vec4<f32>, 3>, // T5.b — slots {sel, K, clock, stag} (0 = inerte)
  animMeta : vec4<f32>,          // T5.b — {targetRow, maskSlotsCiblés, z = base alpha ch0 (d4), w = bases aux packées unorm16 fill|stroke (T7.e dernier volet — bit sel 13 : sweep-du-t-de-mix / fade(mix) ; 0 = aucune, jamais lu sans bit 13)}
  parent : vec4<f32>,        // T7.f.3 — {P.x, P.y, flags, spare} : le P de l'affine-conteneur en px (0 = identité, jamais lu sans slot ch12/13)
};
@group(0) @binding(0) var<uniform> u : U;
${ANIM_WGSL}`;

const SCENE_TEX_VS = /* wgsl */ `struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
  @location(1) @interpolate(flat) tint : vec4<f32>,   // straight rgba
  @location(2) @interpolate(flat) animA : f32,        // T5.b — alpha compositeur
  @location(3) @interpolate(flat) animAColor : f32,   // T7EK #9 — alpha per-jambe (canal 11, défaut 1 : sans fade = ×1 byte-identique)
  @location(4) @interpolate(flat) glow : f32,         // T7.j.4 — montant glow (canal 14 + base parent.w) ; PAS d'expansion de quad tex (l'atlas est serré — un débord UV lirait le glyphe VOISIN) : le halo texte vit dans la marge SDF de la cellule (fenêtre sd au FS)
};

@vertex
fn vs(
  @builtin(instance_index) ii : u32,   // T5.b
  @location(0) a_corner : vec2<f32>,   // ±1 unit quad
  @location(1) i_pos : vec2<f32>,      // center — data space (vp)
  @location(2) i_half : vec2<f32>,     // half extents px
  @location(3) i_rot : f32,
  @location(4) i_uv0 : vec2<f32>,      // atlas rect min (normalized)
  @location(5) i_uv1 : vec2<f32>,      // atlas rect max
  @location(6) i_tint : vec4<f32>,     // unorm8x4
) -> VOut {
  let TK = f32(ii);
  // T5.b — tex : translate px + rot + alpha SEULS (les halfs des glyphes sont FIGÉS —
  // les positions du run sont packées par glyphe, un scale PER-GLYPHE casserait le
  // kerning). T7.j.4-text : l'anim de taille de texte = le MIX — le slot ch13 (+ base aux
  // bit 13) scale le RUN ENTIER via containerAffine autour de P = l'ancre (positions ET
  // tailles ensemble ⇒ kerning INTACT) ; glyphes cuits à M = max(a,b) (minify au vol),
  // settle-rebake natif au repos (slot éteint — le drop-compté d'avant est DRAINÉ).
  let rot = i_rot + animDelta(6u, ii, TK, 1.0);  // T7.d #10 — tex : amp:feed NON câblé (aucun attribut i_amp) ⇒ iAmp littéral 1.0, output byte-stable
  let cx = u.vp.x * i_pos.x + u.vp.y + animDelta(4u, ii, TK, 1.0);
  let cy = u.vp.z * i_pos.y + u.vp.w + animDelta(5u, ii, TK, 1.0);
  let l = a_corner * i_half;
  let cr = cos(rot);
  let sr = sin(rot);
  let w = vec2<f32>(cr * l.x - sr * l.y, sr * l.x + cr * l.y);
  var out : VOut;
  // T7.f.3 — affine-conteneur (quad entier — un run de glyphes tourne EN BLOC autour de P) ; identité bit-exacte sans slot ch12/13.
  out.pos = u.matrix * vec4<f32>(containerAffine(vec2<f32>(cx + w.x, cy + w.y), ii, TK), 0.0, 1.0);
  out.uv = mix(i_uv0, i_uv1, a_corner * 0.5 + vec2<f32>(0.5, 0.5));
  // T7EK #8 — colorMix ANIMÉ (canal 9 mixStroke — le prop color du glyphe/image) : t < 0
  // (sentinelle animMix, aucun slot) ⇒ select garde i_tint BIT-EXACT (non-mix byte-identique) ;
  // t ∈ [0,1] ⇒ mélange OKLab vers B = u.p0.w (pokeU32 CPU). VS PARTAGÉ tex + tex-ext (1 édit).
  let tM = animMix(9u, ii, TK);
  out.tint = select(i_tint, oklabMix(i_tint, unpackU(u.p0.w), tM), tM >= 0.0);
  out.animA = animAlpha(ii, TK, 1.0);  // T7.d #10 — tex : iAmp littéral 1.0
  // T7EK #9 — fade PER-JAMBE (canal 11, base p0.w) : facteur multiplicatif AVANT le FS ; défaut 1 (aucun slot) = l'actuel EXACT.
  out.animAColor = animAlphaLeg(11u, ii, TK);
  out.glow = glowAmount(ii, TK, 1.0); // T7.j.4 — tex : iAmp littéral 1.0 (pas d'attribut i_amp) ; VS PARTAGÉ tex + tex-ext (le FS ext l'IGNORE — vidéo sans halo v1, consigné)
  return out;
}`;

export const SCENE_TEX_WGSL = /* wgsl */ `
${SCENE_TEX_UNIFORMS}
@group(1) @binding(0) var tex : texture_2d<f32>;
@group(1) @binding(1) var smp : sampler;

${SCENE_TEX_VS}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let s = textureSample(tex, smp, in.uv);
  var c : vec4<f32>;
  var halo = vec3<f32>(0.0, 0.0, 0.0);
  if (u.p0.y < 0.5) {
    // mode IMAGE : échantillon straight-alpha × teinte
    c = s * in.tint;
    // T7.j.4 — image : pas de SDF ⇒ BOOST self additif rgb·a·g (masqué par l'alpha
    // PROPRE — un rgb hors-ink d'une texture straight est du garbage, jamais glowé).
    halo = c.rgb * (c.a * in.glow);
  } else {
    // mode GLYPHE SDF (atlas R8 : .r = distance signée, 0.5 = le contour, bake edt8) —
    // largeur d'AA en ESPACE ÉCRAN via fwidth ⇒ net à tout zoom/DPR (Valve 2007)
    let sd = s.r;
    let aa = max(fwidth(sd), 1e-5);
    let cov = clamp((sd - 0.5) / aa + 0.5, 0.0, 1.0);
    c = vec4<f32>(in.tint.rgb, in.tint.a * cov);
    // T7.j.4 — halo TEXTE : distance px dérivée du SDF ((0.5−sd)/aa — la rampe edt8 en
    // espace écran) × la FENÊTRE sd (hs → 0 EXACT à sd = 0.25 : le bitmap n'a que ~2 px
    // logiques de marge au-delà de l'ink [rasterCluster +4 bake px] — sans elle le halo
    // se couperait NET au bord de cellule ; le quad n'est PAS étendu, l'atlas est serré).
    // Rayon effectif ≈ 2 px v1 (borné atlas — un halo texte plus large = pad d'atlas, registre).
    let dpx = max(0.5 - sd, 0.0) / aa;
    let hs = clamp((sd - 0.25) * 4.0, 0.0, 1.0);
    halo = in.tint.rgb * (exp(-dpx / GLOW_PX) * hs * hs * in.glow);
  }
  // T7EK #9 — l'alpha per-jambe (fade) module la peinture AVANT le premult (glyph :
  // in.tint.a·cov·animAColor ; image : s.a·in.tint.a·animAColor) ; défaut 1 = byte-identique.
  // T7.j.4 — + halo ADDITIF (alpha inchangé — lumière pure) ; g = 0 ⇒ +0.0 byte-identique.
  let ca = c.a * in.animAColor;
  return (vec4<f32>(c.rgb * ca, ca) + vec4<f32>(halo, 0.0)) * (u.p0.x * in.animA);
}
`;

// · SCENE_TEX_EXT_WGSL — la VARIANTE texture_external du kernel tex (T5V.a, VIDÉO
//   ZÉRO-COPIE — brief V5) : mêmes uniformes, même VS (constantes partagées ci-dessus),
//   group(1) = texture EXTERNE — le sampler externe applique la conversion YUV→RGB du
//   décodeur, AUCUN octet ne transite par le CPU. Échantillonnage
//   textureSampleBaseClampToEdge (la seule fonction d'échantillonnage légale sur
//   texture_external — clamp bord, niveau 0). PAS de branche SDF (une vidéo n'est jamais
//   un glyphe) : p0.y reste ÉCRIT à 0 par le renderer — parité de layout uniform
//   (44 floats identiques au jumeau tex — T7.f.3 : +parent), champ inerte ici. Le bind
//   group est créé PAR APPEL côté renderer (une GPUExternalTexture EXPIRE — jamais de cache WeakMap).
export const SCENE_TEX_EXT_WGSL = /* wgsl */ `
${SCENE_TEX_UNIFORMS}
@group(1) @binding(0) var tex : texture_external;
@group(1) @binding(1) var smp : sampler;

${SCENE_TEX_VS}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  // mode IMAGE seul : la frame courante du décodeur (clampée bord) × teinte straight
  let s = textureSampleBaseClampToEdge(tex, smp, in.uv);
  let c = s * in.tint;
  // T7EK #9 — l'alpha per-jambe (fade) module la peinture AVANT le premult (défaut 1 = byte-identique)
  let ca = c.a * in.animAColor;
  return vec4<f32>(c.rgb * ca, ca) * (u.p0.x * in.animA);
}
`;

// · SCENE_MESH_WGSL — triangles tessellés (P3-T3.b2) : le FILL des paths fermés. Les
//   cmds d'un path sont STATIQUES par construction ⇒ ear-clip UNE fois au compile
//   (scene-geom.ts), instancié N fois : slot 0 = sommets LOCAUX px du mesh (stepMode
//   vertex), slot 1 = per-instance (ancre data-space via vp, rotation, teinte).
//   L'AA des bords en single-sample = le contour auto 1 px self-colored que le packer
//   stroke par-dessus (kernel seg) — l'intérieur plat n'a pas besoin d'AA.
export const SCENE_MESH_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x = alphaMul
  vp : vec4<f32>,            // data→px affine
  anim : array<vec4<f32>, 3>, // T5.b — slots {sel, K, clock, stag} (0 = inerte)
  animMeta : vec4<f32>,          // T5.b — {targetRow, maskSlotsCiblés, z = base alpha ch0 (d4), w = bases aux packées unorm16 fill|stroke (T7.e dernier volet — bit sel 13 : sweep-du-t-de-mix / fade(mix) ; 0 = aucune, jamais lu sans bit 13)}
  parent : vec4<f32>,        // T7.f.3 — {P.x, P.y, flags, spare} : le P de l'affine-conteneur en px (0 = identité, jamais lu sans slot ch12/13)
};
@group(0) @binding(0) var<uniform> u : U;
${ANIM_WGSL}
struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) @interpolate(flat) tint : vec4<f32>,   // straight rgba
  @location(1) @interpolate(flat) animA : f32,        // T5.b — alpha compositeur
  @location(2) @interpolate(flat) animAColor : f32,   // T7EK #9 — alpha per-jambe FILL (canal 10, défaut 1 : sans fade = ×1 byte-identique)
  @location(3) @interpolate(flat) glow : f32,         // T7.j.4 — montant glow (canal 14 + base parent.w) : BOOST intérieur (d ≤ 0 partout — mesh tessellé sans SDF ni expansion ; le halo EXTÉRIEUR d'un path vit sur son contour seg auto, même op même glow)
};

@vertex
fn vs(
  @builtin(instance_index) ii : u32,   // T5.b
  @location(0) a_pos : vec2<f32>,      // sommet LOCAL px (mesh tessellé)
  @location(1) i_pos : vec2<f32>,      // ancre — data space (vp)
  @location(2) i_rot : f32,
  @location(3) i_tint : vec4<f32>,     // unorm8x4
  @location(4) i_scale : f32,          // T7.c #3 — échelle per-ancre (mesh tessellé à l'unité)
) -> VOut {
  let TK = f32(ii);
  // T5.b/T7.c#3 — mesh : les sommets tessellés sont à l'UNITÉ ; i_scale les scale PER-ANCRE
  // in-shader. La désync historique du contour auto-1px (qui a longtemps refusé le scale) est
  // LEVÉE : le contour seg scale ×scaleI(b) au PACK (mêmes sommets unité × même échelle par
  // ancre) ⇒ fill+contour SYNC. T6R.d d3 : le ROT ANIMÉ ROUVERT (purge r5-A levée) — le contour
  // seg tourne autour de l'ancre (u.anchor, mode w=1) : les deux kernels tournent SYNC. Chaque
  // instance mesh tourne autour de SA i_pos (per-ancre natif). T7.c #4 : la borne de synchronie est
  // RAFFINÉE — le seg porte un pivot PER-INSTANCE (i_anchor) ⇒ un path MULTI-ancres tourne aux DEUX
  // draws ; le rot n'est droppé (aux deux) qu'au cas contour ∩ stagger/batch, où la phase per-instance
  // diverge (fill count = nAnchors ≠ contour count = segs×nAnchors) — rotDesync calculé au pack.
  let rot = i_rot + animDelta(6u, ii, TK, 1.0);  // T7.d #10 — mesh : amp:feed NON câblé (mesh deferred, pas d'attribut i_amp) ⇒ iAmp littéral 1.0, output byte-stable
  let cx = u.vp.x * i_pos.x + u.vp.y + animDelta(4u, ii, TK, 1.0);
  let cy = u.vp.z * i_pos.y + u.vp.w + animDelta(5u, ii, TK, 1.0);
  let cr = cos(rot);
  let sr = sin(rot);
  // T7.c #3 — échelle per-ancre : les sommets sont à l'unité, i_scale les scale (le contour seg
  // est scalé du MÊME facteur au pack ⇒ SYNC). Scale APRÈS rotation (échelle uniforme ⇒ commute).
  let w = vec2<f32>(cr * a_pos.x - sr * a_pos.y, sr * a_pos.x + cr * a_pos.y) * i_scale;
  var out : VOut;
  // T7.f.3 — affine-conteneur (le fill mesh et son contour seg partagent le MÊME P = l'ancre ⇒ SYNC) ; identité bit-exacte sans slot ch12/13.
  out.pos = u.matrix * vec4<f32>(containerAffine(vec2<f32>(cx + w.x, cy + w.y), ii, TK), 0.0, 1.0);
  // T7EK #8 — colorMix ANIMÉ (canal 8 mixFill — le prop fill du path) : t < 0 (sentinelle
  // animMix, aucun slot) ⇒ select garde i_tint BIT-EXACT (non-mix byte-identique) ; t ∈ [0,1]
  // ⇒ mélange OKLab per-frame vers B = u.p0.z (pokeU32 CPU). Miroir du VS shape (jambe fill).
  let tM = animMix(8u, ii, TK);
  out.tint = select(i_tint, oklabMix(i_tint, unpackU(u.p0.z), tM), tM >= 0.0);
  out.animA = animAlpha(ii, TK, 1.0);  // T7.d #10 — mesh : iAmp littéral 1.0
  // T7EK #9 — fade PER-JAMBE FILL (canal 10, base p0.z) : facteur multiplicatif AVANT le FS ; défaut 1 (aucun slot) = l'actuel EXACT.
  out.animAColor = animAlphaLeg(10u, ii, TK);
  out.glow = glowAmount(ii, TK, 1.0); // T7.j.4 — mesh : iAmp littéral 1.0 (pas d'attribut i_amp)
  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  // T7EK #9 — l'alpha per-jambe (fade) module la peinture AVANT le premult (défaut 1 =
  // byte-identique) ; le ×(u.p0.x·animA) partagé reste sur le COMPOSITE, INCHANGÉ.
  // T7.j.4 — BOOST intérieur additif tint.rgb·g (l'intérieur d'un mesh est d ≤ 0 :
  // glowHalo(0, g) = g — le miroir exact du dedans des shapes) ; g = 0 ⇒ +0.0 byte-id.
  let a = in.tint.a * in.animAColor;
  return (vec4<f32>(in.tint.rgb * a, a) + vec4<f32>(in.tint.rgb * in.glow, 0.0)) * (u.p0.x * in.animA);
}
`;

const sceneSegSrc = (EPHA: boolean): string => /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  p0 : vec4<f32>,            // x = alphaMul
  vp : vec4<f32>,            // data→px affine
  anim : array<vec4<f32>, 3>, // T5.b — slots {sel, K, clock, stag} (0 = inerte)
  animMeta : vec4<f32>,          // T5.b — {targetRow, maskSlotsCiblés, z = base alpha ch0 (d4), w = bases aux packées unorm16 fill|stroke (T7.e dernier volet — bit sel 13 : sweep-du-t-de-mix / fade(mix) ; 0 = aucune, jamais lu sans bit 13)}
  anchor : vec4<f32>,        // T6R.d d3 / T7.c #4 — {0, 0, 0, mode} : ax/ay MORTS (le pivot est PER-INSTANCE i_anchor @loc5) ; mode 1 = contour (rot autour de i_anchor, path multi-ancre OK) ; mode 0 = milieu du segment (line/sparkline self-spin)
  parent : vec4<f32>,        // T7.f.3 — {P.x, P.y, flags, spare} : le P de l'affine-conteneur en px (0 = identité, jamais lu sans slot ch12/13)
};
@group(0) @binding(0) var<uniform> u : U;
${ANIM_WGSL}
struct VOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) q : vec2<f32>,                        // segment frame : x along [−e, len+e], y across
  @location(1) @interpolate(flat) len : f32,
  @location(2) @interpolate(flat) hw : f32,
  @location(3) @interpolate(flat) color : vec4<f32>, // straight rgba
  @location(4) @interpolate(flat) animA : f32,       // T5.b — alpha compositeur
  @location(5) @interpolate(flat) animAColor : f32,  // T7EK #9 — alpha per-jambe STROKE (canal 11, défaut 1 : sans fade = ×1 byte-identique)
  @location(6) @interpolate(flat) glow : f32,        // T7.j.4 — montant glow (canal 14 + base parent.w ; 0 = inerte byte-identique)
};

@vertex
fn vs(
  @builtin(instance_index) ii : u32,   // T5.b
  @location(0) a_corner : vec2<f32>,   // ±1 unit quad
  @location(1) i_p0 : vec2<f32>,       // data space (vp)
  @location(2) i_p1 : vec2<f32>,
  @location(3) i_w : f32,              // width px
  @location(4) i_color : vec4<f32>,    // unorm8x4
  @location(5) i_anchor : vec2<f32>,   // T7.c #4 — pivot per-instance du rot animé (mode 1)
  @location(6) i_amp : f32,            // T7.d #10 — amplitude per-instance (amp:feed ; défaut 1 = inerte)
${EPHA ? '  @location(7) a_t0 : f32,   // c2.b — offset horloge per-instance (T7.c #4 : loc 5→6 ; T7.d #10 : loc 6→7, i_amp prend loc 6)' : ''}
) -> VOut {
  let TK = ${EPHA ? 'a_t0' : 'f32(ii)'};
  // T5.b — translate px sur LES DEUX extrémités (le segment glisse entier) ; segW additif
  // clampé ≥ 0 ; rot sans objet (les extrémités définissent l'axe).
  let dxy = vec2<f32>(animDelta(4u, ii, TK, i_amp), animDelta(5u, ii, TK, i_amp));
  let w0 = max(i_w + animDelta(7u, ii, TK, i_amp), 0.0);
  var a = vec2<f32>(u.vp.x * i_p0.x + u.vp.y, u.vp.z * i_p0.y + u.vp.w);
  var b = vec2<f32>(u.vp.x * i_p1.x + u.vp.y, u.vp.z * i_p1.y + u.vp.w);
  // T6R.d d3 — ROT-AUTOUR-ANCRE (canal 6, rouvert) : rotation PX rigide des deux extrémités
  // AVANT le translate (l'ordre du mesh). Inerte à dRot = 0 (goldens). T7.c #4 : le pivot est
  // désormais PER-INSTANCE (i_anchor) ⇒ un path MULTI-ancres tourne (borne de synchronie levée) ;
  // u.anchor.w reste le MODE per-draw (1 = contour autour de i_anchor ; 0 = milieu self-spin).
  let dRot = animDelta(6u, ii, TK, i_amp);
  if (dRot != 0.0) {
    let A = select((a + b) * 0.5, vec2<f32>(u.vp.x * i_anchor.x + u.vp.y, u.vp.z * i_anchor.y + u.vp.w), u.anchor.w > 0.5);
    let cr = cos(dRot);
    let sr = sin(dRot);
    let ra = a - A;
    let rb = b - A;
    a = A + vec2<f32>(cr * ra.x - sr * ra.y, sr * ra.x + cr * ra.y);
    b = A + vec2<f32>(cr * rb.x - sr * rb.y, sr * rb.x + cr * rb.y);
  }
  a = a + dxy;
  b = b + dxy;
  let ab = b - a;
  let len = length(ab);
  // zero-length guard : degrade to a disc at p0 (round caps make it exact, never NaN)
  let dir = select(vec2<f32>(1.0, 0.0), ab / len, len > 1e-6);
  let nrm = vec2<f32>(-dir.y, dir.x);
  // T7.j.4 — + GLOW_EXT CONDITIONNEL (miroir shape : gw = 0 ⇒ gx = 0.0 ⇒ e BIT-IDENTIQUE,
  // byte-stable ; le halo capsule loge dans le quad — support fini, jamais clippé).
  let gw = glowAmount(ii, TK, i_amp);
  let gx = select(0.0, GLOW_EXT, gw > 0.0);
  let e = w0 * 0.5 + 1.5 + gx;
  let t = (a_corner.x + 1.0) * 0.5;
  let along = mix(-e, len + e, t);
  let across = a_corner.y * e;
  let px = a + dir * along + nrm * across;
  var out : VOut;
  // T7.f.3 — affine-conteneur sur le point px FINAL (la capsule ENTIÈRE — extrémités + épaisseur — mappe rigidement) ; identité bit-exacte sans slot ch12/13.
  out.pos = u.matrix * vec4<f32>(containerAffine(px, ii, TK), 0.0, 1.0);
  out.q = vec2<f32>(along, across);
  out.len = len;
  out.hw = w0 * 0.5;
  // T7EK #8 — colorMix ANIMÉ (canal 9 mixStroke — le prop color/stroke de line/contour) :
  // t < 0 (sentinelle animMix, aucun slot) ⇒ select garde i_color BIT-EXACT (non-mix
  // byte-identique) ; t ∈ [0,1] ⇒ mélange OKLab per-frame vers B = u.p0.w (pokeU32 CPU).
  let tM = animMix(9u, ii, TK);
  out.color = select(i_color, oklabMix(i_color, unpackU(u.p0.w), tM), tM >= 0.0);
  out.animA = animAlpha(ii, TK, i_amp);
  // T7EK #9 — fade PER-JAMBE STROKE (canal 11, base p0.w) : facteur multiplicatif AVANT le FS ; défaut 1 (aucun slot) = l'actuel EXACT.
  out.animAColor = animAlphaLeg(11u, ii, TK);
  out.glow = gw; // T7.j.4 — le FS n'a pas instance_index (le patron animA)
  return out;
}

@fragment
fn fs(in : VOut) -> @location(0) vec4<f32> {
  let x = clamp(in.q.x, 0.0, in.len);
  let d = length(vec2<f32>(in.q.x - x, in.q.y)) - in.hw;
  let aa = max(fwidth(d), 1e-4);
  let a2 = clamp(0.5 - d / aa, 0.0, 1.0) * in.color.a * in.animAColor; // T7EK #9 — fade per-jambe AVANT le composite (défaut 1 = byte-identique)
  // T7.j.4 — HALO ADDITIF (canal 14) : rgb += color.rgb · glowHalo(d, g) sur le SDF
  // capsule (glowColor = la couleur du seg — sa « fill ») ; g = 0 ⇒ +0.0 byte-identique.
  let halo = in.color.rgb * glowHalo(d, in.glow);
  return (vec4<f32>(in.color.rgb * a2, a2) + vec4<f32>(halo, 0.0)) * (u.p0.x * in.animA);
}
`;
export const SCENE_SEG_WGSL = sceneSegSrc(false);
export const SCENE_SEG_EPHA_WGSL = sceneSegSrc(true);
