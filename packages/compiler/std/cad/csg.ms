// SPDX-License-Identifier: AGPL-3.0-or-later
// Constructive Solid Geometry (CSG) Signed Distance Field (SDF) Tape, Dual Surface Nets Mesher, & OBJ/Binary-STL Exporters.

import { stdAlloc, stdScratchAlloc, scratchMark, scratchReset } from "../alloc/arena";
import { floorF64 } from "../math/ad/dual-unboxed";
import { clampF64, fabs, fmax, fmin, sqrtF64 } from "../math/elementary";
import { StdBuf as Buf, stdBufByte, stdBufI32, stdBufU32 } from "../text/buf";

export enum SdfOp {
  Box = 0,
  Sphere = 1,
  Cylinder = 2,
  Cone = 3,
  Torus = 4,
  Union = 5,
  Subtract = 6,
  Intersect = 7,
  SmoothUnion = 8,
  Translate = 9,
  Scale = 10,
}

export struct SdfTape {
  op: ptr<i32>;
  left: ptr<i32>;
  right: ptr<i32>;
  p0: ptr<f64>;
  p1: ptr<f64>;
  p2: ptr<f64>;
  count: i32;
  cap: i32;
}

export struct TriMesh {
  vx: ptr<f64>;
  vy: ptr<f64>;
  vz: ptr<f64>;
  i0: ptr<i32>;
  i1: ptr<i32>;
  i2: ptr<i32>;
  vertCount: i32;
  triCount: i32;
  vCap: i32;
  tCap: i32;
}

@inline
function copyI32Arr(dst: ptr<i32>, src: ptr<i32>, n: i32): void {
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = src[i];
  }
}

@inline
function copyF64Arr(dst: ptr<f64>, src: ptr<f64>, n: i32): void {
  for (let i: i32 = 0; i < n; i += 1) {
    dst[i] = src[i];
  }
}

@unsafe
function emitCStr(out: ptr<Buf>, s: ptr<u8>): void {
  if ((out as usize) == 0 || (s as usize) == 0) return;
  let i: i32 = 0;
  while (true) {
    let ch: i32 = load<u8>((s as usize) + (i as usize)) as i32;
    if (ch == 0) break;
    stdBufByte(out as usize, ch);
    i += 1;
  }
}

@unsafe
function emitF64Text(out: ptr<Buf>, val: f64): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    emitCStr(out, "0.0" as ptr<u8>);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    if (v > -1.0e-12) {
      emitCStr(out, "0.0" as ptr<u8>);
      return;
    }
    stdBufByte(out as usize, 45);
    v = -v;
  }
  if (v < 1.0e-12) {
    emitCStr(out, "0.0" as ptr<u8>);
    return;
  }
  if (v >= 1.0e12 || v < 1.0e-5) {
    let exp: i32 = 0;
    let m: f64 = v;
    while (m >= 10.0 && exp < 320) { m = m * 0.1; exp += 1; }
    while (m < 1.0 && exp > -320) { m = m * 10.0; exp -= 1; }
    let rounded: f64 = m + 0.5e-6;
    if (rounded >= 10.0) { rounded = rounded * 0.1; exp += 1; }
    let lead: i32 = floorF64(rounded) as i32;
    stdBufI32(out as usize, lead);
    stdBufByte(out as usize, 46);
    let fPart: i32 = floorF64((rounded - (lead as f64)) * 1000000.0) as i32;
    if (fPart <= 0) {
      stdBufByte(out as usize, 48);
    } else {
      if (fPart > 999999) fPart = 999999;
      let div: i32 = 100000;
      while (div >= 1) {
        stdBufByte(out as usize, 48 + ((fPart / div) % 10));
        if (fPart % div == 0) break;
        div = div / 10;
      }
    }
    stdBufByte(out as usize, 101);
    if (exp < 0) {
      stdBufByte(out as usize, 45);
      exp = -exp;
    } else {
      stdBufByte(out as usize, 43);
    }
    stdBufI32(out as usize, exp);
    return;
  }
  let rounded: f64 = v + 0.5e-6;
  let intP: i64 = floorF64(rounded) as i64;
  let fScaled: i32 = floorF64((rounded - (intP as f64)) * 1000000.0) as i32;
  if (fScaled < 0) fScaled = 0;
  if (fScaled > 999999) fScaled = 999999;
  if (intP == (0i64)) {
    stdBufByte(out as usize, 48);
  } else {
    let mark: usize = scratchMark();
    let tmp: ptr<u8> = stdScratchAlloc(24) as ptr<u8>;
    let k: i32 = 0;
    let n: i64 = intP;
    while (n > (0i64)) {
      tmp[k] = (48 + ((n % (10i64)) as i32)) as u8;
      k += 1;
      n = n / (10i64);
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(out as usize, tmp[k] as i32);
    }
    scratchReset(mark);
  }
  stdBufByte(out as usize, 46);
  if (fScaled <= 0) {
    stdBufByte(out as usize, 48);
    return;
  }
  let div: i32 = 100000;
  while (div >= 1) {
    stdBufByte(out as usize, 48 + ((fScaled / div) % 10));
    if (fScaled % div == 0) break;
    div = div / 10;
  }
}

