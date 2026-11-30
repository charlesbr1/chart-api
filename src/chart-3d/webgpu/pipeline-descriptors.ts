// src/chart-3d/webgpu/pipeline-descriptors.ts — the TYPED shader-composition compiler's data layer (DESIGN-b2 §3-5):
// the kernel registry (WGSL module + vertex layouts + bind-group-layout kind, welded so a pipeline can never pair a
// module with a foreign layout), the 34 pipeline descriptors as data (20 + the flip’s 3 RELIEF flat variants §8 +
// A2a-2’s 2 planar-shadow rows + the T4 pfGlyph row + item C’s 2 arc rows + the 4 P3-T3 scene rows + the P5
// panequad row + the T5V sceneTexExt row), and the structural pipeline-cache key. It is
// DEVICE-FREE (pure data + one pure function), so it node-tests + type-checks without a GPU; `pipelines.ts` folds it
// into `device.createRenderPipeline` calls. A new series type = one PIPELINE_DESCRIPTORS row (+ a KERNELS entry for a
// new kernel, + a Pipelines field) — no new hand-written pipeline literal, no new draw site.
//
// TWO KEYS, kept distinct (§5): `pipelineKeyOf(descriptor)` here is the COMPILER's pipeline-cache key (kernel + the
// sorted distinguishing pipeline-state axes). `pack.pipelineKey` ('prism:candle', representation/KIND space — see
// candle-representation.ts / representation.ts) is a DIFFERENT pre-existing field this module does NOT touch.
//
// THE 3-TIER FEATURE TAXONOMY (DESIGN-b2-shader-compiler §1/§6-7) — how to add a shader feature WITHOUT a pipeline
// explosion. A feature picks the CHEAPEST tier it fits:
//   • override — an ALU-DIVERGENT, mostly-static split (log/linear · AA-mode · flat/relief): a WGSL `override`
//     constant, const-folded (DCE) into a SPECIALIZED pipeline. Costs one extra pipeline per combo → reserve it for
//     real structural forks. Current member: `RELIEF` (the flat↔relief split, co-varying with the msaa:1|4 sample
//     axis + the depth-attachment axis — the reason it lands at the flip, not the swap).
//   • uniform branch — a CHEAP, COHERENT toggle (branch-predicted one way ~99% of frames): a dynamic uniform field
//     branched in-shader, ZERO extra pipeline. Current members: `aaEnable`, `widthMode`, the intro-FX
//     `fold`/`plasma`/`emissive`, two-colour (per-instance `select`). DEFAULT a new toggle HERE.
//   • snippet — an ADDITIVE feature that must weave a new varying / a colour step into EVERY kernel: typed TS
//     builders emitting whole WGSL sections into `preTransform`/`postColor` slots (never post-hoc `.replace()`).
//     TYPED + STUBBED, NOT BUILT — building it empty is speculative infra whose shape its first user dictates
//     (§7). ★ NAMED FIRST CONSUMER (verified 2026-07-09): Plan B's per-instance HIGHLIGHT channel — a per-instance
//     flag + a uniform colour offset composed into every kernel for hover/selected states (DESIGN-chart-types-
//     general.md §9.1, sequenced LAST in the roadmap). GPU color-ID *picking* is firewall-forbidden (CPU-solved),
//     so highlight is the sole snippet driver. Build the tier WITH that feature; do not speculate it earlier.
//   The visual-equivalence *harness* (D3-f: uniform-branch ≡ specialized golden) is CONDITIONAL — it rides the
//   FIRST time a toggle migrates between tiers (none has: `RELIEF` was born an override). No live comparand → left.

import { CANDLE_WGSL } from './shaders/candle.wgsl.ts';
import { TRI_LIST_WGSL } from './shaders/tri-list.wgsl.ts';
import { DOTS_WGSL, DOTS_SIZED_WGSL } from './shaders/dots.wgsl.ts';
import { DOTS3D_WGSL } from './shaders/dots3d.wgsl.ts';
import { TRI_WGSL } from './shaders/tri.wgsl.ts';
import { TUBE_WGSL } from './shaders/tube.wgsl.ts';
import { LINE_EXPAND_WGSL, LINE_EXPAND_ARC_WGSL } from './shaders/line-expand.wgsl.ts';
import { COLUMN_WGSL } from './shaders/column.wgsl.ts';
import { BOX_WGSL } from './shaders/box.wgsl.ts';
import { PFGLYPH_WGSL } from './shaders/pfglyph.wgsl.ts';
import { SCENE_SHAPE_WGSL, SCENE_SHAPE_EPHA_WGSL, SCENE_SEG_WGSL, SCENE_SEG_EPHA_WGSL, SCENE_TEX_WGSL, SCENE_TEX_EXT_WGSL, SCENE_MESH_WGSL } from './shaders/scene.wgsl.ts';
import { TEXT_WGSL } from './text/text.wgsl.ts';
import { PANEQUAD_WGSL } from './shaders/panequad.wgsl.ts';
import { PARTICLE_WGSL } from './shaders/particle.wgsl.ts';
import { TRAIL_WGSL } from './shaders/trail.wgsl.ts';
import { RING_WGSL } from './shaders/ring.wgsl.ts';
import { DOOMFIRE_WGSL } from './shaders/doomfire.wgsl.ts';
import { BACKDROP_WGSL } from './shaders/backdrop.wgsl.ts';
import { POST_WGSL } from './shaders/post.wgsl.ts';
import { TUNNEL_WGSL } from './shaders/tunnel.wgsl.ts';
import { POLAR_HEAT_WGSL } from './shaders/polar-heat.wgsl.ts';
import { HEAT_WGSL, IMAGE_WGSL } from './shaders/heat.wgsl.ts';
import { SURFACE_WGSL } from './shaders/surface.wgsl.ts';
import { RADIAL_PARTITION_WGSL, WEDGE_WGSL, STAR_WGSL } from './shaders/radial.wgsl.ts';
import { QUAD_AA_WGSL } from './shaders/quad-aa.wgsl.ts';
import { INSTANCE_STRIDE_BYTES, F_BARCOLOR } from '../../chart-render/instance-buffer.ts';
import { TUBE_FLOATS, SLAB_INSTANCE_FLOATS, DOT_FLOATS, TRI_FLOATS, COLUMN_INSTANCE_FLOATS, BOX_INSTANCE_FLOATS } from '../overlay-geometry.ts';

// ── blend regimes → GPUBlendState (opaque = undefined). PREMULT: candles/opaque lines composite as-is, the
//    translucent tube over the page; ADDITIVE: intro-FX glow accumulates light. `blendState` is the descriptor→state
//    resolver `pipelines.ts` calls (keeps the blend mapping colocated with BlendKey). ──
const PREMULT: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};
const ADDITIVE: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
};
// SHADOW_MAX (A2a-2 §2.3): UNION compositing for the planar shadows — one directional light's umbra is a
// UNION (equal darkness), and adjacent casters' shadows overlap BY CONSTRUCTION, so premultiplied `over`
// would double-darken every overlap. max is idempotent on the premult-black fragments (colour channels 0 —
// they can never darken anything else's rgb) and makes coverage MULTIPLICITY invisible (why the shadow rows
// draw cull:'none' with no winding proof). Factors are irrelevant under min/max ops; 'one' is canonical.
const SHADOW_MAX: GPUBlendState = {
  color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
  alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'max' },
};
export type BlendKey = 'opaque' | 'premult' | 'additive' | 'shadowMax';
export const blendState = (b: BlendKey): GPUBlendState | undefined => (b === 'premult' ? PREMULT : b === 'additive' ? ADDITIVE : b === 'shadowMax' ? SHADOW_MAX : undefined);

