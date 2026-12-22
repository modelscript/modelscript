// SPDX-License-Identifier: AGPL-3.0-or-later
// Constructive Solid Geometry (CSG) Signed Distance Field (SDF) Tape, Dual Surface Nets Mesher, & OBJ/Binary-STL Exporters.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { copyBytes } from "../mem/bytes";
import { abs, floor, max, min, sqrt } from "../core/math";
import { ByteBuffer } from "../text/byte-buffer";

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

export class SdfTape {
  op: i32*;
  left: i32*;
  right: i32*;
  p0: f64*;
  p1: f64*;
  p2: f64*;
  count: i32;
  cap: i32;
}

export class TriMesh {
  vx: f64*;
  vy: f64*;
  vz: f64*;
  i0: i32*;
  i1: i32*;
  i2: i32*;
  vertCount: i32;
  triCount: i32;
  vCap: i32;
  tCap: i32;
}

function csgClampF64(x: f64, lo: f64, hi: f64): f64 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

function csgEmitF64(out: ByteBuffer, val: f64): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    out.writeString("0.0" as u8*);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    if (v > -1.0e-12) {
      out.writeString("0.0" as u8*);
      return;
    }
    out.writeByte(45);
    v = -v;
  }
  if (v < 1.0e-12) {
    out.writeString("0.0" as u8*);
    return;
  }
  if (v >= 1.0e12 || v < 1.0e-5) {
    let exp: i32 = 0;
    let m: f64 = v;
    while (m >= 10.0 && exp < 320) { m = m * 0.1; exp += 1; }
    while (m < 1.0 && exp > -320) { m = m * 10.0; exp -= 1; }
    let rounded: f64 = m + 0.5e-6;
    if (rounded >= 10.0) { rounded = rounded * 0.1; exp += 1; }
    let lead: i32 = floor(rounded) as i32;
    out.writeDecimalI32(lead);
    out.writeByte(46);
    let fPart: i32 = floor((rounded - (lead as f64)) * 1000000.0) as i32;
    if (fPart <= 0) {
      out.writeByte(48);
    } else {
      if (fPart > 999999) fPart = 999999;
      let div: i32 = 100000;
      while (div >= 1) {
        out.writeByte(48 + ((fPart / div) % 10));
        if (fPart % div == 0) break;
        div = div / 10;
      }
    }
    out.writeByte(101);
    if (exp < 0) {
      out.writeByte(45);
      exp = -exp;
    } else {
      out.writeByte(43);
    }
    out.writeDecimalI32(exp);
    return;
  }
  let rounded: f64 = v + 0.5e-6;
  let intP: i64 = floor(rounded) as i64;
  let fScaled: i32 = floor((rounded - (intP as f64)) * 1000000.0) as i32;
  if (fScaled < 0) fScaled = 0;
  if (fScaled > 999999) fScaled = 999999;
  out.writeDecimalI64(intP);
  out.writeByte(46);
  if (fScaled <= 0) {
    out.writeByte(48);
    return;
  }
  let div: i32 = 100000;
  while (div >= 1) {
    out.writeByte(48 + ((fScaled / div) % 10));
    if (fScaled % div == 0) break;
    div = div / 10;
  }
}

export function sdfTapeNew(cap: i32): SdfTape {
  let c: i32 = cap if cap > 0 else 32;
  let ci: usize = (c as usize) * 4usize;
  let cf: usize = (c as usize) * 8usize;
  let t: SdfTape = 0 as SdfTape;
  unsafe {
    t = alloc(sizeof(SdfTape)) as SdfTape;
    if ((t as usize) == 0) return 0 as SdfTape;
    t.cap = c;
    t.count = 0;
    t.op = alloc(ci) as i32*;
    t.left = alloc(ci) as i32*;
    t.right = alloc(ci) as i32*;
    t.p0 = alloc(cf) as f64*;
    t.p1 = alloc(cf) as f64*;
    t.p2 = alloc(cf) as f64*;
  }
  return t;
}