export function sdfTapeNew(cap: i32): usize {
  let c: i32 = cap if cap > 0 else 32;
  let tp: usize = stdAlloc(sizeof(SdfTape));
  if (tp == 0) return 0;
  let t: SdfTape = (tp as SdfTape);
  t.cap = c;
  t.count = 0;
  t.op = stdAlloc(c * 4) as ptr<i32>;
  t.left = stdAlloc(c * 4) as ptr<i32>;
  t.right = stdAlloc(c * 4) as ptr<i32>;
  t.p0 = stdAlloc(c * 8) as ptr<f64>;
  t.p1 = stdAlloc(c * 8) as ptr<f64>;
  t.p2 = stdAlloc(c * 8) as ptr<f64>;
  return tp;
}

function sdfTapeEnsure(t: SdfTape): void {
  if (t.count < t.cap) return;
  let oldCap: i32 = t.cap;
  let nc: i32 = oldCap * 2;
  let nop: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nleft: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nright: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let np0: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let np1: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  let np2: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
  copyI32Arr(nop, t.op, oldCap);
  copyI32Arr(nleft, t.left, oldCap);
  copyI32Arr(nright, t.right, oldCap);
  copyF64Arr(np0, t.p0, oldCap);
  copyF64Arr(np1, t.p1, oldCap);
  copyF64Arr(np2, t.p2, oldCap);
  t.op = nop;
  t.left = nleft;
  t.right = nright;
  t.p0 = np0;
  t.p1 = np1;
  t.p2 = np2;
  t.cap = nc;
}

function sdfPushRaw(
  tp: usize,
  op: SdfOp,
  left: i32,
  right: i32,
  p0: f64,
  p1: f64,
  p2: f64
): i32 {
  if (tp == 0) return -1;
  let t: SdfTape = (tp as SdfTape);
  sdfTapeEnsure(t);
  let id: i32 = t.count;
  t.op[id] = op as i32;
  t.left[id] = left;
  t.right[id] = right;
  t.p0[id] = p0;
  t.p1[id] = p1;
  t.p2[id] = p2;
  t.count = id + 1;
  return id;
}

export function sdfPushBox(t: usize, hx: f64, hy: f64, hz: f64): i32 {
  return sdfPushRaw(t, SdfOp.Box, -1, -1, fabs(hx), fabs(hy), fabs(hz));
}

export function sdfPushSphere(t: usize, r: f64): i32 {
  return sdfPushRaw(t, SdfOp.Sphere, -1, -1, fabs(r), 0.0, 0.0);
}

export function sdfPushCylinder(t: usize, r: f64, h: f64): i32 {
  return sdfPushRaw(t, SdfOp.Cylinder, -1, -1, fabs(r), fabs(h), 0.0);
}

export function sdfPushCone(t: usize, r: f64, h: f64): i32 {
  return sdfPushRaw(t, SdfOp.Cone, -1, -1, fabs(r), fabs(h), 0.0);
}

export function sdfPushTorus(t: usize, R: f64, r: f64): i32 {
  return sdfPushRaw(t, SdfOp.Torus, -1, -1, fabs(R), fabs(r), 0.0);
}

export function sdfPushBool(t: usize, op: SdfOp, left: i32, right: i32, k: f64): i32 {
  return sdfPushRaw(t, op, left, right, k, 0.0, 0.0);
}