// ── vertex buffer layouts — moved VERBATIM from pipelines.ts; they match the geometry modules' float packing
//    exactly. A kernel welds these to its module (below) so a descriptor can never mismatch module ↔ layout. ──
const candleStatic: GPUVertexBufferLayout = {           // interleaved sel(vec3)+faceId(f32)+part(f32), stride 20
  arrayStride: 20, stepMode: 'vertex',
  attributes: [
    { shaderLocation: 0, offset: 0, format: 'float32x3' },   // a_sel
    { shaderLocation: 1, offset: 12, format: 'float32' },    // a_faceId
    { shaderLocation: 2, offset: 16, format: 'float32' },    // a_part
  ],
};
const candleInstance: GPUVertexBufferLayout = {         // 11 floats, stride 44, per-instance: 10 f32 fields (loc 3..12) + the u32 barColor (loc 13)
  arrayStride: INSTANCE_STRIDE_BYTES, stepMode: 'instance',
  attributes: [
    ...Array.from({ length: F_BARCOLOR }, (_, i): GPUVertexAttribute => ({ shaderLocation: 3 + i, offset: i * 4, format: 'float32' })),
    { shaderLocation: 3 + F_BARCOLOR, offset: F_BARCOLOR * 4, format: 'uint32' },   // a_barColor: the flux `color bars:` u32 0xRRGGBBAA (read as uint32, not float — the shader unpacks it)
  ],
};
const lineBuf: GPUVertexBufferLayout = { arrayStride: 12, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] };           // a_world
const dotsBuf: GPUVertexBufferLayout = { arrayStride: DOT_FLOATS * 4, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }, { shaderLocation: 1, offset: 8, format: 'float32x2' }] };  // a_center, a_corner
// DP-5 P8 wedge — 16 floats/instance (corners from vertex_index; the bbox is CPU-tight):
// bbox(x0,y0,x1,y1) · center(cx,cy) · radii(rIn,rOut) · bisector(bx,by) · half(cos hs, sin hs) · rgba
export const WEDGE_INST_FLOATS = 16;
const wedgeInst: GPUVertexBufferLayout = { arrayStride: WEDGE_INST_FLOATS * 4, stepMode: 'instance', attributes: [
  { shaderLocation: 0, offset: 0, format: 'float32x4' },
  { shaderLocation: 1, offset: 16, format: 'float32x2' },
  { shaderLocation: 2, offset: 24, format: 'float32x2' },
  { shaderLocation: 3, offset: 32, format: 'float32x2' },
  { shaderLocation: 4, offset: 40, format: 'float32x2' },
  { shaderLocation: 5, offset: 48, format: 'float32x4' },
] };
// §6.4 AA-QUAD — 12 floats/instance (corners around the quad, either winding + rgba):
export const QUAD_AA_FLOATS = 12;
const quadAAInst: GPUVertexBufferLayout = { arrayStride: QUAD_AA_FLOATS * 4, stepMode: 'instance', attributes: [
  { shaderLocation: 0, offset: 0, format: 'float32x4' },
  { shaderLocation: 1, offset: 16, format: 'float32x4' },
  { shaderLocation: 2, offset: 32, format: 'float32x4' },
] };
// DP-5 bubble — the sized-dot layout: the 4-float billboard + a per-vertex radius (CSS px). 5 floats/vertex.
const dotsSizedBuf: GPUVertexBufferLayout = { arrayStride: 20, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }, { shaderLocation: 1, offset: 8, format: 'float32x2' }, { shaderLocation: 2, offset: 16, format: 'float32' }] };  // a_center, a_corner, a_radius
// DP-5 P9 relief dots — the SAME 5-float stride, the 5th float a NORMALIZED DEPTH t (not a radius).
const dots3dBuf: GPUVertexBufferLayout = { arrayStride: 20, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }, { shaderLocation: 1, offset: 8, format: 'float32x2' }, { shaderLocation: 2, offset: 16, format: 'float32' }] };  // a_center, a_corner, a_t
const triBuf: GPUVertexBufferLayout = { arrayStride: TRI_FLOATS * 4, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }, { shaderLocation: 1, offset: 8, format: 'float32x2' }] };  // a_center, a_offset (px)
const tubeBuf: GPUVertexBufferLayout = { arrayStride: TUBE_FLOATS * 4, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }, { shaderLocation: 1, offset: 8, format: 'float32x2' }, { shaderLocation: 2, offset: 16, format: 'float32x2' }] };  // a_center, a_ring, a_radii
// line-expand: slot 0 = the static 18-vertex template (along,side,zFrac,faceFlag); slot 1 = per-segment instance (p0.xy,p1.xy + ds0,ds1)
const lineExpandCorner: GPUVertexBufferLayout = { arrayStride: 16, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }] };   // a_corner
const lineExpandInst: GPUVertexBufferLayout = {
  arrayStride: SLAB_INSTANCE_FLOATS * 4, stepMode: 'instance',
  attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x4' }, { shaderLocation: 2, offset: 16, format: 'float32x2' }],   // a_p01, a_ds
};
// line-expand ARC (item C): slot 2 = the per-segment pen-order arc prefix sums (cumX0,cumY0,cumX1,cumY1 — a
// SEPARATE instance stream so every shipped 6-float producer stays untouched; only arc draws bind three buffers).
const lineExpandArcInst: GPUVertexBufferLayout = { arrayStride: 16, stepMode: 'instance', attributes: [{ shaderLocation: 3, offset: 0, format: 'float32x4' }] };   // a_arc
// column (P2): slot 0 = the static 30-vertex box template (sx,sy,sz,faceFlag); slot 1 = per-column instance (xCenter, yA, yB)
const columnCorner: GPUVertexBufferLayout = { arrayStride: 16, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x4' }] };   // a_corner
const columnInstance: GPUVertexBufferLayout = { arrayStride: COLUMN_INSTANCE_FLOATS * 4, stepMode: 'instance', attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] };   // a_col (xCenter, yA, yB)
// box (P2): slot 0 = the SAME 30-vertex box template (columnCorner); slot 1 = per-box instance (x0,x1,yT,yB = float32x4 @loc1) + z (float32 @loc2)
const boxInstance: GPUVertexBufferLayout = { arrayStride: BOX_INSTANCE_FLOATS * 4, stepMode: 'instance', attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x4' }, { shaderLocation: 2, offset: 16, format: 'float32' }] };   // a_box (x0,x1,yT,yB) + a_z
// particle billboard: slot 0 = static unit-quad corner (per-vertex); slot 1 = per-instance (center, size, rgb, alpha = 7 f32, stride 28)
const particleQuad: GPUVertexBufferLayout = { arrayStride: 8, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] };  // a_corner
const particleInst: GPUVertexBufferLayout = {
  arrayStride: 28, stepMode: 'instance',
  attributes: [
    { shaderLocation: 1, offset: 0, format: 'float32x2' },    // a_center
    { shaderLocation: 2, offset: 8, format: 'float32' },      // a_size
    { shaderLocation: 3, offset: 12, format: 'float32x3' },   // a_color
    { shaderLocation: 4, offset: 24, format: 'float32' },     // a_alpha
  ],
};
// flux scene shape (P3-T3.b1) : slot 0 = the ±1 unit quad (reuses particleQuad) ; slot 1 = per-shape
// instance — center (data-space via the draw's vp affine), half extents px, rotation, fill/stroke as
// unorm8x4 (BYTE ORDER r,g,b,a — the CPU packs u32 little-endian 0xAABBGGRR), stroke width px, shape
// param (ring inner px | box corner px | ngon sides), + i_amp (T7.d #10 — amplitude PER-INSTANCE de
// l'anim amp:feed, MULTIPLICATIVE dans animDelta, gate bit sel 12 ; défaut 1 ⇒ render byte-IDENTIQUE
// hors amp:feed). 10 slots × 4 B = stride 40. SOURCE UNIQUE du stride shape : renderer (count×N) et
// pick (scene-events j×N) en DÉRIVENT (idem seg/mesh — anti-drift T7.c).
export const SCENE_SHAPE_INST_FLOATS = 10;
const sceneShapeInst: GPUVertexBufferLayout = {
  arrayStride: SCENE_SHAPE_INST_FLOATS * 4, stepMode: 'instance',
  attributes: [
    { shaderLocation: 1, offset: 0, format: 'float32x2' },    // i_pos (data space)
    { shaderLocation: 2, offset: 8, format: 'float32x2' },    // i_half (px)
    { shaderLocation: 3, offset: 16, format: 'float32' },     // i_rot (rad)
    { shaderLocation: 4, offset: 20, format: 'unorm8x4' },    // i_fill (r,g,b,a bytes)
    { shaderLocation: 5, offset: 24, format: 'unorm8x4' },    // i_stroke
    { shaderLocation: 6, offset: 28, format: 'float32' },     // i_sw (px)
    { shaderLocation: 7, offset: 32, format: 'float32' },     // i_param
    { shaderLocation: 8, offset: 36, format: 'float32' },     // i_amp (T7.d #10 — amp:feed, défaut 1)
  ],
};
// c2.b — l'offset d'horloge per-instance des draws éphémères BATCHÉS-ANIMÉS (T6R.c) :
// a_t0 = bornMs_j − t0RefMs (f32, ms). Buffer séparé step-instance — les pipelines
// legacy restent INTOUCHÉS (goldens byte-stables), seules les variantes EphA le lient.
const sceneShapeT0: GPUVertexBufferLayout = {
  arrayStride: 4, stepMode: 'instance',
  attributes: [{ shaderLocation: 9, offset: 0, format: 'float32' }],  // T7.d #10 — a_t0 loc 8→9 (i_amp prend loc 8 sur sceneShapeInst)
};
const sceneSegT0: GPUVertexBufferLayout = {
  arrayStride: 4, stepMode: 'instance',
  attributes: [{ shaderLocation: 7, offset: 0, format: 'float32' }],  // T7.d #10 — a_t0 loc 6→7 (i_amp prend loc 6 sur sceneSegInst ; T7.c #4 l'avait mis à 6)
};
// flux scene segment (line 2-points) : p0→p1 data-space, width px, color unorm8x4, ANCRE per-instance
// (T7.c #4 — pivot du rot animé, lève la borne multi-ancre), + i_amp (T7.d #10 — amp:feed per-instance,
// multiplicative dans animDelta, gate bit sel 12 ; défaut 1 ⇒ byte-identique). i_p0(2) i_p1(2) i_w(1)
// i_color(1) i_anchor(2) i_amp(1). SOURCE UNIQUE du stride seg : renderer (count×N), pick (scene-events
// j×N) et l'oracle-fixture en DÉRIVENT.
export const SCENE_SEG_INST_FLOATS = 9;
const sceneSegInst: GPUVertexBufferLayout = {
  arrayStride: SCENE_SEG_INST_FLOATS * 4, stepMode: 'instance',
  attributes: [
    { shaderLocation: 1, offset: 0, format: 'float32x2' },    // i_p0
    { shaderLocation: 2, offset: 8, format: 'float32x2' },    // i_p1
    { shaderLocation: 3, offset: 16, format: 'float32' },     // i_w (px)
    { shaderLocation: 4, offset: 20, format: 'unorm8x4' },    // i_color
    { shaderLocation: 5, offset: 24, format: 'float32x2' },   // i_anchor (T7.c #4 — pivot per-instance du rot animé mode 1)
    { shaderLocation: 6, offset: 32, format: 'float32' },     // i_amp (T7.d #10 — amp:feed, défaut 1)
  ],
};
// flux scene textured quad (P3-T3.b2) : glyph runs / image / svg — center data-space, halfs px, rot,
// uv rect (normalized atlas coords), tint unorm8x4 (straight — fs premultiplies). 10 slots = stride 40.
// SCENE_TEX_FLOATS = 10.
const sceneTexInst: GPUVertexBufferLayout = {
  arrayStride: 40, stepMode: 'instance',
  attributes: [
    { shaderLocation: 1, offset: 0, format: 'float32x2' },    // i_pos
    { shaderLocation: 2, offset: 8, format: 'float32x2' },    // i_half
    { shaderLocation: 3, offset: 16, format: 'float32' },     // i_rot
    { shaderLocation: 4, offset: 20, format: 'float32x2' },   // i_uv0
    { shaderLocation: 5, offset: 28, format: 'float32x2' },   // i_uv1
    { shaderLocation: 6, offset: 36, format: 'unorm8x4' },    // i_tint
  ],
};
// P5 SPATIAL panequad (DESIGN-p5-spatial §3.2): 24 f32/quad = 6 vec4 — anchor+half ·
// depth+mode+uv0 · uv1+bias+opacity · radius+band+restHalf · accent · reserved (0, one
// stride — later riders never re-bump, the PANE_F32 lesson). N ≤ 8 quads ⇒ ≤ 768 B/frame,
// fully re-uploaded (no dirty machinery — tracking would cost more than the upload).
const panequadInst: GPUVertexBufferLayout = {
  arrayStride: 96, stepMode: 'instance',
  attributes: [
    { shaderLocation: 1, offset: 0, format: 'float32x4' },    // i_a: anchor.xy, halfSize.xy
    { shaderLocation: 2, offset: 16, format: 'float32x4' },   // i_b: depth, mode, uv0.xy
    { shaderLocation: 3, offset: 32, format: 'float32x4' },   // i_c: uv1.xy, mipBias, opacity
    { shaderLocation: 4, offset: 48, format: 'float32x4' },   // i_d: radiusPx, bandPx, restHalf.xy
    { shaderLocation: 5, offset: 64, format: 'float32x4' },   // i_accent (straight rgba)
    { shaderLocation: 6, offset: 80, format: 'float32x4' },   // i_res (reserved, 0)
  ],
};
// flux scene mesh (P3-T3.b2) : slot 0 = sommets LOCAUX px du path tessellé (stepMode VERTEX —
// ear-clip au compile, cmds statiques par construction) ; slot 1 = per-instance (ancre data-space,
// rot, tint). SCENE_MESH_VERT_FLOATS = 2 ; SCENE_MESH_INST_FLOATS = 5 (stride 20). T7.c #3 :
// +i_scale (échelle PER-ANCRE — le mesh est tessellé à l'UNITÉ, ce slot le scale in-shader ; le
// contour seg scale ×scaleI(b) au pack ⇒ fill+contour SYNC). i_scale APPENDU au loc 4 (i_tint
// reste loc 3 ⇒ le slot couleur au pack est INCHANGÉ).
const sceneMeshVert: GPUVertexBufferLayout = { arrayStride: 8, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] };
// i_pos(2) i_rot(1) i_tint(1) i_scale(1) = 5 × 4 B = stride 20. SOURCE UNIQUE du stride mesh (idem seg).
export const SCENE_MESH_INST_FLOATS = 5;
const sceneMeshInst: GPUVertexBufferLayout = {
  arrayStride: SCENE_MESH_INST_FLOATS * 4, stepMode: 'instance',
  attributes: [
    { shaderLocation: 1, offset: 0, format: 'float32x2' },    // i_pos
    { shaderLocation: 2, offset: 8, format: 'float32' },      // i_rot
    { shaderLocation: 3, offset: 12, format: 'unorm8x4' },    // i_tint
    { shaderLocation: 4, offset: 16, format: 'float32' },     // i_scale (T7.c #3)
  ],
};
// trail: slot 0 = static along/across quad corner; slot 1 = per-segment (p0, p1, width, rgb, alpha, u0, u1 = 11 f32, stride 44)
const trailQuad: GPUVertexBufferLayout = { arrayStride: 8, stepMode: 'vertex', attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] };  // a_corner (along, across)
const trailInst: GPUVertexBufferLayout = {
  arrayStride: 44, stepMode: 'instance',
  attributes: [
    { shaderLocation: 1, offset: 0, format: 'float32x2' },    // a_p0
    { shaderLocation: 2, offset: 8, format: 'float32x2' },    // a_p1
    { shaderLocation: 3, offset: 16, format: 'float32' },     // a_w
    { shaderLocation: 4, offset: 20, format: 'float32x3' },   // a_color
    { shaderLocation: 5, offset: 32, format: 'float32' },     // a_alpha
    { shaderLocation: 6, offset: 36, format: 'float32x2' },   // a_u (u0,u1)
  ],
};
// ring: slot 0 = the unit quad (reuses particleQuad); slot 1 = per-ring (center, radius, thick, rgb, alpha = 8 f32, stride 32)
const ringInst: GPUVertexBufferLayout = {
  arrayStride: 32, stepMode: 'instance',
  attributes: [
    { shaderLocation: 1, offset: 0, format: 'float32x2' },    // a_center
    { shaderLocation: 2, offset: 8, format: 'float32' },      // a_radius
    { shaderLocation: 3, offset: 12, format: 'float32' },     // a_thick
    { shaderLocation: 4, offset: 16, format: 'float32x3' },   // a_color
    { shaderLocation: 5, offset: 28, format: 'float32' },     // a_alpha
  ],
};

