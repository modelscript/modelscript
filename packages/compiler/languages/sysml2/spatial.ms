// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Spatial Geometry, Interference, Mass Properties & 3D Mesh Export (SoA Arena):
//   - Extracts ShapeItems (Box, Cylinder, Sphere, Cone), placements, & mass attributes
//   - World-space AABB interference & minimum clearance check (sysmlSpatialCheck)
//   - Aggregate mass, CoM, & parallel-axis inertia tensor (sysmlSpatialMassProps)
//   - Wavefront .obj mesh export (sysmlSpatialExportObj)
//   - Minimal glTF 2.0 JSON scene export (sysmlSpatialExportGltf)

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { StdBuf as Buf, stdBufByte, stdBufI32 } from "../../std/text/buf";
import { floorF64 } from "../../std/math/ad/dual-unboxed";
import { MATH_PI, MATH_TWO_PI, cosF64, fabs, fmax, fmin, sinF64, sqrtF64 } from "../../std/math/elementary";
import { UnitSpec } from "../../std/units/units";
import { SYM_DEF, SYM_USAGE, SysmlSymEntry, SysmlTable, sysmlStrLen, sysmlStrPtr, sysmlSymArena, sysmlSymPtr } from "./indexer";
import { sysmlEvalExpr, sysmlExprArenaNew, sysmlLowerCstExpr } from "./expr-ir";
import { sysmlCollectMembers, sysmlInferUnitSpec, sysmlQueryResolve } from "./queries";

export enum ShapeKind {
  Box = 0,
  Cylinder = 1,
  Sphere = 2,
  Cone = 3,
}

export struct SpatialScene {
  tp: usize;
  count: i32;
  cap: i32;
  symIds: ptr<i32>;
  namePtrs: ptr<usize>;
  nameLens: ptr<i32>;
  kinds: ptr<i32>;
  dimA: ptr<f64>; // Box length | Cyl/Sphere/Cone radius
  dimB: ptr<f64>; // Box width  | Cyl/Cone height | Sphere radius
  dimC: ptr<f64>; // Box height | Cyl/Sphere/Cone radius
  tx: ptr<f64>;
  ty: ptr<f64>;
  tz: ptr<f64>;
  rx: ptr<f64>;
  ry: ptr<f64>;
  rz: ptr<f64>;
  rotMat: ptr<f64>; // 9 f64s per shape (row-major 3x3)
  masses: ptr<f64>;
  massExplicit: ptr<u8>;
  minX: ptr<f64>;
  minY: ptr<f64>;
  minZ: ptr<f64>;
  maxX: ptr<f64>;
  maxY: ptr<f64>;
  maxZ: ptr<f64>;
}

@inline
function emitQuote(out: ptr<Buf>): void {
  stdBufByte(out as usize, 34);
}

@unsafe
function emitStrLit(out: ptr<Buf>, s: ptr<u8>): void {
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
function emitJsonKey(out: ptr<Buf>, key: ptr<u8>): void {
  emitQuote(out);
  emitStrLit(out, key);
  emitQuote(out);
  stdBufByte(out as usize, 58);
}

@unsafe
function emitJsonStrLit(out: ptr<Buf>, s: ptr<u8>): void {
  emitQuote(out);
  emitStrLit(out, s);
  emitQuote(out);
}

@unsafe
function emitJsonStrSlice(out: ptr<Buf>, p: usize, len: i32): void {
  emitQuote(out);
  if (p != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c == 34 || c == 92) {
        stdBufByte(out as usize, 92);
        stdBufByte(out as usize, c);
      } else if (c >= 32) {
        stdBufByte(out as usize, c);
      }
    }
  }
  emitQuote(out);
}

@unsafe
function emitF64(out: ptr<Buf>, val: f64): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    emitStrLit(out, "0.0" as ptr<u8>);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    if (v > -1.0e-12) {
      emitStrLit(out, "0.0" as ptr<u8>);
      return;
    }
    stdBufByte(out as usize, 45);
    v = -v;
  }
  if (v < 1.0e-12) {
    emitStrLit(out, "0.0" as ptr<u8>);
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
    let tmp: ptr<u8> = stdAlloc(24) as ptr<u8>;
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
  }
  stdBufByte(out as usize, 46);
  let digits: ptr<i32> = stdAlloc(6 * 4) as ptr<i32>;
  let dDiv: i32 = 100000;
  let lastNz: i32 = 0;
  for (let di: i32 = 0; di < 6; di += 1) {
    let d: i32 = (fScaled / dDiv) % 10;
    digits[di] = d;
    if (d != 0) lastNz = di;
    dDiv = dDiv / 10;
  }
  for (let di: i32 = 0; di <= lastNz; di += 1) {
    stdBufByte(out as usize, 48 + digits[di]);
  }
}

@unsafe
function emitVec3Json(out: ptr<Buf>, x: f64, y: f64, z: f64): void {
  stdBufByte(out as usize, 91);
  emitF64(out, x);
  stdBufByte(out as usize, 44);
  emitF64(out, y);
  stdBufByte(out as usize, 44);
  emitF64(out, z);
  stdBufByte(out as usize, 93);
}

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function shapeKindName(k: ShapeKind): ptr<u8> {
  switch (k) {
    Box => { return "Box" as ptr<u8>; },
    Cylinder => { return "Cylinder" as ptr<u8>; },
    Sphere => { return "Sphere" as ptr<u8>; },
    Cone => { return "Cone" as ptr<u8>; },
    _ => { return "Box" as ptr<u8>; }
  }
}

@unsafe
function stripQualPrefix(p: usize, len: i32, outLen: ptr<i32>): usize {
  let last: i32 = 0;
  for (let i: i32 = 0; i + 1 < len; i += 1) {
    if ((load<u8>(p + (i as usize)) as i32) == 58 && (load<u8>(p + ((i + 1) as usize)) as i32) == 58) {
      last = i + 2;
    }
  }
  outLen[0] = len - last;
  return p + (last as usize);
}