export function sdfPushTransform(t: usize, op: SdfOp, child: i32, x: f64, y: f64, z: f64): i32 {
  return sdfPushRaw(t, op, child, -1, x, y, z);
}

function sdfEvalNode(t: SdfTape, nodeId: i32, x: f64, y: f64, z: f64): f64 {
  if (nodeId < 0 || nodeId >= t.count) return 1.0e30;
  let opKind: i32 = t.op[nodeId];
  switch (opKind) {
    0 => {
      // SdfOp.Box
      let qx: f64 = fabs(x) - t.p0[nodeId];
      let qy: f64 = fabs(y) - t.p1[nodeId];
      let qz: f64 = fabs(z) - t.p2[nodeId];
      let ox: f64 = qx if qx > 0.0 else 0.0;
      let oy: f64 = qy if qy > 0.0 else 0.0;
      let oz: f64 = qz if qz > 0.0 else 0.0;
      let outD: f64 = sqrtF64(ox * ox + oy * oy + oz * oz);
      let inD: f64 = fmin(fmax(qx, fmax(qy, qz)), 0.0);
      return outD + inD;
    },
    1 => {
      // SdfOp.Sphere
      return sqrtF64(x * x + y * y + z * z) - t.p0[nodeId];
    },
    2 => {
      // SdfOp.Cylinder
      let dx: f64 = sqrtF64(x * x + z * z) - t.p0[nodeId];
      let dy: f64 = fabs(y) - 0.5 * t.p1[nodeId];
      let ox: f64 = dx if dx > 0.0 else 0.0;
      let oy: f64 = dy if dy > 0.0 else 0.0;
      return fmin(fmax(dx, dy), 0.0) + sqrtF64(ox * ox + oy * oy);
    },
    3 => {
      // SdfOp.Cone
      let r: f64 = t.p0[nodeId];
      let hh: f64 = 0.5 * t.p1[nodeId];
      if (hh <= 1.0e-12) {
        let qx0: f64 = sqrtF64(x * x + z * z);
        let dx0: f64 = qx0 - r if qx0 > r else 0.0;
        return sqrtF64(dx0 * dx0 + y * y);
      }
      let qx: f64 = sqrtF64(x * x + z * z);
      let qy: f64 = y;
      let rLim: f64 = r if qy < 0.0 else 0.0;
      let cax: f64 = qx - (qx if qx < rLim else rLim);
      let cay: f64 = fabs(qy) - hh;
      let k2x: f64 = -r;
      let k2y: f64 = 2.0 * hh;
      let dotK2: f64 = k2x * k2x + k2y * k2y;
      let proj: f64 = ((-qx) * k2x + (hh - qy) * k2y) / dotK2;
      let tc: f64 = clampF64(proj, 0.0, 1.0);
      let cbx: f64 = qx + k2x * tc;
      let cby: f64 = qy - hh + k2y * tc;
      let s: f64 = -1.0 if (cbx < 0.0 && cay < 0.0) else 1.0;
      let d2a: f64 = cax * cax + cay * cay;
      let d2b: f64 = cbx * cbx + cby * cby;
      return s * sqrtF64(fmin(d2a, d2b));
    },
    4 => {
      // SdfOp.Torus
      let qx: f64 = sqrtF64(x * x + z * z) - t.p0[nodeId];
      return sqrtF64(qx * qx + y * y) - t.p1[nodeId];
    },
    5 => {
      // SdfOp.Union
      let d1: f64 = sdfEvalNode(t, t.left[nodeId], x, y, z);
      let d2: f64 = sdfEvalNode(t, t.right[nodeId], x, y, z);
      return fmin(d1, d2);
    },
    6 => {
      // SdfOp.Subtract
      let d1: f64 = sdfEvalNode(t, t.left[nodeId], x, y, z);
      let d2: f64 = sdfEvalNode(t, t.right[nodeId], x, y, z);
      return fmax(d1, -d2);
    },
    7 => {
      // SdfOp.Intersect
      let d1: f64 = sdfEvalNode(t, t.left[nodeId], x, y, z);
      let d2: f64 = sdfEvalNode(t, t.right[nodeId], x, y, z);
      return fmax(d1, d2);
    },
    8 => {
      // SdfOp.SmoothUnion
      let d1: f64 = sdfEvalNode(t, t.left[nodeId], x, y, z);
      let d2: f64 = sdfEvalNode(t, t.right[nodeId], x, y, z);
      let k: f64 = t.p0[nodeId];
      if (k <= 1.0e-12) return fmin(d1, d2);
      let h: f64 = clampF64(0.5 + (0.5 * (d2 - d1)) / k, 0.0, 1.0);
      return d2 * (1.0 - h) + d1 * h - k * h * (1.0 - h);
    },
    9 => {
      // SdfOp.Translate
      return sdfEvalNode(
        t,
        t.left[nodeId],
        x - t.p0[nodeId],
        y - t.p1[nodeId],
        z - t.p2[nodeId]
      );
    },
    10 => {
      // SdfOp.Scale
      let sx: f64 = fabs(t.p0[nodeId]);
      let sy: f64 = fabs(t.p1[nodeId]);
      let sz: f64 = fabs(t.p2[nodeId]);
      if (sx < 1.0e-12) sx = 1.0e-12;
      if (sy < 1.0e-12) sy = 1.0e-12;
      if (sz < 1.0e-12) sz = 1.0e-12;
      let minS: f64 = fmin(sx, fmin(sy, sz));
      return sdfEvalNode(t, t.left[nodeId], x / sx, y / sy, z / sz) * minS;
    },
    _ => {
      return 1.0e30;
    }
  }
}

