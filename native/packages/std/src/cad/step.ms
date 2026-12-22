// SPDX-License-Identifier: AGPL-3.0-or-later
// ISO-10303-21 STEP AP214/AP242 Serializer, Summary Parser, & 3D Assembly Mate Solver.
import { scratchAlloc, scratchMark, scratchReset } from "../mem/arena";
import { abs, floor, max, sqrt } from "../core/math";
import { ByteBuffer } from "../text/byte-buffer";
import { String } from "../text/string";
import { TriMesh } from "./csg";

export enum MateKind {
  Coincident = 0,
  Concentric = 1,
  Distance = 2,
}

function stepEmitSafeName(out: ByteBuffer, name: String): void {
  let len: i32 = name.len as i32;
  if ((name.data as usize) == 0 || len <= 0) {
    out.writeString("Part" as u8*);
    return;
  }
  unsafe {
    let p: u8* = name.data;
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = p[i] as i32;
      if (c == 39 || c < 32 || c > 126) {
        out.writeByte(95);
      } else {
        out.writeByte(c);
      }
    }
  }
}

function stepEmitF64(out: ByteBuffer, val: f64): void {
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
    out.writeByte(69); // 'E'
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

function stepEmitHeader(out: ByteBuffer, name: String, solidId: i32): void {
  out.writeString("ISO-10303-21;\nHEADER;\n" as u8*);
  out.writeString("FILE_DESCRIPTION(('STEP AP242'),'2;1');\n" as u8*);
  out.writeString("FILE_NAME('" as u8*);
  stepEmitSafeName(out, name);
  out.writeString(".stp','2026-01-01T00:00:00',('ModelScript'),('ModelScript'),'MSX-CAD','MSX-CAD','');\n" as u8*);
  out.writeString("FILE_SCHEMA(('AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF'));\n" as u8*);
  out.writeString("ENDSEC;\nDATA;\n" as u8*);
  out.writeString("#1=APPLICATION_CONTEXT('managed model based 3d engineering');\n" as u8*);
  out.writeString("#2=PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');\n" as u8*);
  out.writeString("#3=PRODUCT('" as u8*);
  stepEmitSafeName(out, name);
  out.writeString("','" as u8*);
  stepEmitSafeName(out, name);
  out.writeString("','',(#4));\n" as u8*);
  out.writeString("#4=PRODUCT_CONTEXT('',#1,'mechanical');\n" as u8*);
  out.writeString("#5=PRODUCT_DEFINITION_FORMATION('','',#3);\n" as u8*);
  out.writeString("#6=PRODUCT_DEFINITION('design','',#5,#2);\n" as u8*);
  out.writeString("#7=PRODUCT_DEFINITION_SHAPE('','',#6);\n" as u8*);
  out.writeString("#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);\n" as u8*);
  out.writeString("#9=ADVANCED_BREP_SHAPE_REPRESENTATION('" as u8*);
  stepEmitSafeName(out, name);
  out.writeString("',(#" as u8*);
  out.writeDecimalI32(solidId);
  out.writeString("),#11);\n" as u8*);
  out.writeString("#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#12))GLOBAL_UNIT_ASSIGNED_CONTEXT((#13,#14,#15))REPRESENTATION_CONTEXT('Context3D','3D Context'));\n" as u8*);
  out.writeString("#12=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-6),#13,'distance_accuracy_value','confusion accuracy');\n" as u8*);
  out.writeString("#13=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));\n" as u8*);
  out.writeString("#14=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));\n" as u8*);
  out.writeString("#15=(NAMED_UNIT(*)SOLID_ANGLE_UNIT()SI_UNIT($,.STERADIAN.));\n" as u8*);
}

function stepEmitPoint(out: ByteBuffer, eid: i32, x: f64, y: f64, z: f64): void {
  out.writeByte(35);
  out.writeDecimalI32(eid);
  out.writeString("=CARTESIAN_POINT('',(" as u8*);
  stepEmitF64(out, x);
  out.writeByte(44);
  stepEmitF64(out, y);
  out.writeByte(44);
  stepEmitF64(out, z);
  out.writeString("));\n" as u8*);
}

function stepEmitDir(out: ByteBuffer, eid: i32, x: f64, y: f64, z: f64): void {
  out.writeByte(35);
  out.writeDecimalI32(eid);
  out.writeString("=DIRECTION('',(" as u8*);
  stepEmitF64(out, x);
  out.writeByte(44);
  stepEmitF64(out, y);
  out.writeByte(44);
  stepEmitF64(out, z);
  out.writeString("));\n" as u8*);
}

function stepComputeOrthoDir(nx: f64, ny: f64, nz: f64, outR: f64*): void {
  let ax: f64 = abs(nx);
  let rx: f64 = 1.0 if ax < 0.9 else 0.0;
  let ry: f64 = 0.0 if ax < 0.9 else 1.0;
  let rz: f64 = 0.0;
  let cx: f64 = ry * nz - rz * ny;
  let cy: f64 = rz * nx - rx * nz;
  let cz: f64 = rx * ny - ry * nx;
  let len: f64 = sqrt(cx * cx + cy * cy + cz * cz);
  unsafe {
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
}

@alloc(ManualScratch)
export function stepExportMesh(m: TriMesh, productName: String, out: ByteBuffer): i32 {
  if ((m as usize) == 0 || (out as usize) == 0) return -1;

  stepEmitHeader(out, productName, 10);

  let nextId: i32 = 20;
  let ptBase: i32 = nextId;
  unsafe {
    for (let v: i32 = 0; v < m.vertCount; v += 1) {
      stepEmitPoint(out, nextId, m.vx[v], m.vy[v], m.vz[v]);
      nextId += 1;
    }
  }

  let saved: usize = scratchMark();
  let fCount: i32 = m.triCount if m.triCount > 0 else 1;
  unsafe {
    let faceIds: i32* = scratchAlloc((fCount as usize) * 4usize) as i32*;
    let orthoTmp: f64* = scratchAlloc(24usize) as f64*;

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
      let nLen: f64 = sqrt(nx * nx + ny * ny + nz * nz);
      if (nLen > 1.0e-18) {
        let invN: f64 = 1.0 / nLen;
        nx = nx * invN; ny = ny * invN; nz = nz * invN;
      } else {
        nx = 0.0; ny = 0.0; nz = 1.0;
      }
      stepComputeOrthoDir(nx, ny, nz, orthoTmp);

      let dirN: i32 = nextId; nextId += 1;
      let dirR: i32 = nextId; nextId += 1;
      let ax3: i32 = nextId; nextId += 1;
      let pln: i32 = nextId; nextId += 1;
      let loopId: i32 = nextId; nextId += 1;
      let bndId: i32 = nextId; nextId += 1;
      let faceId: i32 = nextId; nextId += 1;
      faceIds[t] = faceId;

      stepEmitDir(out, dirN, nx, ny, nz);
      stepEmitDir(out, dirR, orthoTmp[0], orthoTmp[1], orthoTmp[2]);

      out.writeByte(35); out.writeDecimalI32(ax3);
      out.writeString("=AXIS2_PLACEMENT_3D('',#" as u8*);
      out.writeDecimalI32(ptBase + a);
      out.writeString(",#" as u8*); out.writeDecimalI32(dirN);
      out.writeString(",#" as u8*); out.writeDecimalI32(dirR);
      out.writeString(");\n" as u8*);

      out.writeByte(35); out.writeDecimalI32(pln);
      out.writeString("=PLANE('',#" as u8*); out.writeDecimalI32(ax3); out.writeString(");\n" as u8*);

      out.writeByte(35); out.writeDecimalI32(loopId);
      out.writeString("=POLY_LOOP('',(#" as u8*);
      out.writeDecimalI32(ptBase + a);
      out.writeString(",#" as u8*); out.writeDecimalI32(ptBase + b);
      out.writeString(",#" as u8*); out.writeDecimalI32(ptBase + c);
      out.writeString("));\n" as u8*);

      out.writeByte(35); out.writeDecimalI32(bndId);
      out.writeString("=FACE_OUTER_BOUND('',#" as u8*); out.writeDecimalI32(loopId); out.writeString(",.T.);\n" as u8*);

      out.writeByte(35); out.writeDecimalI32(faceId);
      out.writeString("=ADVANCED_FACE('',(#" as u8*); out.writeDecimalI32(bndId);
      out.writeString("),#" as u8*); out.writeDecimalI32(pln); out.writeString(",.T.);\n" as u8*);
    }

    let shellId: i32 = nextId;
    out.writeByte(35); out.writeDecimalI32(shellId);
    out.writeString("=CLOSED_SHELL('',(" as u8*);
    for (let t: i32 = 0; t < m.triCount; t += 1) {
      if (t > 0) out.writeByte(44);
      out.writeByte(35);
      out.writeDecimalI32(faceIds[t]);
    }
    out.writeString("));\n" as u8*);

    out.writeString("#10=MANIFOLD_SOLID_BREP('" as u8*);
    stepEmitSafeName(out, productName);
    out.writeString("',#" as u8*);
    out.writeDecimalI32(shellId);
    out.writeString(");\nENDSEC;\nEND-ISO-10303-21;\n" as u8*);
  }

  scratchReset(saved);
  return 0;
}

@alloc(ManualScratch)
function stepEmitBoxFace(
  out: ByteBuffer,
  nextIdPtr: i32*,
  origPtId: i32,
  nx: f64, ny: f64, nz: f64,
  rx: f64, ry: f64, rz: f64,
  e0: i32, s0: i32,
  e1: i32, s1: i32,
  e2: i32, s2: i32,
  e3: i32, s3: i32
): i32 {
  let faceId: i32 = -1;
  unsafe {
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
    faceId = nextIdPtr[0]; nextIdPtr[0] = faceId + 1;

    stepEmitDir(out, dirN, nx, ny, nz);
    stepEmitDir(out, dirR, rx, ry, rz);

    out.writeByte(35); out.writeDecimalI32(ax3);
    out.writeString("=AXIS2_PLACEMENT_3D('',#" as u8*); out.writeDecimalI32(origPtId);
    out.writeString(",#" as u8*); out.writeDecimalI32(dirN);
    out.writeString(",#" as u8*); out.writeDecimalI32(dirR);
    out.writeString(");\n" as u8*);

    out.writeByte(35); out.writeDecimalI32(pln);
    out.writeString("=PLANE('',#" as u8*); out.writeDecimalI32(ax3); out.writeString(");\n" as u8*);

    let eArr: i32* = scratchAlloc(16usize) as i32*;
    let sArr: i32* = scratchAlloc(16usize) as i32*;
    let oArr: i32* = scratchAlloc(16usize) as i32*;
    eArr[0] = e0; eArr[1] = e1; eArr[2] = e2; eArr[3] = e3;
    sArr[0] = s0; sArr[1] = s1; sArr[2] = s2; sArr[3] = s3;
    oArr[0] = oe0; oArr[1] = oe1; oArr[2] = oe2; oArr[3] = oe3;

    for (let k: i32 = 0; k < 4; k += 1) {
      out.writeByte(35); out.writeDecimalI32(oArr[k]);
      out.writeString("=ORIENTED_EDGE('',*,*,#" as u8*);
      out.writeDecimalI32(eArr[k]);
      if (sArr[k] != 0) {
        out.writeString(",.T.);\n" as u8*);
      } else {
        out.writeString(",.F.);\n" as u8*);
      }
    }

    out.writeByte(35); out.writeDecimalI32(loopId);
    out.writeString("=EDGE_LOOP('',(#" as u8*);
    out.writeDecimalI32(oe0); out.writeString(",#" as u8*);
    out.writeDecimalI32(oe1); out.writeString(",#" as u8*);
    out.writeDecimalI32(oe2); out.writeString(",#" as u8*);
    out.writeDecimalI32(oe3); out.writeString("));\n" as u8*);

    out.writeByte(35); out.writeDecimalI32(bndId);
    out.writeString("=FACE_OUTER_BOUND('',#" as u8*); out.writeDecimalI32(loopId); out.writeString(",.T.);\n" as u8*);

    out.writeByte(35); out.writeDecimalI32(faceId);
    out.writeString("=ADVANCED_FACE('',(#" as u8*); out.writeDecimalI32(bndId);
    out.writeString("),#" as u8*); out.writeDecimalI32(pln); out.writeString(",.T.);\n" as u8*);
  }
  return faceId;
}

function stepEmitBoxEdge(
  out: ByteBuffer,
  nextIdPtr: i32*,
  ptBase: i32,
  vpBase: i32,
  a: i32,
  b: i32,
  dx: f64, dy: f64, dz: f64
): i32 {
  let ecId: i32 = -1;
  unsafe {
    let dirId: i32 = nextIdPtr[0]; nextIdPtr[0] = dirId + 1;
    let vecId: i32 = nextIdPtr[0]; nextIdPtr[0] = vecId + 1;
    let linId: i32 = nextIdPtr[0]; nextIdPtr[0] = linId + 1;
    ecId = nextIdPtr[0]; nextIdPtr[0] = ecId + 1;

    stepEmitDir(out, dirId, dx, dy, dz);

    out.writeByte(35); out.writeDecimalI32(vecId);
    out.writeString("=VECTOR('',#" as u8*); out.writeDecimalI32(dirId); out.writeString(",1.0);\n" as u8*);

    out.writeByte(35); out.writeDecimalI32(linId);
    out.writeString("=LINE('',#" as u8*); out.writeDecimalI32(ptBase + a);
    out.writeString(",#" as u8*); out.writeDecimalI32(vecId); out.writeString(");\n" as u8*);

    out.writeByte(35); out.writeDecimalI32(ecId);
    out.writeString("=EDGE_CURVE('',#" as u8*); out.writeDecimalI32(vpBase + a);
    out.writeString(",#" as u8*); out.writeDecimalI32(vpBase + b);
    out.writeString(",#" as u8*); out.writeDecimalI32(linId); out.writeString(",.T.);\n" as u8*);
  }
  return ecId;
}

@alloc(ManualScratch)
export function stepExportBoxSolid(
  name: String,
  lx: f64,
  ly: f64,
  lz: f64,
  tx: f64,
  ty: f64,
  tz: f64,
  out: ByteBuffer
): i32 {
  if ((out as usize) == 0) return -1;
  stepEmitHeader(out, name, 10);

  let hx: f64 = 0.5 * abs(lx);
  let hy: f64 = 0.5 * abs(ly);
  let hz: f64 = 0.5 * abs(lz);

  let ptBase: i32 = 20;
  stepEmitPoint(out, ptBase + 0, tx - hx, ty - hy, tz - hz);
  stepEmitPoint(out, ptBase + 1, tx + hx, ty - hy, tz - hz);
  stepEmitPoint(out, ptBase + 2, tx + hx, ty + hy, tz - hz);
  stepEmitPoint(out, ptBase + 3, tx - hx, ty + hy, tz - hz);
  stepEmitPoint(out, ptBase + 4, tx - hx, ty - hy, tz + hz);
  stepEmitPoint(out, ptBase + 5, tx + hx, ty - hy, tz + hz);
  stepEmitPoint(out, ptBase + 6, tx + hx, ty + hy, tz + hz);
  stepEmitPoint(out, ptBase + 7, tx - hx, ty + hy, tz + hz);

  let vpBase: i32 = 28;
  for (let i: i32 = 0; i < 8; i += 1) {
    out.writeByte(35); out.writeDecimalI32(vpBase + i);
    out.writeString("=VERTEX_POINT('',#" as u8*); out.writeDecimalI32(ptBase + i); out.writeString(");\n" as u8*);
  }

  let saved: usize = scratchMark();
  unsafe {
    let nextIdBox: i32* = scratchAlloc(4usize) as i32*;
    nextIdBox[0] = 36;

    let e0: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 0, 1, 1.0, 0.0, 0.0);
    let e1: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 1, 2, 0.0, 1.0, 0.0);
    let e2: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 2, 3, -1.0, 0.0, 0.0);
    let e3: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 3, 0, 0.0, -1.0, 0.0);
    let e4: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 4, 5, 1.0, 0.0, 0.0);
    let e5: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 5, 6, 0.0, 1.0, 0.0);
    let e6: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 6, 7, -1.0, 0.0, 0.0);
    let e7: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 7, 4, 0.0, -1.0, 0.0);
    let e8: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 0, 4, 0.0, 0.0, 1.0);
    let e9: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 1, 5, 0.0, 0.0, 1.0);
    let e10: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 2, 6, 0.0, 0.0, 1.0);
    let e11: i32 = stepEmitBoxEdge(out, nextIdBox, ptBase, vpBase, 3, 7, 0.0, 0.0, 1.0);

    let f0: i32 = stepEmitBoxFace(out, nextIdBox, ptBase + 0, 0.0, 0.0, -1.0, 1.0, 0.0, 0.0, e3, 0, e2, 0, e1, 0, e0, 0);
    let f1: i32 = stepEmitBoxFace(out, nextIdBox, ptBase + 4, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, e4, 1, e5, 1, e6, 1, e7, 1);
    let f2: i32 = stepEmitBoxFace(out, nextIdBox, ptBase + 0, 0.0, -1.0, 0.0, 1.0, 0.0, 0.0, e0, 1, e9, 1, e4, 0, e8, 0);
    let f3: i32 = stepEmitBoxFace(out, nextIdBox, ptBase + 2, 0.0, 1.0, 0.0, -1.0, 0.0, 0.0, e2, 1, e11, 1, e6, 0, e10, 0);
    let f4: i32 = stepEmitBoxFace(out, nextIdBox, ptBase + 0, -1.0, 0.0, 0.0, 0.0, 1.0, 0.0, e8, 1, e7, 0, e11, 0, e3, 1);
    let f5: i32 = stepEmitBoxFace(out, nextIdBox, ptBase + 1, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, e1, 1, e10, 1, e5, 0, e9, 0);

    let shellId: i32 = nextIdBox[0];
    out.writeByte(35); out.writeDecimalI32(shellId);
    out.writeString("=CLOSED_SHELL('',(#" as u8*);
    out.writeDecimalI32(f0); out.writeString(",#" as u8*);
    out.writeDecimalI32(f1); out.writeString(",#" as u8*);
    out.writeDecimalI32(f2); out.writeString(",#" as u8*);
    out.writeDecimalI32(f3); out.writeString(",#" as u8*);
    out.writeDecimalI32(f4); out.writeString(",#" as u8*);
    out.writeDecimalI32(f5); out.writeString("));\n" as u8*);

    out.writeString("#10=MANIFOLD_SOLID_BREP('" as u8*);
    stepEmitSafeName(out, name);
    out.writeString("',#" as u8*);
    out.writeDecimalI32(shellId);
    out.writeString(");\nENDSEC;\nEND-ISO-10303-21;\n" as u8*);
  }

  scratchReset(saved);
  return 0;
}