function csgTapeEnsure(t: SdfTape): void {
  if (t.count < t.cap) return;
  let oldCap: i32 = t.cap;
  let nc: i32 = oldCap * 2;
  let oldI: usize = (oldCap as usize) * 4usize;
  let oldF: usize = (oldCap as usize) * 8usize;
  let ni: usize = (nc as usize) * 4usize;
  let nf: usize = (nc as usize) * 8usize;
  unsafe {
    let nop: i32* = alloc(ni) as i32*;
    let nleft: i32* = alloc(ni) as i32*;
    let nright: i32* = alloc(ni) as i32*;
    let np0: f64* = alloc(nf) as f64*;
    let np1: f64* = alloc(nf) as f64*;
    let np2: f64* = alloc(nf) as f64*;
    copyBytes(nop as usize, t.op as usize, oldI);
    copyBytes(nleft as usize, t.left as usize, oldI);
    copyBytes(nright as usize, t.right as usize, oldI);
    copyBytes(np0 as usize, t.p0 as usize, oldF);
    copyBytes(np1 as usize, t.p1 as usize, oldF);
    copyBytes(np2 as usize, t.p2 as usize, oldF);
    t.op = nop;
    t.left = nleft;
    t.right = nright;
    t.p0 = np0;
    t.p1 = np1;
    t.p2 = np2;
  }
  t.cap = nc;
}

function csgPushRaw(
  t: SdfTape,
  op: SdfOp,
  left: i32,
  right: i32,
  p0: f64,
  p1: f64,
  p2: f64
): i32 {
  if ((t as usize) == 0) return -1;
  csgTapeEnsure(t);
  let id: i32 = t.count;
  unsafe {
    t.op[id] = op as i32;
    t.left[id] = left;
    t.right[id] = right;
    t.p0[id] = p0;
    t.p1[id] = p1;
    t.p2[id] = p2;
  }
  t.count = id + 1;
  return id;
}

export function sdfPushBox(t: SdfTape, hx: f64, hy: f64, hz: f64): i32 {
  return csgPushRaw(t, SdfOp.Box, -1, -1, abs(hx), abs(hy), abs(hz));
}

export function sdfPushSphere(t: SdfTape, r: f64): i32 {
  return csgPushRaw(t, SdfOp.Sphere, -1, -1, abs(r), 0.0, 0.0);
}

export function sdfPushCylinder(t: SdfTape, r: f64, h: f64): i32 {
  return csgPushRaw(t, SdfOp.Cylinder, -1, -1, abs(r), abs(h), 0.0);
}

export function sdfPushCone(t: SdfTape, r: f64, h: f64): i32 {
  return csgPushRaw(t, SdfOp.Cone, -1, -1, abs(r), abs(h), 0.0);
}

export function sdfPushTorus(t: SdfTape, R: f64, r: f64): i32 {
  return csgPushRaw(t, SdfOp.Torus, -1, -1, abs(R), abs(r), 0.0);
}

export function sdfPushBool(t: SdfTape, op: SdfOp, left: i32, right: i32, k: f64): i32 {
  return csgPushRaw(t, op, left, right, k, 0.0, 0.0);
}

export function sdfPushTransform(t: SdfTape, op: SdfOp, child: i32, x: f64, y: f64, z: f64): i32 {
  return csgPushRaw(t, op, child, -1, x, y, z);
}

