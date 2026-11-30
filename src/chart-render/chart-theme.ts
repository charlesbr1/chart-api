// src/chart-render/chart-theme.ts — the chart theme tokens (DESIGN-chart-types §9.5): the
// catalog's default look, grounded in the SITE tokens (tokens.css is the single color source;
// the mirror below is PARITY-TESTED against the file so drift fails CI — chart-theme.test.mjs)
// plus the chart-only sets the catalog adds (categorical palette, OKLab colormaps, motion,
// geometry, typography). Dark-first; light is a later token set behind the same interface.
//
// Colormaps interpolate in OKLab (Ottosson matrices — the same pipeline flux's color-value.ts
// pins for script semantics; this T0 twin is DISPLAY-ONLY: LUT bytes feed the P5 texture and
// SVG chrome, never an authoritative compute path, so plain Math.pow is fine and the goldens
// compare ±1/255). Sequential runs surface→mint→bright (perceptually uniform, never a
// rainbow); diverging runs ruby←raised-neutral→mint centered at 0 so the semantic up/down
// reads at a glance. Endpoint + knot samples snap to the EXACT stop bytes (the token colors
// must appear verbatim at their anchors).
//
// Pure T0: no DOM, no imports. Node-tested in chart-theme.test.mjs (incl. the tokens.css
// parity gate + OKLab round-trips + easing goldens).

/** Mirror of the tokens.css values the charts consume (kept in sync by the parity test —
 *  tokens.css stays the single source; NEVER edit one side alone). */
export const SITE_TOKENS = {
  bg: '#06070a',        // --bg-rgb 6,7,10
  surface: '#0a0c12',   // --bg-2-rgb 10,12,18 (panel)
  text: '#ededf2',      // --text-rgb 237,237,242
  muted: '#8c8e98',     // --muted-rgb 140,142,152
  mint: '#22d3a3',      // --mint-rgb — the semantic UP
  ruby: '#ff5577',      // --ruby-rgb — the semantic DOWN
  sky: '#4cc9f0',       // --sky-rgb
} as const;

/** Chart-only surface/text additions (§9.5 — not in tokens.css; owned here). */
export const CHART_TOKENS = {
  surfaceRaised: '#10141d',   // raised card / diverging-neutral centre (present-but-neutral ≠ canvas)
  textFaint: '#6b7280',       // faint labels + the categorical "other" bucket
} as const;

/** Semantic fill alpha: up/down zones & soft fills = the accent at 0.12 (§9.5 `.soft`). GPU
 *  paints can't read CSS vars — this constant is the JS carrier zone/band packers multiply in. */
export const SOFT_FILL_ALPHA = 0.12;

/** Structure strokes (§9.5 grid/axis): TEXT at these alphas — the values tokens.css pins as
 *  --line / --line-2 (parity-tested like the colors). CSS chrome keeps var(--line); this is
 *  the JS carrier for GPU/canvas strokes, the same rationale as SOFT_FILL_ALPHA. */
export const LINE_ALPHA = { grid: 0.07, axis: 0.12 } as const;

/** Elevation (§9.5): dark drop-shadows for tooltips/raised cards + the mint hover glow. Data
 *  first ({blur, y, alpha} — SVG filters and GPU passes consume numbers), CSS string beside. */
export const SHADOW = {
  sm: { y: 1, blur: 4, alpha: 0.5, css: '0 1px 4px rgba(0,0,0,0.5)' },
  md: { y: 4, blur: 12, alpha: 0.55, css: '0 4px 12px rgba(0,0,0,0.55)' },
} as const;
export const GLOW_ACCENT = { color: SITE_TOKENS.mint, blur: 8, alpha: 0.45 } as const;

/** The site sans (style.css body stack) — chart UI text; digits stay FONT_NUM. */
export const FONT_UI = "system-ui, sans-serif";

/** The ordered categorical palette (pie / bar / multi-series): accent family, ordered for
 *  adjacent distinguishability — the SAME index always yields the SAME color (deterministic).
 *  Beyond the palette, series fold into the "other" bucket color (§4 degenerate handling). */
export const CATEGORICAL: readonly string[] = Object.freeze([
  SITE_TOKENS.mint,   // #22d3a3
  SITE_TOKENS.sky,    // #4cc9f0
  '#f0af76',          // amber
  '#cd91dc',          // violet
  '#94a8e8',          // blue
  '#78b996',          // green
  SITE_TOKENS.ruby,   // #ff5577
]);
export const OTHER_BUCKET_COLOR = CHART_TOKENS.textFaint;

/** Deterministic category→color: in-palette INTEGER index maps 1:1, anything else (overflow,
 *  negative, fractional, NaN) folds to the "other" bucket — never an undefined paint. */
export function categoricalColor(i: number): string {
  return Number.isInteger(i) && i >= 0 && i < CATEGORICAL.length ? CATEGORICAL[i] : OTHER_BUCKET_COLOR;
}

