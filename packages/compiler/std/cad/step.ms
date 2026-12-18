// SPDX-License-Identifier: AGPL-3.0-or-later
// ISO-10303-21 STEP AP214/AP242 Serializer, Summary Parser, & 3D Assembly Mate Solver.

import { stdScratchAlloc, scratchMark, scratchReset } from "../alloc/arena";
import { floorF64 } from "../math/ad/dual-unboxed";
import { fabs, fmax, fmin, sqrtF64 } from "../math/elementary";
import { StdBuf as Buf, stdBufByte, stdBufI32 } from "../text/buf";
import { TriMesh } from "./csg";

export enum MateKind {
  Coincident = 0,
  Concentric = 1,
  Distance = 2,
}

@unsafe
function emitCStr(outPtr: usize, s: ptr<u8>): void {
  if (outPtr == 0 || (s as usize) == 0) return;
  let i: i32 = 0;
  while (true) {
    let ch: i32 = load<u8>((s as usize) + (i as usize)) as i32;
    if (ch == 0) break;
    stdBufByte(outPtr, ch);
    i += 1;
  }
}

@unsafe
function emitSafeStepName(outPtr: usize, p: usize, len: i32): void {
  if (p == 0 || len <= 0) {
    emitCStr(outPtr, "Part" as ptr<u8>);
    return;
  }
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 39 || c < 32 || c > 126) {
      stdBufByte(outPtr, 95);
    } else {
      stdBufByte(outPtr, c);
    }
  }
}

@unsafe
function emitStepF64(outPtr: usize, val: f64): void {
  if (val != val || val > 1.0e308 || val < -1.0e308) {
    emitCStr(outPtr, "0.0" as ptr<u8>);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    if (v > -1.0e-12) {
      emitCStr(outPtr, "0.0" as ptr<u8>);
      return;
    }
    stdBufByte(outPtr, 45);
    v = -v;
  }
  if (v < 1.0e-12) {
    emitCStr(outPtr, "0.0" as ptr<u8>);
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
    stdBufI32(outPtr, lead);
    stdBufByte(outPtr, 46);
    let fPart: i32 = floorF64((rounded - (lead as f64)) * 1000000.0) as i32;
    if (fPart <= 0) {
      stdBufByte(outPtr, 48);
    } else {
      if (fPart > 999999) fPart = 999999;
      let div: i32 = 100000;
      while (div >= 1) {
        stdBufByte(outPtr, 48 + ((fPart / div) % 10));
        if (fPart % div == 0) break;
        div = div / 10;
      }
    }
    stdBufByte(outPtr, 69); // 'E'
    if (exp < 0) {
      stdBufByte(outPtr, 45);
      exp = -exp;
    } else {
      stdBufByte(outPtr, 43);
    }
    stdBufI32(outPtr, exp);
    return;
  }
  let rounded: f64 = v + 0.5e-6;
  let intP: i64 = floorF64(rounded) as i64;
  let fScaled: i32 = floorF64((rounded - (intP as f64)) * 1000000.0) as i32;
  if (fScaled < 0) fScaled = 0;
  if (fScaled > 999999) fScaled = 999999;
  if (intP == (0i64)) {
    stdBufByte(outPtr, 48);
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
      stdBufByte(outPtr, tmp[k] as i32);
    }
    scratchReset(mark);
  }
  stdBufByte(outPtr, 46);
  if (fScaled <= 0) {
    stdBufByte(outPtr, 48);
    return;
  }
  let div: i32 = 100000;
  while (div >= 1) {
    stdBufByte(outPtr, 48 + ((fScaled / div) % 10));
    if (fScaled % div == 0) break;
    div = div / 10;
  }
}

@unsafe
function emitStepHeaderAndBoilerplate(outPtr: usize, namePtr: usize, nameLen: i32, solidId: i32): void {
  emitCStr(outPtr, "ISO-10303-21;\nHEADER;\n" as ptr<u8>);
  emitCStr(outPtr, "FILE_DESCRIPTION(('STEP AP242'),'2;1');\n" as ptr<u8>);
  emitCStr(outPtr, "FILE_NAME('" as ptr<u8>);
  emitSafeStepName(outPtr, namePtr, nameLen);
  emitCStr(outPtr, ".stp','2026-01-01T00:00:00',('ModelScript'),('ModelScript'),'MSX-CAD','MSX-CAD','');\n" as ptr<u8>);
  emitCStr(outPtr, "FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));\n" as ptr<u8>);
  emitCStr(outPtr, "ENDSEC;\nDATA;\n" as ptr<u8>);
  emitCStr(outPtr, "#1=APPLICATION_CONTEXT('managed model based 3d engineering');\n" as ptr<u8>);
  emitCStr(outPtr, "#2=PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');\n" as ptr<u8>);
  emitCStr(outPtr, "#3=PRODUCT('" as ptr<u8>);
  emitSafeStepName(outPtr, namePtr, nameLen);
  emitCStr(outPtr, "','" as ptr<u8>);
  emitSafeStepName(outPtr, namePtr, nameLen);
  emitCStr(outPtr, "','',(#4));\n" as ptr<u8>);
  emitCStr(outPtr, "#4=PRODUCT_CONTEXT('',#1,'mechanical');\n" as ptr<u8>);
  emitCStr(outPtr, "#5=PRODUCT_DEFINITION_FORMATION('','',#3);\n" as ptr<u8>);
  emitCStr(outPtr, "#6=PRODUCT_DEFINITION('design','',#5,#2);\n" as ptr<u8>);
  emitCStr(outPtr, "#7=PRODUCT_DEFINITION_SHAPE('','',#6);\n" as ptr<u8>);
  emitCStr(outPtr, "#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);\n" as ptr<u8>);
  emitCStr(outPtr, "#9=ADVANCED_BREP_SHAPE_REPRESENTATION('" as ptr<u8>);
  emitSafeStepName(outPtr, namePtr, nameLen);
  emitCStr(outPtr, "',(#" as ptr<u8>);
  stdBufI32(outPtr, solidId);
  emitCStr(outPtr, "),#11);\n" as ptr<u8>);
  emitCStr(outPtr, "#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#12))GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14,#15))REPRESENTATION_CONTEXT('Context3D','3D Context'));\n" as ptr<u8>);
  emitCStr(outPtr, "#12=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-6),#13,'distance_accuracy_value','confusion accuracy');\n" as ptr<u8>);
  emitCStr(outPtr, "#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));\n" as ptr<u8>);
  emitCStr(outPtr, "#14=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));\n" as ptr<u8>);
  emitCStr(outPtr, "#15=(NAMED_UNIT(*)SOLID_ANGLE_UNIT()SI_UNIT($,.STERADIAN.));\n" as ptr<u8>);
}

