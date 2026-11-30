// src/chart-3d/webgpu/shaders/radial.wgsl.ts — P8, both forms (DESIGN-chart-types §1/§6.2):
//
// RADIAL_PARTITION_WGSL — the CLOSED-partition lowering (pie/donut/sunburst ring): ONE draw
// per ring over a 16-trapezoid ANNULUS HULL (fill ≈ sec²(π/16) ≈ 1.04× the annulus — the
// full-annulus-quad-per-wedge ~10⁸-fragment cliff is the dossier's recorded anti-pattern).
// The fragment resolves its angle and BINARY-SEARCHES the ring's cumulative-boundary table
// (storage buffer, fractions of the sweep in [0,1]) → slice color from the color table, with
// analytic AA: a ~1px angular feather ACROSS the shared boundary (partition-of-unity — the
// two adjacent slices blend to exactly 1, zero background groove; the wrap pair n−1 ↔ 0
// included when the sweep closes the full circle) + radial AA at rIn/rOut.
// Angle inversion uses atan2 IN THE SHADER — display-only (the §4 no-atan2 pin is for
// AUTHORITATIVE CPU paths; hit-testing runs the CPU cross-product walk in radial-partition.ts).
//
// WEDGE_WGSL — the OPEN/exploded arc (gauge zones, exploded slices): per-instance analytic
// arc-SDF (Quilez sdPie/sdRing composition in the bisector frame, |x| fold) over a TIGHT
// CPU-computed bbox quad (endpoints + in-sweep axis crossings — never the full annulus).
// Instance stream (16 floats): bbox x0,y0,x1,y1 · center cx,cy · rIn,rOut · bisector
// bx,by (unit) · halfSweep cos/sin (cos hs, sin hs) · rgba.
// THREE MODES keyed by the packed (cos hs, sin hs) — wedgeInstance's contract:
//   sin = 0  → full ring (pure annulus — a zero-aperture complement would feather a phantom
//              ray through the ring along its bisector);
//   cos < 0  → ANGULAR-COMPLEMENT (sweep > 180°): (|cos|, sin) describe the ≤90° half-sweep
//              of the COMPLEMENTARY sector; the majority wedge's angular distance is EXACTLY
//              the negation (same boundary segments, inside/outside swapped) — ONE instance,
//              no split, no seam to double-blend (the F1 fix: the former two-half split
//              composited its AA feathers src-over at the shared radius, α = 0.75);
//   else     → direct sdPie (sweep ≤ 180°, exact for half-sweeps ≤ 90°).

export const RADIAL_PARTITION_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  geo : vec4<f32>,       // cx, cy (px), rIn, rOut
  arc : vec4<f32>,       // startRad, sweepRad (signed: cw < 0), sliceCount, alpha
};
@group(0) @binding(0) var<uniform> u : U;
@group(0) @binding(1) var<storage, read> bounds : array<f32>;   // cumulative boundary fractions [0..1], length = sliceCount+1
@group(0) @binding(2) var<storage, read> colors : array<vec4<f32>>;  // straight-alpha slice colors, length = sliceCount

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) p : vec2<f32>,          // px, center-relative
};

const SEGS : u32 = 16u;

@vertex
fn vs(@builtin(vertex_index) vi : u32) -> VSOut {
  // trapezoid k of the hull: two radii at angles k/SEGS and (k+1)/SEGS of the FULL circle,
  // outer radius padded by sec(π/SEGS) so the chord never clips the arc (+1px AA margin)
  let k = vi / 6u;
  let corner = vi % 6u;
  let a0 = f32(k) * 6.28318530718 / f32(SEGS);
  let a1 = f32(k + 1u) * 6.28318530718 / f32(SEGS);
  let pad = 1.0 / cos(3.14159265359 / f32(SEGS));
  let rO = u.geo.w * pad + 1.5;
  let rI = max(u.geo.z - 1.5, 0.0);
  var ang = a0;
  var rr = rI;
  switch corner {
    case 0u: { ang = a0; rr = rI; }
    case 1u: { ang = a1; rr = rI; }
    case 2u: { ang = a0; rr = rO; }
    case 3u: { ang = a0; rr = rO; }
    case 4u: { ang = a1; rr = rI; }
    default: { ang = a1; rr = rO; }
  }
  let p = vec2<f32>(cos(ang), sin(ang)) * rr;
  var out : VSOut;
  out.pos = u.matrix * vec4<f32>(u.geo.x + p.x, u.geo.y + p.y, 0.0, 1.0);
  out.p = p;
  return out;
}