@unsafe
function matchShapeTypeName(tp: usize, nameId: i32): i32 {
  if (nameId < 0) return -1;
  let lenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let p: usize = stripQualPrefix(sysmlStrPtr(tp, nameId), sysmlStrLen(tp, nameId), lenBox);
  let l: i32 = lenBox[0];
  if (
    stdSliceEq(p, l, "Box" as usize, 3) ||
    stdSliceEq(p, l, "RectangularCuboid" as usize, 17) ||
    stdSliceEq(p, l, "Cuboid" as usize, 6)
  ) {
    return ShapeKind.Box as i32;
  }
  if (
    stdSliceEq(p, l, "Cylinder" as usize, 8) ||
    stdSliceEq(p, l, "CircularCylinder" as usize, 16) ||
    stdSliceEq(p, l, "RightCircularCylinder" as usize, 21)
  ) {
    return ShapeKind.Cylinder as i32;
  }
  if (stdSliceEq(p, l, "Sphere" as usize, 6) || stdSliceEq(p, l, "Ellipsoid" as usize, 9)) {
    return ShapeKind.Sphere as i32;
  }
  if (
    stdSliceEq(p, l, "Cone" as usize, 4) ||
    stdSliceEq(p, l, "CircularCone" as usize, 12) ||
    stdSliceEq(p, l, "RightCircularCone" as usize, 17)
  ) {
    return ShapeKind.Cone as i32;
  }
  return -1;
}

@unsafe
function inferShapeKindDepth(tp: usize, symId: i32, depth: i32): i32 {
  if (symId < 0 || depth > 6) return -1;
  let se: SysmlSymEntry = ((sysmlSymPtr(tp, symId)) as SysmlSymEntry);
  let k: i32 = matchShapeTypeName(tp, se.typeNameId);
  if (k >= 0) return k;
  k = matchShapeTypeName(tp, se.superNameId);
  if (k >= 0) return k;
  if (se.kind == SYM_DEF) {
    k = matchShapeTypeName(tp, se.nameId);
    if (k >= 0) return k;
  }
  if (se.typeNameId >= 0) {
    let tSym: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
    if (tSym >= 0 && tSym != symId) {
      let tk: i32 = inferShapeKindDepth(tp, tSym, depth + 1);
      if (tk >= 0) return tk;
    }
  }
  if (se.superNameId >= 0) {
    let sSym: i32 = sysmlQueryResolve(tp, se.parentId, se.superNameId);
    if (sSym >= 0 && sSym != symId) {
      let sk: i32 = inferShapeKindDepth(tp, sSym, depth + 1);
      if (sk >= 0) return sk;
    }
  }
  return -1;
}