@unsafe
function emitStepPoint(outPtr: usize, eid: i32, x: f64, y: f64, z: f64): void {
  stdBufByte(outPtr, 35);
  stdBufI32(outPtr, eid);
  emitCStr(outPtr, "=CARTESIAN_POINT('',(" as ptr<u8>);
  emitStepF64(outPtr, x);
  stdBufByte(outPtr, 44);
  emitStepF64(outPtr, y);
  stdBufByte(outPtr, 44);
  emitStepF64(outPtr, z);
  emitCStr(outPtr, "));\n" as ptr<u8>);
}

@unsafe
function emitStepDir(outPtr: usize, eid: i32, x: f64, y: f64, z: f64): void {
  stdBufByte(outPtr, 35);
  stdBufI32(outPtr, eid);
  emitCStr(outPtr, "=DIRECTION('',(" as ptr<u8>);
  emitStepF64(outPtr, x);
  stdBufByte(outPtr, 44);
  emitStepF64(outPtr, y);
  stdBufByte(outPtr, 44);
  emitStepF64(outPtr, z);
  emitCStr(outPtr, "));\n" as ptr<u8>);
}

@unsafe
function computeOrthoDir(nx: f64, ny: f64, nz: f64, outR: ptr<f64>): void {
  let ax: f64 = fabs(nx);
  let rx: f64 = 1.0 if ax < 0.9 else 0.0;
  let ry: f64 = 0.0 if ax < 0.9 else 1.0;
  let rz: f64 = 0.0;
  // R = normalize(ref x N)
  let cx: f64 = ry * nz - rz * ny;
  let cy: f64 = rz * nx - rx * nz;
  let cz: f64 = rx * ny - ry * nx;
  let len: f64 = sqrtF64(cx * cx + cy * cy + cz * cz);
  if (len > 1.0e-12) {
    let inv: f64 = 1.0 / len;
    outR[0] = cx * inv;
    outR[1] = cy * inv;
    outR[2] = cz * inv;
  } else {
    outR[0] = 1.0;
    outR[1] = 0.0;
    outR[2] = 0.0;
  }
}