function csgEvalNode(t: SdfTape, nodeId: i32, x: f64, y: f64, z: f64): f64 {
  if (nodeId < 0 || nodeId >= t.count) return 1.0e30;
  let opKind: i32 = 0;
  let lf: i32 = -1;
  let rt: i32 = -1;
  let a0: f64 = 0.0;
  let a1: f64 = 0.0;
  let a2: f64 = 0.0;
  unsafe {
    opKind = t.op[nodeId];
    lf = t.left[nodeId];
    rt = t.right[nodeId];
    a0 = t.p0[nodeId];
    a1 = t.p1[nodeId];
    a2 = t.p2[nodeId];
  }
  if (opKind == 0) {
    // Box
    let qx: f64 = abs(x) - a0;
    let qy: f64 = abs(y) - a1;
    let qz: f64 = abs(z) - a2;
    let ox: f64 = qx if qx > 0.0 else 0.0;
    let oy: f64 = qy if qy > 0.0 else 0.0;
    let oz: f64 = qz if qz > 0.0 else 0.0;
    let outD: f64 = sqrt(ox * ox + oy * oy + oz * oz);
    let inD: f64 = min(max(qx, max(qy, qz)), 0.0);
    return outD + inD;
  }
  if (opKind == 1) {
    // Sphere
    return sqrt(x * x + y * y + z * z) - a0;
  }
  if (opKind == 2) {
    // Cylinder
    let dx: f64 = sqrt(x * x + z * z) - a0;
    let dy: f64 = abs(y) - 0.5 * a1;
    let ox: f64 = dx if dx > 0.0 else 0.0;
    let oy: f64 = dy if dy > 0.0 else 0.0;
    return min(max(dx, dy), 0.0) + sqrt(ox * ox + oy * oy);
  }
  if (opKind == 3) {
    // Cone
    let r: f64 = a0;
    let hh: f64 = 0.5 * a1;
    if (hh <= 1.0e-12) {
      let qx0: f64 = sqrt(x * x + z * z);
      let dx0: f64 = qx0 - r if qx0 > r else 0.0;
      return sqrt(dx0 * dx0 + y * y);
    }
    let qx: f64 = sqrt(x * x + z * z);
    let qy: f64 = y;
    let rLim: f64 = r if qy < 0.0 else 0.0;
    let cax: f64 = qx - (qx if qx < rLim else rLim);
    let cay: f64 = abs(qy) - hh;
    let k2x: f64 = -r;
    let k2y: f64 = 2.0 * hh;
    let dotK2: f64 = k2x * k2x + k2y * k2y;
    let proj: f64 = ((-qx) * k2x + (hh - qy) * k2y) / dotK2;
    let tc: f64 = csgClampF64(proj, 0.0, 1.0);
    let cbx: f64 = qx + k2x * tc;
    let cby: f64 = qy - hh + k2y * tc;
    let s: f64 = -1.0 if (cbx < 0.0 && cay < 0.0) else 1.0;
    let d2a: f64 = cax * cax + cay * cay;
    let d2b: f64 = cbx * cbx + cby * cby;
    return s * sqrt(min(d2a, d2b));
  }
  if (opKind == 4) {
    // Torus
    let qx: f64 = sqrt(x * x + z * z) - a0;
    return sqrt(qx * qx + y * y) - a1;
  }
  if (opKind == 5) {
    // Union
    let d1: f64 = csgEvalNode(t, lf, x, y, z);
    let d2: f64 = csgEvalNode(t, rt, x, y, z);
    return min(d1, d2);
  }
  if (opKind == 6) {
    // Subtract
    let d1: f64 = csgEvalNode(t, lf, x, y, z);
    let d2: f64 = csgEvalNode(t, rt, x, y, z);
    return max(d1, -d2);
  }
  if (opKind == 7) {
    // Intersect
    let d1: f64 = csgEvalNode(t, lf, x, y, z);
    let d2: f64 = csgEvalNode(t, rt, x, y, z);
    return max(d1, d2);
  }
  if (opKind == 8) {
    // SmoothUnion
    let d1: f64 = csgEvalNode(t, lf, x, y, z);
    let d2: f64 = csgEvalNode(t, rt, x, y, z);
    let k: f64 = a0;
    if (k <= 1.0e-12) return min(d1, d2);
    let h: f64 = csgClampF64(0.5 + (0.5 * (d2 - d1)) / k, 0.0, 1.0);
    return d2 * (1.0 - h) + d1 * h - k * h * (1.0 - h);
  }
  if (opKind == 9) {
    // Translate
    return csgEvalNode(t, lf, x - a0, y - a1, z - a2);
  }
  if (opKind == 10) {
    // Scale
    let sx: f64 = abs(a0);
    let sy: f64 = abs(a1);
    let sz: f64 = abs(a2);
    if (sx < 1.0e-12) sx = 1.0e-12;
    if (sy < 1.0e-12) sy = 1.0e-12;
    if (sz < 1.0e-12) sz = 1.0e-12;
    let minS: f64 = min(sx, min(sy, sz));
    return csgEvalNode(t, lf, x / sx, y / sy, z / sz) * minS;
  }
  return 1.0e30;
}