@unsafe
function readScalarAttr(tp: usize, ea: usize, ownerSymId: i32, attrNamePtr: usize, attrNameLen: i32, outVal: ptr<f64>): bool {
  let members: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let mCnt: i32 = sysmlCollectMembers(tp, ownerSymId, members, 64);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  for (let i: i32 = 0; i < mCnt; i += 1) {
    let mSym: i32 = members[i];
    let mse: SysmlSymEntry = ((sysmlSymPtr(tp, mSym)) as SysmlSymEntry);
    if (mse.nameId < 0) continue;
    let np: usize = sysmlStrPtr(tp, mse.nameId);
    let nl: i32 = sysmlStrLen(tp, mse.nameId);
    if (stdSliceEq(np, nl, attrNamePtr, attrNameLen) && mse.valCstId >= 0) {
      let eid: i32 = sysmlLowerCstExpr(ea, sysmlSymArena(tp, mSym), mse.valCstId);
      let v: f64 = sysmlEvalExpr(ea, eid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
      if (okBox[0] != 0) {
        let uSpec: usize = sysmlInferUnitSpec(tp, mSym);
        if (uSpec != 0) {
          let u: UnitSpec = (uSpec as UnitSpec);
          v = v * u.scale;
        }
        outVal[0] = v;
        return true;
      }
    }
  }
  return false;
}

@unsafe
function readFirstAttr(
  tp: usize,
  ea: usize,
  ownerSymId: i32,
  a0: ptr<u8>, l0: i32,
  a1: ptr<u8>, l1: i32,
  a2: ptr<u8>, l2: i32,
  defVal: f64,
  outFound: ptr<u8>
): f64 {
  let vBox: ptr<f64> = stdAlloc(8) as ptr<f64>;
  if (l0 > 0 && readScalarAttr(tp, ea, ownerSymId, a0 as usize, l0, vBox)) {
    if ((outFound as usize) != 0) outFound[0] = 1;
    return vBox[0];
  }
  if (l1 > 0 && readScalarAttr(tp, ea, ownerSymId, a1 as usize, l1, vBox)) {
    if ((outFound as usize) != 0) outFound[0] = 1;
    return vBox[0];
  }
  if (l2 > 0 && readScalarAttr(tp, ea, ownerSymId, a2 as usize, l2, vBox)) {
    if ((outFound as usize) != 0) outFound[0] = 1;
    return vBox[0];
  }
  if ((outFound as usize) != 0) outFound[0] = 0;
  return defVal;
}

@unsafe
function buildEulerRotMat(rx: f64, ry: f64, rz: f64, outMat: ptr<f64>): void {
  let cx: f64 = cosF64(rx);
  let sx: f64 = sinF64(rx);
  let cy: f64 = cosF64(ry);
  let sy: f64 = sinF64(ry);
  let cz: f64 = cosF64(rz);
  let sz: f64 = sinF64(rz);
  // R = Rz * Ry * Rx
  outMat[0] = cz * cy;
  outMat[1] = cz * sy * sx - sz * cx;
  outMat[2] = cz * sy * cx + sz * sx;
  outMat[3] = sz * cy;
  outMat[4] = sz * sy * sx + cz * cx;
  outMat[5] = sz * sy * cx - cz * sx;
  outMat[6] = -sy;
  outMat[7] = cy * sx;
  outMat[8] = cy * cx;
}

@unsafe
function computeWorldAabb(sc: SpatialScene, idx: i32): void {
  let k: ShapeKind = sc.kinds[idx] as ShapeKind;
  let a: f64 = sc.dimA[idx];
  let b: f64 = sc.dimB[idx];
  let c: f64 = sc.dimC[idx];
  let tx: f64 = sc.tx[idx];
  let ty: f64 = sc.ty[idx];
  let tz: f64 = sc.tz[idx];
  let rOff: i32 = idx * 9;
  let r00: f64 = sc.rotMat[rOff + 0];
  let r01: f64 = sc.rotMat[rOff + 1];
  let r02: f64 = sc.rotMat[rOff + 2];
  let r10: f64 = sc.rotMat[rOff + 3];
  let r11: f64 = sc.rotMat[rOff + 4];
  let r12: f64 = sc.rotMat[rOff + 5];
  let r20: f64 = sc.rotMat[rOff + 6];
  let r21: f64 = sc.rotMat[rOff + 7];
  let r22: f64 = sc.rotMat[rOff + 8];

  let ex: f64 = 0.5;
  let ey: f64 = 0.5;
  let ez: f64 = 0.5;

  switch (k) {
    Box => {
      let hx: f64 = 0.5 * a;
      let hy: f64 = 0.5 * b;
      let hz: f64 = 0.5 * c;
      ex = fabs(r00) * hx + fabs(r01) * hy + fabs(r02) * hz;
      ey = fabs(r10) * hx + fabs(r11) * hy + fabs(r12) * hz;
      ez = fabs(r20) * hx + fabs(r21) * hy + fabs(r22) * hz;
    },
    Cylinder => {
      let r: f64 = a;
      let hh: f64 = 0.5 * b;
      let ax2: f64 = 1.0 - r02 * r02;
      let ay2: f64 = 1.0 - r12 * r12;
      let az2: f64 = 1.0 - r22 * r22;
      ex = hh * fabs(r02) + r * (sqrtF64(ax2) if ax2 > 0.0 else 0.0);
      ey = hh * fabs(r12) + r * (sqrtF64(ay2) if ay2 > 0.0 else 0.0);
      ez = hh * fabs(r22) + r * (sqrtF64(az2) if az2 > 0.0 else 0.0);
    },
    Sphere => {
      ex = a;
      ey = b;
      ez = c;
    },
    Cone => {
      let r: f64 = a;
      let hh: f64 = 0.5 * b;
      let ax2: f64 = 1.0 - r02 * r02;
      let ay2: f64 = 1.0 - r12 * r12;
      let az2: f64 = 1.0 - r22 * r22;
      ex = hh * fabs(r02) + r * (sqrtF64(ax2) if ax2 > 0.0 else 0.0);
      ey = hh * fabs(r12) + r * (sqrtF64(ay2) if ay2 > 0.0 else 0.0);
      ez = hh * fabs(r22) + r * (sqrtF64(az2) if az2 > 0.0 else 0.0);
    },
    _ => {}
  }

  sc.minX[idx] = tx - ex;
  sc.minY[idx] = ty - ey;
  sc.minZ[idx] = tz - ez;
  sc.maxX[idx] = tx + ex;
  sc.maxY[idx] = ty + ey;
  sc.maxZ[idx] = tz + ez;
}

@unsafe
function primitiveVolume(k: ShapeKind, a: f64, b: f64, c: f64): f64 {
  switch (k) {
    Box => { return a * b * c; },
    Cylinder => { return MATH_PI * a * a * b; },
    Sphere => { return (4.0 / 3.0) * MATH_PI * a * b * c; },
    Cone => { return (1.0 / 3.0) * MATH_PI * a * a * b; },
    _ => { return a * b * c; }
  }
}

@unsafe
function extractSpatialScene(tp: usize): SpatialScene {
  let cap: i32 = 128;
  let sp: usize = stdAlloc(sizeof(SpatialScene));
  let sc: SpatialScene = (sp as SpatialScene);
  sc.tp = tp;
  sc.count = 0;
  sc.cap = cap;
  sc.symIds = stdAlloc(cap * 4) as ptr<i32>;
  sc.namePtrs = stdAlloc(cap * sizeof(usize)) as ptr<usize>;
  sc.nameLens = stdAlloc(cap * 4) as ptr<i32>;
  sc.kinds = stdAlloc(cap * 4) as ptr<i32>;
  sc.dimA = stdAlloc(cap * 8) as ptr<f64>;
  sc.dimB = stdAlloc(cap * 8) as ptr<f64>;
  sc.dimC = stdAlloc(cap * 8) as ptr<f64>;
  sc.tx = stdAlloc(cap * 8) as ptr<f64>;
  sc.ty = stdAlloc(cap * 8) as ptr<f64>;
  sc.tz = stdAlloc(cap * 8) as ptr<f64>;
  sc.rx = stdAlloc(cap * 8) as ptr<f64>;
  sc.ry = stdAlloc(cap * 8) as ptr<f64>;
  sc.rz = stdAlloc(cap * 8) as ptr<f64>;
  sc.rotMat = stdAlloc(cap * 9 * 8) as ptr<f64>;
  sc.masses = stdAlloc(cap * 8) as ptr<f64>;
  sc.massExplicit = stdAlloc(cap) as ptr<u8>;
  sc.minX = stdAlloc(cap * 8) as ptr<f64>;
  sc.minY = stdAlloc(cap * 8) as ptr<f64>;
  sc.minZ = stdAlloc(cap * 8) as ptr<f64>;
  sc.maxX = stdAlloc(cap * 8) as ptr<f64>;
  sc.maxY = stdAlloc(cap * 8) as ptr<f64>;
  sc.maxZ = stdAlloc(cap * 8) as ptr<f64>;

  if (tp == 0) return sc;
  let tbl: SysmlTable = (tp as SysmlTable);
  let ea: usize = sysmlExprArenaNew(64);
  let foundFlag: ptr<u8> = stdAlloc(1) as ptr<u8>;

  // First pass: check whether any shape usages exist; if none, also consider shape defs
  let hasShapeUsages: bool = false;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = ((sysmlSymPtr(tp, i)) as SysmlSymEntry);
    if (se.kind == SYM_USAGE && inferShapeKindDepth(tp, i, 0) >= 0) {
      hasShapeUsages = true;
      break;
    }
  }

  for (let i: i32 = 0; i < tbl.symCount && sc.count < cap; i += 1) {
    let se: SysmlSymEntry = ((sysmlSymPtr(tp, i)) as SysmlSymEntry);
    if (hasShapeUsages && se.kind != SYM_USAGE) continue;
    if (!hasShapeUsages && se.kind != SYM_DEF) continue;

    let sk: i32 = inferShapeKindDepth(tp, i, 0);
    if (sk < 0) continue;

    let idx: i32 = sc.count;
    sc.count += 1;
    sc.symIds[idx] = i;
    sc.namePtrs[idx] = sysmlStrPtr(tp, se.nameId) if se.nameId >= 0 else ("<shape>" as usize);
    sc.nameLens[idx] = sysmlStrLen(tp, se.nameId) if se.nameId >= 0 else 7;
    sc.kinds[idx] = sk;

    let k: ShapeKind = sk as ShapeKind;
    let da: f64 = 1.0;
    let db: f64 = 1.0;
    let dc: f64 = 1.0;
    switch (k) {
      Box => {
        da = readFirstAttr(tp, ea, i, "length" as ptr<u8>, 6, "lx" as ptr<u8>, 2, "dx" as ptr<u8>, 2, 1.0, foundFlag);
        db = readFirstAttr(tp, ea, i, "width" as ptr<u8>, 5, "ly" as ptr<u8>, 2, "dy" as ptr<u8>, 2, 1.0, foundFlag);
        dc = readFirstAttr(tp, ea, i, "height" as ptr<u8>, 6, "lz" as ptr<u8>, 2, "dz" as ptr<u8>, 2, 1.0, foundFlag);
      },
      Cylinder => {
        da = readFirstAttr(tp, ea, i, "radius" as ptr<u8>, 6, "r" as ptr<u8>, 1, "" as ptr<u8>, 0, 0.5, foundFlag);
        db = readFirstAttr(tp, ea, i, "height" as ptr<u8>, 6, "length" as ptr<u8>, 6, "h" as ptr<u8>, 1, 1.0, foundFlag);
        dc = da;
      },
      Sphere => {
        da = readFirstAttr(tp, ea, i, "radius" as ptr<u8>, 6, "r" as ptr<u8>, 1, "semiAxis1" as ptr<u8>, 9, 0.5, foundFlag);
        db = readFirstAttr(tp, ea, i, "semiAxis2" as ptr<u8>, 9, "" as ptr<u8>, 0, "" as ptr<u8>, 0, da, foundFlag);
        dc = readFirstAttr(tp, ea, i, "semiAxis3" as ptr<u8>, 9, "" as ptr<u8>, 0, "" as ptr<u8>, 0, da, foundFlag);
      },
      Cone => {
        da = readFirstAttr(tp, ea, i, "radius" as ptr<u8>, 6, "baseRadius" as ptr<u8>, 10, "r" as ptr<u8>, 1, 0.5, foundFlag);
        db = readFirstAttr(tp, ea, i, "height" as ptr<u8>, 6, "length" as ptr<u8>, 6, "h" as ptr<u8>, 1, 1.0, foundFlag);
        dc = da;
      },
      _ => {}
    }
    sc.dimA[idx] = fabs(da);
    sc.dimB[idx] = fabs(db);
    sc.dimC[idx] = fabs(dc);

    // Placement translation (including optional parent `part` offset if any)
    let ptx: f64 = readFirstAttr(tp, ea, i, "x" as ptr<u8>, 1, "tx" as ptr<u8>, 2, "xoffset" as ptr<u8>, 7, 0.0, foundFlag);
    let pty: f64 = readFirstAttr(tp, ea, i, "y" as ptr<u8>, 1, "ty" as ptr<u8>, 2, "yoffset" as ptr<u8>, 7, 0.0, foundFlag);
    let ptz: f64 = readFirstAttr(tp, ea, i, "z" as ptr<u8>, 1, "tz" as ptr<u8>, 2, "zoffset" as ptr<u8>, 7, 0.0, foundFlag);

    // Also inspect child placement/position/origin sub-item if present
    for (let ci: i32 = 0; ci < tbl.symCount; ci += 1) {
      let cs: SysmlSymEntry = ((sysmlSymPtr(tp, ci)) as SysmlSymEntry);
      if (cs.parentId != i || cs.nameId < 0) continue;
      let cp: usize = sysmlStrPtr(tp, cs.nameId);
      let cl: i32 = sysmlStrLen(tp, cs.nameId);
      if (
        stdSliceEq(cp, cl, "placement" as usize, 9) ||
        stdSliceEq(cp, cl, "position" as usize, 8) ||
        stdSliceEq(cp, cl, "pose" as usize, 4) ||
        stdSliceEq(cp, cl, "origin" as usize, 6)
      ) {
        ptx += readFirstAttr(tp, ea, ci, "x" as ptr<u8>, 1, "tx" as ptr<u8>, 2, "posX" as ptr<u8>, 4, 0.0, foundFlag);
        pty += readFirstAttr(tp, ea, ci, "y" as ptr<u8>, 1, "ty" as ptr<u8>, 2, "posY" as ptr<u8>, 4, 0.0, foundFlag);
        ptz += readFirstAttr(tp, ea, ci, "z" as ptr<u8>, 1, "tz" as ptr<u8>, 2, "posZ" as ptr<u8>, 4, 0.0, foundFlag);
      }
    }

    // Add enclosing part placement offset if parent is a `part` usage
    if (se.parentId >= 0) {
      let pe: SysmlSymEntry = ((sysmlSymPtr(tp, se.parentId)) as SysmlSymEntry);
      if (pe.kind == SYM_USAGE && kwIs(tp, pe.elemKwId, "part" as ptr<u8>, 4)) {
        ptx += readFirstAttr(tp, ea, se.parentId, "x" as ptr<u8>, 1, "tx" as ptr<u8>, 2, "posX" as ptr<u8>, 4, 0.0, foundFlag);
        pty += readFirstAttr(tp, ea, se.parentId, "y" as ptr<u8>, 1, "ty" as ptr<u8>, 2, "posY" as ptr<u8>, 4, 0.0, foundFlag);
        ptz += readFirstAttr(tp, ea, se.parentId, "z" as ptr<u8>, 1, "tz" as ptr<u8>, 2, "posZ" as ptr<u8>, 4, 0.0, foundFlag);
      }
    }

    sc.tx[idx] = ptx;
    sc.ty[idx] = pty;
    sc.tz[idx] = ptz;

    let erx: f64 = readFirstAttr(tp, ea, i, "rx" as ptr<u8>, 2, "roll" as ptr<u8>, 4, "rotX" as ptr<u8>, 4, 0.0, foundFlag);
    let ery: f64 = readFirstAttr(tp, ea, i, "ry" as ptr<u8>, 2, "pitch" as ptr<u8>, 5, "rotY" as ptr<u8>, 4, 0.0, foundFlag);
    let erz: f64 = readFirstAttr(tp, ea, i, "rz" as ptr<u8>, 2, "yaw" as ptr<u8>, 3, "rotZ" as ptr<u8>, 4, 0.0, foundFlag);
    sc.rx[idx] = erx;
    sc.ry[idx] = ery;
    sc.rz[idx] = erz;

    buildEulerRotMat(erx, ery, erz, ((sc.rotMat as usize) + (((idx * 9) * 8) as usize)) as ptr<f64>);

    let massVal: f64 = readFirstAttr(tp, ea, i, "mass" as ptr<u8>, 4, "massKg" as ptr<u8>, 6, "dryMass" as ptr<u8>, 7, 0.0, foundFlag);
    if (foundFlag[0] != 0) {
      sc.masses[idx] = massVal;
      sc.massExplicit[idx] = 1;
    } else if (se.parentId >= 0) {
      // Check parent part mass if shape doesn't specify one
      let pMass: f64 = readFirstAttr(tp, ea, se.parentId, "mass" as ptr<u8>, 4, "massKg" as ptr<u8>, 6, "" as ptr<u8>, 0, 0.0, foundFlag);
      if (foundFlag[0] != 0) {
        sc.masses[idx] = pMass;
        sc.massExplicit[idx] = 1;
      } else {
        let dens: f64 = readFirstAttr(tp, ea, i, "density" as ptr<u8>, 7, "" as ptr<u8>, 0, "" as ptr<u8>, 0, 1.0, foundFlag);
        sc.masses[idx] = dens * primitiveVolume(k, sc.dimA[idx], sc.dimB[idx], sc.dimC[idx]);
        sc.massExplicit[idx] = 0;
      }
    } else {
      let dens: f64 = readFirstAttr(tp, ea, i, "density" as ptr<u8>, 7, "" as ptr<u8>, 0, "" as ptr<u8>, 0, 1.0, foundFlag);
      sc.masses[idx] = dens * primitiveVolume(k, sc.dimA[idx], sc.dimB[idx], sc.dimC[idx]);
      sc.massExplicit[idx] = 0;
    }

    computeWorldAabb(sc, idx);
  }

  return sc;
}