// ── colors: hex ↔ sRGB ↔ OKLab ─────────────────────────────────────────────────────────────

export interface Rgb8 { r: number; g: number; b: number }
export interface Oklab { L: number; a: number; b: number }

/** Parse '#rrggbb' (the only token shape). Malformed input is a programmer error → throw. */
export function hexToRgb(hex: string): Rgb8 {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex);
  if (!m) throw new Error(`chart-theme: expected '#rrggbb', got "${hex}"`);
  const v = parseInt(m[1], 16);
  return { r: (v >> 16) & 255, g: (v >> 8) & 255, b: v & 255 };
}

/** '#rrggbb' → the straight u32 0xRRGGBBAA the GPU text lane speaks (opaque alpha; a label's
 *  own `opacity` carries transparency). ONE conversion for every token→GPU site. */
export function hexToU32(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return (((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0);
}

/** "rgb(r, g, b)" / "rgba(r, g, b, a)" / "rgb(r g b / a)" / "#rrggbb" → straight u32 0xRRGGBBAA.
 *  ALPHA IS CARRIED, not dropped: `.vp-tag` is `rgba(210, 224, 224, 0.85)` in chart.css, and the
 *  GPU voice painting it opaque is exactly the two-voices-differ defect the lane exists to avoid
 *  (an earlier revision assumed every label it served was opaque — `.ema-label`/`.price-label`
 *  are, ③-D2b's vp tags are not). The low byte is what rgbaToLE multiplies a label's own
 *  `opacity` into, so the two compose. Unparseable ⇒ the caller's fallback. Tolerant on purpose:
 *  it reads back COMPUTED styles, whose exact serialisation is the browser's business. */
export function parseCssColorU32(s: string | null | undefined, fallback: number): number {
  if (!s) return fallback;
  const m = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([0-9.]+))?/.exec(s);
  if (m) {
    const a = m[4] === undefined ? 255 : Math.round(clamp01(parseFloat(m[4])) * 255);
    return ((((+m[1] & 255) << 24) | ((+m[2] & 255) << 16) | ((+m[3] & 255) << 8) | (Number.isFinite(a) ? a : 255))) >>> 0;
  }
  const h = /^#([0-9a-f]{6})$/i.exec(s.trim());
  if (h) return (((parseInt(h[1], 16) << 8) | 0xff)) >>> 0;
  return fallback;
}

const srgbToLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const linearToSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);
/** Odd cube root — LMS can dip slightly negative out-of-gamut mid-interpolation. */
const cbrt = (x: number): number => (x < 0 ? -Math.pow(-x, 1 / 3) : Math.pow(x, 1 / 3));
const clamp01 = (x: number): number => (x < 0 ? 0 : x > 1 ? 1 : x);

/** sRGB 0-255 → OKLab (Ottosson 2020 — the matrices flux/color-value.ts pins). */
export function rgbToOklab(c: Rgb8): Oklab {
  const r = srgbToLinear(c.r / 255), g = srgbToLinear(c.g / 255), b = srgbToLinear(c.b / 255);
  const l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}

/** OKLab → sRGB 0-255, gamut-clamped per channel (interpolated colors can exit sRGB). */
export function oklabToRgb(c: Oklab): Rgb8 {
  const l = c.L + 0.3963377774 * c.a + 0.2158037573 * c.b;
  const m = c.L - 0.1055613458 * c.a - 0.0638541728 * c.b;
  const s = c.L - 0.0894841775 * c.a - 1.2914855480 * c.b;
  const l3 = l * l * l, m3 = m * m * m, s3 = s * s * s;
  const r = +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const g = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const b = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.7076147010 * s3;
  return {
    r: Math.round(clamp01(linearToSrgb(r)) * 255),
    g: Math.round(clamp01(linearToSrgb(g)) * 255),
    b: Math.round(clamp01(linearToSrgb(b)) * 255),
  };
}

// ── colormaps (P5 LUTs + gradient fills) ───────────────────────────────────────────────────

/** Sequential (heatmap / surface intensity): surface → mint → bright, low→high. */
export const SEQUENTIAL_STOPS: readonly string[] = [SITE_TOKENS.surface, SITE_TOKENS.mint, '#eafff7'];
/** Diverging (signed delta / footprint): down(ruby) ← neutral(raised) → up(mint), centered at 0. */
export const DIVERGING_STOPS: readonly string[] = [SITE_TOKENS.ruby, CHART_TOKENS.surfaceRaised, SITE_TOKENS.mint];

/**
 * Sample a piecewise-OKLab colormap at t ∈ [0,1] (clamped). A sample landing EXACTLY on a stop
 * knot returns that stop's bytes verbatim (the token color appears exactly at its anchor —
 * endpoint/center goldens are byte-exact by construction, not by round-trip luck).
 */