fn sliceOf(frac : f32) -> i32 {
  // binary search: largest i with bounds[i] <= frac (half-open [b_i, b_i+1))
  var lo = 0;
  var hi = i32(u.arc.z);                                   // sliceCount (bounds has +1)
  loop {
    if (hi - lo <= 1) { break; }
    let mid = (lo + hi) / 2;
    if (bounds[mid] <= frac) { lo = mid; } else { hi = mid; }
  }
  return lo;
}

@fragment
fn fs(in : VSOut) -> @location(0) vec4<f32> {
  let r = length(in.p);
  // radial AA (1px feather at both ring edges)
  let aR = clamp(r - u.geo.z + 0.5, 0.0, 1.0) * clamp(u.geo.w - r + 0.5, 0.0, 1.0);
  if (aR <= 0.0) { discard; }
  // angle → sweep fraction (screen y grows DOWN: the CPU layout bakes that into start/sweep)
  var rel = (atan2(in.p.y, in.p.x) - u.arc.x) / u.arc.y;   // display-only atan2 (see header)
  rel = rel - floor(rel);                                  // wrap into [0,1)
  let n = i32(u.arc.z);
  let i = clamp(sliceOf(rel), 0, n - 1);
  // partition-of-unity AA across the NEAREST boundary: blend the two adjacent slice colors —
  // their weights sum to 1 by construction, so the background never leaks at a seam. When the
  // partition closes the FULL circle, the wrap boundary (slice n−1 ↔ slice 0, bounds 0 ≡ 1)
  // is a shared boundary like any other and gets the same feather (F7 — the former i±1 gates
  // left it unblended: invisible only while every container pins startRad at noon, where the
  // seam is pixel-lattice-aligned; fractional DPR breaks that). A PARTIAL partition's start/
  // end edges are true silhouette edges — no far-slice bleed there.
  let full = abs(abs(u.arc.y) - 6.28318530718) < 1e-4;
  let bPrev = bounds[i];
  let bNext = bounds[i + 1];
  let pxPerFrac = abs(u.arc.y) * max(r, 1.0);              // arc-length px per sweep fraction
  let dPrev = (rel - bPrev) * pxPerFrac;
  let dNext = (bNext - rel) * pxPerFrac;
  let takeNext = dNext < dPrev;
  var nb = i;                                              // neighbor across the nearest boundary
  if (takeNext) {
    if (i + 1 < n) { nb = i + 1; } else if (full) { nb = 0; }
  } else {
    if (i > 0) { nb = i - 1; } else if (full) { nb = n - 1; }
  }
  var c = colors[i];
  if (nb != i) {
    let t = clamp(0.5 + select(dPrev, dNext, takeNext), 0.0, 1.0);   // 0.5 at the boundary, 1 one px inside
    c = mix(colors[nb], c, t);
  }
  let a = c.a * aR * u.arc.w;
  return vec4<f32>(c.rgb * a, a);                          // premultiplied
}
`;

export const WEDGE_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  params : vec4<f32>,    // alpha, _, _, _
};
@group(0) @binding(0) var<uniform> u : U;

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) p : vec2<f32>,          // px, wedge-center-relative
  @location(1) @interpolate(flat) geom : vec4<f32>,   // rIn, rOut, cos(halfSweep), sin(halfSweep)
  @location(2) @interpolate(flat) bis : vec2<f32>,    // bisector unit vector
  @location(3) @interpolate(flat) col : vec4<f32>,    // straight-alpha color
};

@vertex
fn vs(@builtin(vertex_index) vi : u32,
      @location(0) a_bbox : vec4<f32>,
      @location(1) a_center : vec2<f32>,
      @location(2) a_radii : vec2<f32>,
      @location(3) a_bis : vec2<f32>,
      @location(4) a_half : vec2<f32>,
      @location(5) a_color : vec4<f32>) -> VSOut {
  var corner = vec2<f32>(0.0, 0.0);
  switch vi {
    case 0u: { corner = vec2<f32>(0.0, 0.0); }
    case 1u: { corner = vec2<f32>(1.0, 0.0); }
    case 2u: { corner = vec2<f32>(0.0, 1.0); }
    case 3u: { corner = vec2<f32>(0.0, 1.0); }
    case 4u: { corner = vec2<f32>(1.0, 0.0); }
    default: { corner = vec2<f32>(1.0, 1.0); }
  }
  let px = mix(a_bbox.x, a_bbox.z, corner.x);
  let py = mix(a_bbox.y, a_bbox.w, corner.y);
  var out : VSOut;
  out.pos = u.matrix * vec4<f32>(px, py, 0.0, 1.0);
  out.p = vec2<f32>(px, py) - a_center;
  out.geom = vec4<f32>(a_radii.x, a_radii.y, a_half.x, a_half.y);
  out.bis = a_bis;
  out.col = a_color;
  return out;
}

@fragment
fn fs(in : VSOut) -> @location(0) vec4<f32> {
  // fold into the bisector frame (the Quilez sdPie fold): q.x along the bisector,
  // q.y = |across| — the wedge is symmetric, one edge test serves both sides.
  let b = in.bis;
  let q = vec2<f32>(in.p.x * b.x + in.p.y * b.y, abs(-in.p.x * b.y + in.p.y * b.x));
  let r = length(q);
  let rIn = in.geom.x;
  let rOut = in.geom.y;
  let dRing = max(rIn - r, r - rOut);
  // sdPie composition, EXACT Euclidean distance: the edge term is the distance to the edge
  // SEGMENT (apex→rOut along c), signed by the angular half-plane cross product; the ring
  // term is the annulus. Three modes (header): sin = 0 skips the angular term entirely (full
  // ring); cos < 0 NEGATES the angular distance — (|cos|, sin) is the COMPLEMENT's ≤90°
  // half-sweep and the majority wedge is its exact angular complement (the F1 one-instance
  // rule: no CPU split, no seam). Within ≤90° half-sweeps the fold is exact, apex included
  // (bounded gradient → clean AA).
  var d = dRing;
  if (in.geom.w != 0.0) {
    let c = vec2<f32>(abs(in.geom.z), in.geom.w);          // (cos hs, sin hs) — the edge direction
    let m = length(q - c * clamp(dot(q, c), 0.0, rOut));
    let dAng = m * sign(c.x * q.y - c.y * q.x);            // cross > 0 = outside the sweep
    d = max(dRing, select(dAng, -dAng, in.geom.z < 0.0));
  }
  let a = clamp(0.5 - d, 0.0, 1.0) * in.col.a * u.params.x;
  if (a <= 0.0) { discard; }
  return vec4<f32>(in.col.rgb * a, a);
}
`;