export function sdfEval(t: usize, rootId: i32, x: f64, y: f64, z: f64): f64 {
  if (t == 0) return 1.0e30;
  return sdfEvalNode((t as SdfTape), rootId, x, y, z);
}

export function sdfGrad(
  t: usize,
  rootId: i32,
  x: f64,
  y: f64,
  z: f64,
  gx: ptr<f64>,
  gy: ptr<f64>,
  gz: ptr<f64>
): void {
  if (t == 0) return;
  let tape: SdfTape = (t as SdfTape);
  let eps: f64 = 1.0e-5;
  let inv4e: f64 = 1.0 / (4.0 * eps);
  let d0: f64 = sdfEvalNode(tape, rootId, x + eps, y - eps, z - eps);
  let d1: f64 = sdfEvalNode(tape, rootId, x - eps, y - eps, z + eps);
  let d2: f64 = sdfEvalNode(tape, rootId, x - eps, y + eps, z - eps);
  let d3: f64 = sdfEvalNode(tape, rootId, x + eps, y + eps, z + eps);
  if ((gx as usize) != 0) gx[0] = (d0 - d1 - d2 + d3) * inv4e;
  if ((gy as usize) != 0) gy[0] = (-d0 - d1 + d2 + d3) * inv4e;
  if ((gz as usize) != 0) gz[0] = (-d0 + d1 - d2 + d3) * inv4e;
}

function triMeshNew(vCapIn: i32, tCapIn: i32): usize {
  let vc: i32 = vCapIn if vCapIn > 16 else 64;
  let tc: i32 = tCapIn if tCapIn > 16 else 128;
  let mp: usize = stdAlloc(sizeof(TriMesh));
  if (mp == 0) return 0;
  let m: TriMesh = (mp as TriMesh);
  m.vCap = vc;
  m.tCap = tc;
  m.vertCount = 0;
  m.triCount = 0;
  m.vx = stdAlloc(vc * 8) as ptr<f64>;
  m.vy = stdAlloc(vc * 8) as ptr<f64>;
  m.vz = stdAlloc(vc * 8) as ptr<f64>;
  m.i0 = stdAlloc(tc * 4) as ptr<i32>;
  m.i1 = stdAlloc(tc * 4) as ptr<i32>;
  m.i2 = stdAlloc(tc * 4) as ptr<i32>;
  return mp;
}

