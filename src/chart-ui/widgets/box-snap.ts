// src/chart-ui/widgets/box-snap.ts — aligne les couches du chart sur la grille du pixel DEVICE.
//
// LE BUG (mesuré en prod, 2026-06-11, suite de la vague netteté §11) : les couches
// (.chart-svg / .chart-overlay / .chart-crosshair) sont en inset:0 100%×100% dans un host
// dont la box layout est FRACTIONNAIRE (ex. 683,8046875 px — hauteurs de header pilotées
// par les métriques de police). Deux conséquences qui défont le snapping device-pixel :
//   1. le viewBox est émis aux dimensions clientWidth/clientHeight ARRONDIES (684) ; comme
//      la box réelle est 683,80, preserveAspectRatio (xMidYMid meet) rescale TOUT le
//      contenu ×683,80/684 ≈ 0,9997 → la grille émise dérive jusqu'à ~0,2 px CSS en bas de
//      pane (franges d'AA qui ré-épaississent) ;
//   2. le coin haut-gauche de la box tombe entre deux pixels device (top 69,195 × dpr 2 =
//      138,39) → phase Y constante de ~0,4 px device sur TOUT le contenu.
//
// LE FIX : sur chaque (re)layout, donner aux couches une taille explicite POSÉE sur la
// grille device (floor en px device, possiblement fractionnaire en px CSS : 683,5 à dsf2).
// Le caller passe ensuite {W,H} comme opts.size de renderInto → le viewBox émis == la box
// réelle, scale meet == 1 EXACTEMENT → le snapping §11 (X et Y) atterrit pixel-exact.
// La phase du coin (2.) se règle TOUTE SEULE : les navigateurs paint-snappent l'origine
// des éléments non transformés — voir le commentaire anti-translate dans le corps.
//
// Boucle ResizeObserver : le RO du chart observe le HOST ; on ne style que les ENFANTS
// (inset:0 ancre top/left ; width/height inline priment sur le 100% ; bottom/right
// sur-contraints sont ignorés) → muter les couches ne re-déclenche pas le RO. La mesure
// naturelle relit la box du HOST (jamais stylé ici), donc pas de clear/re-set des enfants.
// Le host du chart a une bordure 1px (padding 0) : l'origine des couches = coin de la box
// + bordures, lues via getComputedStyle à chaque appel (thème/zoom peuvent les changer).

/**
 * Snappe les couches du chart sur la grille device et rend la taille CSS exacte à émettre.
 * @param host  le conteneur observé par le ResizeObserver (jamais muté ici)
 * @param layers  les svg/canvas enfants en inset:0 à aligner (mutés : style inline)
 * @returns  taille CSS des couches (multiple exact de 1/dpr) — à
 *   passer en opts.size de renderInto pour que le viewBox égale la box réelle
 */
export function snapLayerBox(host: HTMLElement, layers: Element[]): { W: number; H: number } {
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const r = host.getBoundingClientRect();
  const cs = getComputedStyle(host);
  const bL = parseFloat(cs.borderLeftWidth) || 0, bT = parseFloat(cs.borderTopWidth) || 0;
  const bR = parseFloat(cs.borderRightWidth) || 0, bB = parseFloat(cs.borderBottomWidth) || 0;
  // box de contenu naturelle des couches (inset:0 = padding-box du host ; host sans padding)
  const natW = r.width - bL - bR, natH = r.height - bT - bB;
  // dimensions floored sur la grille device (+epsilon anti-float : 2523,99999 → 2524)
  const W = Math.floor(natW * dpr + 1e-6) / dpr;
  const H = Math.floor(natH * dpr + 1e-6) / dpr;
  // PAS de compensation de phase du coin (root cause de la vague 3, mesuré live) : un
  // translate SUB-PIXEL sur la couche désactive le paint-offset-snapping du navigateur —
  // Blink/WebKit snappent l'origine de paint des éléments NON transformés sur la grille
  // device, puis appliquent le transform tel quel → avec translate, TOUT le contenu
  // rasterisait à ~0,4 px device de sa géométrie (chaque bord « snappé » = double-row
  // 39/61 mesuré ; sans transform = 0→100 net, les deux moteurs). On laisse donc le
  // navigateur snapper le coin lui-même ; seul le couple dims-grille + viewBox==box
  // (opts.size) est nécessaire pour que l'émission device-alignée atterrisse exacte.
  for (const n of layers) {
    (n as HTMLElement).style.width = W + 'px';
    (n as HTMLElement).style.height = H + 'px';
  }
  return { W, H };
}
