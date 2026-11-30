// src/chart-3d/color-util.ts — PURE CSS-colour parsers shared by mode3d.js (candle + overlay colour resolution).
// No DOM; node-tested. Kept tiny and separate so the parsing logic (which drives the GL uniforms) is unit-
// covered without importing the browser-only controller.

/** Parse a CSS "r, g, b" triplet (chart.css --mint-rgb / --ruby-rgb custom properties) → [r,g,b] in [0,1];
 * returns `fallback` on anything that isn't three finite numbers. */
export function parseRgb<T>(str: string | null | undefined, fallback: T): number[] | T {
  const m = String(str || '').split(',').map((s) => parseFloat(s.trim()));
  if (m.length === 3 && m.every((v) => Number.isFinite(v))) return [m[0] / 255, m[1] / 255, m[2] / 255];
  return fallback;
}

/** Parse a computed CSS colour "rgb(r,g,b)" / "rgba(r,g,b,a)" → [r,g,b,a] in [0,1] (alpha defaults to 1 when
 * absent); null on anything unparseable. The alpha is CARRIED so an overlay drawn from a dimmed 2D stroke
 * (e.g. a Bollinger mid at 0.40) matches its 2D opacity. */
export function cssColorToRgba(str: string | null | undefined): number[] | null {
  const m = /rgba?\(([^)]+)\)/.exec(String(str || ''));
  if (!m) return null;
  const p = m[1].split(',').map((x) => parseFloat(x));
  if (!(p.length >= 3 && p[0] === p[0] && p[1] === p[1] && p[2] === p[2])) return null;   // NaN-guard via self-equality
  const a = p.length >= 4 && p[3] === p[3] ? p[3] : 1;
  return [p[0] / 255, p[1] / 255, p[2] / 255, a];
}

/** Parse a `#RRGGBB` / `#RGB` hex colour (leading `#` optional) → [r,g,b] in [0,1]; null on anything else.
 *  `cssColorToRgba` above reads ONLY rgb()/rgba() (it feeds on COMPUTED styles), but the colorblind-safe
 *  compare palette (compare-facade) is authored as hex — so the compare colour path needs this to avoid the
 *  every-line-white fallback. Shorthand `#abc` expands each nibble (`#aabbcc`). */
export function hexToRgb(str: string | null | undefined): number[] | null {
  const m = /^#?([0-9a-f]{6})$|^#?([0-9a-f]{3})$/i.exec(String(str || '').trim());
  if (!m) return null;
  const hex = m[1] ? m[1] : (m[2] as string).replace(/(.)/g, '$1$1');   // #RGB → #RRGGBB
  const n = parseInt(hex, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