// ── KERNELS — a WGSL module welded to its vertex layouts + bind-group-layout kind (§3). GEOM kernels own ≥1 vertex
//    buffer layout + the shared single-uniform bind group; FX kernels build from @builtin(vertex_index) (NO `buffers`
//    field) + their OWN bind-group layout. Two categories discriminated by `cat`, so the shape itself forbids the
//    cross-combos (an FX kernel can't take a vertex layout; a GEOM kernel can't take a texture layout). ──
export type BglKind = 'uniform' | 'uniformTex' | 'uniformTexExt' | 'dotsLut' | 'fire' | 'backdrop' | 'tunnel' | 'heat' | 'image' | 'radial';
export interface GeomKernel {
  readonly cat: 'geom';
  readonly module: string;
  readonly buffers: readonly GPUVertexBufferLayout[];
  /** 'uniform' = le groupe dynamique partagé seul ; 'uniformTex' (P3-T3.b2) = + un
   * group(1) texture+sampler (bind group PER-TEXTURE, caché par le renderer) ;
   * 'uniformTexExt' (T5V.a) = + un group(1) texture_external+sampler (vidéo zéro-copie —
   * bind group PAR APPEL côté renderer, une GPUExternalTexture expire) ;
   * 'dotsLut' = the same arena block + the color-by-z LUT texture/sampler (dots3d only —
   * §3.4 scatter-3D). */
  readonly bgl: 'uniform' | 'uniformTex' | 'uniformTexExt' | 'dotsLut';
  readonly label?: string;   // the createShaderModule DEBUG label IFF it differs from the kernel key (only 'line-expand')
}
export interface FxKernel {
  readonly cat: 'fx';
  readonly module: string;
  // les kinds GEOM (uniform/uniformTex/uniformTexExt) sont exclus : un kernel FX n'a ni
  // vertex buffers ni le groupe dynamique partagé (T5V.a resserre l'Exclude — 'uniformTex'
  // passait par l'ancien Exclude<'uniform'> sans consommateur FX, latence corrigée au vol).
  readonly bgl: Exclude<BglKind, 'uniform' | 'uniformTex' | 'uniformTexExt'>;
  readonly vertexCount: number;   // the FX bespoke draw calls draw(vertexCount) (6 today = a two-tri full-screen quad)
  readonly label?: string;
}
export type Kernel = GeomKernel | FxKernel;

