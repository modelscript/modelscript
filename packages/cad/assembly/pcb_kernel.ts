// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure SE(3) 3D CAD Geometry Kernel in WebAssembly (`pcb_kernel.wasm`).
 *
 * Exposes 5 coordinate-frame-independent 3D geometric solid primitives:
 *   1. `cad_add_oriented_box`       (unit-quaternion 3D oriented box)
 *   2. `cad_add_frustum_segment`    (arbitrary 3D axis P0 -> P1 frustum/cone/cylinder)
 *   3. `cad_add_ellipsoid`          (unit-quaternion 3D oriented ellipsoid / dome)
 *   4. `cad_sweep_polyline_tube`    (3D swept tube along N waypoints with spherical elbows)
 *   5. `cad_extrude_polygon_3d`     (SE(3) 2D polygon ear-clipping & solid extrusion)
 * Plus high-throughput linear-memory ECAD batch dispatchers built directly atop (1) and (2).
 */

export { ecad_alloc, ecad_astarRouteGrid, ecad_free, ecad_zoneFillRasterize } from "./ecad_kernels";

const NUM_BUCKETS: i32 = 24;
const TWO_PI: f64 = 6.283185307179586;

const vPtrs = new StaticArray<usize>(NUM_BUCKETS);
const nPtrs = new StaticArray<usize>(NUM_BUCKETS);
const iPtrs = new StaticArray<usize>(NUM_BUCKETS);
const vLens = new StaticArray<i32>(NUM_BUCKETS);
const vCaps = new StaticArray<i32>(NUM_BUCKETS);
const iLens = new StaticArray<i32>(NUM_BUCKETS);
const iCaps = new StaticArray<i32>(NUM_BUCKETS);

let inPtr: usize = 0;
let inCap: i32 = 0;

// Scratch linear-memory buffers for ear clipping
let polyXYPtr: usize = 0;
let polyXYCap: i32 = 0;
let idxListPtr: usize = 0;
let idxListCap: i32 = 0;
let trisPtr: usize = 0;
let trisCap: i32 = 0;

// Active orthonormal 3x3 basis columns (U, V, W) derived from quaternion or yaw
let bUx: f32 = 1.0, bUy: f32 = 0.0, bUz: f32 = 0.0;
let bVx: f32 = 0.0, bVy: f32 = 1.0, bVz: f32 = 0.0;
let bWx: f32 = 0.0, bWy: f32 = 0.0, bWz: f32 = 1.0;

// ── Linear Memory Management ─────────────────────────────────────────────────

export function pcb_alloc_input(bytes: i32): usize {
  if (bytes <= inCap) return inPtr;
  let nextCap = inCap == 0 ? 65536 : inCap;
  while (nextCap < bytes) nextCap <<= 1;
  inPtr = inPtr == 0 ? heap.alloc(nextCap) : heap.realloc(inPtr, nextCap);
  inCap = nextCap;
  return inPtr;
}

export function pcb_reset(): void {
  for (let b = 0; b < NUM_BUCKETS; b++) {
    unchecked((vLens[b] = 0));
    unchecked((iLens[b] = 0));
  }
}

export function pcb_get_vertex_ptr(b: i32): usize {
  return b >= 0 && b < NUM_BUCKETS ? unchecked(vPtrs[b]) : 0;
}

export function pcb_get_normal_ptr(b: i32): usize {
  return b >= 0 && b < NUM_BUCKETS ? unchecked(nPtrs[b]) : 0;
}

export function pcb_get_vertex_len(b: i32): i32 {
  return b >= 0 && b < NUM_BUCKETS ? unchecked(vLens[b]) : 0;
}

export function pcb_get_index_ptr(b: i32): usize {
  return b >= 0 && b < NUM_BUCKETS ? unchecked(iPtrs[b]) : 0;
}

export function pcb_get_index_len(b: i32): i32 {
  return b >= 0 && b < NUM_BUCKETS ? unchecked(iLens[b]) : 0;
}

@inline
function ensureV(b: i32, addFloats: i32): void {
  const curLen = unchecked(vLens[b]);
  const need = curLen + addFloats;
  let cap = unchecked(vCaps[b]);
  if (need <= cap) return;
  let next = cap == 0 ? 4096 : cap;
  while (next < need) next <<= 1;
  const vp = unchecked(vPtrs[b]);
  const np = unchecked(nPtrs[b]);
  const bytes = next << 2;
  unchecked((vPtrs[b] = vp == 0 ? heap.alloc(bytes) : heap.realloc(vp, bytes)));
  unchecked((nPtrs[b] = np == 0 ? heap.alloc(bytes) : heap.realloc(np, bytes)));
  unchecked((vCaps[b] = next));
}

@inline
function ensureI(b: i32, addInts: i32): void {
  const curLen = unchecked(iLens[b]);
  const need = curLen + addInts;
  let cap = unchecked(iCaps[b]);
  if (need <= cap) return;
  let next = cap == 0 ? 4096 : cap;
  while (next < need) next <<= 1;
  const ip = unchecked(iPtrs[b]);
  const bytes = next << 2;
  unchecked((iPtrs[b] = ip == 0 ? heap.alloc(bytes) : heap.realloc(ip, bytes)));
  unchecked((iCaps[b] = next));
}