export function sampleColormap(stops: readonly string[], t: number): Rgb8 {
  if (stops.length === 0) throw new Error('chart-theme: sampleColormap needs ≥1 stop');
  if (Number.isNaN(t)) throw new Error('chart-theme: sampleColormap t is NaN — map missing values to the NaN sentinel BEFORE the colormap');
  if (stops.length === 1) return hexToRgb(stops[0]);
  const u = clamp01(t) * (stops.length - 1);
  const k = Math.floor(u);
  if (u === k) return hexToRgb(stops[k]);                    // knot snap (incl. t=0 and t=1)
  const a = rgbToOklab(hexToRgb(stops[k]));
  const b = rgbToOklab(hexToRgb(stops[k + 1]));
  const f = u - k;
  return oklabToRgb({ L: a.L + (b.L - a.L) * f, a: a.a + (b.a - a.a) * f, b: a.b + (b.b - a.b) * f });
}

/** Build an n-entry RGBA8 LUT (alpha 255) — the P5 colormap-texture upload shape. n ≥ 2. */
export function colormapLUT(stops: readonly string[], n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 2) throw new Error(`chart-theme: LUT needs an integer entry count ≥2, got ${n}`);
  const out = new Uint8Array(n * 4);
  for (let i = 0; i < n; i++) {
    const c = sampleColormap(stops, i / (n - 1));
    out[i * 4] = c.r; out[i * 4 + 1] = c.g; out[i * 4 + 2] = c.b; out[i * 4 + 3] = 255;
  }
  return out;
}

// ── motion (deterministic, closed-form in t — never a dt-blend) ────────────────────────────

export const MOTION_MS = { fast: 120, base: 240, slow: 400 } as const;

/**
 * CSS cubic-bezier(x1,y1,x2,y2) as a pure y(progress) function: solve x(s)=u by Newton with a
 * bisection fallback (fixed iteration budget ⇒ bit-deterministic), then evaluate y(s).
 * u outside [0,1] clamps. Overshoot (y>1) is legal — that's the emphasis curve.
 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (u: number) => number {
  // CSS-legal control points only: x ∈ [0,1] (else x(s) is non-invertible and the solver
  // returns PLAUSIBLE GARBAGE — a transposed-args typo must fail at module load, not animate
  // wrongly), y finite (overshoot y>1 is legal — the emphasis curve).
  if (!(x1 >= 0 && x1 <= 1 && x2 >= 0 && x2 <= 1) || !Number.isFinite(y1) || !Number.isFinite(y2)) {
    throw new Error(`chart-theme: cubicBezier(${x1}, ${y1}, ${x2}, ${y2}) — x1/x2 must be in [0,1] and y1/y2 finite (the CSS contract)`);
  }
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const xAt = (s: number) => ((ax * s + bx) * s + cx) * s;
  const dxAt = (s: number) => (3 * ax * s + 2 * bx) * s + cx;
  const yAt = (s: number) => ((ay * s + by) * s + cy) * s;
  return (u: number): number => {
    u = clamp01(u);
    if (u === 0 || u === 1) return u;           // exact endpoints (a settle golden pins f(1)=1)
    let s = u;
    // Newton on a fixed budget; flat-corner curves (x1=0 or x2=1 — the shipped `exit` near u→1
    // included) legitimately fall through to the bisection below. Both paths bit-deterministic.
    for (let i = 0; i < 8; i++) {
      const err = xAt(s) - u;
      if (Math.abs(err) < 1e-7) return yAt(s);
      const d = dxAt(s);
      if (Math.abs(d) < 1e-6) break;
      s -= err / d;
    }
    let lo = 0, hi = 1;                         // bisection fallback (flat-derivative corners)
    s = u;
    for (let i = 0; i < 24; i++) {
      const x = xAt(s);
      if (Math.abs(x - u) < 1e-7) break;
      if (x < u) lo = s; else hi = s;
      s = (lo + hi) / 2;
    }
    return yAt(s);
  };
}

/** standard = decelerate (interval/zoom/reflow) · emphasis = back overshoot (needle, grow) ·
 *  exit = accelerate (leave transitions). Consumers honor prefers-reduced-motion by jumping. */
export const EASE = {
  standard: cubicBezier(0.2, 0, 0, 1),
  emphasis: cubicBezier(0.34, 1.56, 0.64, 1),
  exit: cubicBezier(0.4, 0, 1, 1),
} as const;

// ── geometry & typography ──────────────────────────────────────────────────────────────────

export const STROKE_PX = { hair: 1, line: 1.5, emphasis: 2.5 } as const;
export const MARKER_PX = { sm: 3, md: 5, lg: 8 } as const;
export const RADIUS_PX = { sm: 4, md: 8, lg: 12, full: 999 } as const;
export const TEXT_PX = { xs: 10, sm: 11, md: 13, lg: 16 } as const;
/** Tabular-numeral mono for axes/values/digits (fonts.css self-hosts it — always pair with
 *  `font-variant-numeric: tabular-nums`). Resolves the §9.5 "pin font.num" open item. */
export const FONT_NUM = "monospace";