function triMeshAddVert(m: TriMesh, x: f64, y: f64, z: f64): i32 {
  if (m.vertCount >= m.vCap) {
    let oldCap: i32 = m.vCap;
    let nc: i32 = oldCap * 2;
    let nvx: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nvy: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nvz: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    copyF64Arr(nvx, m.vx, oldCap);
    copyF64Arr(nvy, m.vy, oldCap);
    copyF64Arr(nvz, m.vz, oldCap);
    m.vx = nvx;
    m.vy = nvy;
    m.vz = nvz;
    m.vCap = nc;
  }
  let idx: i32 = m.vertCount;
  m.vx[idx] = x;
  m.vy[idx] = y;
  m.vz[idx] = z;
  m.vertCount = idx + 1;
  return idx;
}

function triMeshAddTri(m: TriMesh, a: i32, b: i32, c: i32): void {
  if (a < 0 || b < 0 || c < 0) return;
  if (m.triCount >= m.tCap) {
    let oldCap: i32 = m.tCap;
    let nc: i32 = oldCap * 2;
    let ni0: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ni1: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let ni2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    copyI32Arr(ni0, m.i0, oldCap);
    copyI32Arr(ni1, m.i1, oldCap);
    copyI32Arr(ni2, m.i2, oldCap);
    m.i0 = ni0;
    m.i1 = ni1;
    m.i2 = ni2;
    m.tCap = nc;
  }
  let idx: i32 = m.triCount;
  m.i0[idx] = a;
  m.i1[idx] = b;
  m.i2[idx] = c;
  m.triCount = idx + 1;
}

@inline
function gridIdx(ix: i32, iy: i32, iz: i32, np: i32): i32 {
  return (iz * np + iy) * np + ix;
}

@inline
function cellIdx(cx: i32, cy: i32, cz: i32, res: i32): i32 {
  return (cz * res + cy) * res + cx;
}