@unsafe
export function stepExportMesh(
  meshPtr: usize,
  productNamePtr: usize,
  productNameLen: i32,
  out: ptr<Buf>
): i32 {
  if (meshPtr == 0 || (out as usize) == 0) return -1;
  let m: TriMesh = (meshPtr as TriMesh);
  let outPtr: usize = out as usize;

  emitStepHeaderAndBoilerplate(outPtr, productNamePtr, productNameLen, 10);

  let nextId: i32 = 20;
  let ptBase: i32 = nextId;
  for (let v: i32 = 0; v < m.vertCount; v += 1) {
    emitStepPoint(outPtr, nextId, m.vx[v], m.vy[v], m.vz[v]);
    nextId += 1;
  }

  let mark: usize = scratchMark();
  let faceIds: ptr<i32> = stdScratchAlloc((m.triCount if m.triCount > 0 else 1) * 4) as ptr<i32>;
  let orthoTmp: ptr<f64> = stdScratchAlloc(24) as ptr<f64>;

  for (let t: i32 = 0; t < m.triCount; t += 1) {
    let a: i32 = m.i0[t];
    let b: i32 = m.i1[t];
    let c: i32 = m.i2[t];

    let ax: f64 = m.vx[a]; let ay: f64 = m.vy[a]; let az: f64 = m.vz[a];
    let e1x: f64 = m.vx[b] - ax; let e1y: f64 = m.vy[b] - ay; let e1z: f64 = m.vz[b] - az;
    let e2x: f64 = m.vx[c] - ax; let e2y: f64 = m.vy[c] - ay; let e2z: f64 = m.vz[c] - az;

    let nx: f64 = e1y * e2z - e1z * e2y;
    let ny: f64 = e1z * e2x - e1x * e2z;
    let nz: f64 = e1x * e2y - e1y * e2x;
    let nLen: f64 = sqrtF64(nx * nx + ny * ny + nz * nz);
    if (nLen > 1.0e-18) {
      let invN: f64 = 1.0 / nLen;
      nx = nx * invN; ny = ny * invN; nz = nz * invN;
    } else {
      nx = 0.0; ny = 0.0; nz = 1.0;
    }
    computeOrthoDir(nx, ny, nz, orthoTmp);

    let dirN: i32 = nextId; nextId += 1;
    let dirR: i32 = nextId; nextId += 1;
    let ax3: i32 = nextId; nextId += 1;
    let pln: i32 = nextId; nextId += 1;
    let loopId: i32 = nextId; nextId += 1;
    let bndId: i32 = nextId; nextId += 1;
    let faceId: i32 = nextId; nextId += 1;
    faceIds[t] = faceId;

    emitStepDir(outPtr, dirN, nx, ny, nz);
    emitStepDir(outPtr, dirR, orthoTmp[0], orthoTmp[1], orthoTmp[2]);

    stdBufByte(outPtr, 35); stdBufI32(outPtr, ax3);
    emitCStr(outPtr, "=AXIS2_PLACEMENT_3D('',#");
    stdBufI32(outPtr, ptBase + a);
    emitCStr(outPtr, ",#" as ptr<u8>); stdBufI32(outPtr, dirN);
    emitCStr(outPtr, ",#" as ptr<u8>); stdBufI32(outPtr, dirR);
    emitCStr(outPtr, ");\n" as ptr<u8>);

    stdBufByte(outPtr, 35); stdBufI32(outPtr, pln);
    emitCStr(outPtr, "=PLANE('',#" as ptr<u8>); stdBufI32(outPtr, ax3); emitCStr(outPtr, ");\n" as ptr<u8>);

    stdBufByte(outPtr, 35); stdBufI32(outPtr, loopId);
    emitCStr(outPtr, "=POLY_LOOP('',(#" as ptr<u8>);
    stdBufI32(outPtr, ptBase + a);
    emitCStr(outPtr, ",#" as ptr<u8>); stdBufI32(outPtr, ptBase + b);
    emitCStr(outPtr, ",#" as ptr<u8>); stdBufI32(outPtr, ptBase + c);
    emitCStr(outPtr, "));\n" as ptr<u8>);

    stdBufByte(outPtr, 35); stdBufI32(outPtr, bndId);
    emitCStr(outPtr, "=FACE_OUTER_BOUND('',#" as ptr<u8>); stdBufI32(outPtr, loopId); emitCStr(outPtr, ",.T.);\n" as ptr<u8>);

    stdBufByte(outPtr, 35); stdBufI32(outPtr, faceId);
    emitCStr(outPtr, "=ADVANCED_FACE('',(#" as ptr<u8>); stdBufI32(outPtr, bndId);
    emitCStr(outPtr, "),#" as ptr<u8>); stdBufI32(outPtr, pln); emitCStr(outPtr, ",.T.);\n" as ptr<u8>);
  }

  let shellId: i32 = nextId;
  stdBufByte(outPtr, 35); stdBufI32(outPtr, shellId);
  emitCStr(outPtr, "=CLOSED_SHELL('',(" as ptr<u8>);
  for (let t: i32 = 0; t < m.triCount; t += 1) {
    if (t > 0) stdBufByte(outPtr, 44);
    stdBufByte(outPtr, 35);
    stdBufI32(outPtr, faceIds[t]);
  }
  emitCStr(outPtr, "));\n" as ptr<u8>);

  emitCStr(outPtr, "#10=MANIFOLD_SOLID_BREP('" as ptr<u8>);
  emitSafeStepName(outPtr, productNamePtr, productNameLen);
  emitCStr(outPtr, "',#" as ptr<u8>);
  stdBufI32(outPtr, shellId);
  emitCStr(outPtr, ");\nENDSEC;\nEND-ISO-10303-21;\n" as ptr<u8>);

  scratchReset(mark);
  return 0;
}

@unsafe
function emitBoxFace(
  outPtr: usize,
  nextIdPtr: ptr<i32>,
  origPtId: i32,
  nx: f64, ny: f64, nz: f64,
  rx: f64, ry: f64, rz: f64,
  e0: i32, s0: i32,
  e1: i32, s1: i32,
  e2: i32, s2: i32,
  e3: i32, s3: i32
): i32 {
  let dirN: i32 = nextIdPtr[0]; nextIdPtr[0] = dirN + 1;
  let dirR: i32 = nextIdPtr[0]; nextIdPtr[0] = dirR + 1;
  let ax3: i32 = nextIdPtr[0]; nextIdPtr[0] = ax3 + 1;
  let pln: i32 = nextIdPtr[0]; nextIdPtr[0] = pln + 1;
  let oe0: i32 = nextIdPtr[0]; nextIdPtr[0] = oe0 + 1;
  let oe1: i32 = nextIdPtr[0]; nextIdPtr[0] = oe1 + 1;
  let oe2: i32 = nextIdPtr[0]; nextIdPtr[0] = oe2 + 1;
  let oe3: i32 = nextIdPtr[0]; nextIdPtr[0] = oe3 + 1;
  let loopId: i32 = nextIdPtr[0]; nextIdPtr[0] = loopId + 1;
  let bndId: i32 = nextIdPtr[0]; nextIdPtr[0] = bndId + 1;
  let faceId: i32 = nextIdPtr[0]; nextIdPtr[0] = faceId + 1;

  emitStepDir(outPtr, dirN, nx, ny, nz);
  emitStepDir(outPtr, dirR, rx, ry, rz);

  stdBufByte(outPtr, 35); stdBufI32(outPtr, ax3);
  emitCStr(outPtr, "=AXIS2_PLACEMENT_3D('',#" as ptr<u8>); stdBufI32(outPtr, origPtId);
  emitCStr(outPtr, ",#" as ptr<u8>); stdBufI32(outPtr, dirN);
  emitCStr(outPtr, ",#" as ptr<u8>); stdBufI32(outPtr, dirR);
  emitCStr(outPtr, ");\n" as ptr<u8>);

  stdBufByte(outPtr, 35); stdBufI32(outPtr, pln);
  emitCStr(outPtr, "=PLANE('',#" as ptr<u8>); stdBufI32(outPtr, ax3); emitCStr(outPtr, ");\n" as ptr<u8>);

  let eArr: ptr<i32> = stdScratchAlloc(16) as ptr<i32>;
  let sArr: ptr<i32> = stdScratchAlloc(16) as ptr<i32>;
  let oArr: ptr<i32> = stdScratchAlloc(16) as ptr<i32>;
  eArr[0] = e0; eArr[1] = e1; eArr[2] = e2; eArr[3] = e3;
  sArr[0] = s0; sArr[1] = s1; sArr[2] = s2; sArr[3] = s3;
  oArr[0] = oe0; oArr[1] = oe1; oArr[2] = oe2; oArr[3] = oe3;

  for (let k: i32 = 0; k < 4; k += 1) {
    stdBufByte(outPtr, 35); stdBufI32(outPtr, oArr[k]);
    emitCStr(outPtr, "=ORIENTED_EDGE('',*,*,#" as ptr<u8>);
    stdBufI32(outPtr, eArr[k]);
    emitCStr(outPtr, ",.T.);\n" as ptr<u8> if sArr[k] != 0 else ",.F.);\n" as ptr<u8>);
  }

  stdBufByte(outPtr, 35); stdBufI32(outPtr, loopId);
  emitCStr(outPtr, "=EDGE_LOOP('',(#" as ptr<u8>);
  stdBufI32(outPtr, oe0); emitCStr(outPtr, ",#" as ptr<u8>);
  stdBufI32(outPtr, oe1); emitCStr(outPtr, ",#" as ptr<u8>);
  stdBufI32(outPtr, oe2); emitCStr(outPtr, ",#" as ptr<u8>);
  stdBufI32(outPtr, oe3); emitCStr(outPtr, "));\n" as ptr<u8>);

  stdBufByte(outPtr, 35); stdBufI32(outPtr, bndId);
  emitCStr(outPtr, "=FACE_OUTER_BOUND('',#" as ptr<u8>); stdBufI32(outPtr, loopId); emitCStr(outPtr, ",.T.);\n" as ptr<u8>);

  stdBufByte(outPtr, 35); stdBufI32(outPtr, faceId);
  emitCStr(outPtr, "=ADVANCED_FACE('',(#" as ptr<u8>); stdBufI32(outPtr, bndId);
  emitCStr(outPtr, "),#" as ptr<u8>); stdBufI32(outPtr, pln); emitCStr(outPtr, ",.T.);\n" as ptr<u8>);

  return faceId;
}