// 1. World-space AABBs and pairwise AABB interference / minimum clearance JSON report
@unsafe
export function sysmlSpatialCheck(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let sc: SpatialScene = extractSpatialScene(tp as usize);

  stdBufByte(out as usize, 123);
  emitJsonKey(out, "shapes" as ptr<u8>);
  stdBufByte(out as usize, 91);
  for (let i: i32 = 0; i < sc.count; i += 1) {
    if (i > 0) stdBufByte(out as usize, 44);
    stdBufByte(out as usize, 123);
    emitJsonKey(out, "name" as ptr<u8>);
    emitJsonStrSlice(out, sc.namePtrs[i], sc.nameLens[i]);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "shape" as ptr<u8>);
    emitJsonStrLit(out, shapeKindName(sc.kinds[i] as ShapeKind));
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "center" as ptr<u8>);
    emitVec3Json(out, sc.tx[i], sc.ty[i], sc.tz[i]);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "aabbMin" as ptr<u8>);
    emitVec3Json(out, sc.minX[i], sc.minY[i], sc.minZ[i]);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "aabbMax" as ptr<u8>);
    emitVec3Json(out, sc.maxX[i], sc.maxY[i], sc.maxZ[i]);
    stdBufByte(out as usize, 125);
  }
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 44);

  let interferenceCount: i32 = 0;
  let minClearance: f64 = 1.0e18;
  let hasClearancePair: bool = false;

  emitJsonKey(out, "interferences" as ptr<u8>);
  stdBufByte(out as usize, 91);
  for (let i: i32 = 0; i < sc.count; i += 1) {
    for (let j: i32 = i + 1; j < sc.count; j += 1) {
      let gx: f64 = fmax(sc.minX[i] - sc.maxX[j], sc.minX[j] - sc.maxX[i]);
      let gy: f64 = fmax(sc.minY[i] - sc.maxY[j], sc.minY[j] - sc.maxY[i]);
      let gz: f64 = fmax(sc.minZ[i] - sc.maxZ[j], sc.minZ[j] - sc.maxZ[i]);
      if (gx < 0.0 && gy < 0.0 && gz < 0.0) {
        let pen: f64 = fmin(fmin(-gx, -gy), -gz);
        if (interferenceCount > 0) stdBufByte(out as usize, 44);
        interferenceCount += 1;
        stdBufByte(out as usize, 123);
        emitJsonKey(out, "a" as ptr<u8>);
        emitJsonStrSlice(out, sc.namePtrs[i], sc.nameLens[i]);
        stdBufByte(out as usize, 44);
        emitJsonKey(out, "b" as ptr<u8>);
        emitJsonStrSlice(out, sc.namePtrs[j], sc.nameLens[j]);
        stdBufByte(out as usize, 44);
        emitJsonKey(out, "penetration" as ptr<u8>);
        emitF64(out, pen);
        stdBufByte(out as usize, 125);
        minClearance = 0.0;
        hasClearancePair = true;
      } else {
        let cx: f64 = gx if gx > 0.0 else 0.0;
        let cy: f64 = gy if gy > 0.0 else 0.0;
        let cz: f64 = gz if gz > 0.0 else 0.0;
        let dist: f64 = sqrtF64(cx * cx + cy * cy + cz * cz);
        if (!hasClearancePair || dist < minClearance) {
          minClearance = dist;
          hasClearancePair = true;
        }
      }
    }
  }
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 44);

  emitJsonKey(out, "summary" as ptr<u8>);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "shapeCount" as ptr<u8>);
  stdBufI32(out as usize, sc.count);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "interferenceCount" as ptr<u8>);
  stdBufI32(out as usize, interferenceCount);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "minClearance" as ptr<u8>);
  emitF64(out, minClearance if hasClearancePair else 0.0);
  stdBufByte(out as usize, 125);

  stdBufByte(out as usize, 125);
  return interferenceCount;
}