@inline
function pushVN(b: i32, x: f32, y: f32, z: f32, nx: f32, ny: f32, nz: f32): i32 {
  const len = unchecked(vLens[b]);
  const idx = len / 3;
  const byteOff = <usize>len << 2;
  const vp = unchecked(vPtrs[b]) + byteOff;
  const np = unchecked(nPtrs[b]) + byteOff;
  store<f32>(vp, x);
  store<f32>(vp, y, 4);
  store<f32>(vp, z, 8);
  store<f32>(np, nx);
  store<f32>(np, ny, 4);
  store<f32>(np, nz, 8);
  unchecked((vLens[b] = len + 3));
  return idx;
}

@inline
function pushTri(b: i32, a: i32, c0: i32, c1: i32): void {
  const il = unchecked(iLens[b]);
  const ip = unchecked(iPtrs[b]) + (<usize>il << 2);
  store<u32>(ip, <u32>a);
  store<u32>(ip, <u32>c0, 4);
  store<u32>(ip, <u32>c1, 8);
  unchecked((iLens[b] = il + 3));
}

@inline
function addQuadImpl(
  b: i32,
  p0x: f32, p0y: f32, p0z: f32,
  p1x: f32, p1y: f32, p1z: f32,
  p2x: f32, p2y: f32, p2z: f32,
  p3x: f32, p3y: f32, p3z: f32,
  nx: f32, ny: f32, nz: f32,
): void {
  ensureV(b, 12);
  ensureI(b, 6);
  const base = pushVN(b, p0x, p0y, p0z, nx, ny, nz);
  pushVN(b, p1x, p1y, p1z, nx, ny, nz);
  pushVN(b, p2x, p2y, p2z, nx, ny, nz);
  pushVN(b, p3x, p3y, p3z, nx, ny, nz);

  const e1x = p1x - p0x, e1y = p1y - p0y, e1z = p1z - p0z;
  const e2x = p2x - p0x, e2y = p2y - p0y, e2z = p2z - p0z;
  const cx = e1y * e2z - e1z * e2y;
  const cy = e1z * e2x - e1x * e2z;
  const cz = e1x * e2y - e1y * e2x;

  if (cx * nx + cy * ny + cz * nz >= 0.0) {
    pushTri(b, base, base + 1, base + 2);
    pushTri(b, base, base + 2, base + 3);
  } else {
    pushTri(b, base, base + 2, base + 1);
    pushTri(b, base, base + 3, base + 2);
  }
}

@inline
function setQuatBasis(qx: f32, qy: f32, qz: f32, qw: f32): void {
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2;
  const yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  bUx = 1.0 - (yy + zz); bUy = xy + wz;         bUz = xz - wy;
  bVx = xy - wz;         bVy = 1.0 - (xx + zz); bVz = yz + wx;
  bWx = xz + wy;         bWy = yz - wx;         bWz = 1.0 - (xx + yy);
}

// ── 5 General SE(3) 3D CAD Primitives ────────────────────────────────────────

/**
 * 1. Unit-quaternion oriented 3D box centered at `(cx, cy, cz)` with half-extents `(hx, hy, hz)`.
 */
export function cad_add_oriented_box(
  b: i32,
  cx: f32, cy: f32, cz: f32,
  hx: f32, hy: f32, hz: f32,
  qx: f32, qy: f32, qz: f32, qw: f32,
): void {
  if (b < 0 || b >= NUM_BUCKETS) return;
  setQuatBasis(qx, qy, qz, qw);

  const ux = bUx * hx, uy = bUy * hx, uz = bUz * hx;
  const vx = bVx * hy, vy = bVy * hy, vz = bVz * hy;
  const wx = bWx * hz, wy = bWy * hz, wz = bWz * hz;

  // 8 box vertices split by -Y / +Y faces
  const b0x = cx - ux - vx + wx, b0y = cy - uy - vy + wy, b0z = cz - uz - vz + wz;
  const b1x = cx + ux - vx + wx, b1y = cy + uy - vy + wy, b1z = cz + uz - vz + wz;
  const b2x = cx + ux - vx - wx, b2y = cy + uy - vy - wy, b2z = cz + uz - vz - wz;
  const b3x = cx - ux - vx - wx, b3y = cy - uy - vy - wy, b3z = cz - uz - vz - wz;

  const t0x = cx - ux + vx + wx, t0y = cy - uy + vy + wy, t0z = cz - uz + vz + wz;
  const t1x = cx + ux + vx + wx, t1y = cy + uy + vy + wy, t1z = cz + uz + vz + wz;
  const t2x = cx + ux + vx - wx, t2y = cy + uy + vy - wy, t2z = cz + uz + vz - wz;
  const t3x = cx - ux + vx - wx, t3y = cy - uy + vy - wy, t3z = cz - uz + vz - wz;

  // +V top, -V bottom, +W, -W, +U, -U
  addQuadImpl(b, t0x, t0y, t0z, t1x, t1y, t1z, t2x, t2y, t2z, t3x, t3y, t3z, bVx, bVy, bVz);
  addQuadImpl(b, b3x, b3y, b3z, b2x, b2y, b2z, b1x, b1y, b1z, b0x, b0y, b0z, -bVx, -bVy, -bVz);
  addQuadImpl(b, b0x, b0y, b0z, b1x, b1y, b1z, t1x, t1y, t1z, t0x, t0y, t0z, bWx, bWy, bWz);
  addQuadImpl(b, b2x, b2y, b2z, b3x, b3y, b3z, t3x, t3y, t3z, t2x, t2y, t2z, -bWx, -bWy, -bWz);
  addQuadImpl(b, b1x, b1y, b1z, b2x, b2y, b2z, t2x, t2y, t2z, t1x, t1y, t1z, bUx, bUy, bUz);
  addQuadImpl(b, b3x, b3y, b3z, b0x, b0y, b0z, t0x, t0y, t0z, t3x, t3y, t3z, -bUx, -bUy, -bUz);
}