// STAR_WGSL — the D13 spider/radar star-polygon SDF (§6.8): ONE fragment does fill + outline
// + rim AA for a star-convex polygon over N UNIFORM spokes — no earcut, no fan, no joins.
// The fragment finds its angular bucket O(1) (uniform spokes ⇒ ⌊φ·N/2π⌋), takes the exact
// segment distance to that bucket's chord, and signs it by the half-plane cross (star-convex
// ⇒ the centre side IS inside). Radii live in a storage table (N f32 per series instance —
// a live update rewrites N floats); colors one rgba per series; ONE instanced draw for ALL
// series (instance order = painter's order). atan2 is display-only (the CPU spokeSnap owns
// authoritative hits).
export const STAR_WGSL = /* wgsl */ `
struct U {
  matrix : mat4x4<f32>,
  geo : vec4<f32>,       // cx, cy, rMax (bbox half-size), N (spokes)
  style : vec4<f32>,     // strokeW px, fillAlpha, seriesCount, startRad
};
@group(0) @binding(0) var<uniform> u : U;
@group(0) @binding(1) var<storage, read> radii : array<f32>;        // N per series, px
@group(0) @binding(2) var<storage, read> colors : array<vec4<f32>>; // one straight-alpha rgba per series

struct VSOut {
  @builtin(position) pos : vec4<f32>,
  @location(0) p : vec2<f32>,                    // px, center-relative
  @location(1) @interpolate(flat) series : u32,
};

@vertex
fn vs(@builtin(vertex_index) vi : u32, @builtin(instance_index) inst : u32) -> VSOut {
  var corner = vec2<f32>(-1.0, -1.0);
  switch vi {
    case 0u: { corner = vec2<f32>(-1.0, -1.0); }
    case 1u: { corner = vec2<f32>(1.0, -1.0); }
    case 2u: { corner = vec2<f32>(-1.0, 1.0); }
    case 3u: { corner = vec2<f32>(-1.0, 1.0); }
    case 4u: { corner = vec2<f32>(1.0, -1.0); }
    default: { corner = vec2<f32>(1.0, 1.0); }
  }
  let m = u.geo.z + u.style.x + 1.5;             // bbox: rMax + stroke + AA margin
  var out : VSOut;
  out.pos = u.matrix * vec4<f32>(u.geo.x + corner.x * m, u.geo.y + corner.y * m, 0.0, 1.0);
  out.p = corner * m;
  out.series = inst;
  return out;
}

fn spokeVertex(s : u32, k : u32) -> vec2<f32> {
  let N = u32(u.geo.w);
  let kk = k % N;
  let a = u.style.w + 6.28318530718 * f32(kk) / f32(N);
  return vec2<f32>(cos(a), sin(a)) * radii[s * N + kk];
}

@fragment
fn fs(in : VSOut) -> @location(0) vec4<f32> {
  let N = f32(u.geo.w);
  // angular bucket (uniform spokes): φ relative to the start angle, wrapped to [0, 2π)
  var phi = atan2(in.p.y, in.p.x) - u.style.w;   // display-only atan2 (see header)
  phi = phi - floor(phi / 6.28318530718) * 6.28318530718;
  let k = u32(clamp(floor(phi * N / 6.28318530718), 0.0, N - 1.0));
  let v0 = spokeVertex(in.series, k);
  let v1 = spokeVertex(in.series, k + 1u);
  // exact distance to the chord SEGMENT, signed by the half-plane (centre side = inside)
  let e = v1 - v0;
  let w = in.p - v0;
  let proj = v0 + e * clamp(dot(w, e) / max(dot(e, e), 1e-12), 0.0, 1.0);
  let dist = distance(in.p, proj);
  let side = e.x * w.y - e.y * w.x;              // cross: sign of the p half-plane
  let sideCentre = e.x * (-v0.y) - e.y * (-v0.x); // origin's half-plane = inside by star-convexity
  let d = select(dist, -dist, (side < 0.0) == (sideCentre < 0.0));
  let c = colors[in.series];
  let fill = clamp(0.5 - d, 0.0, 1.0) * u.style.y;
  let stroke = clamp(0.5 - (abs(d) - u.style.x * 0.5), 0.0, 1.0);
  let a = max(stroke, fill) * c.a;
  if (a <= 0.001) { discard; }
  return vec4<f32>(c.rgb * a, a);
}
`;