function stepIsIdentChar(ch: i32): bool {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch == 95;
}

function stepToUpperAscii(ch: i32): i32 {
  if (ch >= 97 && ch <= 122) return ch - 32;
  return ch;
}

function stepWordMatches(buf: u8*, start: i32, end: i32, lit: u8*, litLen: i32): bool {
  if (end - start != litLen) return false;
  unsafe {
    for (let i: i32 = 0; i < litLen; i += 1) {
      let a: i32 = stepToUpperAscii(buf[start + i] as i32);
      let b: i32 = lit[i] as i32;
      if (a != b) return false;
    }
  }
  return true;
}

function stepContainsAscii(buf: u8*, len: i32, needle: u8*, nLen: i32): bool {
  if (nLen <= 0) return true;
  if (len < nLen) return false;
  let lim: i32 = len - nLen;
  unsafe {
    for (let i: i32 = 0; i <= lim; i += 1) {
      let ok: bool = true;
      for (let j: i32 = 0; j < nLen; j += 1) {
        if ((buf[i + j] as i32) != (needle[j] as i32)) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
  }
  return false;
}

function stepParseF64(buf: u8*, len: i32, posPtr: i32*): f64 {
  let neg: bool = false;
  let val: f64 = 0.0;
  unsafe {
    let i: i32 = posPtr[0];
    while (i < len) {
      let c: i32 = buf[i] as i32;
      if (c == 32 || c == 9 || c == 10 || c == 13) { i += 1; continue; }
      break;
    }
    if (i < len) {
      let c: i32 = buf[i] as i32;
      if (c == 45) { neg = true; i += 1; }
      else if (c == 43) { i += 1; }
    }
    while (i < len) {
      let c: i32 = buf[i] as i32;
      if (c < 48 || c > 57) break;
      val = val * 10.0 + ((c - 48) as f64);
      i += 1;
    }
    if (i < len && (buf[i] as i32) == 46) {
      i += 1;
      let place: f64 = 0.1;
      while (i < len) {
        let c: i32 = buf[i] as i32;
        if (c < 48 || c > 57) break;
        val = val + ((c - 48) as f64) * place;
        place = place * 0.1;
        i += 1;
      }
    }
    if (i < len) {
      let ec: i32 = buf[i] as i32;
      if (ec == 101 || ec == 69) {
        i += 1;
        let eNeg: bool = false;
        if (i < len) {
          let sc: i32 = buf[i] as i32;
          if (sc == 45) { eNeg = true; i += 1; }
          else if (sc == 43) { i += 1; }
        }
        let exp: i32 = 0;
        while (i < len) {
          let c: i32 = buf[i] as i32;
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
  }
  return -val if neg else val;
}

@alloc(ManualScratch)
export function stepParseSummary(
  stepText: String,
  outPoints: i32*,
  outFaces: i32*,
  outSolids: i32*,
  outMinX: f64*,
  outMaxX: f64*
): i32 {
  unsafe {
    if ((outPoints as usize) != 0) outPoints[0] = 0;
    if ((outFaces as usize) != 0) outFaces[0] = 0;
    if ((outSolids as usize) != 0) outSolids[0] = 0;
    if ((outMinX as usize) != 0) outMinX[0] = 0.0;
    if ((outMaxX as usize) != 0) outMaxX[0] = 0.0;
  }

  let stepLen: i32 = stepText.len as i32;
  let stepBuf: u8* = stepText.data;
  if ((stepBuf as usize) == 0 || stepLen <= 0) return -1;
  if (!stepContainsAscii(stepBuf, stepLen, "ISO-10303-21" as u8*, 12)) return -1;

  let points: i32 = 0;
  let faces: i32 = 0;
  let solids: i32 = 0;
  let minX: f64 = 1.0e300;
  let maxX: f64 = -1.0e300;

  let saved: usize = scratchMark();
  unsafe {
    let posBox: i32* = scratchAlloc(4usize) as i32*;
    let i: i32 = 0;
    while (i < stepLen) {
      let ch: i32 = stepBuf[i] as i32;
      if (ch == 39) {
        i += 1;
        while (i < stepLen) {
          if ((stepBuf[i] as i32) == 39) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (ch == 47 && i + 1 < stepLen && (stepBuf[i + 1] as i32) == 42) {
        i += 2;
        while (i + 1 < stepLen) {
          if ((stepBuf[i] as i32) == 42 && (stepBuf[i + 1] as i32) == 47) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (stepIsIdentChar(ch)) {
        let s: i32 = i;
        while (i < stepLen && stepIsIdentChar(stepBuf[i] as i32)) {
          i += 1;
        }
        if (stepWordMatches(stepBuf, s, i, "CARTESIAN_POINT" as u8*, 15)) {
          points += 1;
          let j: i32 = i;
          while (j < stepLen && (stepBuf[j] as i32) != 40) j += 1;
          if (j < stepLen) {
            j += 1;
            while (j < stepLen && (stepBuf[j] as i32) != 59) {
              let cj: i32 = stepBuf[j] as i32;
              if (cj == 39) {
                j += 1;
                while (j < stepLen && (stepBuf[j] as i32) != 39) j += 1;
                if (j < stepLen) j += 1;
                continue;
              }
              if (cj == 40) {
                posBox[0] = j + 1;
                let xv: f64 = stepParseF64(stepBuf, stepLen, posBox);
                if (xv < minX) minX = xv;
                if (xv > maxX) maxX = xv;
                break;
              }
              j += 1;
            }
          }
        } else if (
          stepWordMatches(stepBuf, s, i, "ADVANCED_FACE" as u8*, 13) ||
          stepWordMatches(stepBuf, s, i, "FACE_SURFACE" as u8*, 12) ||
          stepWordMatches(stepBuf, s, i, "TRIANGULATED_FACE" as u8*, 17)
        ) {
          faces += 1;
        } else if (
          stepWordMatches(stepBuf, s, i, "MANIFOLD_SOLID_BREP" as u8*, 19) ||
          stepWordMatches(stepBuf, s, i, "FACETED_BREP" as u8*, 12) ||
          stepWordMatches(stepBuf, s, i, "BREP_WITH_VOIDS" as u8*, 15)
        ) {
          solids += 1;
        }
        continue;
      }
      i += 1;
    }

    if ((outPoints as usize) != 0) outPoints[0] = points;
    if ((outFaces as usize) != 0) outFaces[0] = faces;
    if ((outSolids as usize) != 0) outSolids[0] = solids;
    if (points > 0) {
      if ((outMinX as usize) != 0) outMinX[0] = minX;
      if ((outMaxX as usize) != 0) outMaxX[0] = maxX;
    }
  }

  scratchReset(saved);
  return 0;
}

function stepMateAccumRow(
  n: i32,
  matA: f64*,
  gVec: f64*,
  cols: i32*,
  vals: f64*,
  kLen: i32,
  r: f64
): void {
  unsafe {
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
}

function stepSolveMateLinear(n: i32, a: f64*, b: f64*, x: f64*): bool {
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) x[i] = b[i];
    for (let col: i32 = 0; col < n; col += 1) {
      let pivRow: i32 = col;
      let pivAbs: f64 = abs(a[col * n + col]);
      for (let r: i32 = col + 1; r < n; r += 1) {
        let v: f64 = abs(a[r * n + col]);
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
  }
  return true;
}

function stepEvalMates(
  partCount: i32,
  tx: f64*,
  ty: f64*,
  tz: f64*,
  mateCount: i32,
  kind: i32*,
  partA: i32*,
  partB: i32*,
  offX: f64*,
  offY: f64*,
  offZ: f64*,
  n: i32,
  buildEq: bool,
  matA: f64*,
  gVec: f64*,
  cols: i32*,
  vals: f64*,
  outMaxAbs: f64*
): f64 {
  let sumSq: f64 = 0.0;
  let maxAbs: f64 = 0.0;

  unsafe {
    if (buildEq) {
      let nn: i32 = n * n;
      for (let i: i32 = 0; i < nn; i += 1) matA[i] = 0.0;
      for (let i: i32 = 0; i < n; i += 1) gVec[i] = 0.0;
    }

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

      if (mk == 0) {
        // Coincident
        let rx: f64 = (tx[b] - tx[a]) - ox;
        let ry: f64 = (ty[b] - ty[a]) - oy;
        let rz: f64 = (tz[b] - tz[a]) - oz;
        sumSq += rx * rx + ry * ry + rz * rz;
        if (abs(rx) > maxAbs) maxAbs = abs(rx);
        if (abs(ry) > maxAbs) maxAbs = abs(ry);
        if (abs(rz) > maxAbs) maxAbs = abs(rz);
        if (buildEq) {
          cols[0] = ax; vals[0] = -1.0; cols[1] = bx; vals[1] = 1.0;
          stepMateAccumRow(n, matA, gVec, cols, vals, 2, rx);
          cols[0] = ay; vals[0] = -1.0; cols[1] = by; vals[1] = 1.0;
          stepMateAccumRow(n, matA, gVec, cols, vals, 2, ry);
          cols[0] = az; vals[0] = -1.0; cols[1] = bz; vals[1] = 1.0;
          stepMateAccumRow(n, matA, gVec, cols, vals, 2, rz);
        }
      } else if (mk == 1) {
        // Concentric
        let rx: f64 = (tx[b] - tx[a]) - ox;
        let ry: f64 = (ty[b] - ty[a]) - oy;
        sumSq += rx * rx + ry * ry;
        if (abs(rx) > maxAbs) maxAbs = abs(rx);
        if (abs(ry) > maxAbs) maxAbs = abs(ry);
        if (buildEq) {
          cols[0] = ax; vals[0] = -1.0; cols[1] = bx; vals[1] = 1.0;
          stepMateAccumRow(n, matA, gVec, cols, vals, 2, rx);
          cols[0] = ay; vals[0] = -1.0; cols[1] = by; vals[1] = 1.0;
          stepMateAccumRow(n, matA, gVec, cols, vals, 2, ry);
        }
      } else if (mk == 2) {
        // Distance
        let dx: f64 = tx[b] - tx[a];
        let dy: f64 = ty[b] - ty[a];
        let dz: f64 = tz[b] - tz[a];
        let dist: f64 = sqrt(dx * dx + dy * dy + dz * dz);
        let targetD: f64 = sqrt(ox * ox + oy * oy + oz * oz);
        let r: f64 = dist - targetD;
        sumSq += r * r;
        if (abs(r) > maxAbs) maxAbs = abs(r);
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
          stepMateAccumRow(n, matA, gVec, cols, vals, 6, r);
        }
      }
    }

    if ((outMaxAbs as usize) != 0) outMaxAbs[0] = maxAbs;
  }
  return 0.5 * sumSq;
}

@alloc(ManualScratch)
export function assemblyMatesSolve(
  partCount: i32,
  tx: f64*,
  ty: f64*,
  tz: f64*,
  mateCount: i32,
  kind: i32*,
  partA: i32*,
  partB: i32*,
  offX: f64*,
  offY: f64*,
  offZ: f64*
): i32 {
  if (partCount <= 0 || (tx as usize) == 0 || (ty as usize) == 0 || (tz as usize) == 0) return -1;
  if (mateCount <= 0) return 1;
  if ((kind as usize) == 0 || (partA as usize) == 0 || (partB as usize) == 0) return -1;
  if ((offX as usize) == 0 || (offY as usize) == 0 || (offZ as usize) == 0) return -1;

  let n: i32 = (partCount - 1) * 3;
  let saved: usize = scratchMark();
  let converged: i32 = 0;

  unsafe {
    let cols: i32* = scratchAlloc(24usize) as i32*;
    let vals: f64* = scratchAlloc(48usize) as f64*;
    let maxAbsBox: f64* = scratchAlloc(8usize) as f64*;

    if (n <= 0) {
      stepEvalMates(partCount, tx, ty, tz, mateCount, kind, partA, partB, offX, offY, offZ, 0, false, 0 as f64*, 0 as f64*, cols, vals, maxAbsBox);
      let ok: i32 = 1 if maxAbsBox[0] <= 1.0e-6 else 0;
      scratchReset(saved);
      return ok;
    }

    let nnBytes: usize = (n as usize) * (n as usize) * 8usize;
    let nBytes: usize = (n as usize) * 8usize;
    let pBytes: usize = (partCount as usize) * 8usize;
    let matA: f64* = scratchAlloc(nnBytes) as f64*;
    let matDamped: f64* = scratchAlloc(nnBytes) as f64*;
    let gVec: f64* = scratchAlloc(nBytes) as f64*;
    let delta: f64* = scratchAlloc(nBytes) as f64*;
    let saveX: f64* = scratchAlloc(pBytes) as f64*;
    let saveY: f64* = scratchAlloc(pBytes) as f64*;
    let saveZ: f64* = scratchAlloc(pBytes) as f64*;

    let tol: f64 = 1.0e-7;
    let lambda: f64 = 1.0e-5;

    let cost: f64 = stepEvalMates(partCount, tx, ty, tz, mateCount, kind, partA, partB, offX, offY, offZ, n, true, matA, gVec, cols, vals, maxAbsBox);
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
            matDamped[i * n + i] = matDamped[i * n + i] + lambda * max(1.0, matA[i * n + i]);
          }

          if (stepSolveMateLinear(n, matDamped, gVec, delta)) {
            for (let p: i32 = 1; p < partCount; p += 1) {
              let vi: i32 = (p - 1) * 3;
              tx[p] = saveX[p] + delta[vi];
              ty[p] = saveY[p] + delta[vi + 1];
              tz[p] = saveZ[p] + delta[vi + 2];
            }
            let newCost: f64 = stepEvalMates(partCount, tx, ty, tz, mateCount, kind, partA, partB, offX, offY, offZ, n, false, matA, gVec, cols, vals, maxAbsBox);
            if (newCost < cost || maxAbsBox[0] <= tol) {
              cost = newCost;
              lambda = max(lambda * 0.3, 1.0e-12);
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
        cost = stepEvalMates(partCount, tx, ty, tz, mateCount, kind, partA, partB, offX, offY, offZ, n, true, matA, gVec, cols, vals, maxAbsBox);
        if (maxAbsBox[0] <= tol) {
          converged = 1;
          break;
        }
      }
    }
  }

  scratchReset(saved);
  return converged;
}