/**
 * 2. Arbitrary-axis 3D cylinder / cone frustum along P0 -> P1.
 * `capsMask`: bit 0 (1) = cap at P0, bit 1 (2) = cap at P1, 3 = both ends capped.
 */
export function cad_add_frustum_segment(
  b: i32,
  x0: f32, y0: f32, z0: f32,
  x1: f32, y1: f32, z1: f32,
  r0: f32, r1: f32,
  segments: i32,
  capsMask: i32,
): void {
  if (b < 0 || b >= NUM_BUCKETS) return;
  const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
  const len = Mathf.sqrt(dx * dx + dy * dy + dz * dz);
  if (len < 1e-6) return;

  const seg = segments < 6 ? 6 : segments;
  const tx = dx / len, ty = dy / len, tz = dz / len;

  // Orthonormal reference cross axis (not parallel to T)
  let ax: f32 = 0.0, ay: f32 = 1.0, az: f32 = 0.0;
  if (Mathf.abs(ty) > 0.9) {
    ax = 1.0; ay = 0.0; az = 0.0;
  }
  // U = normalize(cross(A, T)), W = cross(T, U) -> right-handed (U, T, W)
  let ux = ay * tz - az * ty;
  let uy = az * tx - ax * tz;
  let uz = ax * ty - ay * tx;
  const uLen = Mathf.max(1e-6, Mathf.sqrt(ux * ux + uy * uy + uz * uz));
  ux /= uLen; uy /= uLen; uz /= uLen;
  const wx = ty * uz - tz * uy;
  const wy = tz * ux - tx * uz;
  const wz = tx * uy - ty * ux;

  const slope = (r0 - r1) / len;
  const nLen = Mathf.sqrt(1.0 + slope * slope);
  const nt: f32 = slope / nLen;
  const nr: f32 = 1.0 / nLen;
  const step: f64 = TWO_PI / <f64>seg;

  for (let i = 0; i < seg; i++) {
    const a0 = <f64>i * step;
    const a1 = <f64>(i + 1) * step;
    const c0: f32 = <f32>Math.cos(a0), s0: f32 = <f32>Math.sin(a0);
    const c1: f32 = <f32>Math.cos(a1), s1: f32 = <f32>Math.sin(a1);
    const am = (a0 + a1) * 0.5;
    const cm: f32 = <f32>Math.cos(am), sm: f32 = <f32>Math.sin(am);

    const d0x = ux * c0 + wx * s0, d0y = uy * c0 + wy * s0, d0z = uz * c0 + wz * s0;
    const d1x = ux * c1 + wx * s1, d1y = uy * c1 + wy * s1, d1z = uz * c1 + wz * s1;
    const nx = (ux * cm + wx * sm) * nr + tx * nt;
    const ny = (uy * cm + wy * sm) * nr + ty * nt;
    const nz = (uz * cm + wz * sm) * nr + tz * nt;

    addQuadImpl(
      b,
      x0 + r0 * d0x, y0 + r0 * d0y, z0 + r0 * d0z,
      x0 + r0 * d1x, y0 + r0 * d1y, z0 + r0 * d1z,
      x1 + r1 * d1x, y1 + r1 * d1y, z1 + r1 * d1z,
      x1 + r1 * d0x, y1 + r1 * d0y, z1 + r1 * d0z,
      nx, ny, nz,
    );
  }

  if ((capsMask & 2) != 0 && r1 > 1e-5) {
    ensureV(b, (seg + 1) * 3);
    ensureI(b, seg * 3);
    const tc = pushVN(b, x1, y1, z1, tx, ty, tz);
    for (let i = 0; i < seg; i++) {
      const a = <f64>i * step;
      const c: f32 = <f32>Math.cos(a), s: f32 = <f32>Math.sin(a);
      pushVN(b, x1 + r1 * (ux * c + wx * s), y1 + r1 * (uy * c + wy * s), z1 + r1 * (uz * c + wz * s), tx, ty, tz);
    }
    for (let i = 0; i < seg; i++) {
      const next = (i + 1) % seg;
      pushTri(b, tc, tc + 1 + next, tc + 1 + i);
    }
  }

  if ((capsMask & 1) != 0 && r0 > 1e-5) {
    ensureV(b, (seg + 1) * 3);
    ensureI(b, seg * 3);
    const bc = pushVN(b, x0, y0, z0, -tx, -ty, -tz);
    for (let i = 0; i < seg; i++) {
      const a = <f64>i * step;
      const c: f32 = <f32>Math.cos(a), s: f32 = <f32>Math.sin(a);
      pushVN(b, x0 + r0 * (ux * c + wx * s), y0 + r0 * (uy * c + wy * s), z0 + r0 * (uz * c + wz * s), -tx, -ty, -tz);
    }
    for (let i = 0; i < seg; i++) {
      const next = (i + 1) % seg;
      pushTri(b, bc, bc + 1 + i, bc + 1 + next);
    }
  }
}

