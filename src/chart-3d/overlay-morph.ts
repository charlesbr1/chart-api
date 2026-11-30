// src/chart-3d/overlay-morph.ts — PURE: interpolate the on-chart LINE-SLAB overlay batches src→tgt during an
// asset-switch reflow, so the 3D overlays GLIDE with the candles instead of snapping back at settle (the 2D
// indicators already glide via indPlan on the same clock). node-tested, no DOM/GL.
//
// SLABS (EMA/SMA/VWAP/pivots/Alligator/ZigZag) are matched src↔tgt by their instance+series `id`:
//   • matched + EQUAL instance counts → endpoint-LERP (every float of each (p0,p1,ds0,ds1) segment glides by ip) —
//     the line BENDS from the old asset's curve to the new one (relief depth too), exactly like the 2D indicator glides.
//   • matched + UNEQUAL counts (a warm-up / NaN-gap that differs per asset) OR unmatched → CROSS-FADE (the src
//     fades out by 1−ip, the tgt fades in by ip) — honest + pop-free where a segment correspondence doesn't exist.
// Endpoint-EXACT: at ip=0 the output equals the source slabs (geometry + full alpha), at ip=1 the target slabs —
// so the morph's first frame matches the last source render and its last frame matches the settle render (no pop).
// The OTHER overlay families (tubes/lines/bandEdges/dots/footprints/boxes) cross-fade in the renderer via a per-draw `fade`
// (no geometry correspondence: tube ring meshes / VP pixel histograms / sparse markers differ per asset).

export interface SlabBatch { positions: Float32Array; color: number[]; lineAlpha: number; depthAlpha: number; id: string }

/**
 * Interpolate the SLAB overlay batches src→tgt at progress ip ∈ [0,1]. Returns a FRESH raw slab array for the
 * caller to pack + draw (drawn at full `fade` — the per-batch alphas already carry the cross-fade where needed).
 * @param {SlabBatch[]|null} srcSlabs  the outgoing asset's slabs (null/empty ⇒ everything fades IN from nothing)
 * @param {SlabBatch[]|null} tgtSlabs  the incoming asset's slabs
 * @param {number} ip  eased progress 0→1
 * @returns {SlabBatch[]}
 */
export function morphSlabBatches(srcSlabs: SlabBatch[] | null, tgtSlabs: SlabBatch[] | null, ip: number) {
  const src = srcSlabs || [], tgt = tgtSlabs || [];
  const out: SlabBatch[] = [];
  const srcById = new Map<string, SlabBatch>();
  for (const s of src) srcById.set(s.id, s);
  const lerpedSrc = new Set<string>();   // src ids consumed by an equal-count vertex-lerp (so they're NOT also faded out)
  for (const t of tgt) {
    const s = srcById.get(t.id);
    if (s && s.positions.length === t.positions.length && t.positions.length > 0) {
      lerpedSrc.add(t.id);
      // INSTANCE-lerp (p0.xy, p1.xy, ds0, ds1 — all glide): the GPU expands the cap+walls per frame, so the line BENDS
      // from the old asset's curve to the new one AND its relief depth (ds) morphs, exactly as the baked-vertex lerp did.
      const sp = s.positions, tp = t.positions, n = tp.length, pos = new Float32Array(n);
      for (let i = 0; i < n; i++) pos[i] = sp[i] + (tp[i] - sp[i]) * ip;
      out.push({ positions: pos, color: t.color, lineAlpha: t.lineAlpha, depthAlpha: t.depthAlpha, id: t.id });
    } else {
      // matched-unequal OR only-tgt → fade IN (the src counterpart, if any, fades OUT below)
      out.push({ positions: t.positions, color: t.color, lineAlpha: t.lineAlpha * ip, depthAlpha: t.depthAlpha * ip, id: t.id });
    }
  }
  for (const s of src) {
    if (lerpedSrc.has(s.id)) continue;   // already vertex-lerped → not drawn separately
    out.push({ positions: s.positions, color: s.color, lineAlpha: s.lineAlpha * (1 - ip), depthAlpha: s.depthAlpha * (1 - ip), id: s.id });   // only-src OR matched-unequal → fade OUT
  }
  return out;
}