export type GeomKernelKey = 'candle' | 'triList' | 'dots' | 'dotsSized' | 'dots3d' | 'tri' | 'tube' | 'lineExpand' | 'lineExpandArc'
                          | 'column' | 'box' | 'pfglyph' | 'sceneShape' | 'sceneSeg' | 'sceneShapeEphA' | 'sceneSegEphA' | 'sceneTex' | 'sceneTexExt' | 'sceneMesh' | 'panequad' | 'particle' | 'trail' | 'ring' | 'wedge' | 'quadAA' | 'text';
export type FxKernelKey = 'doomfire' | 'backdrop' | 'tunnel' | 'post' | 'heat' | 'polarHeat' | 'image' | 'surface' | 'radialPartition' | 'star';

// Entries typed to the CONCRETE interface (via the mapped type), NOT to `Kernel` — so `KERNELS[geomKey]` has the
// precise `GeomKernel` type and `buildPipelines` can read `kernel.buffers` off it (under `Record<Key, Kernel>` that
// read would be a TS2339 error). (This is unrelated to the excess-property battery in pipeline-descriptors.api-check.ts:
// those literals are annotated with the concrete interface directly, and the `cat` discriminant makes the excess
// check bite whether the annotation is the concrete member OR the `Kernel` union.)
export const KERNELS: { readonly [K in GeomKernelKey]: GeomKernel } & { readonly [K in FxKernelKey]: FxKernel } = {
  candle: { cat: 'geom', module: CANDLE_WGSL, buffers: [candleStatic, candleInstance], bgl: 'uniform' },
  triList: { cat: 'geom', module: TRI_LIST_WGSL, buffers: [lineBuf], bgl: 'uniform' },
  dots: { cat: 'geom', module: DOTS_WGSL, buffers: [dotsBuf], bgl: 'uniform' },
  // DP-5 bubble — the per-vertex-radius dots twin (structural layout variant → its own module, the line-expand pair precedent).
  dotsSized: { cat: 'geom', module: DOTS_SIZED_WGSL, buffers: [dotsSizedBuf], bgl: 'uniform', label: 'dots-sized' },
  // DP-5 P9 relief dots — the per-vertex-DEPTH twin (scatter-3D dots + line-3D round joins):
  // round SDF fragment + z = t·zSpanPx·depthFactor in the vertex (the surface's relief axis).
  dots3d: { cat: 'geom', module: DOTS3D_WGSL, buffers: [dots3dBuf], bgl: 'dotsLut', label: 'dots-3d' },
  tri: { cat: 'geom', module: TRI_WGSL, buffers: [triBuf], bgl: 'uniform' },
  tube: { cat: 'geom', module: TUBE_WGSL, buffers: [tubeBuf], bgl: 'uniform' },
  lineExpand: { cat: 'geom', module: LINE_EXPAND_WGSL, buffers: [lineExpandCorner, lineExpandInst], bgl: 'uniform', label: 'line-expand' },
  // item C — the ARC module (same template, arc:true): + the loc-3 arc instance stream; the dashed
  // arc-length draw-on (reveal) + analytic dash ride uniform vec4 d. Bound ONLY by the arc draws.
  lineExpandArc: { cat: 'geom', module: LINE_EXPAND_ARC_WGSL, buffers: [lineExpandCorner, lineExpandInst, lineExpandArcInst], bgl: 'uniform', label: 'line-expand-arc' },
  column: { cat: 'geom', module: COLUMN_WGSL, buffers: [columnCorner, columnInstance], bgl: 'uniform' },
  box: { cat: 'geom', module: BOX_WGSL, buffers: [columnCorner, boxInstance], bgl: 'uniform' },
  // DP-3 T4-P3 — P&F X/O marks: the ±1 unit quad (particleQuad — the SAME template buffer) expanded per CELL
  // instance; the instance layout IS columnInstance (xCenter, yA, yB — the P2 3-float stride, reused verbatim).
  pfglyph: { cat: 'geom', module: PFGLYPH_WGSL, buffers: [particleQuad, columnInstance], bgl: 'uniform' },
  // P3-T3.b1 — flux scene primitives: the ±1 unit quad (particleQuad, the SAME template buffer) expanded
  // per shape/segment instance; SDF + analytic feather (pfglyph idiom, flat1x-correct at 1 sample).
  sceneShape: { cat: 'geom', module: SCENE_SHAPE_WGSL, buffers: [particleQuad, sceneShapeInst], bgl: 'uniform', label: 'scene-shape' },
  sceneSeg: { cat: 'geom', module: SCENE_SEG_WGSL, buffers: [particleQuad, sceneSegInst], bgl: 'uniform', label: 'scene-seg' },
  sceneShapeEphA: { cat: 'geom', module: SCENE_SHAPE_EPHA_WGSL, buffers: [particleQuad, sceneShapeInst, sceneShapeT0], bgl: 'uniform', label: 'scene-shape-epha' },
  sceneSegEphA: { cat: 'geom', module: SCENE_SEG_EPHA_WGSL, buffers: [particleQuad, sceneSegInst, sceneSegT0], bgl: 'uniform', label: 'scene-seg-epha' },
  sceneTex: { cat: 'geom', module: SCENE_TEX_WGSL, buffers: [particleQuad, sceneTexInst], bgl: 'uniformTex', label: 'scene-tex' },
  // TEXT-UNIFY S-A — the engine text kernel (chart-3d/webgpu/text/): the sceneTexInst
  // layout VERBATIM (one textured-quad stream shape), the uniformTex BGL REUSED, two
  // fragment modes by uniform flag (RUN raw-alpha / SDF screen-px ramp — no anim lanes).
  text: { cat: 'geom', module: TEXT_WGSL, buffers: [particleQuad, sceneTexInst], bgl: 'uniformTex', label: 'text' },
  // T5V.a — VIDÉO zéro-copie : la VARIANTE texture_external du kernel tex (même template ±1,
  // MÊME layout d'instance sceneTexInst — un draw vidéo est un quad texturé ordinaire) ;
  // bgl dédié 'uniformTexExt' (externalTexture + sampler ; bind group PAR APPEL côté renderer).
  sceneTexExt: { cat: 'geom', module: SCENE_TEX_EXT_WGSL, buffers: [particleQuad, sceneTexInst], bgl: 'uniformTexExt', label: 'scene-tex-ext' },
  sceneMesh: { cat: 'geom', module: SCENE_MESH_WGSL, buffers: [sceneMeshVert, sceneMeshInst], bgl: 'uniform', label: 'scene-mesh' },
  // P5 SPATIAL — the pane quad (§7 « le joyau »): the ±1 unit template + the 24-f32 pose
  // instance; group(1) texture+sampler = the sceneTex uniformTex layout REUSED verbatim.
  panequad: { cat: 'geom', module: PANEQUAD_WGSL, buffers: [particleQuad, panequadInst], bgl: 'uniformTex', label: 'panequad' },
  particle: { cat: 'geom', module: PARTICLE_WGSL, buffers: [particleQuad, particleInst], bgl: 'uniform' },
  trail: { cat: 'geom', module: TRAIL_WGSL, buffers: [trailQuad, trailInst], bgl: 'uniform' },
  ring: { cat: 'geom', module: RING_WGSL, buffers: [particleQuad, ringInst], bgl: 'uniform' },
  doomfire: { cat: 'fx', module: DOOMFIRE_WGSL, bgl: 'fire', vertexCount: 6 },
  backdrop: { cat: 'fx', module: BACKDROP_WGSL, bgl: 'backdrop', vertexCount: 6 },
  tunnel: { cat: 'fx', module: TUNNEL_WGSL, bgl: 'tunnel', vertexCount: 6 },
  post: { cat: 'fx', module: POST_WGSL, bgl: 'fire', vertexCount: 6 },   // post REUSES the fire bind-group layout (uniform+tex+sampler)
  // DP-5 P5 — the texture+LUT grid (heatmap: VERTEX-visible uniform + unfilterable r32float
  // values + filterable LUT + sampler) and the textured data-quad (pictures). Both draw ONE
  // 6-vertex data-space quad — fx-shaped (no vertex buffers), geom-placed (the series slot).
  heat: { cat: 'fx', module: HEAT_WGSL, bgl: 'heat', vertexCount: 6 },
  // D14 (§6.9) — the polar heatmap: same lattice residents, the polar inverse in the fragment.
  polarHeat: { cat: 'fx', module: POLAR_HEAT_WGSL, bgl: 'heat', vertexCount: 6, label: 'polar-heat' },
  image: { cat: 'fx', module: IMAGE_WGSL, bgl: 'image', vertexCount: 6 },
  // DP-5 P9 — the surface mesh REUSES the heat BGL (same resources: vertex-visible uniform +
  // unfilterable heights + filterable LUT + sampler) and the heat VALUE TEXTURE itself; the
  // vertexCount is nominal (the draw is INDEXED — renderer.drawSurface owns the index buffer).
  surface: { cat: 'fx', module: SURFACE_WGSL, bgl: 'heat', vertexCount: 0 },
  // DP-5 P8 — the radial pair: partition shading (closed rings — own bgl: uniform + the
  // boundary/color storage tables) draws SEGS·6 = 96 hull vertices per ring; the wedge is a
  // plain geom kernel (instances on the shared dynamic-offset uniform arena).
  radialPartition: { cat: 'fx', module: RADIAL_PARTITION_WGSL, bgl: 'radial', vertexCount: 96 },
  // D13 spider — the star-polygon SDF rides the SAME radial BGL (uniform + radii/colors tables).
  star: { cat: 'fx', module: STAR_WGSL, bgl: 'radial', vertexCount: 6 },
  wedge: { cat: 'geom', module: WEDGE_WGSL, buffers: [wedgeInst], bgl: 'uniform' },
  quadAA: { cat: 'geom', module: QUAD_AA_WGSL, buffers: [quadAAInst], bgl: 'uniform' },
};