// Surface Nets dual-cell SDF mesher
export function sdfExtractMesh(t: usize, rootId: i32, minB: f64, maxB: f64, resIn: i32): usize {
  if (t == 0) return 0;
  let tape: SdfTape = (t as SdfTape);
  let res: i32 = resIn if resIn >= 2 else 2;
  let lo: f64 = fmin(minB, maxB);
  let hi: f64 = fmax(minB, maxB);
  let span: f64 = hi - lo;
  if (span <= 1.0e-12) return triMeshNew(16, 16);
  let step: f64 = span / (res as f64);
  let np: i32 = res + 1;

  let mark: usize = scratchMark();
  let vals: ptr<f64> = stdScratchAlloc(np * np * np * 8) as ptr<f64>;
  let cellVert: ptr<i32> = stdScratchAlloc(res * res * res * 4) as ptr<i32>;
  let gradTmp: ptr<f64> = stdScratchAlloc(24) as ptr<f64>;

  // Sample SDF on (res+1)^3 grid
  for (let iz: i32 = 0; iz < np; iz += 1) {
    let z: f64 = lo + (iz as f64) * step;
    for (let iy: i32 = 0; iy < np; iy += 1) {
      let y: f64 = lo + (iy as f64) * step;
      let rowBase: i32 = (iz * np + iy) * np;
      for (let ix: i32 = 0; ix < np; ix += 1) {
        let x: f64 = lo + (ix as f64) * step;
        vals[rowBase + ix] = sdfEvalNode(tape, rootId, x, y, z);
      }
    }
  }

  let estVerts: i32 = res * res * 4;
  let mp: usize = triMeshNew(estVerts, estVerts * 2);
  let mesh: TriMesh = (mp as TriMesh);

  // Place one dual vertex per active cell
  for (let cz: i32 = 0; cz < res; cz += 1) {
    let z0: f64 = lo + (cz as f64) * step;
    for (let cy: i32 = 0; cy < res; cy += 1) {
      let y0: f64 = lo + (cy as f64) * step;
      for (let cx: i32 = 0; cx < res; cx += 1) {
        let x0: f64 = lo + (cx as f64) * step;
        let cId: i32 = cellIdx(cx, cy, cz, res);

        let v000: f64 = vals[gridIdx(cx, cy, cz, np)];
        let v100: f64 = vals[gridIdx(cx + 1, cy, cz, np)];
        let v010: f64 = vals[gridIdx(cx, cy + 1, cz, np)];
        let v110: f64 = vals[gridIdx(cx + 1, cy + 1, cz, np)];
        let v001: f64 = vals[gridIdx(cx, cy, cz + 1, np)];
        let v101: f64 = vals[gridIdx(cx + 1, cy, cz + 1, np)];
        let v011: f64 = vals[gridIdx(cx, cy + 1, cz + 1, np)];
        let v111: f64 = vals[gridIdx(cx + 1, cy + 1, cz + 1, np)];

        let hasIn: bool = (
          v000 <= 0.0 || v100 <= 0.0 || v010 <= 0.0 || v110 <= 0.0 ||
          v001 <= 0.0 || v101 <= 0.0 || v011 <= 0.0 || v111 <= 0.0
        );
        let hasOut: bool = (
          v000 > 0.0 || v100 > 0.0 || v010 > 0.0 || v110 > 0.0 ||
          v001 > 0.0 || v101 > 0.0 || v011 > 0.0 || v111 > 0.0
        );

        if (!hasIn || !hasOut) {
          cellVert[cId] = -1;
          continue;
        }

        let sx: f64 = 0.0;
        let sy: f64 = 0.0;
        let sz: f64 = 0.0;
        let ec: i32 = 0;

        // 4 X-edges
        if ((v000 <= 0.0) != (v100 <= 0.0)) {
          let u: f64 = v000 / (v000 - v100);
          sx += u; ec += 1;
        }
        if ((v010 <= 0.0) != (v110 <= 0.0)) {
          let u: f64 = v010 / (v010 - v110);
          sx += u; sy += 1.0; ec += 1;
        }
        if ((v001 <= 0.0) != (v101 <= 0.0)) {
          let u: f64 = v001 / (v001 - v101);
          sx += u; sz += 1.0; ec += 1;
        }
        if ((v011 <= 0.0) != (v111 <= 0.0)) {
          let u: f64 = v011 / (v011 - v111);
          sx += u; sy += 1.0; sz += 1.0; ec += 1;
        }

        // 4 Y-edges
        if ((v000 <= 0.0) != (v010 <= 0.0)) {
          let u: f64 = v000 / (v000 - v010);
          sy += u; ec += 1;
        }
        if ((v100 <= 0.0) != (v110 <= 0.0)) {
          let u: f64 = v100 / (v100 - v110);
          sx += 1.0; sy += u; ec += 1;
        }
        if ((v001 <= 0.0) != (v011 <= 0.0)) {
          let u: f64 = v001 / (v001 - v011);
          sy += u; sz += 1.0; ec += 1;
        }
        if ((v101 <= 0.0) != (v111 <= 0.0)) {
          let u: f64 = v101 / (v101 - v111);
          sx += 1.0; sy += u; sz += 1.0; ec += 1;
        }

        // 4 Z-edges
        if ((v000 <= 0.0) != (v001 <= 0.0)) {
          let u: f64 = v000 / (v000 - v001);
          sz += u; ec += 1;
        }
        if ((v100 <= 0.0) != (v101 <= 0.0)) {
          let u: f64 = v100 / (v100 - v101);
          sx += 1.0; sz += u; ec += 1;
        }
        if ((v010 <= 0.0) != (v011 <= 0.0)) {
          let u: f64 = v010 / (v010 - v011);
          sy += 1.0; sz += u; ec += 1;
        }
        if ((v110 <= 0.0) != (v111 <= 0.0)) {
          let u: f64 = v110 / (v110 - v111);
          sx += 1.0; sy += 1.0; sz += u; ec += 1;
        }

        let invEc: f64 = (1.0 / (ec as f64)) if ec > 0 else 0.5;
        let px: f64 = x0 + (sx * invEc if ec > 0 else 0.5) * step;
        let py: f64 = y0 + (sy * invEc if ec > 0 else 0.5) * step;
        let pz: f64 = z0 + (sz * invEc if ec > 0 else 0.5) * step;

        // 1 Newton projection step onto SDF=0, clamped inside cell
        let fv: f64 = sdfEvalNode(tape, rootId, px, py, pz);
        sdfGrad(t, rootId, px, py, pz, gradTmp, (gradTmp as usize + 8) as ptr<f64>, (gradTmp as usize + 16) as ptr<f64>);
        let gx: f64 = gradTmp[0];
        let gy: f64 = gradTmp[1];
        let gz: f64 = gradTmp[2];
        let g2: f64 = gx * gx + gy * gy + gz * gz;
        if (g2 > 1.0e-12) {
          let sFac: f64 = fv / g2;
          px = clampF64(px - gx * sFac, x0, x0 + step);
          py = clampF64(py - gy * sFac, y0, y0 + step);
          pz = clampF64(pz - gz * sFac, z0, z0 + step);
        }

        cellVert[cId] = triMeshAddVert(mesh, px, py, pz);
      }
    }
  }

  // Emit quads on sign-changing interior X, Y, Z edges
  for (let iz: i32 = 1; iz < res; iz += 1) {
    for (let iy: i32 = 1; iy < res; iy += 1) {
      for (let ix: i32 = 0; ix < res; ix += 1) {
        let a: f64 = vals[gridIdx(ix, iy, iz, np)];
        let b: f64 = vals[gridIdx(ix + 1, iy, iz, np)];
        if ((a <= 0.0) != (b <= 0.0)) {
          let c0: i32 = cellVert[cellIdx(ix, iy - 1, iz - 1, res)];
          let c1: i32 = cellVert[cellIdx(ix, iy, iz - 1, res)];
          let c2: i32 = cellVert[cellIdx(ix, iy, iz, res)];
          let c3: i32 = cellVert[cellIdx(ix, iy - 1, iz, res)];
          if (a <= 0.0) {
            triMeshAddTri(mesh, c0, c1, c2);
            triMeshAddTri(mesh, c0, c2, c3);
          } else {
            triMeshAddTri(mesh, c0, c3, c2);
            triMeshAddTri(mesh, c0, c2, c1);
          }
        }
      }
    }
  }

  for (let iz: i32 = 1; iz < res; iz += 1) {
    for (let iy: i32 = 0; iy < res; iy += 1) {
      for (let ix: i32 = 1; ix < res; ix += 1) {
        let a: f64 = vals[gridIdx(ix, iy, iz, np)];
        let b: f64 = vals[gridIdx(ix, iy + 1, iz, np)];
        if ((a <= 0.0) != (b <= 0.0)) {
          let c0: i32 = cellVert[cellIdx(ix - 1, iy, iz - 1, res)];
          let c1: i32 = cellVert[cellIdx(ix - 1, iy, iz, res)];
          let c2: i32 = cellVert[cellIdx(ix, iy, iz, res)];
          let c3: i32 = cellVert[cellIdx(ix, iy, iz - 1, res)];
          if (a <= 0.0) {
            triMeshAddTri(mesh, c0, c1, c2);
            triMeshAddTri(mesh, c0, c2, c3);
          } else {
            triMeshAddTri(mesh, c0, c3, c2);
            triMeshAddTri(mesh, c0, c2, c1);
          }
        }
      }
    }
  }

  for (let iz: i32 = 0; iz < res; iz += 1) {
    for (let iy: i32 = 1; iy < res; iy += 1) {
      for (let ix: i32 = 1; ix < res; ix += 1) {
        let a: f64 = vals[gridIdx(ix, iy, iz, np)];
        let b: f64 = vals[gridIdx(ix, iy, iz + 1, np)];
        if ((a <= 0.0) != (b <= 0.0)) {
          let c0: i32 = cellVert[cellIdx(ix - 1, iy - 1, iz, res)];
          let c1: i32 = cellVert[cellIdx(ix, iy - 1, iz, res)];
          let c2: i32 = cellVert[cellIdx(ix, iy, iz, res)];
          let c3: i32 = cellVert[cellIdx(ix - 1, iy, iz, res)];
          if (a <= 0.0) {
            triMeshAddTri(mesh, c0, c1, c2);
            triMeshAddTri(mesh, c0, c2, c3);
          } else {
            triMeshAddTri(mesh, c0, c3, c2);
            triMeshAddTri(mesh, c0, c2, c1);
          }
        }
      }
    }
  }

  scratchReset(mark);
  return mp;
}