@unsafe
function emitBoxEdge(
  outPtr: usize,
  nextIdPtr: ptr<i32>,
  ptBase: i32,
  vpBase: i32,
  a: i32,
  b: i32,
  dx: f64, dy: f64, dz: f64
): i32 {
  let dirId: i32 = nextIdPtr[0]; nextIdPtr[0] = dirId + 1;
  let vecId: i32 = nextIdPtr[0]; nextIdPtr[0] = vecId + 1;
  let linId: i32 = nextIdPtr[0]; nextIdPtr[0] = linId + 1;
  let ecId: i32 = nextIdPtr[0]; nextIdPtr[0] = ecId + 1;

  emitStepDir(outPtr, dirId, dx, dy, dz);

  stdBufByte(outPtr, 35); stdBufI32(outPtr, vecId);
  emitCStr(outPtr, "=VECTOR('',#" as ptr<u8>); stdBufI32(outPtr, dirId); emitCStr(outPtr, ",1.0);\n" as ptr<u8>);

  stdBufByte(outPtr, 35); stdBufI32(outPtr, linId);
  emitCStr(outPtr, "=LINE('',#" as ptr<u8>); stdBufI32(outPtr, ptBase + a);
  emitCStr(outPtr, ",#" as ptr<u8>); stdBufI32(outPtr, vecId); emitCStr(outPtr, ");\n" as ptr<u8>);

  stdBufByte(outPtr, 35); stdBufI32(outPtr, ecId);
  emitCStr(outPtr, "=EDGE_CURVE('',#" as ptr<u8>); stdBufI32(outPtr, vpBase + a);
  emitCStr(outPtr, ",#" as ptr<u8>); stdBufI32(outPtr, vpBase + b);
  emitCStr(outPtr, ",#" as ptr<u8>); stdBufI32(outPtr, linId); emitCStr(outPtr, ",.T.);\n" as ptr<u8>);

  return ecId;
}