// ── pipeline-state axes + the descriptor table (§3-4). The COUNT pin lives in pipeline-descriptors.test.mjs
//    (a number here drifted silently twice — the test is the single source). ──
export type DepthTest = 'less' | 'less-equal' | 'always';
export type Cull = 'none' | 'front' | 'back';
export type FrontFace = 'ccw' | 'cw';   // meaningful only when cull != 'none' (default ccw)
// WebGPU welds color + depth sample counts. The discriminated union makes {one, <a depth test>} uncompilable.
export type Multisample =
  | { readonly sampleCount: 'surface'; readonly depth: DepthTest }   // MSAA color + MSAA depth (every geom pipeline; the surface-FX)
  | { readonly sampleCount: 'one'; readonly depth: 'none' };          // single-sample, no depth (post today; flat at the flip)

export interface GeomPipeline {
  readonly cat: 'geom';
  readonly key: string;               // the returned-object FIELD name renderer.ts reads (e.g. 'candle', 'lineExpand')
  readonly gpuLabel?: string;         // the createRenderPipeline debug label IFF it differs from `key` (only 'line-expand')
  readonly kernel: GeomKernelKey;
  readonly blend: BlendKey;
  readonly depthTest: DepthTest;
  readonly depthWrite: boolean;
  readonly cull: Cull;
  readonly frontFace?: FrontFace;
  // The `RELIEF` override axis (§8): 0 = the β=0 FLAT pipeline (naga/Tint DCEs the z-extrude arm), 1 = the β>0 RELIEF
  // prism. Present ONLY on the four relief kernels (candle/column/box/lineExpand — the WGSL modules that declare
  // `override RELIEF`); pipelines.ts passes `constants:{RELIEF}` iff present, so a kernel WITHOUT the override (triList/
  // dots/tri/tube — no collapsing z-path) omits it. The renderer selects the variant by depthFactor.
  readonly relief?: 0 | 1;
  // The `SHADOW` override axis (A2a-2 §2.5): 1 = the planar-shadow re-draw (the VS shears the world position
  // onto the price plane along the fixed light + kills the colour to premult black). Present ONLY on the two
  // shadow rows (candleShadow/columnShadow — the kernels declaring `override SHADOW`); every other row omits
  // it (the WGSL default 0u → the existing render bit-untouched, cache keys unchanged). Never combined with
  // `flat1x` (shadows are RELIEF-only, msaa:4 — pinned at runtime in pipeline-descriptors.test.mjs).
  readonly shadow?: 0 | 1;
  // The `sampleCount:1` FLAT axis (F-b, §8 / §7.2-7.3 / D2-f). `flat1x:true` marks a pipeline DRAWN IN A β=0 FLAT
  // frame — so `buildPipelines` DERIVES a single-sample, NO-depth twin into `pipelines.flat1x` (`{…desc, count:1,
  // depthStencil:undefined}`), the F-c flat default (analytic AA carries the edges — B5; occlusion = painter's order,
  // no depth). Deriving (not authoring 10 duplicate rows) means the twin's state can't drift from its parent, and a
  // "msaa:1 + depth" combo is unauthorable. DORMANT in F-b (the default stays MSAA-4 → no golden moves); the renderer
  // swaps to the flat1x SET at the flip (F-c). Marks the 10 flat-frame geom pipelines; NOT the tilt/relief/morph/FX ones.
  readonly flat1x?: true;
}
export interface FxPipeline {
  readonly cat: 'fx';
  readonly key: string;
  readonly gpuLabel?: string;
  readonly kernel: FxKernelKey;
  readonly blend: BlendKey;
  readonly ms: Multisample;
  /** P9: a SELF-OCCLUDING mesh writes depth (surface only; a full-screen fx never does).
   *  Meaningful only with ms.depth != 'none'; absent = false (every prior fx row unchanged). */
  readonly depthWrite?: true;
}
export type PipelineDescriptor = GeomPipeline | FxPipeline;