// 2. Aggregate mass, Center of Mass, and parallel-axis inertia tensor JSON report
@unsafe
export function sysmlSpatialMassProps(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let sc: SpatialScene = extractSpatialScene(tp as usize);

  let totalMass: f64 = 0.0;
  let cx: f64 = 0.0;
  let cy: f64 = 0.0;
  let cz: f64 = 0.0;
  for (let i: i32 = 0; i < sc.count; i += 1) {
    let m: f64 = sc.masses[i];
    totalMass += m;
    cx += m * sc.tx[i];
    cy += m * sc.ty[i];
    cz += m * sc.tz[i];
  }
  if (totalMass > 1.0e-12) {
    cx = cx / totalMass;
    cy = cy / totalMass;
    cz = cz / totalMass;
  }

  let ixx: f64 = 0.0;
  let iyy: f64 = 0.0;
  let izz: f64 = 0.0;
  let ixy: f64 = 0.0;
  let ixz: f64 = 0.0;
  let iyz: f64 = 0.0;

  for (let i: i32 = 0; i < sc.count; i += 1) {
    let m: f64 = sc.masses[i];
    let k: ShapeKind = sc.kinds[i] as ShapeKind;
    let a: f64 = sc.dimA[i];
    let b: f64 = sc.dimB[i];
    let c: f64 = sc.dimC[i];

    // Principal local inertia around shape centroid
    let lx: f64 = 0.0;
    let ly: f64 = 0.0;
    let lz: f64 = 0.0;
    switch (k) {
      Box => {
        lx = (m / 12.0) * (b * b + c * c);
        ly = (m / 12.0) * (a * a + c * c);
        lz = (m / 12.0) * (a * a + b * b);
      },
      Cylinder => {
        lx = (m / 12.0) * (3.0 * a * a + b * b);
        ly = lx;
        lz = 0.5 * m * a * a;
      },
      Sphere => {
        lx = 0.2 * m * (b * b + c * c);
        ly = 0.2 * m * (a * a + c * c);
        lz = 0.2 * m * (a * a + b * b);
      },
      Cone => {
        lx = 0.15 * m * a * a + 0.0375 * m * b * b;
        ly = lx;
        lz = 0.3 * m * a * a;
      },
      _ => {}
    }

    // Rotate local diagonal inertia tensor: I_rot = R * diag(lx, ly, lz) * R^T
    let rOff: i32 = i * 9;
    let r00: f64 = sc.rotMat[rOff + 0]; let r01: f64 = sc.rotMat[rOff + 1]; let r02: f64 = sc.rotMat[rOff + 2];
    let r10: f64 = sc.rotMat[rOff + 3]; let r11: f64 = sc.rotMat[rOff + 4]; let r12: f64 = sc.rotMat[rOff + 5];
    let r20: f64 = sc.rotMat[rOff + 6]; let r21: f64 = sc.rotMat[rOff + 7]; let r22: f64 = sc.rotMat[rOff + 8];

    let irxx: f64 = r00 * r00 * lx + r01 * r01 * ly + r02 * r02 * lz;
    let iryy: f64 = r10 * r10 * lx + r11 * r11 * ly + r12 * r12 * lz;
    let irzz: f64 = r20 * r20 * lx + r21 * r21 * ly + r22 * r22 * lz;
    let irxy: f64 = r00 * r10 * lx + r01 * r11 * ly + r02 * r12 * lz;
    let irxz: f64 = r00 * r20 * lx + r01 * r21 * ly + r02 * r22 * lz;
    let iryz: f64 = r10 * r20 * lx + r11 * r21 * ly + r12 * r22 * lz;

    // Parallel-axis theorem shift from (tx, ty, tz) to aggregate CoM (cx, cy, cz)
    let dx: f64 = sc.tx[i] - cx;
    let dy: f64 = sc.ty[i] - cy;
    let dz: f64 = sc.tz[i] - cz;

    ixx += irxx + m * (dy * dy + dz * dz);
    iyy += iryy + m * (dx * dx + dz * dz);
    izz += irzz + m * (dx * dx + dy * dy);
    ixy += irxy - m * dx * dy;
    ixz += irxz - m * dx * dz;
    iyz += iryz - m * dy * dz;
  }

  stdBufByte(out as usize, 123);
  emitJsonKey(out, "shapeCount" as ptr<u8>);
  stdBufI32(out as usize, sc.count);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "totalMassKg" as ptr<u8>);
  emitF64(out, totalMass);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "centerOfMass" as ptr<u8>);
  emitVec3Json(out, cx, cy, cz);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "inertiaTensor" as ptr<u8>);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "Ixx" as ptr<u8>); emitF64(out, ixx); stdBufByte(out as usize, 44);
  emitJsonKey(out, "Iyy" as ptr<u8>); emitF64(out, iyy); stdBufByte(out as usize, 44);
  emitJsonKey(out, "Izz" as ptr<u8>); emitF64(out, izz); stdBufByte(out as usize, 44);
  emitJsonKey(out, "Ixy" as ptr<u8>); emitF64(out, ixy); stdBufByte(out as usize, 44);
  emitJsonKey(out, "Ixz" as ptr<u8>); emitF64(out, ixz); stdBufByte(out as usize, 44);
  emitJsonKey(out, "Iyz" as ptr<u8>); emitF64(out, iyz);
  stdBufByte(out as usize, 125);
  stdBufByte(out as usize, 125);
  return 0;
}