@unsafe
export function stepExportBoxSolid(
  namePtr: usize,
  nameLen: i32,
  lx: f64,
  ly: f64,
  lz: f64,
  tx: f64,
  ty: f64,
  tz: f64,
  out: ptr<Buf>
): i32 {
  if ((out as usize) == 0) return -1;
  let outPtr: usize = out as usize;
  emitStepHeaderAndBoilerplate(outPtr, namePtr, nameLen, 10);

  let hx: f64 = 0.5 * fabs(lx);
  let hy: f64 = 0.5 * fabs(ly);
  let hz: f64 = 0.5 * fabs(lz);

  let ptBase: i32 = 20;
  emitStepPoint(outPtr, ptBase + 0, tx - hx, ty - hy, tz - hz);
  emitStepPoint(outPtr, ptBase + 1, tx + hx, ty - hy, tz - hz);
  emitStepPoint(outPtr, ptBase + 2, tx + hx, ty + hy, tz - hz);
  emitStepPoint(outPtr, ptBase + 3, tx - hx, ty + hy, tz - hz);
  emitStepPoint(outPtr, ptBase + 4, tx - hx, ty - hy, tz + hz);
  emitStepPoint(outPtr, ptBase + 5, tx + hx, ty - hy, tz + hz);
  emitStepPoint(outPtr, ptBase + 6, tx + hx, ty + hy, tz + hz);
  emitStepPoint(outPtr, ptBase + 7, tx - hx, ty + hy, tz + hz);

  let vpBase: i32 = 28;
  for (let i: i32 = 0; i < 8; i += 1) {
    stdBufByte(outPtr, 35); stdBufI32(outPtr, vpBase + i);
    emitCStr(outPtr, "=VERTEX_POINT('',#" as ptr<u8>); stdBufI32(outPtr, ptBase + i); emitCStr(outPtr, ");\n" as ptr<u8>);
  }

  let mark: usize = scratchMark();
  let nextIdBox: ptr<i32> = stdScratchAlloc(4) as ptr<i32>;
  nextIdBox[0] = 36;

  // 12 edges
  let e0: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 0, 1, 1.0, 0.0, 0.0);
  let e1: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 1, 2, 0.0, 1.0, 0.0);
  let e2: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 2, 3, -1.0, 0.0, 0.0);
  let e3: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 3, 0, 0.0, -1.0, 0.0);
  let e4: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 4, 5, 1.0, 0.0, 0.0);
  let e5: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 5, 6, 0.0, 1.0, 0.0);
  let e6: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 6, 7, -1.0, 0.0, 0.0);
  let e7: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 7, 4, 0.0, -1.0, 0.0);
  let e8: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 0, 4, 0.0, 0.0, 1.0);
  let e9: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 1, 5, 0.0, 0.0, 1.0);
  let e10: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 2, 6, 0.0, 0.0, 1.0);
  let e11: i32 = emitBoxEdge(outPtr, nextIdBox, ptBase, vpBase, 3, 7, 0.0, 0.0, 1.0);

  // 6 outward-oriented faces
  let f0: i32 = emitBoxFace(outPtr, nextIdBox, ptBase + 0, 0.0, 0.0, -1.0, 1.0, 0.0, 0.0, e3, 0, e2, 0, e1, 0, e0, 0); // -Z
  let f1: i32 = emitBoxFace(outPtr, nextIdBox, ptBase + 4, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, e4, 1, e5, 1, e6, 1, e7, 1);  // +Z
  let f2: i32 = emitBoxFace(outPtr, nextIdBox, ptBase + 0, 0.0, -1.0, 0.0, 1.0, 0.0, 0.0, e0, 1, e9, 1, e4, 0, e8, 0); // -Y
  let f3: i32 = emitBoxFace(outPtr, nextIdBox, ptBase + 2, 0.0, 1.0, 0.0, -1.0, 0.0, 0.0, e2, 1, e11, 1, e6, 0, e10, 0); // +Y
  let f4: i32 = emitBoxFace(outPtr, nextIdBox, ptBase + 0, -1.0, 0.0, 0.0, 0.0, 1.0, 0.0, e8, 1, e7, 0, e11, 0, e3, 1); // -X
  let f5: i32 = emitBoxFace(outPtr, nextIdBox, ptBase + 1, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, e1, 1, e10, 1, e5, 0, e9, 0);  // +X

  let shellId: i32 = nextIdBox[0];
  stdBufByte(outPtr, 35); stdBufI32(outPtr, shellId);
  emitCStr(outPtr, "=CLOSED_SHELL('',(#" as ptr<u8>);
  stdBufI32(outPtr, f0); emitCStr(outPtr, ",#" as ptr<u8>);
  stdBufI32(outPtr, f1); emitCStr(outPtr, ",#" as ptr<u8>);
  stdBufI32(outPtr, f2); emitCStr(outPtr, ",#" as ptr<u8>);
  stdBufI32(outPtr, f3); emitCStr(outPtr, ",#" as ptr<u8>);
  stdBufI32(outPtr, f4); emitCStr(outPtr, ",#" as ptr<u8>);
  stdBufI32(outPtr, f5); emitCStr(outPtr, "));\n" as ptr<u8>);

  emitCStr(outPtr, "#10=MANIFOLD_SOLID_BREP('" as ptr<u8>);
  emitSafeStepName(outPtr, namePtr, nameLen);
  emitCStr(outPtr, "',#" as ptr<u8>);
  stdBufI32(outPtr, shellId);
  emitCStr(outPtr, ");\nENDSEC;\nEND-ISO-10303-21;\n" as ptr<u8>);

  scratchReset(mark);
  return 0;
}

@inline
function isIdentChar(ch: i32): bool {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch == 95;
}

@inline
function toUpperAscii(ch: i32): i32 {
  if (ch >= 97 && ch <= 122) return ch - 32;
  return ch;
}

@unsafe
function wordMatches(buf: usize, start: i32, end: i32, lit: ptr<u8>, litLen: i32): bool {
  if (end - start != litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    let a: i32 = toUpperAscii(load<u8>(buf + ((start + i) as usize)) as i32);
    let b: i32 = load<u8>((lit as usize) + (i as usize)) as i32;
    if (a != b) return false;
  }
  return true;
}

