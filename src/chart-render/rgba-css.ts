// src/chart-render/rgba-css.ts — u32 RGBA 0xRRGGBBAA → style CSS inline (détail ÉPINGLÉ, source UNIQUE).
//
// `#rrggbb` + `{fill,stroke}-opacity` SEULEMENT si alpha < 255 (alpha 255 = opaque ⇒ pas d'opacity
// ⇒ DOM par défaut byte-stable). Partagé par le rendu des BOUGIES (chart-render.ts, `color bars:`)
// ET des SÉRIES colorées par-barre (chart/indicators-host.ts, #14b sorte G) — un seul format, zéro
// dérive. Alpha 0 (na) = pas d'override : le caller retombe sur la classe de base ⇒ jamais formaté ici.

const hx = (n: number): string => n.toString(16).padStart(2, '0');
const rgbHex = (c: number): string => `#${hx((c >>> 24) & 255)}${hx((c >>> 16) & 255)}${hx((c >>> 8) & 255)}`;

export const rgbaCssFill = (c: number): string =>
  `fill:${rgbHex(c)}` + ((c & 255) === 255 ? '' : `;fill-opacity:${((c & 255) / 255).toFixed(3)}`);

export const rgbaCssStroke = (c: number): string =>
  `stroke:${rgbHex(c)}` + ((c & 255) === 255 ? '' : `;stroke-opacity:${((c & 255) / 255).toFixed(3)}`);