export function sdfEval(t: SdfTape, rootId: i32, x: f64, y: f64, z: f64): f64 {
  if ((t as usize) == 0) return 1.0e30;
  return csgEvalNode(t, rootId, x, y, z);
}

export function sdfGrad(
  t: SdfTape,
  rootId: i32,
  x: f64,
  y: f64,
  z: f64,
  gx: f64*,
  gy: f64*,
  gz: f64*
): void {
  if ((t as usize) == 0) return;
  let eps: f64 = 1.0e-5;
  let inv4e: f64 = 1.0 / (4.0 * eps);
  let d0: f64 = csgEvalNode(t, rootId, x + eps, y - eps, z - eps);
  let d1: f64 = csgEvalNode(t, rootId, x - eps, y - eps, z + eps);
  let d2: f64 = csgEvalNode(t, rootId, x - eps, y + eps, z - eps);
  let d3: f64 = csgEvalNode(t, rootId, x + eps, y + eps, z + eps);
  unsafe {
    if ((gx as usize) != 0) gx[0] = (d0 - d1 - d2 + d3) * inv4e;
    if ((gy as usize) != 0) gy[0] = (-d0 - d1 + d2 + d3) * inv4e;
    if ((gz as usize) != 0) gz[0] = (-d0 + d1 - d2 + d3) * inv4e;
  }
}

function csgTriMeshNew(vCapIn: i32, tCapIn: i32): TriMesh {
  let vc: i32 = vCapIn if vCapIn > 16 else 64;
  let tc: i32 = tCapIn if tCapIn > 16 else 128;
  let vf: usize = (vc as usize) * 8usize;
  let ti: usize = (tc as usize) * 4usize;
  let m: TriMesh = 0 as TriMesh;
  unsafe {
    m = alloc(sizeof(TriMesh)) as TriMesh;
    if ((m as usize) == 0) return 0 as TriMesh;
    m.vCap = vc;
    m.tCap = tc;
    m.vertCount = 0;
    m.triCount = 0;
    m.vx = alloc(vf) as f64*;
    m.vy = alloc(vf) as f64*;
    m.vz = alloc(vf) as f64*;
    m.i0 = alloc(ti) as i32*;
    m.i1 = alloc(ti) as i32*;
    m.i2 = alloc(ti) as i32*;
  }
  return m;
}

function csgTriMeshAddVert(m: TriMesh, x: f64, y: f64, z: f64): i32 {
  if (m.vertCount >= m.vCap) {
    let oldCap: i32 = m.vCap;
    let nc: i32 = oldCap * 2;
    let oldF: usize = (oldCap as usize) * 8usize;
    let nf: usize = (nc as usize) * 8usize;
    unsafe {
      let nvx: f64* = alloc(nf) as f64*;
      let nvy: f64* = alloc(nf) as f64*;
      let nvz: f64* = alloc(nf) as f64*;
      copyBytes(nvx as usize, m.vx as usize, oldF);
      copyBytes(nvy as usize, m.vy as usize, oldF);
      copyBytes(nvz as usize, m.vz as usize, oldF);
      m.vx = nvx;
      m.vy = nvy;
      m.vz = nvz;
    }
    m.vCap = nc;
  }
  let idx: i32 = m.vertCount;
  unsafe {
    m.vx[idx] = x;
    m.vy[idx] = y;
    m.vz[idx] = z;
  }
  m.vertCount = idx + 1;
  return idx;
}

function csgTriMeshAddTri(m: TriMesh, a: i32, b: i32, c: i32): void {
  if (a < 0 || b < 0 || c < 0) return;
  if (m.triCount >= m.tCap) {
    let oldCap: i32 = m.tCap;
    let nc: i32 = oldCap * 2;
    let oldI: usize = (oldCap as usize) * 4usize;
    let ni: usize = (nc as usize) * 4usize;
    unsafe {
      let ni0: i32* = alloc(ni) as i32*;
      let ni1: i32* = alloc(ni) as i32*;
      let ni2: i32* = alloc(ni) as i32*;
      copyBytes(ni0 as usize, m.i0 as usize, oldI);
      copyBytes(ni1 as usize, m.i1 as usize, oldI);
      copyBytes(ni2 as usize, m.i2 as usize, oldI);
      m.i0 = ni0;
      m.i1 = ni1;
      m.i2 = ni2;
    }
    m.tCap = nc;
  }
  let idx: i32 = m.triCount;
  unsafe {
    m.i0[idx] = a;
    m.i1[idx] = b;
    m.i2[idx] = c;
  }
  m.triCount = idx + 1;
}