@unsafe
export function meshExportObj(meshPtr: usize, out: ptr<Buf>): i32 {
  if (meshPtr == 0 || (out as usize) == 0) return -1;
  let m: TriMesh = (meshPtr as TriMesh);
  emitCStr(out, "# ModelScript CAD TriMesh OBJ" as ptr<u8>);
  stdBufByte(out as usize, 10);

  for (let i: i32 = 0; i < m.vertCount; i += 1) {
    emitCStr(out, "v " as ptr<u8>);
    emitF64Text(out, m.vx[i]);
    stdBufByte(out as usize, 32);
    emitF64Text(out, m.vy[i]);
    stdBufByte(out as usize, 32);
    emitF64Text(out, m.vz[i]);
    stdBufByte(out as usize, 10);
  }

  for (let t: i32 = 0; t < m.triCount; t += 1) {
    emitCStr(out, "f " as ptr<u8>);
    stdBufI32(out as usize, m.i0[t] + 1);
    stdBufByte(out as usize, 32);
    stdBufI32(out as usize, m.i1[t] + 1);
    stdBufByte(out as usize, 32);
    stdBufI32(out as usize, m.i2[t] + 1);
    stdBufByte(out as usize, 10);
  }
  return 0;
}

@inline
function emitF32Le(outPtr: usize, tmpPtr: usize, val: f64): void {
  store<f32>(tmpPtr, val as f32);
  stdBufU32(outPtr, load<i32>(tmpPtr));
}