/**
 * 3. General unit-quaternion oriented 3D ellipsoid / dome segment centered at `(cx, cy, cz)`.
 */
export function cad_add_ellipsoid(
  b: i32,
  cx: f32, cy: f32, cz: f32,
  rx: f32, ry: f32, rz: f32,
  qx: f32, qy: f32, qz: f32, qw: f32,
  vMin: f32, vMax: f32,
  rings: i32, segs: i32,
): void {
  if (b < 0 || b >= NUM_BUCKETS) return;
  setQuatBasis(qx, qy, qz, qw);
  const nR = rings < 4 ? 4 : rings;
  const nS = segs < 8 ? 8 : segs;
  const v0Start: f64 = <f64>vMin;
  const vSpan: f64 = <f64>(vMax - vMin);

  for (let r = 0; r < nR; r++) {
    const v0 = v0Start + (<f64>r / <f64>nR) * vSpan;
    const v1 = v0Start + (<f64>(r + 1) / <f64>nR) * vSpan;
    const cv0: f32 = <f32>Math.cos(v0), sv0: f32 = <f32>Math.sin(v0);
    const cv1: f32 = <f32>Math.cos(v1), sv1: f32 = <f32>Math.sin(v1);

    for (let i = 0; i < nS; i++) {
      const u0 = (<f64>i / <f64>nS) * TWO_PI;
      const u1 = (<f64>(i + 1) / <f64>nS) * TWO_PI;
      const cu0: f32 = <f32>Math.cos(u0), su0: f32 = <f32>Math.sin(u0);
      const cu1: f32 = <f32>Math.cos(u1), su1: f32 = <f32>Math.sin(u1);

      const lx0 = rx * cv0 * cu0, ly0 = ry * sv0, lz0 = rz * cv0 * su0;
      const lx1 = rx * cv0 * cu1, ly1 = ry * sv0, lz1 = rz * cv0 * su1;
      const lx2 = rx * cv1 * cu1, ly2 = ry * sv1, lz2 = rz * cv1 * su1;
      const lx3 = rx * cv1 * cu0, ly3 = ry * sv1, lz3 = rz * cv1 * su0;

      const rawNx = (cv0 * cu0) / rx;
      const rawNy = sv0 / ry;
      const rawNz = (cv0 * su0) / rz;
      const nLen = Mathf.max(1e-6, Mathf.sqrt(rawNx * rawNx + rawNy * rawNy + rawNz * rawNz));
      const nux = rawNx / nLen, nuy = rawNy / nLen, nuz = rawNz / nLen;

      addQuadImpl(
        b,
        cx + lx0 * bUx + ly0 * bVx + lz0 * bWx, cy + lx0 * bUy + ly0 * bVy + lz0 * bWy, cz + lx0 * bUz + ly0 * bVz + lz0 * bWz,
        cx + lx1 * bUx + ly1 * bVx + lz1 * bWx, cy + lx1 * bUy + ly1 * bVy + lz1 * bWy, cz + lx1 * bUz + ly1 * bVz + lz1 * bWz,
        cx + lx2 * bUx + ly2 * bVx + lz2 * bWx, cy + lx2 * bUy + ly2 * bVy + lz2 * bWy, cz + lx2 * bUz + ly2 * bVz + lz2 * bWz,
        cx + lx3 * bUx + ly3 * bVx + lz3 * bWx, cy + lx3 * bUy + ly3 * bVy + lz3 * bWy, cz + lx3 * bUz + ly3 * bVz + lz3 * bWz,
        nux * bUx + nuy * bVx + nuz * bWx,
        nux * bUy + nuy * bVy + nuz * bWy,
        nux * bUz + nuy * bVz + nuz * bWz,
      );
    }
  }
}

/**
 * 4. Sweeps a 3D circular tube along N points `[x, y, z, ...]` in linear memory (`ptCount >= 2`),
 * adding smooth spherical bend joints at interior vertices.
 */
export function cad_sweep_polyline_tube(
  b: i32,
  pts3DPtr: usize,
  ptCount: i32,
  radius: f32,
  segments: i32,
  caps: i32,
): void {
  if (b < 0 || b >= NUM_BUCKETS || ptCount < 2) return;
  const seg = segments < 6 ? 6 : segments;
  const jointRings = seg >> 1;

  for (let i = 0; i < ptCount - 1; i++) {
    const o0 = pts3DPtr + (<usize>(i * 3) << 2);
    const o1 = pts3DPtr + (<usize>((i + 1) * 3) << 2);
    const x0 = load<f32>(o0), y0 = load<f32>(o0, 4), z0 = load<f32>(o0, 8);
    const x1 = load<f32>(o1), y1 = load<f32>(o1, 4), z1 = load<f32>(o1, 8);
    let mask = 0;
    if (caps != 0 && i == 0) mask |= 1;
    if (caps != 0 && i == ptCount - 2) mask |= 2;
    cad_add_frustum_segment(b, x0, y0, z0, x1, y1, z1, radius, radius, seg, mask);
    if (i > 0) {
      cad_add_ellipsoid(b, x0, y0, z0, radius, radius, radius, 0.0, 0.0, 0.0, 1.0, -1.5707963, 1.5707963, jointRings, seg);
    }
  }
}

// ── In-WASM Strict Even-Odd Ear Clipper & 5. SE(3) Polygon Extruder ───────────