@unsafe
function emitObjVertex(out: ptr<Buf>, sc: SpatialScene, idx: i32, lx: f64, ly: f64, lz: f64): void {
  let rOff: i32 = idx * 9;
  let wx: f64 = sc.tx[idx] + sc.rotMat[rOff + 0] * lx + sc.rotMat[rOff + 1] * ly + sc.rotMat[rOff + 2] * lz;
  let wy: f64 = sc.ty[idx] + sc.rotMat[rOff + 3] * lx + sc.rotMat[rOff + 4] * ly + sc.rotMat[rOff + 5] * lz;
  let wz: f64 = sc.tz[idx] + sc.rotMat[rOff + 6] * lx + sc.rotMat[rOff + 7] * ly + sc.rotMat[rOff + 8] * lz;
  emitStrLit(out, "v " as ptr<u8>);
  emitF64(out, wx);
  stdBufByte(out as usize, 32);
  emitF64(out, wy);
  stdBufByte(out as usize, 32);
  emitF64(out, wz);
  stdBufByte(out as usize, 10);
}

@unsafe
function emitObjFace3(out: ptr<Buf>, a: i32, b: i32, c: i32): void {
  emitStrLit(out, "f " as ptr<u8>);
  stdBufI32(out as usize, a);
  stdBufByte(out as usize, 32);
  stdBufI32(out as usize, b);
  stdBufByte(out as usize, 32);
  stdBufI32(out as usize, c);
  stdBufByte(out as usize, 10);
}