@unsafe
export function meshExportStlBinary(meshPtr: usize, out: ptr<Buf>): i32 {
  if (meshPtr == 0 || (out as usize) == 0) return -1;
  let m: TriMesh = (meshPtr as TriMesh);
  let outPtr: usize = out as usize;

  // 80-byte binary STL header
  let hdr: ptr<u8> = "ModelScript CAD Binary STL" as ptr<u8>;
  let hdrLen: i32 = 26;
  for (let i: i32 = 0; i < 80; i += 1) {
    if (i < hdrLen) {
      stdBufByte(outPtr, load<u8>((hdr as usize) + (i as usize)) as i32);
    } else {
      stdBufByte(outPtr, 0);
    }
  }

  // 4-byte LE triangle count
  stdBufU32(outPtr, m.triCount);

  let mark: usize = scratchMark();
  let tmpPtr: usize = stdScratchAlloc(8);

  for (let t: i32 = 0; t < m.triCount; t += 1) {
    let a: i32 = m.i0[t];
    let b: i32 = m.i1[t];
    let c: i32 = m.i2[t];

    let ax: f64 = m.vx[a]; let ay: f64 = m.vy[a]; let az: f64 = m.vz[a];
    let bx: f64 = m.vx[b]; let by: f64 = m.vy[b]; let bz: f64 = m.vz[b];
    let cx: f64 = m.vx[c]; let cy: f64 = m.vy[c]; let cz: f64 = m.vz[c];

    let e1x: f64 = bx - ax; let e1y: f64 = by - ay; let e1z: f64 = bz - az;
    let e2x: f64 = cx - ax; let e2y: f64 = cy - ay; let e2z: f64 = cz - az;
    let nx: f64 = e1y * e2z - e1z * e2y;
    let ny: f64 = e1z * e2x - e1x * e2z;
    let nz: f64 = e1x * e2y - e1y * e2x;
    let nLen: f64 = sqrtF64(nx * nx + ny * ny + nz * nz);
    if (nLen > 1.0e-18) {
      let invN: f64 = 1.0 / nLen;
      nx = nx * invN;
      ny = ny * invN;
      nz = nz * invN;
    } else {
      nx = 0.0;
      ny = 0.0;
      nz = 1.0;
    }

    emitF32Le(outPtr, tmpPtr, nx);
    emitF32Le(outPtr, tmpPtr, ny);
    emitF32Le(outPtr, tmpPtr, nz);

    emitF32Le(outPtr, tmpPtr, ax);
    emitF32Le(outPtr, tmpPtr, ay);
    emitF32Le(outPtr, tmpPtr, az);

    emitF32Le(outPtr, tmpPtr, bx);
    emitF32Le(outPtr, tmpPtr, by);
    emitF32Le(outPtr, tmpPtr, bz);

    emitF32Le(outPtr, tmpPtr, cx);
    emitF32Le(outPtr, tmpPtr, cy);
    emitF32Le(outPtr, tmpPtr, cz);

    // 2-byte attribute byte count = 0
    stdBufByte(outPtr, 0);
    stdBufByte(outPtr, 0);
  }

  scratchReset(mark);
  return 0;
}