function ensurePolyScratch(nPts: i32): void {
  const needF = nPts * 2;
  if (needF > polyXYCap) {
    let next = polyXYCap == 0 ? 1024 : polyXYCap;
    while (next < needF) next <<= 1;
    polyXYPtr = polyXYPtr == 0 ? heap.alloc(<usize>next << 2) : heap.realloc(polyXYPtr, <usize>next << 2);
    polyXYCap = next;
  }
  if (nPts > idxListCap) {
    let next = idxListCap == 0 ? 512 : idxListCap;
    while (next < nPts) next <<= 1;
    idxListPtr = idxListPtr == 0 ? heap.alloc(<usize>next << 2) : heap.realloc(idxListPtr, <usize>next << 2);
    idxListCap = next;
  }
  const needTris = nPts * 3;
  if (needTris > trisCap) {
    let next = trisCap == 0 ? 1536 : trisCap;
    while (next < needTris) next <<= 1;
    trisPtr = trisPtr == 0 ? heap.alloc(<usize>next << 2) : heap.realloc(trisPtr, <usize>next << 2);
    trisCap = next;
  }
}

@inline
function ptX(idx: i32): f32 {
  return load<f32>(polyXYPtr + (<usize>(idx * 2) << 2));
}

@inline
function ptY(idx: i32): f32 {
  return load<f32>(polyXYPtr + (<usize>(idx * 2 + 1) << 2));
}