// 3. Wavefront .obj mesh export
@unsafe
export function sysmlSpatialExportObj(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let sc: SpatialScene = extractSpatialScene(tp as usize);

  emitStrLit(out, "# SysML v2 Spatial Scene OBJ" as ptr<u8>);
  stdBufByte(out as usize, 10);
  let vBase: i32 = 1;

  for (let i: i32 = 0; i < sc.count; i += 1) {
    emitStrLit(out, "o " as ptr<u8>);
    for (let c: i32 = 0; c < sc.nameLens[i]; c += 1) {
      stdBufByte(out as usize, load<u8>(sc.namePtrs[i] + (c as usize)) as i32);
    }
    stdBufByte(out as usize, 10);

    let k: ShapeKind = sc.kinds[i] as ShapeKind;
    let a: f64 = sc.dimA[i];
    let b: f64 = sc.dimB[i];
    let c: f64 = sc.dimC[i];

    switch (k) {
      Box => {
        let hx: f64 = 0.5 * a;
        let hy: f64 = 0.5 * b;
        let hz: f64 = 0.5 * c;
        emitObjVertex(out, sc, i, -hx, -hy, -hz);
        emitObjVertex(out, sc, i, hx, -hy, -hz);
        emitObjVertex(out, sc, i, hx, hy, -hz);
        emitObjVertex(out, sc, i, -hx, hy, -hz);
        emitObjVertex(out, sc, i, -hx, -hy, hz);
        emitObjVertex(out, sc, i, hx, -hy, hz);
        emitObjVertex(out, sc, i, hx, hy, hz);
        emitObjVertex(out, sc, i, -hx, hy, hz);

        // 12 triangles
        emitObjFace3(out, vBase + 0, vBase + 2, vBase + 1);
        emitObjFace3(out, vBase + 0, vBase + 3, vBase + 2);
        emitObjFace3(out, vBase + 4, vBase + 5, vBase + 6);
        emitObjFace3(out, vBase + 4, vBase + 6, vBase + 7);
        emitObjFace3(out, vBase + 0, vBase + 1, vBase + 5);
        emitObjFace3(out, vBase + 0, vBase + 5, vBase + 4);
        emitObjFace3(out, vBase + 2, vBase + 3, vBase + 7);
        emitObjFace3(out, vBase + 2, vBase + 7, vBase + 6);
        emitObjFace3(out, vBase + 0, vBase + 4, vBase + 7);
        emitObjFace3(out, vBase + 0, vBase + 7, vBase + 3);
        emitObjFace3(out, vBase + 1, vBase + 2, vBase + 6);
        emitObjFace3(out, vBase + 1, vBase + 6, vBase + 5);
        vBase += 8;
      },
      Cylinder => {
        let segs: i32 = 12;
        let hh: f64 = 0.5 * b;
        emitObjVertex(out, sc, i, 0.0, 0.0, -hh); // bot center: vBase
        emitObjVertex(out, sc, i, 0.0, 0.0, hh);  // top center: vBase + 1
        for (let s: i32 = 0; s < segs; s += 1) {
          let ang: f64 = (MATH_TWO_PI * (s as f64)) / (segs as f64);
          let px: f64 = a * cosF64(ang);
          let py: f64 = a * sinF64(ang);
          emitObjVertex(out, sc, i, px, py, -hh);
          emitObjVertex(out, sc, i, px, py, hh);
        }
        for (let s: i32 = 0; s < segs; s += 1) {
          let nxt: i32 = (s + 1) % segs;
          let b0: i32 = vBase + 2 + s * 2;
          let t0: i32 = b0 + 1;
          let b1: i32 = vBase + 2 + nxt * 2;
          let t1: i32 = b1 + 1;
          emitObjFace3(out, vBase, b1, b0);
          emitObjFace3(out, vBase + 1, t0, t1);
          emitObjFace3(out, b0, b1, t1);
          emitObjFace3(out, b0, t1, t0);
        }
        vBase += 2 + segs * 2;
      },
      Sphere => {
        let rings: i32 = 6;
        let segs: i32 = 12;
        emitObjVertex(out, sc, i, 0.0, 0.0, c);  // north pole: vBase
        emitObjVertex(out, sc, i, 0.0, 0.0, -c); // south pole: vBase + 1
        for (let r: i32 = 1; r < rings; r += 1) {
          let phi: f64 = (MATH_PI * (r as f64)) / (rings as f64);
          let sp: f64 = sinF64(phi);
          let cp: f64 = cosF64(phi);
          for (let s: i32 = 0; s < segs; s += 1) {
            let th: f64 = (MATH_TWO_PI * (s as f64)) / (segs as f64);
            emitObjVertex(out, sc, i, a * sp * cosF64(th), b * sp * sinF64(th), c * cp);
          }
        }
        // Top & bottom caps
        for (let s: i32 = 0; s < segs; s += 1) {
          let nxt: i32 = (s + 1) % segs;
          emitObjFace3(out, vBase, vBase + 2 + s, vBase + 2 + nxt);
          let lastRing: i32 = vBase + 2 + (rings - 2) * segs;
          emitObjFace3(out, vBase + 1, lastRing + nxt, lastRing + s);
        }
        for (let r: i32 = 0; r < rings - 2; r += 1) {
          let row0: i32 = vBase + 2 + r * segs;
          let row1: i32 = row0 + segs;
          for (let s: i32 = 0; s < segs; s += 1) {
            let nxt: i32 = (s + 1) % segs;
            emitObjFace3(out, row0 + s, row1 + s, row1 + nxt);
            emitObjFace3(out, row0 + s, row1 + nxt, row0 + nxt);
          }
        }
        vBase += 2 + (rings - 1) * segs;
      },
      Cone => {
        let segs: i32 = 12;
        let hh: f64 = 0.5 * b;
        emitObjVertex(out, sc, i, 0.0, 0.0, -hh); // base center: vBase
        emitObjVertex(out, sc, i, 0.0, 0.0, hh);  // apex: vBase + 1
        for (let s: i32 = 0; s < segs; s += 1) {
          let ang: f64 = (MATH_TWO_PI * (s as f64)) / (segs as f64);
          emitObjVertex(out, sc, i, a * cosF64(ang), a * sinF64(ang), -hh);
        }
        for (let s: i32 = 0; s < segs; s += 1) {
          let nxt: i32 = (s + 1) % segs;
          let b0: i32 = vBase + 2 + s;
          let b1: i32 = vBase + 2 + nxt;
          emitObjFace3(out, vBase, b1, b0);
          emitObjFace3(out, b0, b1, vBase + 1);
        }
        vBase += 2 + segs;
      },
      _ => {}
    }
  }
  return sc.count;
}

@unsafe
function eulerToQuat(rx: f64, ry: f64, rz: f64, outQ: ptr<f64>): void {
  let hx: f64 = 0.5 * rx;
  let hy: f64 = 0.5 * ry;
  let hz: f64 = 0.5 * rz;
  let cx: f64 = cosF64(hx); let sx: f64 = sinF64(hx);
  let cy: f64 = cosF64(hy); let sy: f64 = sinF64(hy);
  let cz: f64 = cosF64(hz); let sz: f64 = sinF64(hz);
  outQ[0] = sx * cy * cz - cx * sy * sz; // qx
  outQ[1] = cx * sy * cz + sx * cy * sz; // qy
  outQ[2] = cx * cy * sz - sx * sy * cz; // qz
  outQ[3] = cx * cy * cz + sx * sy * sz; // qw
}

