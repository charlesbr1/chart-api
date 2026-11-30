// Pure overlay-path builder core (L2) — runs identically on the MAIN THREAD (sync fallback)
// and inside the path Worker (chart-render/path-worker.js). The 70-78% of a rebuild that is
// string building (measured, PART-2 phases) becomes off-thread work; the main thread only
// clones the inputs and applies the returned `d` strings.
//
// DETERMINISM CONTRACT: same payload → byte-identical output wherever it runs (same V8 math,
// no Date/random/locale dependence). The output shape mirrors the fused renderer (OPT-1c):
// ONE `d` per stroke colour, subpaths concatenated in series order.
// NOTE (review L2): byte-identity TO THE RENDERER holds because toFixed(1) absorbs the
// ≤3e-13 evaluation-order delta between this toY and price-scale.ts's priceToY (measured:
// 0 string mismatches over 200k samples) — NOT because the float expressions match. A future
// >1dp emission would need the exact canonical expression. centres/readIdx are a trusted
// engine-built pair (same length); a desync silently truncates — keep the producer single.
//
// PAYLOAD (structured-clone friendly — typed arrays COPY on postMessage, they are NOT listed
// as transferables, so a cached mip array handed in here is never neutered):
//   {
//     centres: Float64Array       // fractional bucket centres (or raw indices at K=1)
//     readIdx: Int32Array         // Math.round(centre) — the per-point series read index
//     K: int                      // LOD step (≥1)
//     mipMode: boolean            // true → series[s][(readIdx/K)|0] (per-bucket mip), false → series[s][readIdx]
//     series: Array<Float32Array|Float64Array>
//     colorOf: Int32Array         // series index → colour slot
//     nColors: int
//     xOfA: number, xOfB: number  // affine x: x = xOfA + centre·xOfB (dataX ⇒ A=BAR_W/2, B=BAR_W)
//     y: { origin, syBuild, chartH, log: boolean }  // L3 localE: e=(origin−[log]v)·syBuild·10, clamp ±12·chartH
//     relpath: boolean            // L5 error-diffused relative encoding vs absolute toFixed(1)
//   }
// Returns: Array<string> length nColors ('' = nothing for that colour).

import { encodeMultiRel } from './path-encode.ts';

/** The structured-clone payload `buildOverlayPaths` consumes (see PAYLOAD above). */
interface OverlayPathPayload {
  centres: Float64Array;       // fractional bucket centres (raw indices at K=1)
  readIdx: Int32Array;         // Math.round(centre) — per-point series read index
  K: number;                   // LOD step (≥1)
  mipMode: boolean;            // true → per-bucket mip read, false → direct read
  series: Array<Float32Array | Float64Array>;
  colorOf: Int32Array;         // series index → colour slot
  nColors: number;
  xOfA: number;                // affine x: x = xOfA + centre·xOfB
  xOfB: number;
  y: { origin: number; syBuild: number; chartH: number; log: boolean };  // L3 localE band
  relpath: boolean;            // L5 error-diffused relative vs absolute toFixed(1)
}

export function buildOverlayPaths(p: OverlayPathPayload): string[] {
  const { centres, readIdx, K, series, mipMode, colorOf, nColors, xOfA, xOfB, y, relpath } = p;
  const n = centres.length;
  const byColor: string[] = new Array(nColors).fill('');
  // L3 — émission localE BAND-FREE : e(v) = (origin − [log]v)·syBuild·EMIT (EMIT=10, déci-pixel, idiome
  // emitXOf). origin/syBuild sur la plage de RENDU [rs,re] (≠ bande visible) ⟹ les octets ne dépendent PAS
  // de la bande ⟹ byte-identiques au sync (linePath via frame.emitE) ET réutilisables tels quels sous le
  // transform du sous-groupe .price-space (le render mappe localE→écran). Clamp band-free ±K·chartH (K=12)
  // — borne l'étendue de couche hors-clip, PARITÉ STRICTE avec chart-frame.emitE (même formule, mêmes
  // bornes) ⟹ un point clampé des deux côtés reste byte-identique au sync. padT ne participe PLUS (il vit
  // dans ty, le transform). NB déterminisme : EMIT=10 = le contrat déci-pixel partagé avec emitXOf/emitScale.
  if (!(y.syBuild > 0) || !(y.chartH > 0) || !Number.isFinite(y.origin) || !Number.isFinite(xOfA) || !Number.isFinite(xOfB)) return byColor;
  const emitSyY = y.syBuild * 10, K_E = 12 * y.chartH;
  const clampE = (e: number): number => (e < -K_E ? -K_E : (e > K_E ? K_E : e));
  const toY = y.log
    ? (v: number) => clampE((y.origin - Math.log(v)) * emitSyY)
    : (v: number) => clampE((y.origin - v) * emitSyY);
  for (let s = 0; s < series.length; s++) {
    const arr = series[s];
    let d = '';
    if (relpath) {
      d = encodeMultiRel(n, (j) => xOfA + centres[j] * xOfB, (j) => {
        const v = mipMode ? arr[(readIdx[j] / K) | 0] : arr[readIdx[j]];
        return Number.isFinite(v) ? toY(v) : NaN;
      });
    } else {
      let drew = false;
      for (let j = 0; j < n; j++) {
        const v = mipMode ? arr[(readIdx[j] / K) | 0] : arr[readIdx[j]];
        if (!Number.isFinite(v)) continue;
        d += `${drew ? 'L' : 'M'}${(xOfA + centres[j] * xOfB).toFixed(1)} ${toY(v).toFixed(1)} `;
        drew = true;
      }
    }
    if (d) {
      const c = colorOf[s];
      if (c >= 0 && c < nColors) byColor[c] += d;          // explicit bounds (review L2: a modulo would silently lose negative slots)
    }
  }
  return byColor;
}