export const PIPELINE_DESCRIPTORS: readonly PipelineDescriptor[] = [
  // candle: opaque, writes depth, LESS, no cull (both caps drawn). candleFading: the reflow surplus, translucent, no
  // depth write. Each forks a RELIEF override variant (§8): candle/candleFading = relief:1 (the current β>0 prism,
  // byte-identical); candleFlat/candleFadingFlat = relief:0 (the β=0 FLAT pipeline, z-extrude DCE'd). The renderer's
  // draw/drawFading pick the flat variant at depthFactor 0 → the flat golden holds (RELIEF=0 ≡ df=0 result). msaa:4 both.
  // `flat1x:true` (F-b) marks the 10 pipelines DRAWN IN A β=0 FLAT frame → buildPipelines derives a msaa:1 no-depth
  // twin into pipelines.flat1x (the F-c flat default). candle/candleFading/candleFadingFlat/lineExpand/columnExtrude/
  // boxExtrude have NO twin: candle/candleFading/lineExpand/*Extrude are tilt/relief-only (msaa:4, depth); candleFadingFlat
  // is MORPH-only and the morph is ALWAYS MSAA-4 (the F-c carve-out — drawFading binds it directly, never via `pick`).
  // The FX (below) are intro-only. DORMANT in F-b (default MSAA-4).
  { cat: 'geom', key: 'candle', kernel: 'candle', blend: 'opaque', depthTest: 'less', depthWrite: true, cull: 'none', relief: 1 },
  { cat: 'geom', key: 'candleFlat', kernel: 'candle', blend: 'opaque', depthTest: 'less', depthWrite: true, cull: 'none', relief: 0, flat1x: true },
  { cat: 'geom', key: 'candleFading', kernel: 'candle', blend: 'premult', depthTest: 'less', depthWrite: false, cull: 'none', relief: 1 },
  { cat: 'geom', key: 'candleFadingFlat', kernel: 'candle', blend: 'premult', depthTest: 'less', depthWrite: false, cull: 'none', relief: 0 },
  // line LEQUAL (β=0 coplanar line wins the tie over the candle) vs footprint LESS (candle occludes it → zero footprint flat) — same module.
  { cat: 'geom', key: 'triList', kernel: 'triList', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },   // S5 honest rename (né 'line') — flat triangle soups (treemap fills, the intro line-fold); strokes ride lineExpand
  { cat: 'geom', key: 'footprint', kernel: 'triList', blend: 'premult', depthTest: 'less', depthWrite: false, cull: 'none', flat1x: true },   // shares the tri-list module at depthCompare 'less' (the Ichimoku cloud footprint)
  { cat: 'geom', key: 'dots', kernel: 'dots', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  { cat: 'geom', key: 'dotsSized', gpuLabel: 'dots-sized', kernel: 'dotsSized', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },   // DP-5 bubble — same state row as dots, per-vertex radius
  // DP-5 P9 relief dots — depth 'less' + WRITE: a lifted dot cloud mutually occludes through the
  // depth buffer (no CPU painter sort — the reference re-sorts points per frame); the fragment
  // DISCARDS outside the circle's AA pad so the write only lands on circle pixels. flat1x twin:
  // the β=0 frame draws the SAME stream (z collapses ×depthFactor 0) — the flat scatter degrade.
  { cat: 'geom', key: 'dots3d', gpuLabel: 'dots-3d', kernel: 'dots3d', blend: 'premult', depthTest: 'less', depthWrite: true, cull: 'none', flat1x: true },
  { cat: 'geom', key: 'tri', kernel: 'tri', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  // tube two-pass: back culls FRONT then front culls BACK, both frontFace cw (Y-flip §1b), both LESS, no depth write.
  { cat: 'geom', key: 'tubeBack', kernel: 'tube', blend: 'premult', depthTest: 'less', depthWrite: false, cull: 'front', frontFace: 'cw', flat1x: true },
  { cat: 'geom', key: 'tubeFront', kernel: 'tube', blend: 'premult', depthTest: 'less', depthWrite: false, cull: 'back', frontFace: 'cw', flat1x: true },
  // line-expand SLAB: relief:1 (the β>0 lifted cap + depth walls) + lineExpandFlat relief:0 (the β=0 flat line, walls
  // DCE'd). The renderer's drawSlab picks the flat variant at depthFactor 0. gpuLabel keeps the node test's find-by-label.
  { cat: 'geom', key: 'lineExpand', gpuLabel: 'line-expand', kernel: 'lineExpand', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', relief: 1 },
  { cat: 'geom', key: 'lineExpandFlat', gpuLabel: 'line-expand-flat', kernel: 'lineExpand', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', relief: 0, flat1x: true },
  // item C — the ARC pair: the SAME pipeline state as lineExpand/lineExpandFlat on the arc kernel (the
  // dashed arc-length draw-on is a fragment-alpha feature — blend/depth/cull axes identical by design).
  { cat: 'geom', key: 'lineExpandArc', gpuLabel: 'line-expand-arc', kernel: 'lineExpandArc', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', relief: 1 },
  { cat: 'geom', key: 'lineExpandArcFlat', gpuLabel: 'line-expand-arc-flat', kernel: 'lineExpandArc', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', relief: 0, flat1x: true },
  // column (P2): the RELIEF axis co-varies with the cull axis — FLAT cull:none = relief:0 (the candle proven-flat recipe,
  // z DCE'd) vs columnExtrude cull:back+cw = relief:1 (single coverage β>0, full extrude). SAME module. drawColumn already
  // selects by (depth>0 && df>0) — the relief value just DCEs the flat one's wall z (bound only where wz would be 0 anyway).
  { cat: 'geom', key: 'column', kernel: 'column', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', relief: 0, flat1x: true },
  { cat: 'geom', key: 'columnExtrude', kernel: 'column', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'back', frontFace: 'cw', relief: 1 },
  // box (P2 arbitrary rect): same flat/extrude cull split — box cull:none = relief:0, boxExtrude cull:back+cw = relief:1. SAME module.
  { cat: 'geom', key: 'box', kernel: 'box', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', relief: 0, flat1x: true },
  { cat: 'geom', key: 'boxExtrude', kernel: 'box', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'back', frontFace: 'cw', relief: 1 },
  // A2a-2 planar shadows (§2.4-2.5): the SAME caster kernels re-drawn sheared onto the price plane. shadowMax
  // = UNION blending (see SHADOW_MAX above). less-equal + no write: drawn right AFTER the opaque candle, its
  // written depth rejects every shadow fragment behind a body/wick; visible fragments only ever meet the
  // CLEAR or another shadow (the stage precedes every translucent family). cull:'none' — user-CONFIRMED (the
  // casters are not all closed solids: the column template omits its back face, the wick is a bare quad — a
  // cull mode could hole the shadow; max makes multiplicity free). RELIEF-only (msaa:4), NO flat1x twin.
  { cat: 'geom', key: 'candleShadow', kernel: 'candle', blend: 'shadowMax', depthTest: 'less-equal', depthWrite: false, cull: 'none', relief: 1, shadow: 1 },
  { cat: 'geom', key: 'columnShadow', kernel: 'column', blend: 'shadowMax', depthTest: 'less-equal', depthWrite: false, cull: 'none', relief: 1, shadow: 1 },
  // DP-3 T4-P3 — P&F glyphs: FLAT-only marks painted on the price plane (z=0 at any tilt — no RELIEF axis,
  // no shadow: a mark is not a solid). less-equal premult like the other flat mark families; flat1x twin
  // (the F-c flat default draws through pipelines.flat1x). SDF feather carries the AA at both sample counts.
  { cat: 'geom', key: 'pfGlyph', kernel: 'pfglyph', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  // P3-T3.b1 — flux scene primitives: FLAT overlay marks (painter's order, premult, no depth write —
  // the pfGlyph row verbatim). flat1x twins: the scene overlay draws in β=0 flat frames (the F-c default).
  { cat: 'geom', key: 'sceneShape', kernel: 'sceneShape', gpuLabel: 'scene-shape', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  { cat: 'geom', key: 'sceneSeg', kernel: 'sceneSeg', gpuLabel: 'scene-seg', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  { cat: 'geom', key: 'sceneShapeEphA', kernel: 'sceneShapeEphA', gpuLabel: 'scene-shape-epha', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  { cat: 'geom', key: 'sceneSegEphA', kernel: 'sceneSegEphA', gpuLabel: 'scene-seg-epha', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  { cat: 'geom', key: 'sceneTex', kernel: 'sceneTex', gpuLabel: 'scene-tex', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  // TEXT-UNIFY S-A — engine text: the sceneTex state VERBATIM (premult, less-equal,
  // no depth write, no cull, flat1x twin — text needs no MSAA: RUN is OS-pre-antialiased,
  // SDF carries its own analytic edge).
  { cat: 'geom', key: 'text', kernel: 'text', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  // T5V.a — la row sceneTexExt : l'ÉTAT de la row sceneTex VERBATIM (mêmes axes premult/
  // less-equal/no-write/no-cull, flat1x — l'overlay scène dessine en frames flat β=0) sur
  // le kernel texture_external. EAGER prouvé sûr : dawn-node compile module + BGL
  // externalTexture + pipeline (spike T5V 2026-07-17) ⇒ gpu-oracle/check:wgsl passent.
  { cat: 'geom', key: 'sceneTexExt', kernel: 'sceneTexExt', gpuLabel: 'scene-tex-ext', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  { cat: 'geom', key: 'sceneMesh', kernel: 'sceneMesh', gpuLabel: 'scene-mesh', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  // P5 SPATIAL panequad (DESIGN-p5-spatial §3.1): ONE row, both families by DERIVATION —
  // relief = msaa:4 + depth 'less'/no-write (drawn LAST back-to-front; the candles' written
  // depth rejects per pixel — §7.4 β>0); the flat1x twin (msaa:1, NO depth) is the β=0
  // painter path (occlusion = draw order, H5 bar: image ≡ depth for 0 bytes). 'less' (not
  // less-equal): a quad exactly at a prism face's depth loses the tie — the scene wins.
  { cat: 'geom', key: 'panequad', kernel: 'panequad', blend: 'premult', depthTest: 'less', depthWrite: false, cull: 'none', flat1x: true },
  // intro-FX instanced billboards/segments — ADDITIVE, depthCompare ALWAYS (glow over everything), NO depth write, no cull.
  { cat: 'geom', key: 'particle', kernel: 'particle', blend: 'additive', depthTest: 'always', depthWrite: false, cull: 'none' },
  { cat: 'geom', key: 'trail', kernel: 'trail', blend: 'additive', depthTest: 'always', depthWrite: false, cull: 'none' },
  { cat: 'geom', key: 'ring', kernel: 'ring', blend: 'additive', depthTest: 'always', depthWrite: false, cull: 'none' },
  // full-screen FX — PREMULT, depthCompare ALWAYS + no depth write, MSAA-surface (drawn first, behind the candles).
  { cat: 'fx', key: 'doomfire', kernel: 'doomfire', blend: 'premult', ms: { sampleCount: 'surface', depth: 'always' } },
  { cat: 'fx', key: 'backdrop', kernel: 'backdrop', blend: 'premult', ms: { sampleCount: 'surface', depth: 'always' } },
  { cat: 'fx', key: 'tunnel', kernel: 'tunnel', blend: 'premult', ms: { sampleCount: 'surface', depth: 'always' } },
  // post: the screen-space composite — SINGLE-sample (targets the swapchain), NO depth, NO blend (the quad replaces).
  { cat: 'fx', key: 'post', kernel: 'post', blend: 'opaque', ms: { sampleCount: 'one', depth: 'none' } },
  // DP-5 P5 — heat/image draw in the SERIES slot at both frame shapes, so each carries an
  // explicit flat twin (the fx Multisample union can't ride the geom flat1x derivation):
  // 'surface' rows for the relief pass, 'one/none' rows for the F-c flat pass.
  { cat: 'fx', key: 'heat', kernel: 'heat', blend: 'premult', ms: { sampleCount: 'surface', depth: 'always' } },
  { cat: 'fx', key: 'heatFlat', gpuLabel: 'heat-flat', kernel: 'heat', blend: 'premult', ms: { sampleCount: 'one', depth: 'none' } },
  // D14 polar heatmap — the heat pair's exact shape (premult, msaa follows the surface / flat 1×)
  { cat: 'fx', key: 'polarHeat', gpuLabel: 'polar-heat', kernel: 'polarHeat', blend: 'premult', ms: { sampleCount: 'surface', depth: 'always' } },
  { cat: 'fx', key: 'polarHeatFlat', gpuLabel: 'polar-heat-flat', kernel: 'polarHeat', blend: 'premult', ms: { sampleCount: 'one', depth: 'none' } },
  { cat: 'fx', key: 'image', kernel: 'image', blend: 'premult', ms: { sampleCount: 'surface', depth: 'always' } },
  { cat: 'fx', key: 'imageFlat', gpuLabel: 'image-flat', kernel: 'image', blend: 'premult', ms: { sampleCount: 'one', depth: 'none' } },
  // DP-5 P9 — the surface mesh: depth 'less' + WRITE (self-occluding relief — a peak must hide
  // its valley). NO flat twin: at β=0 the heightfield projects injectively and the type
  // DEGRADES to the P5 heatmap (same lattice, same texture — the dossier's depth policy).
  { cat: 'fx', key: 'surface', kernel: 'surface', blend: 'premult', ms: { sampleCount: 'surface', depth: 'less' }, depthWrite: true },
  // DP-5 P8 — the radial family (flat containers: pie/donut/sunburst rings + gauge/exploded
  // wedges). Partition shading carries an explicit flat twin (fx union); the wedge is a geom
  // row with the standard flat1x twin.
  { cat: 'fx', key: 'radialPartition', gpuLabel: 'radial-partition', kernel: 'radialPartition', blend: 'premult', ms: { sampleCount: 'surface', depth: 'always' } },
  { cat: 'fx', key: 'radialPartitionFlat', gpuLabel: 'radial-partition-flat', kernel: 'radialPartition', blend: 'premult', ms: { sampleCount: 'one', depth: 'none' } },
  { cat: 'fx', key: 'star', kernel: 'star', blend: 'premult', ms: { sampleCount: 'surface', depth: 'always' } },
  { cat: 'fx', key: 'starFlat', gpuLabel: 'star-flat', kernel: 'star', blend: 'premult', ms: { sampleCount: 'one', depth: 'none' } },
  { cat: 'geom', key: 'wedge', kernel: 'wedge', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },
  { cat: 'geom', key: 'quadAA', kernel: 'quadAA', blend: 'premult', depthTest: 'less-equal', depthWrite: false, cull: 'none', flat1x: true },   // §6.4 analytic-edge quads (funnel/pyramid/bullet/polar-area — the MSAA mitigation's replacement)
];

// ── the structural pipeline-cache key (§5 · D3-c). `kernel` + each DISTINGUISHING pipeline-state axis rendered
//    `axis:value`, the axes SORTED and canonicalized: encode every axis that can make two same-kernel pipelines
//    differ, omit only the semantically inert. Geom = blend·test·write·cull, plus `face` IFF `cull != none` (WebGPU
//    ignores frontFace under cull:'none', so encoding it there would mint two keys for one pipeline). Fx = blend·ms
//    (the kernel is unique). Sorted+canonical ⇒ two pipelines share a key iff they are the same pipeline. ──
export function pipelineKeyOf(d: PipelineDescriptor): string {
  const axes: string[] = [];
  if (d.cat === 'geom') {
    axes.push(`blend:${d.blend}`, `test:${d.depthTest}`, `write:${d.depthWrite ? 1 : 0}`, `cull:${d.cull}`);
    if (d.cull !== 'none') axes.push(`face:${d.frontFace ?? 'ccw'}`);
    // the §8 RELIEF override axis — two variants of one kernel/state (candle vs candleFlat, column vs columnExtrude…)
    // differ ONLY here, so it MUST be encoded or they'd collide to one cache key. Omitted for the non-relief kernels
    // (their pipelines carry no `override RELIEF`), so their key is unchanged (triList/dots/tri/tube).
    if (d.relief != null) axes.push(`relief:${d.relief}`);
    // the A2a-2 SHADOW override axis — encoded iff present (only the two shadow rows), so every existing key
    // is unchanged (the same absent-axis convention as `relief` on non-relief kernels).
    if (d.shadow != null) axes.push(`shadow:${d.shadow}`);
  } else {
    axes.push(`blend:${d.blend}`, `ms:${d.ms.sampleCount}`);
  }
  axes.sort();   // axis names have distinct prefixes → sorting the full strings = a deterministic per-axis order
  return [d.kernel, ...axes].join('|');
}

// ── the return shape of buildPipelines: the 34 named pipelines + the 5 bind-group layouts (§4). `pipelines.ts`
//    assembles a literal `{ bindGroupLayout, ...byKey, fireBindGroupLayout, backdropBindGroupLayout,
//    tunnelBindGroupLayout } satisfies Pipelines`, keeping every renderer.ts `pipelines.candle` access statically
//    checked (a bare Record<string,…> would downgrade them). PipelineKey is the union of the 34 descriptor keys. ──
export type PipelineKey =
  | 'candle' | 'candleFlat' | 'candleFading' | 'candleFadingFlat' | 'triList' | 'footprint' | 'dots' | 'dotsSized' | 'dots3d' | 'tri'
  | 'tubeBack' | 'tubeFront' | 'lineExpand' | 'lineExpandFlat' | 'lineExpandArc' | 'lineExpandArcFlat'
  | 'column' | 'columnExtrude' | 'box' | 'boxExtrude' | 'candleShadow' | 'columnShadow' | 'pfGlyph'
  | 'sceneShape' | 'sceneSeg' | 'sceneShapeEphA' | 'sceneSegEphA' | 'sceneTex' | 'sceneTexExt' | 'sceneMesh' | 'panequad' | 'text'
  | 'particle' | 'trail' | 'ring'
  | 'doomfire' | 'backdrop' | 'tunnel' | 'post'
  | 'heat' | 'heatFlat' | 'polarHeat' | 'polarHeatFlat' | 'image' | 'imageFlat' | 'surface'
  | 'radialPartition' | 'radialPartitionFlat' | 'wedge' | 'quadAA' | 'star' | 'starFlat';
// The flat-frame keys that carry a `flat1x:true` twin (the F-c msaa:1 no-depth flat SET, in pipelines.flat1x). This
// tuple is the SINGLE SOURCE: `FlatKey` DERIVES from it (so the type can't drift by hand), and the FLIP-F-b test pins
// it EQUAL to the flat1x-flagged descriptor keys (`FLAT1X_KEYS ≡ flagged`) AND to the built object keys (`≡ built`). So
// FlatKey ≡ FLAT1X_KEYS ≡ flagged ≡ built — a drift in any one is caught. (The `flat1x as Record<FlatKey>` cast in
// pipelines.ts, like `byKey as Record<PipelineKey>`, erases tsc completeness — so the RUNTIME pin is load-bearing:
// without it, adding a FlatKey key without a descriptor flag would tsc-pass, leaving pipelines.flat1x.<key> undefined
// → a setPipeline(undefined) crash at the flip. The pin makes that a red test, not a latent F-c bug.)
export const FLAT1X_KEYS = ['candleFlat', 'triList', 'footprint', 'dots', 'dotsSized', 'dots3d', 'tri', 'tubeBack', 'tubeFront', 'lineExpandFlat', 'lineExpandArcFlat', 'column', 'box', 'pfGlyph', 'wedge', 'quadAA', 'sceneShape', 'sceneSeg', 'sceneShapeEphA', 'sceneSegEphA', 'sceneTex', 'sceneTexExt', 'sceneMesh', 'panequad', 'text'] as const;   // + dots3d (DP-5 P9: the scatter-3D flat degrade draws the SAME stream at z=0) ; + EphA (T6R.c c2.b : l'horloge per-instance des éphémères batchés) ; + text (TEXT-UNIFY S-A — chrome text draws in β=0 flat frames)
export type FlatKey = typeof FLAT1X_KEYS[number];
export type Pipelines =
  { readonly bindGroupLayout: GPUBindGroupLayout }
  & { readonly [K in PipelineKey]: GPURenderPipeline }
  // the F-b flat SET — the msaa:1 no-depth twins of the flat-frame pipelines, keyed by the SAME field name (the
  // renderer swaps `pipelines` → `pipelines.flat1x` for a β=0 frame). LIVE since F-c2 (the flat flip shipped).
  & { readonly flat1x: { readonly [K in FlatKey]: GPURenderPipeline } }
  & { readonly fireBindGroupLayout: GPUBindGroupLayout; readonly dotsLutBindGroupLayout: GPUBindGroupLayout; readonly backdropBindGroupLayout: GPUBindGroupLayout; readonly tunnelBindGroupLayout: GPUBindGroupLayout;
      readonly sceneTexBindGroupLayout: GPUBindGroupLayout; readonly sceneTexExtBindGroupLayout: GPUBindGroupLayout;
      readonly heatBindGroupLayout: GPUBindGroupLayout; readonly imageBindGroupLayout: GPUBindGroupLayout;
      readonly radialBindGroupLayout: GPUBindGroupLayout };