@inline
function pointInPolygonEvenOdd(px: f64, py: f64, nPts: i32): bool {
  let inside = false;
  for (let i = 0, j = nPts - 1; i < nPts; j = i++) {
    const xi: f64 = <f64>ptX(i);
    const yi: f64 = <f64>ptY(i);
    const xj: f64 = <f64>ptX(j);
    const yj: f64 = <f64>ptY(j);
    if ((yi > py) != (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

@inline
function pointInTriInclusiveCCW(
  px: f64, py: f64,
  ax: f64, ay: f64,
  bx: f64, by: f64,
  cx: f64, cy: f64,
): bool {
  const minX = Math.min(ax, Math.min(bx, cx)) - 1e-6;
  const maxX = Math.max(ax, Math.max(bx, cx)) + 1e-6;
  if (px < minX || px > maxX) return false;
  const minY = Math.min(ay, Math.min(by, cy)) - 1e-6;
  const maxY = Math.max(ay, Math.max(by, cy)) + 1e-6;
  if (py < minY || py > maxY) return false;
  return (
    (bx - ax) * (py - ay) - (by - ay) * (px - ax) >= -1e-9 &&
    (cx - bx) * (py - by) - (cy - by) * (px - bx) >= -1e-9 &&
    (ax - cx) * (py - cy) - (ay - cy) * (px - cx) >= -1e-9
  );
}

/**
 * 5a. General SE(3) 2D polygon ear clipping & solid extrusion along local +V by `depth`.
 */
export function cad_extrude_polygon_3d(
  b: i32,
  rawXYPtr: usize,
  rawCount: i32,
  ox: f32, oy: f32, oz: f32,
  qx: f32, qy: f32, qz: f32, qw: f32,
  depth: f32,
  includeWalls: i32,
  includeBottom: i32,
  includeTop: i32,
): void {
  if (b < 0 || b >= NUM_BUCKETS || rawCount < 3) return;
  setQuatBasis(qx, qy, qz, qw);
  ensurePolyScratch(rawCount);

  let nPts = 0;
  for (let i = 0; i < rawCount; i++) {
    const x = load<f32>(rawXYPtr + (<usize>(i * 2) << 2));
    const y = load<f32>(rawXYPtr + (<usize>(i * 2 + 1) << 2));
    if (nPts == 0 || Mathf.hypot(x - ptX(nPts - 1), y - ptY(nPts - 1)) > 1e-4) {
      store<f32>(polyXYPtr + (<usize>(nPts * 2) << 2), x);
      store<f32>(polyXYPtr + (<usize>(nPts * 2 + 1) << 2), y);
      nPts++;
    }
  }
  if (nPts >= 2 && Mathf.hypot(ptX(0) - ptX(nPts - 1), ptY(0) - ptY(nPts - 1)) <= 1e-4) {
    nPts--;
  }
  if (nPts < 3) return;

  let area: f64 = 0.0;
  for (let i = 0; i < nPts; i++) {
    const j = (i + 1) % nPts;
    area += <f64>ptX(i) * <f64>ptY(j) - <f64>ptX(j) * <f64>ptY(i);
  }
  if (area < 0.0) {
    let lo = 0;
    let hi = nPts - 1;
    while (lo < hi) {
      const tx = ptX(lo), ty = ptY(lo);
      store<f32>(polyXYPtr + (<usize>(lo * 2) << 2), ptX(hi));
      store<f32>(polyXYPtr + (<usize>(lo * 2 + 1) << 2), ptY(hi));
      store<f32>(polyXYPtr + (<usize>(hi * 2) << 2), tx);
      store<f32>(polyXYPtr + (<usize>(hi * 2 + 1) << 2), ty);
      lo++;
      hi--;
    }
  }

  for (let i = 0; i < nPts; i++) {
    store<i32>(idxListPtr + (<usize>i << 2), i);
  }

  let rem = nPts;
  let triCount = 0;
  let guard = 0;
  const maxGuard = nPts * nPts * 4;
  let idxPos = 0;
  let pass = 0;
  let noProgress = 0;

  while (rem > 2 && pass < 3 && guard < maxGuard) {
    guard++;
    if (noProgress >= rem) {
      pass++;
      noProgress = 0;
      idxPos = 0;
      continue;
    }
    const i0 = idxPos % rem;
    const i1 = (idxPos + 1) % rem;
    const i2 = (idxPos + 2) % rem;
    const a = load<i32>(idxListPtr + (<usize>i0 << 2));
    const bb = load<i32>(idxListPtr + (<usize>i1 << 2));
    const c = load<i32>(idxListPtr + (<usize>i2 << 2));

    const ax = <f64>ptX(a), ay = <f64>ptY(a);
    const bx = <f64>ptX(bb), by = <f64>ptY(bb);
    const cx = <f64>ptX(c), cy = <f64>ptY(c);

    // Prune consecutive duplicate or zero-area hairpin spikes (a == bb or a == c)
    if (
      (Math.abs(bx - ax) <= 1e-5 && Math.abs(by - ay) <= 1e-5) ||
      (Math.abs(cx - ax) <= 1e-5 && Math.abs(cy - ay) <= 1e-5)
    ) {
      for (let m = i1; m < rem - 1; m++) {
        store<i32>(idxListPtr + (<usize>m << 2), load<i32>(idxListPtr + (<usize>(m + 1) << 2)));
      }
      rem--;
      noProgress = 0;
      if (rem > 0 && idxPos >= rem) idxPos = 0;
      continue;
    }

    const cross = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);

    // On fallback pass >= 1, prune collinear vertices lying along segment a -> c
    if (pass >= 1 && Math.abs(cross) <= 1e-9) {
      const dot = (bx - ax) * (cx - bx) + (by - ay) * (cy - by);
      if (dot >= -1e-9) {
        for (let m = i1; m < rem - 1; m++) {
          store<i32>(idxListPtr + (<usize>m << 2), load<i32>(idxListPtr + (<usize>(m + 1) << 2)));
        }
        rem--;
        noProgress = 0;
        if (rem > 0 && idxPos >= rem) idxPos = 0;
        continue;
      }
    }

    if (
      cross > 1e-10 &&
      (pass >= 2 || pointInPolygonEvenOdd((ax + bx + cx) / 3.0, (ay + by + cy) / 3.0, nPts))
    ) {
      let hasInside = false;
      for (let m = 0; m < rem; m++) {
        if (m == i0 || m == i1 || m == i2) continue;
        const k = load<i32>(idxListPtr + (<usize>m << 2));
        const kx = <f64>ptX(k);
        const ky = <f64>ptY(k);
        // Skip duplicate bridge vertices coincident with the ear's own corners
        if (
          (Math.abs(kx - ax) <= 1e-5 && Math.abs(ky - ay) <= 1e-5) ||
          (Math.abs(kx - bx) <= 1e-5 && Math.abs(ky - by) <= 1e-5) ||
          (Math.abs(kx - cx) <= 1e-5 && Math.abs(ky - cy) <= 1e-5)
        ) {
          continue;
        }
        if (pointInTriInclusiveCCW(kx, ky, ax, ay, bx, by, cx, cy)) {
          hasInside = true;
          break;
        }
      }
      if (!hasInside) {
        const tOff = trisPtr + (<usize>(triCount * 3) << 2);
        store<i32>(tOff, a);
        store<i32>(tOff, bb, 4);
        store<i32>(tOff, c, 8);
        triCount++;
        for (let m = i1; m < rem - 1; m++) {
          store<i32>(idxListPtr + (<usize>m << 2), load<i32>(idxListPtr + (<usize>(m + 1) << 2)));
        }
        rem--;
        noProgress = 0;
        if (rem > 0 && idxPos >= rem) idxPos = 0;
        continue;
      }
    }
    idxPos = (idxPos + 1) % rem;
    noProgress++;
  }

  const dxV = bVx * depth, dyV = bVy * depth, dzV = bVz * depth;

  if (includeTop != 0 && triCount > 0) {
    ensureV(b, nPts * 3);
    ensureI(b, triCount * 3);
    const topBase = unchecked(vLens[b]) / 3;
    for (let i = 0; i < nPts; i++) {
      const u = ptX(i), w = ptY(i);
      pushVN(
        b,
        ox + u * bUx + dxV + w * bWx,
        oy + u * bUy + dyV + w * bWy,
        oz + u * bUz + dzV + w * bWz,
        bVx, bVy, bVz,
      );
    }
    for (let t = 0; t < triCount; t++) {
      const tOff = trisPtr + (<usize>(t * 3) << 2);
      pushTri(b, topBase + load<i32>(tOff), topBase + load<i32>(tOff, 8), topBase + load<i32>(tOff, 4));
    }
  }

  if (includeBottom != 0 && triCount > 0) {
    ensureV(b, nPts * 3);
    ensureI(b, triCount * 3);
    const botBase = unchecked(vLens[b]) / 3;
    for (let i = 0; i < nPts; i++) {
      const u = ptX(i), w = ptY(i);
      pushVN(b, ox + u * bUx + w * bWx, oy + u * bUy + w * bWy, oz + u * bUz + w * bWz, -bVx, -bVy, -bVz);
    }
    for (let t = 0; t < triCount; t++) {
      const tOff = trisPtr + (<usize>(t * 3) << 2);
      pushTri(b, botBase + load<i32>(tOff), botBase + load<i32>(tOff, 4), botBase + load<i32>(tOff, 8));
    }
  }

  if (includeWalls != 0) {
    cad_add_polygon_walls_3d(b, polyXYPtr, nPts, ox, oy, oz, qx, qy, qz, qw, depth);
  }
}

/**
 * 5b. Perimeter wall extrusion along local +V by `depth` preserving exact input loop winding.
 */
export function cad_add_polygon_walls_3d(
  b: i32,
  rawXYPtr: usize,
  rawCount: i32,
  ox: f32, oy: f32, oz: f32,
  qx: f32, qy: f32, qz: f32, qw: f32,
  depth: f32,
): void {
  if (b < 0 || b >= NUM_BUCKETS || rawCount < 3) return;
  setQuatBasis(qx, qy, qz, qw);
  const dxV = bVx * depth, dyV = bVy * depth, dzV = bVz * depth;

  for (let i = 0; i < rawCount; i++) {
    const j = (i + 1) % rawCount;
    const iOff = rawXYPtr + (<usize>(i * 2) << 2);
    const jOff = rawXYPtr + (<usize>(j * 2) << 2);
    const u0 = load<f32>(iOff), w0 = load<f32>(iOff, 4);
    const u1 = load<f32>(jOff), w1 = load<f32>(jOff, 4);
    const du = u1 - u0, dw = w1 - w0;
    const len = Mathf.hypot(du, dw);
    if (len < 1e-6) continue;
    const nU = dw / len;
    const nW = -du / len;

    const p0x = ox + u0 * bUx + w0 * bWx, p0y = oy + u0 * bUy + w0 * bWy, p0z = oz + u0 * bUz + w0 * bWz;
    const p1x = ox + u1 * bUx + w1 * bWx, p1y = oy + u1 * bUy + w1 * bWy, p1z = oz + u1 * bUz + w1 * bWz;
    addQuadImpl(
      b,
      p0x, p0y, p0z,
      p0x + dxV, p0y + dyV, p0z + dzV,
      p1x + dxV, p1y + dyV, p1z + dzV,
      p1x, p1y, p1z,
      nU * bUx + nW * bWx,
      nU * bUy + nW * bWy,
      nU * bUz + nW * bWz,
    );
  }
}

// ── ECAD Batched Linear-Memory Dispatchers (Built Atop Primitives 1 & 2) ─────

@inline
function addRibbonInternal(
  b: i32,
  x0: f32, z0: f32,
  x1: f32, z1: f32,
  yCenter: f32,
  width: f32,
  thickness: f32,
  withEndcaps: i32,
  capSegs: i32,
): void {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const len = Mathf.hypot(dx, dz);
  if (len < 1e-6) return;
  const halfAngle = Mathf.atan2(dz, dx) * 0.5;
  const qy = -Mathf.sin(halfAngle);
  const qw = Mathf.cos(halfAngle);
  cad_add_oriented_box(
    b,
    (x0 + x1) * 0.5, yCenter, (z0 + z1) * 0.5,
    len * 0.5, thickness * 0.5, width * 0.5,
    0.0, qy, 0.0, qw,
  );
  if (withEndcaps != 0) {
    const r = width * 0.5;
    const y0 = yCenter - thickness * 0.5;
    const y1 = yCenter + thickness * 0.5;
    cad_add_frustum_segment(b, x0, y0, z0, x0, y1, z0, r, r, capSegs, 3);
    cad_add_frustum_segment(b, x1, y0, z1, x1, y1, z1, r, r, capSegs, 3);
  }
}

@inline
function addOvalPadInternal(
  b: i32,
  cx: f32, yCenter: f32, cz: f32,
  pw: f32, ph: f32,
  rotRad: f32,
  thickness: f32,
  capSegs: i32,
): void {
  const halfLen = Mathf.abs(pw - ph) * 0.5;
  if (halfLen < 1e-4) {
    const r = (pw < ph ? pw : ph) * 0.5;
    cad_add_frustum_segment(b, cx, yCenter - thickness * 0.5, cz, cx, yCenter + thickness * 0.5, cz, r, r, capSegs * 2, 3);
    return;
  }
  const w = pw >= ph ? ph : pw;
  const angle = pw >= ph ? rotRad : rotRad + <f32>(Math.PI * 0.5);
  const dx = Mathf.cos(angle) * halfLen;
  const dz = Mathf.sin(angle) * halfLen;
  addRibbonInternal(b, cx - dx, cz - dz, cx + dx, cz + dz, yCenter, w, thickness, 1, capSegs);
}

/**
 * Batch traces: input per trace = [x0, z0, x1, z1, width, yCenter] (6 f32s).
 */
export function pcb_batch_traces(
  b: i32,
  ptr: usize,
  count: i32,
  thickness: f32,
  withEndcaps: i32,
  capSegs: i32,
): void {
  for (let i = 0; i < count; i++) {
    const off = ptr + (<usize>(i * 6) << 2);
    addRibbonInternal(
      b,
      load<f32>(off), load<f32>(off, 4),
      load<f32>(off, 8), load<f32>(off, 12),
      load<f32>(off, 20), load<f32>(off, 16),
      thickness, withEndcaps, capSegs,
    );
  }
}

/**
 * Batch graphic lines: input per line = [x0, z0, x1, z1, width, yCenter, bucketId] (7 f32s).
 */
export function pcb_batch_lines(
  ptr: usize,
  count: i32,
  thickness: f32,
  capSegs: i32,
): void {
  for (let i = 0; i < count; i++) {
    const off = ptr + (<usize>(i * 7) << 2);
    addRibbonInternal(
      <i32>load<f32>(off, 24),
      load<f32>(off), load<f32>(off, 4),
      load<f32>(off, 8), load<f32>(off, 12),
      load<f32>(off, 20), load<f32>(off, 16),
      thickness, 0, capSegs,
    );
  }
}

/**
 * Batch vias: input per via = [vx, vz, outerR, drillR] (4 f32s).
 */
export function pcb_batch_vias(
  goldBucket: i32,
  holeBucket: i32,
  ptr: usize,
  count: i32,
  botY: f32,
  topY: f32,
  padThick: f32,
  outerSegs: i32,
  holeSegs: i32,
): void {
  const halfP: f32 = padThick * 0.5;
  const holeExt: f32 = padThick * 0.65;
  for (let i = 0; i < count; i++) {
    const off = ptr + (<usize>(i * 4) << 2);
    const vx = load<f32>(off);
    const vz = load<f32>(off, 4);
    const outerR = load<f32>(off, 8);
    const drillR = load<f32>(off, 12);
    cad_add_frustum_segment(goldBucket, vx, botY - halfP, vz, vx, topY + halfP, vz, outerR, outerR, outerSegs, 3);
    cad_add_frustum_segment(holeBucket, vx, botY - holeExt, vz, vx, topY + holeExt, vz, drillR, drillR, holeSegs, 3);
  }
}

/**
 * Batch pads: input per pad = 10 f32s:
 * [px, pz, pw, ph, drillR, rotRad, shapeCode, isThru, layerSide, coneH]
 */
export function pcb_batch_pads(
  goldBucket: i32,
  holeBucket: i32,
  solderBucket: i32,
  ptr: usize,
  count: i32,
  botY: f32,
  topY: f32,
  padThick: f32,
  padSegs: i32,
  holeSegs: i32,
  filletSegs: i32,
): void {
  const capSegs = padSegs >> 1;
  const holeExt: f32 = padThick * 0.8;
  const topYc: f32 = topY + padThick * 0.45;
  const botYc: f32 = botY - padThick * 0.45;
  for (let i = 0; i < count; i++) {
    const off = ptr + (<usize>(i * 10) << 2);
    const px = load<f32>(off);
    const pz = load<f32>(off, 4);
    const pw = load<f32>(off, 8);
    const ph = load<f32>(off, 12);
    const drillR = load<f32>(off, 16);
    const rotRad = load<f32>(off, 20);
    const shapeCode = <i32>load<f32>(off, 24);
    const isThru = load<f32>(off, 28) != 0.0;
    const isTopSide = load<f32>(off, 32) >= 0.0;
    const coneH = load<f32>(off, 36);
    const rPad = (pw > ph ? pw : ph) * 0.5;
    const halfRot = rotRad * 0.5;
    const qy = -Mathf.sin(halfRot);
    const qw = Mathf.cos(halfRot);

    if (isThru) {
      if (shapeCode == 0) {
        cad_add_frustum_segment(goldBucket, px, botY - padThick * 0.55, pz, px, topY + padThick * 0.55, pz, rPad, rPad, padSegs, 3);
      } else if (shapeCode == 2) {
        addOvalPadInternal(goldBucket, px, topYc, pz, pw, ph, rotRad, padThick, capSegs);
        addOvalPadInternal(goldBucket, px, botYc, pz, pw, ph, rotRad, padThick, capSegs);
      } else {
        cad_add_oriented_box(goldBucket, px, topYc, pz, pw * 0.5, padThick * 0.5, ph * 0.5, 0.0, qy, 0.0, qw);
        cad_add_oriented_box(goldBucket, px, botYc, pz, pw * 0.5, padThick * 0.5, ph * 0.5, 0.0, qy, 0.0, qw);
      }
      if (coneH > 1e-5) {
        cad_add_frustum_segment(solderBucket, px, topY + padThick * 0.4, pz, px, topY + padThick * 0.4 + coneH, pz, rPad * 0.84, rPad * 0.22, filletSegs, 3);
        cad_add_frustum_segment(solderBucket, px, botY - padThick * 0.4 - coneH * 0.8, pz, px, botY - padThick * 0.4, pz, rPad * 0.22, rPad * 0.82, filletSegs, 3);
      } else if (drillR > 1e-4) {
        cad_add_frustum_segment(holeBucket, px, botY - holeExt, pz, px, topY + holeExt, pz, drillR, drillR, holeSegs, 3);
      }
    } else {
      const yc = isTopSide ? topYc : botYc;
      if (shapeCode == 0) {
        cad_add_frustum_segment(goldBucket, px, yc - padThick * 0.5, pz, px, yc + padThick * 0.5, pz, rPad, rPad, padSegs, 3);
      } else if (shapeCode == 2) {
        addOvalPadInternal(goldBucket, px, yc, pz, pw, ph, rotRad, padThick, capSegs);
      } else {
        cad_add_oriented_box(goldBucket, px, yc, pz, pw * 0.5, padThick * 0.5, ph * 0.5, 0.0, qy, 0.0, qw);
      }
    }
  }
}