@unsafe
function containsAscii(buf: usize, len: i32, needle: ptr<u8>, nLen: i32): bool {
  if (nLen <= 0) return true;
  if (len < nLen) return false;
  let lim: i32 = len - nLen;
  for (let i: i32 = 0; i <= lim; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < nLen; j += 1) {
      if ((load<u8>(buf + ((i + j) as usize)) as i32) != (load<u8>((needle as usize) + (j as usize)) as i32)) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

@unsafe
function parseStepF64(buf: usize, len: i32, posPtr: ptr<i32>): f64 {
  let i: i32 = posPtr[0];
  while (i < len) {
    let c: i32 = load<u8>(buf + (i as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) { i += 1; continue; }
    break;
  }
  let neg: bool = false;
  if (i < len) {
    let c: i32 = load<u8>(buf + (i as usize)) as i32;
    if (c == 45) { neg = true; i += 1; }
    else if (c == 43) { i += 1; }
  }
  let val: f64 = 0.0;
  while (i < len) {
    let c: i32 = load<u8>(buf + (i as usize)) as i32;
    if (c < 48 || c > 57) break;
    val = val * 10.0 + ((c - 48) as f64);
    i += 1;
  }
  if (i < len && (load<u8>(buf + (i as usize)) as i32) == 46) {
    i += 1;
    let place: f64 = 0.1;
    while (i < len) {
      let c: i32 = load<u8>(buf + (i as usize)) as i32;
      if (c < 48 || c > 57) break;
      val = val + ((c - 48) as f64) * place;
      place = place * 0.1;
      i += 1;
    }
  }
  if (i < len) {
    let ec: i32 = load<u8>(buf + (i as usize)) as i32;
    if (ec == 101 || ec == 69) {
      i += 1;
      let eNeg: bool = false;
      if (i < len) {
        let sc: i32 = load<u8>(buf + (i as usize)) as i32;
        if (sc == 45) { eNeg = true; i += 1; }
        else if (sc == 43) { i += 1; }
      }
      let exp: i32 = 0;
      while (i < len) {
        let c: i32 = load<u8>(buf + (i as usize)) as i32;
        if (c < 48 || c > 57) break;
        exp = exp * 10 + (c - 48);
        i += 1;
      }
      let pow10: f64 = 1.0;
      while (exp > 0 && exp < 320) {
        pow10 = pow10 * 10.0;
        exp -= 1;
      }
      val = (val / pow10) if eNeg else (val * pow10);
    }
  }
  posPtr[0] = i;
  return -val if neg else val;
}

@unsafe
export function stepParseSummary(
  stepPtr: usize,
  stepLen: i32,
  outPoints: ptr<i32>,
  outFaces: ptr<i32>,
  outSolids: ptr<i32>,
  outMinX: ptr<f64>,
  outMaxX: ptr<f64>
): i32 {
  if ((outPoints as usize) != 0) outPoints[0] = 0;
  if ((outFaces as usize) != 0) outFaces[0] = 0;
  if ((outSolids as usize) != 0) outSolids[0] = 0;
  if ((outMinX as usize) != 0) outMinX[0] = 0.0;
  if ((outMaxX as usize) != 0) outMaxX[0] = 0.0;

  if (stepPtr == 0 || stepLen <= 0) return -1;
  if (!containsAscii(stepPtr, stepLen, "ISO-10303-21" as ptr<u8>, 12)) return -1;

  let points: i32 = 0;
  let faces: i32 = 0;
  let solids: i32 = 0;
  let minX: f64 = 1.0e300;
  let maxX: f64 = -1.0e300;

  let mark: usize = scratchMark();
  let posBox: ptr<i32> = stdScratchAlloc(4) as ptr<i32>;

  let i: i32 = 0;
  while (i < stepLen) {
    let ch: i32 = load<u8>(stepPtr + (i as usize)) as i32;
    if (ch == 39) {
      // Skip single-quoted STEP string
      i += 1;
      while (i < stepLen) {
        if ((load<u8>(stepPtr + (i as usize)) as i32) == 39) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch == 47 && i + 1 < stepLen && (load<u8>(stepPtr + ((i + 1) as usize)) as i32) == 42) {
      i += 2;
      while (i + 1 < stepLen) {
        if ((load<u8>(stepPtr + (i as usize)) as i32) == 42 && (load<u8>(stepPtr + ((i + 1) as usize)) as i32) == 47) {
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (isIdentChar(ch)) {
      let s: i32 = i;
      while (i < stepLen && isIdentChar(load<u8>(stepPtr + (i as usize)) as i32)) {
        i += 1;
      }
      if (wordMatches(stepPtr, s, i, "CARTESIAN_POINT" as ptr<u8>, 15)) {
        points += 1;
        // Skip outer '(' and quoted name to reach coordinate '('
        let j: i32 = i;
        while (j < stepLen && (load<u8>(stepPtr + (j as usize)) as i32) != 40) j += 1;
        if (j < stepLen) {
          j += 1;
          while (j < stepLen && (load<u8>(stepPtr + (j as usize)) as i32) != 59) {
            let cj: i32 = load<u8>(stepPtr + (j as usize)) as i32;
            if (cj == 39) {
              j += 1;
              while (j < stepLen && (load<u8>(stepPtr + (j as usize)) as i32) != 39) j += 1;
              if (j < stepLen) j += 1;
              continue;
            }
            if (cj == 40) {
              posBox[0] = j + 1;
              let xv: f64 = parseStepF64(stepPtr, stepLen, posBox);
              if (xv < minX) minX = xv;
              if (xv > maxX) maxX = xv;
              break;
            }
            j += 1;
          }
        }
      } else if (
        wordMatches(stepPtr, s, i, "ADVANCED_FACE" as ptr<u8>, 13) ||
        wordMatches(stepPtr, s, i, "FACE_SURFACE" as ptr<u8>, 12) ||
        wordMatches(stepPtr, s, i, "TRIANGULATED_FACE" as ptr<u8>, 17)
      ) {
        faces += 1;
      } else if (
        wordMatches(stepPtr, s, i, "MANIFOLD_SOLID_BREP" as ptr<u8>, 19) ||
        wordMatches(stepPtr, s, i, "FACETED_BREP" as ptr<u8>, 12) ||
        wordMatches(stepPtr, s, i, "BREP_WITH_VOIDS" as ptr<u8>, 15)
      ) {
        solids += 1;
      }
      continue;
    }
    i += 1;
  }

  scratchReset(mark);
  if ((outPoints as usize) != 0) outPoints[0] = points;
  if ((outFaces as usize) != 0) outFaces[0] = faces;
  if ((outSolids as usize) != 0) outSolids[0] = solids;
  if (points > 0) {
    if ((outMinX as usize) != 0) outMinX[0] = minX;
    if ((outMaxX as usize) != 0) outMaxX[0] = maxX;
  }
  return 0;
}

function mateAccumRow(
  n: i32,
  matA: ptr<f64>,
  gVec: ptr<f64>,
  cols: ptr<i32>,
  vals: ptr<f64>,
  kLen: i32,
  r: f64
): void {
  for (let a: i32 = 0; a < kLen; a += 1) {
    let ca: i32 = cols[a];
    if (ca < 0) continue;
    let va: f64 = vals[a];
    if (va == 0.0) continue;
    gVec[ca] = gVec[ca] - va * r;
    for (let b: i32 = 0; b < kLen; b += 1) {
      let cb: i32 = cols[b];
      if (cb < 0) continue;
      matA[ca * n + cb] = matA[ca * n + cb] + va * vals[b];
    }
  }
}

function solveMateLinear(n: i32, a: ptr<f64>, b: ptr<f64>, x: ptr<f64>): bool {
  for (let i: i32 = 0; i < n; i += 1) x[i] = b[i];
  for (let col: i32 = 0; col < n; col += 1) {
    let pivRow: i32 = col;
    let pivAbs: f64 = fabs(a[col * n + col]);
    for (let r: i32 = col + 1; r < n; r += 1) {
      let v: f64 = fabs(a[r * n + col]);
      if (v > pivAbs) {
        pivAbs = v;
        pivRow = r;
      }
    }
    if (pivAbs < 1.0e-15) return false;
    if (pivRow != col) {
      for (let c: i32 = col; c < n; c += 1) {
        let tmp: f64 = a[col * n + c];
        a[col * n + c] = a[pivRow * n + c];
        a[pivRow * n + c] = tmp;
      }
      let tmpB: f64 = x[col];
      x[col] = x[pivRow];
      x[pivRow] = tmpB;
    }
    let diag: f64 = a[col * n + col];
    for (let r: i32 = col + 1; r < n; r += 1) {
      let fac: f64 = a[r * n + col] / diag;
      if (fac == 0.0) continue;
      for (let c: i32 = col; c < n; c += 1) {
        a[r * n + c] = a[r * n + c] - fac * a[col * n + c];
      }
      x[r] = x[r] - fac * x[col];
    }
  }
  for (let r: i32 = n - 1; r >= 0; r -= 1) {
    let acc: f64 = x[r];
    for (let c: i32 = r + 1; c < n; c += 1) {
      acc = acc - a[r * n + c] * x[c];
    }
    x[r] = acc / a[r * n + r];
  }
  return true;
}

function evalMates(
  partCount: i32,
  tx: ptr<f64>,
  ty: ptr<f64>,
  tz: ptr<f64>,
  mateCount: i32,
  kind: ptr<i32>,
  partA: ptr<i32>,
  partB: ptr<i32>,
  offX: ptr<f64>,
  offY: ptr<f64>,
  offZ: ptr<f64>,
  n: i32,
  buildEq: bool,
  matA: ptr<f64>,
  gVec: ptr<f64>,
  cols: ptr<i32>,
  vals: ptr<f64>,
  outMaxAbs: ptr<f64>
): f64 {
  if (buildEq) {
    let nn: i32 = n * n;
    for (let i: i32 = 0; i < nn; i += 1) matA[i] = 0.0;
    for (let i: i32 = 0; i < n; i += 1) gVec[i] = 0.0;
  }
  let sumSq: f64 = 0.0;
  let maxAbs: f64 = 0.0;

  for (let m: i32 = 0; m < mateCount; m += 1) {
    let a: i32 = partA[m];
    let b: i32 = partB[m];
    if (a < 0 || a >= partCount || b < 0 || b >= partCount || a == b) continue;

    let ax: i32 = (a - 1) * 3 if a > 0 else -1;
    let ay: i32 = ax + 1 if ax >= 0 else -1;
    let az: i32 = ax + 2 if ax >= 0 else -1;
    let bx: i32 = (b - 1) * 3 if b > 0 else -1;
    let by: i32 = bx + 1 if bx >= 0 else -1;
    let bz: i32 = bx + 2 if bx >= 0 else -1;

    let ox: f64 = offX[m];
    let oy: f64 = offY[m];
    let oz: f64 = offZ[m];
    let mk: i32 = kind[m];

    switch (mk) {
      0 => {
        // MateKind.Coincident
        let rx: f64 = (tx[b] - tx[a]) - ox;
        let ry: f64 = (ty[b] - ty[a]) - oy;
        let rz: f64 = (tz[b] - tz[a]) - oz;
        sumSq += rx * rx + ry * ry + rz * rz;
        if (fabs(rx) > maxAbs) maxAbs = fabs(rx);
        if (fabs(ry) > maxAbs) maxAbs = fabs(ry);
        if (fabs(rz) > maxAbs) maxAbs = fabs(rz);
        if (buildEq) {
          cols[0] = ax; vals[0] = -1.0; cols[1] = bx; vals[1] = 1.0;
          mateAccumRow(n, matA, gVec, cols, vals, 2, rx);
          cols[0] = ay; vals[0] = -1.0; cols[1] = by; vals[1] = 1.0;
          mateAccumRow(n, matA, gVec, cols, vals, 2, ry);
          cols[0] = az; vals[0] = -1.0; cols[1] = bz; vals[1] = 1.0;
          mateAccumRow(n, matA, gVec, cols, vals, 2, rz);
        }
      },
      1 => {
        // MateKind.Concentric
        let rx: f64 = (tx[b] - tx[a]) - ox;
        let ry: f64 = (ty[b] - ty[a]) - oy;
        sumSq += rx * rx + ry * ry;
        if (fabs(rx) > maxAbs) maxAbs = fabs(rx);
        if (fabs(ry) > maxAbs) maxAbs = fabs(ry);
        if (buildEq) {
          cols[0] = ax; vals[0] = -1.0; cols[1] = bx; vals[1] = 1.0;
          mateAccumRow(n, matA, gVec, cols, vals, 2, rx);
          cols[0] = ay; vals[0] = -1.0; cols[1] = by; vals[1] = 1.0;
          mateAccumRow(n, matA, gVec, cols, vals, 2, ry);
        }
      },
      2 => {
        // MateKind.Distance
        let dx: f64 = tx[b] - tx[a];
        let dy: f64 = ty[b] - ty[a];
        let dz: f64 = tz[b] - tz[a];
        let dist: f64 = sqrtF64(dx * dx + dy * dy + dz * dz);
        let targetD: f64 = sqrtF64(ox * ox + oy * oy + oz * oz);
        let r: f64 = dist - targetD;
        sumSq += r * r;
        if (fabs(r) > maxAbs) maxAbs = fabs(r);
        if (buildEq) {
          let ux: f64 = 1.0;
          let uy: f64 = 0.0;
          let uz: f64 = 0.0;
          if (dist > 1.0e-12) {
            ux = dx / dist; uy = dy / dist; uz = dz / dist;
          } else if (targetD > 1.0e-12) {
            ux = ox / targetD; uy = oy / targetD; uz = oz / targetD;
          }
          cols[0] = ax; vals[0] = -ux;
          cols[1] = ay; vals[1] = -uy;
          cols[2] = az; vals[2] = -uz;
          cols[3] = bx; vals[3] = ux;
          cols[4] = by; vals[4] = uy;
          cols[5] = bz; vals[5] = uz;
          mateAccumRow(n, matA, gVec, cols, vals, 6, r);
        }
      },
      _ => {}
    }
  }

  if ((outMaxAbs as usize) != 0) outMaxAbs[0] = maxAbs;
  return 0.5 * sumSq;
}

export function assemblyMatesSolve(
  partCount: i32,
  tx: ptr<f64>,
  ty: ptr<f64>,
  tz: ptr<f64>,
  mateCount: i32,
  kind: ptr<i32>,
  partA: ptr<i32>,
  partB: ptr<i32>,
  offX: ptr<f64>,
  offY: ptr<f64>,
  offZ: ptr<f64>
): i32 {
  if (partCount <= 0 || (tx as usize) == 0 || (ty as usize) == 0 || (tz as usize) == 0) return -1;
  if (mateCount <= 0) return 1;
  if ((kind as usize) == 0 || (partA as usize) == 0 || (partB as usize) == 0) return -1;
  if ((offX as usize) == 0 || (offY as usize) == 0 || (offZ as usize) == 0) return -1;

  let n: i32 = (partCount - 1) * 3;
  let mark: usize = scratchMark();
  let cols: ptr<i32> = stdScratchAlloc(6 * 4) as ptr<i32>;
  let vals: ptr<f64> = stdScratchAlloc(6 * 8) as ptr<f64>;
  let maxAbsBox: ptr<f64> = stdScratchAlloc(8) as ptr<f64>;

  if (n <= 0) {
    evalMates(partCount, tx, ty, tz, mateCount, kind, partA, partB, offX, offY, offZ, 0, false, 0 as ptr<f64>, 0 as ptr<f64>, cols, vals, maxAbsBox);
    let ok: i32 = 1 if maxAbsBox[0] <= 1.0e-6 else 0;
    scratchReset(mark);
    return ok;
  }

  let matA: ptr<f64> = stdScratchAlloc(n * n * 8) as ptr<f64>;
  let matDamped: ptr<f64> = stdScratchAlloc(n * n * 8) as ptr<f64>;
  let gVec: ptr<f64> = stdScratchAlloc(n * 8) as ptr<f64>;
  let delta: ptr<f64> = stdScratchAlloc(n * 8) as ptr<f64>;
  let saveX: ptr<f64> = stdScratchAlloc(partCount * 8) as ptr<f64>;
  let saveY: ptr<f64> = stdScratchAlloc(partCount * 8) as ptr<f64>;
  let saveZ: ptr<f64> = stdScratchAlloc(partCount * 8) as ptr<f64>;

  let tol: f64 = 1.0e-7;
  let lambda: f64 = 1.0e-5;
  let converged: i32 = 0;

  let cost: f64 = evalMates(partCount, tx, ty, tz, mateCount, kind, partA, partB, offX, offY, offZ, n, true, matA, gVec, cols, vals, maxAbsBox);
  if (maxAbsBox[0] <= tol) {
    converged = 1;
  } else {
    for (let iter: i32 = 0; iter < 60; iter += 1) {
      let accepted: bool = false;
      for (let p: i32 = 0; p < partCount; p += 1) {
        saveX[p] = tx[p];
        saveY[p] = ty[p];
        saveZ[p] = tz[p];
      }

      for (let lmTry: i32 = 0; lmTry < 10; lmTry += 1) {
        let nn: i32 = n * n;
        for (let k: i32 = 0; k < nn; k += 1) matDamped[k] = matA[k];
        for (let i: i32 = 0; i < n; i += 1) {
          matDamped[i * n + i] = matDamped[i * n + i] + lambda * fmax(1.0, matA[i * n + i]);
        }

        if (solveMateLinear(n, matDamped, gVec, delta)) {
          for (let p: i32 = 1; p < partCount; p += 1) {
            let vi: i32 = (p - 1) * 3;
            tx[p] = saveX[p] + delta[vi];
            ty[p] = saveY[p] + delta[vi + 1];
            tz[p] = saveZ[p] + delta[vi + 2];
          }
          let newCost: f64 = evalMates(partCount, tx, ty, tz, mateCount, kind, partA, partB, offX, offY, offZ, n, false, matA, gVec, cols, vals, maxAbsBox);
          if (newCost < cost || maxAbsBox[0] <= tol) {
            cost = newCost;
            lambda = fmax(lambda * 0.3, 1.0e-12);
            accepted = true;
            if (maxAbsBox[0] <= tol) converged = 1;
            break;
          }
        }
        for (let p: i32 = 0; p < partCount; p += 1) {
          tx[p] = saveX[p];
          ty[p] = saveY[p];
          tz[p] = saveZ[p];
        }
        lambda = lambda * 10.0;
        if (lambda > 1.0e12) break;
      }

      if (converged != 0 || !accepted) break;
      cost = evalMates(partCount, tx, ty, tz, mateCount, kind, partA, partB, offX, offY, offZ, n, true, matA, gVec, cols, vals, maxAbsBox);
      if (maxAbsBox[0] <= tol) {
        converged = 1;
        break;
      }
    }
  }

  scratchReset(mark);
  return converged;
}
