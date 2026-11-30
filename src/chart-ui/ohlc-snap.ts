// src/chart-ui/ohlc-snap.ts — the OHLC magnet resolver (#2 Magnet/snap, soft mode).
//
// A `hooks.snap(c, local)` source for the standalone chart: when the magnet toggle is on,
// an anchor being placed/dragged jumps to the nearest candle O/H/L/C — but ONLY when the
// cursor is within a small pixel radius of one (SOFT magnet, TradingView's default: precise
// when you aim at a wick, free otherwise). Beyond the radius it returns null → free placement.
//
// Pure / headless: it reads the displayed Series' OHLC columns and the chart's pixel mapping
// (main.pixelToData + main.priceToY). The gate is VERTICAL pixel distance (price proximity):
// the candle is chosen by the cursor's X, then the nearest of its four prices by |Δy| — so a
// zoom level with wide candles never defeats the magnet (a Euclidean gate would, once half a
// slot exceeds the radius). The returned point sits EXACTLY on the candle's data node
// (integer bar + the OHLC price), which the amber `snapped` halo then advertises.

export const MAGNET_RADIUS_PX = 10;

/**
 * @param c
 *   the chart geometry passed to the snap hook (main-adapter chartCoords shape)
 * @param local  cursor point in svg/client px
 * @param series
 *   the DISPLAYED series (live-extended) whose candles are on screen
 */
export function nearestOHLC(
  c: { viewStart: number, padX: number, slot: number, priceMin: number, priceMax: number, padT: number, chartH: number },
  local: { x: number, y: number },
  series: { bars: { o: ArrayLike<number>, h: ArrayLike<number>, l: ArrayLike<number>, c: ArrayLike<number> }, length: number } | null,
  main: { pixelToData: (c: any, x: number, y: number) => { bar: number, price: number }, priceToY: (c: any, price: number) => number },
  radiusPx: number = MAGNET_RADIUS_PX,
): { bar: number, price: number, snapped: true } | null {
  if (!series || !series.length || !series.bars) return null;
  const bars = series.bars;
  // the candle under the cursor's X (clamped into the data — never index off the ends)
  let bar = Math.round(main.pixelToData(c, local.x, local.y).bar);
  if (bar < 0) bar = 0; else if (bar > series.length - 1) bar = series.length - 1;
  let best = null, bestD = Infinity;
  // H/L first + strict `< bestD` so a wick tip wins a tie over the body on a doji (o==c)
  for (const price of [bars.h[bar], bars.l[bar], bars.o[bar], bars.c[bar]]) {
    if (!Number.isFinite(price)) continue;
    const y = main.priceToY(c, price);
    if (!Number.isFinite(y)) continue;
    const d = Math.abs(y - local.y);
    if (d <= radiusPx && d < bestD) { bestD = d; best = price; }   // ≤ radius = soft gate; < bestD = nearest, ties keep the earlier (wick)
  }
  return best === null ? null : { bar, price: best, snapped: true };
}