function csgGridIdx(ix: i32, iy: i32, iz: i32, np: i32): i32 {
  return (iz * np + iy) * np + ix;
}

function csgCellIdx(cx: i32, cy: i32, cz: i32, res: i32): i32 {
  return (cz * res + cy) * res + cx;
}

// Surface Nets dual-cell SDF mesher
@alloc(ManualScratch)
export function sdfExtractMesh(t: SdfTape, rootId: i32, minB: f64, maxB: f64, resIn: i32): TriMesh {
  if ((t as usize) == 0) return 0 as TriMesh;
  let res: i32 = resIn if resIn >= 2 else 2;
  let lo: f64 = min(minB, maxB);
  let hi: f64 = max(minB, maxB);
  let span: f64 = hi - lo;
  if (span <= 1.0e-12) return csgTriMeshNew(16, 16);
  let step: f64 = span / (res as f64);
  let np: i32 = res + 1;

  let saved: usize = scratchMark();
  let valBytes: usize = (np as usize) * (np as usize) * (np as usize) * 8usize;
  let cellBytes: usize = (res as usize) * (res as usize) * (res as usize) * 4usize;
  let estVerts: i32 = res * res * 4;
  let mesh: TriMesh = csgTriMeshNew(estVerts, estVerts * 2);

  unsafe {
    let vals: f64* = scratchAlloc(valBytes) as f64*;
    let cellVert: i32* = scratchAlloc(cellBytes) as i32*;
    let gradTmp: f64* = scratchAlloc(24usize) as f64*;

    for (let iz: i32 = 0; iz < np; iz += 1) {
      let z: f64 = lo + (iz as f64) * step;
      for (let iy: i32 = 0; iy < np; iy += 1) {
        let y: f64 = lo + (iy as f64) * step;
        let rowBase: i32 = (iz * np + iy) * np;
        for (let ix: i32 = 0; ix < np; ix += 1) {
          let x: f64 = lo + (ix as f64) * step;
          vals[rowBase + ix] = csgEvalNode(t, rootId, x, y, z);
        }
      }
    }

    for (let cz: i32 = 0; cz < res; cz += 1) {
      let z0: f64 = lo + (cz as f64) * step;
      for (let cy: i32 = 0; cy < res; cy += 1) {
        let y0: f64 = lo + (cy as f64) * step;
        for (let cx: i32 = 0; cx < res; cx += 1) {
          let x0: f64 = lo + (cx as f64) * step;
          let cId: i32 = csgCellIdx(cx, cy, cz, res);

          let v000: f64 = vals[csgGridIdx(cx, cy, cz, np)];
          let v100: f64 = vals[csgGridIdx(cx + 1, cy, cz, np)];
          let v010: f64 = vals[csgGridIdx(cx, cy + 1, cz, np)];
          let v110: f64 = vals[csgGridIdx(cx + 1, cy + 1, cz, np)];
          let v001: f64 = vals[csgGridIdx(cx, cy, cz + 1, np)];
          let v101: f64 = vals[csgGridIdx(cx + 1, cy, cz + 1, np)];
          let v011: f64 = vals[csgGridIdx(cx, cy + 1, cz + 1, np)];
          let v111: f64 = vals[csgGridIdx(cx + 1, cy + 1, cz + 1, np)];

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
            sx += v000 / (v000 - v100); ec += 1;
          }
          if ((v010 <= 0.0) != (v110 <= 0.0)) {
            sx += v010 / (v010 - v110); sy += 1.0; ec += 1;
          }
          if ((v001 <= 0.0) != (v101 <= 0.0)) {
            sx += v001 / (v001 - v101); sz += 1.0; ec += 1;
          }
          if ((v011 <= 0.0) != (v111 <= 0.0)) {
            sx += v011 / (v011 - v111); sy += 1.0; sz += 1.0; ec += 1;
          }

          // 4 Y-edges
          if ((v000 <= 0.0) != (v010 <= 0.0)) {
            sy += v000 / (v000 - v010); ec += 1;
          }
          if ((v100 <= 0.0) != (v110 <= 0.0)) {
            sx += 1.0; sy += v100 / (v100 - v110); ec += 1;
          }
          if ((v001 <= 0.0) != (v011 <= 0.0)) {
            sy += v001 / (v001 - v011); sz += 1.0; ec += 1;
          }
          if ((v101 <= 0.0) != (v111 <= 0.0)) {
            sx += 1.0; sy += v101 / (v101 - v111); sz += 1.0; ec += 1;
          }

          // 4 Z-edges
          if ((v000 <= 0.0) != (v001 <= 0.0)) {
            sz += v000 / (v000 - v001); ec += 1;
          }
          if ((v100 <= 0.0) != (v101 <= 0.0)) {
            sx += 1.0; sz += v100 / (v100 - v101); ec += 1;
          }
          if ((v010 <= 0.0) != (v011 <= 0.0)) {
            sy += 1.0; sz += v010 / (v010 - v011); ec += 1;
          }
          if ((v110 <= 0.0) != (v111 <= 0.0)) {
            sx += 1.0; sy += 1.0; sz += v110 / (v110 - v111); ec += 1;
          }

          let invEc: f64 = (1.0 / (ec as f64)) if ec > 0 else 0.5;
          let px: f64 = x0 + (sx * invEc if ec > 0 else 0.5) * step;
          let py: f64 = y0 + (sy * invEc if ec > 0 else 0.5) * step;
          let pz: f64 = z0 + (sz * invEc if ec > 0 else 0.5) * step;

          let fv: f64 = csgEvalNode(t, rootId, px, py, pz);
          sdfGrad(t, rootId, px, py, pz, gradTmp, ((gradTmp as usize) + 8usize) as f64*, ((gradTmp as usize) + 16usize) as f64*);
          let gx: f64 = gradTmp[0];
          let gy: f64 = gradTmp[1];
          let gz: f64 = gradTmp[2];
          let g2: f64 = gx * gx + gy * gy + gz * gz;
          if (g2 > 1.0e-12) {
            let sFac: f64 = fv / g2;
            px = csgClampF64(px - gx * sFac, x0, x0 + step);
            py = csgClampF64(py - gy * sFac, y0, y0 + step);
            pz = csgClampF64(pz - gz * sFac, z0, z0 + step);
          }

          cellVert[cId] = csgTriMeshAddVert(mesh, px, py, pz);
        }
      }
    }

    // Emit quads on sign-changing interior X, Y, Z edges
    for (let iz: i32 = 1; iz < res; iz += 1) {
      for (let iy: i32 = 1; iy < res; iy += 1) {
        for (let ix: i32 = 0; ix < res; ix += 1) {
          let a: f64 = vals[csgGridIdx(ix, iy, iz, np)];
          let b: f64 = vals[csgGridIdx(ix + 1, iy, iz, np)];
          if ((a <= 0.0) != (b <= 0.0)) {
            let c0: i32 = cellVert[csgCellIdx(ix, iy - 1, iz - 1, res)];
            let c1: i32 = cellVert[csgCellIdx(ix, iy, iz - 1, res)];
            let c2: i32 = cellVert[csgCellIdx(ix, iy, iz, res)];
            let c3: i32 = cellVert[csgCellIdx(ix, iy - 1, iz, res)];
            if (a <= 0.0) {
              csgTriMeshAddTri(mesh, c0, c1, c2);
              csgTriMeshAddTri(mesh, c0, c2, c3);
            } else {
              csgTriMeshAddTri(mesh, c0, c3, c2);
              csgTriMeshAddTri(mesh, c0, c2, c1);
            }
          }
        }
      }
    }

    for (let iz: i32 = 1; iz < res; iz += 1) {
      for (let iy: i32 = 0; iy < res; iy += 1) {
        for (let ix: i32 = 1; ix < res; ix += 1) {
          let a: f64 = vals[csgGridIdx(ix, iy, iz, np)];
          let b: f64 = vals[csgGridIdx(ix, iy + 1, iz, np)];
          if ((a <= 0.0) != (b <= 0.0)) {
            let c0: i32 = cellVert[csgCellIdx(ix - 1, iy, iz - 1, res)];
            let c1: i32 = cellVert[csgCellIdx(ix - 1, iy, iz, res)];
            let c2: i32 = cellVert[csgCellIdx(ix, iy, iz, res)];
            let c3: i32 = cellVert[csgCellIdx(ix, iy, iz - 1, res)];
            if (a <= 0.0) {
              csgTriMeshAddTri(mesh, c0, c1, c2);
              csgTriMeshAddTri(mesh, c0, c2, c3);
            } else {
              csgTriMeshAddTri(mesh, c0, c3, c2);
              csgTriMeshAddTri(mesh, c0, c2, c1);
            }
          }
        }
      }
    }

    for (let iz: i32 = 0; iz < res; iz += 1) {
      for (let iy: i32 = 1; iy < res; iy += 1) {
        for (let ix: i32 = 1; ix < res; ix += 1) {
          let a: f64 = vals[csgGridIdx(ix, iy, iz, np)];
          let b: f64 = vals[csgGridIdx(ix, iy, iz + 1, np)];
          if ((a <= 0.0) != (b <= 0.0)) {
            let c0: i32 = cellVert[csgCellIdx(ix - 1, iy - 1, iz, res)];
            let c1: i32 = cellVert[csgCellIdx(ix, iy - 1, iz, res)];
            let c2: i32 = cellVert[csgCellIdx(ix, iy, iz, res)];
            let c3: i32 = cellVert[csgCellIdx(ix - 1, iy, iz, res)];
            if (a <= 0.0) {
              csgTriMeshAddTri(mesh, c0, c1, c2);
              csgTriMeshAddTri(mesh, c0, c2, c3);
            } else {
              csgTriMeshAddTri(mesh, c0, c3, c2);
              csgTriMeshAddTri(mesh, c0, c2, c1);
            }
          }
        }
      }
    }
  }

  scratchReset(saved);
  return mesh;
}