// 4. Minimal glTF 2.0 JSON scene export
@unsafe
export function sysmlSpatialExportGltf(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let sc: SpatialScene = extractSpatialScene(tp as usize);
  let qOut: ptr<f64> = stdAlloc(4 * 8) as ptr<f64>;

  stdBufByte(out as usize, 123);
  emitJsonKey(out, "asset" as ptr<u8>);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "version" as ptr<u8>);
  emitJsonStrLit(out, "2.0" as ptr<u8>);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "generator" as ptr<u8>);
  emitJsonStrLit(out, "modelscript-sysml2" as ptr<u8>);
  stdBufByte(out as usize, 125);
  stdBufByte(out as usize, 44);

  emitJsonKey(out, "scene" as ptr<u8>);
  stdBufI32(out as usize, 0);
  stdBufByte(out as usize, 44);

  emitJsonKey(out, "scenes" as ptr<u8>);
  stdBufByte(out as usize, 91);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "nodes" as ptr<u8>);
  stdBufByte(out as usize, 91);
  for (let i: i32 = 0; i < sc.count; i += 1) {
    if (i > 0) stdBufByte(out as usize, 44);
    stdBufI32(out as usize, i);
  }
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 125);
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 44);

  emitJsonKey(out, "nodes" as ptr<u8>);
  stdBufByte(out as usize, 91);
  for (let i: i32 = 0; i < sc.count; i += 1) {
    if (i > 0) stdBufByte(out as usize, 44);
    eulerToQuat(sc.rx[i], sc.ry[i], sc.rz[i], qOut);
    let sx: f64 = sc.dimA[i];
    let sy: f64 = sc.dimB[i];
    let sz: f64 = sc.dimC[i];
    if ((sc.kinds[i] as ShapeKind) == ShapeKind.Cylinder || (sc.kinds[i] as ShapeKind) == ShapeKind.Cone) {
      sx = sc.dimA[i] * 2.0;
      sy = sc.dimA[i] * 2.0;
      sz = sc.dimB[i];
    } else if ((sc.kinds[i] as ShapeKind) == ShapeKind.Sphere) {
      sx = sc.dimA[i] * 2.0;
      sy = sc.dimB[i] * 2.0;
      sz = sc.dimC[i] * 2.0;
    }

    stdBufByte(out as usize, 123);
    emitJsonKey(out, "name" as ptr<u8>);
    emitJsonStrSlice(out, sc.namePtrs[i], sc.nameLens[i]);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "mesh" as ptr<u8>);
    stdBufI32(out as usize, i);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "translation" as ptr<u8>);
    emitVec3Json(out, sc.tx[i], sc.ty[i], sc.tz[i]);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "rotation" as ptr<u8>);
    stdBufByte(out as usize, 91);
    emitF64(out, qOut[0]); stdBufByte(out as usize, 44);
    emitF64(out, qOut[1]); stdBufByte(out as usize, 44);
    emitF64(out, qOut[2]); stdBufByte(out as usize, 44);
    emitF64(out, qOut[3]);
    stdBufByte(out as usize, 93);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "scale" as ptr<u8>);
    emitVec3Json(out, sx, sy, sz);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "extras" as ptr<u8>);
    stdBufByte(out as usize, 123);
    emitJsonKey(out, "shape" as ptr<u8>);
    emitJsonStrLit(out, shapeKindName(sc.kinds[i] as ShapeKind));
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "massKg" as ptr<u8>);
    emitF64(out, sc.masses[i]);
    stdBufByte(out as usize, 125);
    stdBufByte(out as usize, 125);
  }
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 44);

  emitJsonKey(out, "meshes" as ptr<u8>);
  stdBufByte(out as usize, 91);
  for (let i: i32 = 0; i < sc.count; i += 1) {
    if (i > 0) stdBufByte(out as usize, 44);
    stdBufByte(out as usize, 123);
    emitJsonKey(out, "name" as ptr<u8>);
    emitJsonStrSlice(out, sc.namePtrs[i], sc.nameLens[i]);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "primitives" as ptr<u8>);
    stdBufByte(out as usize, 91);
    stdBufByte(out as usize, 123);
    emitJsonKey(out, "attributes" as ptr<u8>);
    stdBufByte(out as usize, 123);
    emitJsonKey(out, "POSITION" as ptr<u8>);
    stdBufI32(out as usize, 0);
    stdBufByte(out as usize, 125);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "indices" as ptr<u8>);
    stdBufI32(out as usize, 1);
    stdBufByte(out as usize, 125);
    stdBufByte(out as usize, 93);
    stdBufByte(out as usize, 125);
  }
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 44);

  // Embedded unit-cube accessor/bufferView/buffer metadata (minimal valid glTF 2.0 primitive descriptor)
  emitJsonKey(out, "accessors" as ptr<u8>);
  stdBufByte(out as usize, 91);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "bufferView" as ptr<u8>); stdBufI32(out as usize, 0); stdBufByte(out as usize, 44);
  emitJsonKey(out, "componentType" as ptr<u8>); stdBufI32(out as usize, 5126); stdBufByte(out as usize, 44);
  emitJsonKey(out, "count" as ptr<u8>); stdBufI32(out as usize, 8); stdBufByte(out as usize, 44);
  emitJsonKey(out, "type" as ptr<u8>); emitJsonStrLit(out, "VEC3" as ptr<u8>); stdBufByte(out as usize, 44);
  emitJsonKey(out, "min" as ptr<u8>); emitVec3Json(out, -0.5, -0.5, -0.5); stdBufByte(out as usize, 44);
  emitJsonKey(out, "max" as ptr<u8>); emitVec3Json(out, 0.5, 0.5, 0.5);
  stdBufByte(out as usize, 125);
  stdBufByte(out as usize, 44);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "bufferView" as ptr<u8>); stdBufI32(out as usize, 1); stdBufByte(out as usize, 44);
  emitJsonKey(out, "componentType" as ptr<u8>); stdBufI32(out as usize, 5123); stdBufByte(out as usize, 44);
  emitJsonKey(out, "count" as ptr<u8>); stdBufI32(out as usize, 36); stdBufByte(out as usize, 44);
  emitJsonKey(out, "type" as ptr<u8>); emitJsonStrLit(out, "SCALAR" as ptr<u8>);
  stdBufByte(out as usize, 125);
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 44);

  emitJsonKey(out, "bufferViews" as ptr<u8>);
  stdBufByte(out as usize, 91);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "buffer" as ptr<u8>); stdBufI32(out as usize, 0); stdBufByte(out as usize, 44);
  emitJsonKey(out, "byteOffset" as ptr<u8>); stdBufI32(out as usize, 0); stdBufByte(out as usize, 44);
  emitJsonKey(out, "byteLength" as ptr<u8>); stdBufI32(out as usize, 96);
  stdBufByte(out as usize, 125);
  stdBufByte(out as usize, 44);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "buffer" as ptr<u8>); stdBufI32(out as usize, 0); stdBufByte(out as usize, 44);
  emitJsonKey(out, "byteOffset" as ptr<u8>); stdBufI32(out as usize, 96); stdBufByte(out as usize, 44);
  emitJsonKey(out, "byteLength" as ptr<u8>); stdBufI32(out as usize, 72);
  stdBufByte(out as usize, 125);
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 44);

  emitJsonKey(out, "buffers" as ptr<u8>);
  stdBufByte(out as usize, 91);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "byteLength" as ptr<u8>); stdBufI32(out as usize, 168);
  stdBufByte(out as usize, 125);
  stdBufByte(out as usize, 93);

  stdBufByte(out as usize, 125);
  return sc.count;
}