export function meshExportObj(m: TriMesh, out: ByteBuffer): i32 {
  if ((m as usize) == 0 || (out as usize) == 0) return -1;
  out.writeString("# ModelScript CAD TriMesh OBJ" as u8*);
  out.writeByte(10);

  unsafe {
    for (let i: i32 = 0; i < m.vertCount; i += 1) {
      out.writeString("v " as u8*);
      csgEmitF64(out, m.vx[i]);
      out.writeByte(32);
      csgEmitF64(out, m.vy[i]);
      out.writeByte(32);
      csgEmitF64(out, m.vz[i]);
      out.writeByte(10);
    }

    for (let t: i32 = 0; t < m.triCount; t += 1) {
      out.writeString("f " as u8*);
      out.writeDecimalI32(m.i0[t] + 1);
      out.writeByte(32);
      out.writeDecimalI32(m.i1[t] + 1);
      out.writeByte(32);
      out.writeDecimalI32(m.i2[t] + 1);
      out.writeByte(10);
    }
  }
  return 0;
}

export function meshExportStlBinary(m: TriMesh, out: ByteBuffer): i32 {
  if ((m as usize) == 0 || (out as usize) == 0) return -1;

  // 80-byte binary STL header
  let hdr: u8* = "ModelScript CAD Binary STL" as u8*;
  let hdrLen: i32 = 26;
  unsafe {
    for (let i: i32 = 0; i < 80; i += 1) {
      if (i < hdrLen) {
        out.writeByte(hdr[i] as i32);
      } else {
        out.writeByte(0);
      }
    }
  }

  // 4-byte LE triangle count
  out.writeU32(m.triCount);

  unsafe {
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
      let nLen: f64 = sqrt(nx * nx + ny * ny + nz * nz);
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

      out.writeF32(nx);
      out.writeF32(ny);
      out.writeF32(nz);

      out.writeF32(ax);
      out.writeF32(ay);
      out.writeF32(az);

      out.writeF32(bx);
      out.writeF32(by);
      out.writeF32(bz);

      out.writeF32(cx);
      out.writeF32(cy);
      out.writeF32(cz);

      // 2-byte attribute byte count = 0
      out.writeByte(0);
      out.writeByte(0);
    }
  }
  return 0;
}
