// SPDX-License-Identifier: AGPL-3.0-or-later
// CAE Mesh (Gmsh .msh v2.2 ASCII) & OPC/AASX Digital Twin Package Exchange.

import { stdSliceEq } from "../alloc/arena";
import { floorF64 } from "../math/ad/dual-unboxed";
import {
  StdBuf as Buf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
} from "../text/buf";
import { zipWriterAddStored, zipWriterFinish, zipWriterNew } from "./zip";

@inline
function emitQuote(b: usize): void {
  stdBufByte(b, 34);
}

@inline
function emitNl(b: usize): void {
  stdBufByte(b, 10);
}

function emitAttrLit(b: usize, key: ptr<u8>, val: ptr<u8>): void {
  stdBufByte(b, 32);
  stdBufStr(b, key);
  stdBufByte(b, 61);
  emitQuote(b);
  stdBufStr(b, val);
  emitQuote(b);
}

function emitF64(buf: usize, val: f64): void {
  if (val != val) {
    stdBufStr(buf, "NaN" as ptr<u8>);
    return;
  }
  if (val > 1.0e308) {
    stdBufStr(buf, "1.0e308" as ptr<u8>);
    return;
  }
  if (val < -1.0e308) {
    stdBufStr(buf, "-1.0e308" as ptr<u8>);
    return;
  }
  if (val < 0.0) {
    stdBufByte(buf, 45);
    val = -val;
  }
  if (val == 0.0 || val < 1.0e-15) {
    stdBufStr(buf, "0.0" as ptr<u8>);
    return;
  }
  if (val >= 1.0e9 || val < 1.0e-5) {
    let exp: i32 = 0;
    let m: f64 = val;
    while (m >= 10.0 && exp < 320) {
      m *= 0.1;
      exp += 1;
    }
    while (m < 1.0 && exp > -320) {
      m *= 10.0;
      exp -= 1;
    }
    let rounded: f64 = m + 0.5e-6;
    if (rounded >= 10.0) {
      rounded *= 0.1;
      exp += 1;
    }
    let lead: i32 = floorF64(rounded) as i32;
    stdBufI32(buf, lead);
    stdBufByte(buf, 46);
    let fPart: i32 = ((rounded - (lead as f64)) * 1000000.0) as i32;
    if (fPart <= 0) {
      stdBufByte(buf, 48);
    } else {
      if (fPart > 999999) fPart = 999999;
      let div: i32 = 100000;
      while (div >= 1) {
        let dg: i32 = (fPart / div) % 10;
        stdBufByte(buf, 48 + dg);
        if (fPart % div == 0) break;
        div /= 10;
      }
    }
    stdBufByte(buf, 101);
    if (exp < 0) {
      stdBufByte(buf, 45);
      exp = -exp;
    } else {
      stdBufByte(buf, 43);
    }
    stdBufI32(buf, exp);
    return;
  }
  let rVal: f64 = val + 0.5e-6;
  let intPart: i32 = floorF64(rVal) as i32;
  stdBufI32(buf, intPart);
  let frac: f64 = rVal - (intPart as f64);
  stdBufByte(buf, 46);
  if (frac < 0.000001) {
    stdBufByte(buf, 48);
    return;
  }
  let scaled: i32 = (frac * 1000000.0) as i32;
  if (scaled <= 0) {
    stdBufByte(buf, 48);
    return;
  }
  if (scaled > 999999) scaled = 999999;
  let div: i32 = 100000;
  while (div >= 1) {
    let dg: i32 = (scaled / div) % 10;
    stdBufByte(buf, 48 + dg);
    if (scaled % div == 0) break;
    div /= 10;
  }
}

export function gmshExportTetMesh(
  vertCount: i32,
  vx: ptr<f64>,
  vy: ptr<f64>,
  vz: ptr<f64>,
  tetCount: i32,
  t0: ptr<i32>,
  t1: ptr<i32>,
  t2: ptr<i32>,
  t3: ptr<i32>,
  out: ptr<Buf>
): i32 {
  if ((out as usize) == 0 || vertCount < 0 || tetCount < 0) return -1;
  if (vertCount > 0 && ((vx as usize) == 0 || (vy as usize) == 0 || (vz as usize) == 0)) return -1;
  if (
    tetCount > 0 &&
    ((t0 as usize) == 0 || (t1 as usize) == 0 || (t2 as usize) == 0 || (t3 as usize) == 0)
  ) {
    return -1;
  }

  let b: usize = out as usize;
  let baseOff: i32 = stdBufLen(b);

  // $MeshFormat (Gmsh 2.2 ASCII)
  stdBufStr(b, "$MeshFormat" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "2.2 0 8" as ptr<u8>);
  emitNl(b);
  stdBufStr(b, "$EndMeshFormat" as ptr<u8>);
  emitNl(b);

  // $Nodes
  stdBufStr(b, "$Nodes" as ptr<u8>);
  emitNl(b);
  stdBufI32(b, vertCount);
  emitNl(b);
  for (let i: i32 = 0; i < vertCount; i += 1) {
    stdBufI32(b, i + 1);
    stdBufByte(b, 32);
    emitF64(b, vx[i]);
    stdBufByte(b, 32);
    emitF64(b, vy[i]);
    stdBufByte(b, 32);
    emitF64(b, vz[i]);
    emitNl(b);
  }
  stdBufStr(b, "$EndNodes" as ptr<u8>);
  emitNl(b);

  // $Elements (elm-type 4 = 4-node tetrahedron, 2 tags: physical=0, elementary=1)
  stdBufStr(b, "$Elements" as ptr<u8>);
  emitNl(b);
  stdBufI32(b, tetCount);
  emitNl(b);
  for (let i: i32 = 0; i < tetCount; i += 1) {
    stdBufI32(b, i + 1);
    stdBufStr(b, " 4 2 0 1 " as ptr<u8>);
    stdBufI32(b, t0[i] + 1);
    stdBufByte(b, 32);
    stdBufI32(b, t1[i] + 1);
    stdBufByte(b, 32);
    stdBufI32(b, t2[i] + 1);
    stdBufByte(b, 32);
    stdBufI32(b, t3[i] + 1);
    emitNl(b);
  }
  stdBufStr(b, "$EndElements" as ptr<u8>);
  emitNl(b);

  return stdBufLen(b) - baseOff;
}

@inline
function isSpace(ch: i32): bool {
  return ch == 32 || ch == 9 || ch == 10 || ch == 13;
}

function parseIntStrict(p: usize, len: i32): i32 {
  if (p == 0 || len <= 0) return -1;
  let acc: i32 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch < 48 || ch > 57) return -1;
    acc = acc * 10 + (ch - 48);
  }
  return acc;
}

export function gmshParseSummary(
  mshPtr: usize,
  mshLen: i32,
  outNodes: ptr<i32>,
  outElems: ptr<i32>
): i32 {
  if (mshPtr == 0 || mshLen <= 0) return -1;

  let hasFormat: bool = false;
  let hasNodes: bool = false;
  let hasElems: bool = false;
  let declaredNodes: i32 = -1;
  let declaredElems: i32 = -1;
  let actualNodes: i32 = 0;
  let actualElems: i32 = 0;

  // section: 0=none, 1=MeshFormat, 2=NodesCount, 3=NodesBody, 4=ElemsCount, 5=ElemsBody
  let sec: i32 = 0;
  let pos: i32 = 0;

  while (pos < mshLen) {
    let lineStart: i32 = pos;
    while (pos < mshLen && (load<u8>(mshPtr + (pos as usize)) as i32) != 10) {
      pos += 1;
    }
    let lineEnd: i32 = pos;
    if (pos < mshLen && (load<u8>(mshPtr + (pos as usize)) as i32) == 10) {
      pos += 1;
    }

    while (lineStart < lineEnd && isSpace(load<u8>(mshPtr + (lineStart as usize)) as i32)) {
      lineStart += 1;
    }
    while (lineEnd > lineStart && isSpace(load<u8>(mshPtr + ((lineEnd - 1) as usize)) as i32)) {
      lineEnd -= 1;
    }
    let lp: usize = mshPtr + (lineStart as usize);
    let ll: i32 = lineEnd - lineStart;
    if (ll <= 0) continue;

    if (sec == 0) {
      if (stdSliceEq(lp, ll, "$MeshFormat" as usize, 11)) sec = 1;
      else if (stdSliceEq(lp, ll, "$Nodes" as usize, 6)) sec = 2;
      else if (stdSliceEq(lp, ll, "$Elements" as usize, 9)) sec = 4;
    } else if (sec == 1) {
      if (stdSliceEq(lp, ll, "$EndMeshFormat" as usize, 14)) {
        hasFormat = true;
        sec = 0;
      }
    } else if (sec == 2) {
      declaredNodes = parseIntStrict(lp, ll);
      if (declaredNodes < 0) return -1;
      sec = 3;
    } else if (sec == 3) {
      if (stdSliceEq(lp, ll, "$EndNodes" as usize, 9)) {
        hasNodes = true;
        sec = 0;
      } else {
        actualNodes += 1;
      }
    } else if (sec == 4) {
      declaredElems = parseIntStrict(lp, ll);
      if (declaredElems < 0) return -1;
      sec = 5;
    } else if (sec == 5) {
      if (stdSliceEq(lp, ll, "$EndElements" as usize, 12)) {
        hasElems = true;
        sec = 0;
      } else {
        actualElems += 1;
      }
    }
  }

  if (!hasFormat || !hasNodes || !hasElems) return -1;
  if (actualNodes != declaredNodes || actualElems != declaredElems) return -1;

  if ((outNodes as usize) != 0) outNodes[0] = declaredNodes;
  if ((outElems as usize) != 0) outElems[0] = declaredElems;
  return 0;
}

function emitJsonEscapedText(b: usize, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (c == 34 || c == 92) {
      stdBufByte(b, 92);
      stdBufByte(b, c);
    } else if (c >= 32) {
      stdBufByte(b, c);
    }
  }
}

export function aasxBuildPackage(
  assetIdPtr: usize,
  assetIdLen: i32,
  aasJsonPtr: usize,
  aasJsonLen: i32,
  outZip: ptr<Buf>
): i32 {
  if ((outZip as usize) == 0) return -1;

  let aidPtr: usize = assetIdPtr if assetIdPtr != 0 && assetIdLen > 0 else ("urn:aas:default" as usize);
  let aidLen: i32 = assetIdLen if assetIdPtr != 0 && assetIdLen > 0 else 15;

  // 1. [Content_Types].xml
  let ct: StdBuf = stdBufNew(512);
  stdBufStr(ct, "<?xml version=" as ptr<u8>);
  emitQuote(ct);
  stdBufStr(ct, "1.0" as ptr<u8>);
  emitQuote(ct);
  emitAttrLit(ct, "encoding" as ptr<u8>, "UTF-8" as ptr<u8>);
  stdBufStr(ct, "?>" as ptr<u8>);
  emitNl(ct);
  stdBufStr(ct, "<Types" as ptr<u8>);
  emitAttrLit(ct, "xmlns" as ptr<u8>, "http://schemas.openxmlformats.org/package/2006/content-types" as ptr<u8>);
  stdBufByte(ct, 62);
  emitNl(ct);
  stdBufStr(ct, "  <Default" as ptr<u8>);
  emitAttrLit(ct, "Extension" as ptr<u8>, "rels" as ptr<u8>);
  emitAttrLit(ct, "ContentType" as ptr<u8>, "application/vnd.openxmlformats-package.relationships+xml" as ptr<u8>);
  stdBufStr(ct, "/>" as ptr<u8>);
  emitNl(ct);
  stdBufStr(ct, "  <Default" as ptr<u8>);
  emitAttrLit(ct, "Extension" as ptr<u8>, "xml" as ptr<u8>);
  emitAttrLit(ct, "ContentType" as ptr<u8>, "application/xml" as ptr<u8>);
  stdBufStr(ct, "/>" as ptr<u8>);
  emitNl(ct);
  stdBufStr(ct, "  <Default" as ptr<u8>);
  emitAttrLit(ct, "Extension" as ptr<u8>, "json" as ptr<u8>);
  emitAttrLit(ct, "ContentType" as ptr<u8>, "application/json" as ptr<u8>);
  stdBufStr(ct, "/>" as ptr<u8>);
  emitNl(ct);
  stdBufStr(ct, "</Types>" as ptr<u8>);
  emitNl(ct);

  // 2. _rels/.rels
  let rels: StdBuf = stdBufNew(512);
  stdBufStr(rels, "<?xml version=" as ptr<u8>);
  emitQuote(rels);
  stdBufStr(rels, "1.0" as ptr<u8>);
  emitQuote(rels);
  emitAttrLit(rels, "encoding" as ptr<u8>, "UTF-8" as ptr<u8>);
  stdBufStr(rels, "?>" as ptr<u8>);
  emitNl(rels);
  stdBufStr(rels, "<!-- assetId: " as ptr<u8>);
  for (let i: i32 = 0; i < aidLen; i += 1) {
    let ch: i32 = load<u8>(aidPtr + (i as usize)) as i32;
    if (ch >= 32 && ch != 45) stdBufByte(rels, ch);
    else if (ch == 45) stdBufByte(rels, 95);
  }
  stdBufStr(rels, " -->" as ptr<u8>);
  emitNl(rels);
  stdBufStr(rels, "<Relationships" as ptr<u8>);
  emitAttrLit(rels, "xmlns" as ptr<u8>, "http://schemas.openxmlformats.org/package/2006/relationships" as ptr<u8>);
  stdBufByte(rels, 62);
  emitNl(rels);
  stdBufStr(rels, "  <Relationship" as ptr<u8>);
  emitAttrLit(rels, "Type" as ptr<u8>, "http://admin-shell.io/aasx/relationships/aasx-origin" as ptr<u8>);
  emitAttrLit(rels, "Target" as ptr<u8>, "/aasx/aas-spec.json" as ptr<u8>);
  emitAttrLit(rels, "Id" as ptr<u8>, "R1" as ptr<u8>);
  stdBufStr(rels, "/>" as ptr<u8>);
  emitNl(rels);
  stdBufStr(rels, "</Relationships>" as ptr<u8>);
  emitNl(rels);

  // 3. aasx/aas-spec.json
  let specPtr: usize = aasJsonPtr;
  let specLen: i32 = aasJsonLen;
  if (specPtr == 0 || specLen <= 0) {
    let jb: StdBuf = stdBufNew(256);
    stdBufByte(jb, 123);
    emitQuote(jb);
    stdBufStr(jb, "assetAdministrationShells" as ptr<u8>);
    emitQuote(jb);
    stdBufStr(jb, ":[{" as ptr<u8>);
    emitQuote(jb);
    stdBufStr(jb, "id" as ptr<u8>);
    emitQuote(jb);
    stdBufByte(jb, 58);
    emitQuote(jb);
    emitJsonEscapedText(jb, aidPtr, aidLen);
    emitQuote(jb);
    stdBufStr(jb, "}]}" as ptr<u8>);
    emitNl(jb);
    specPtr = stdBufDataPtr(jb);
    specLen = stdBufLen(jb);
  }

  let zw: usize = zipWriterNew(4);
  if (zw == 0) return -1;
  if (zipWriterAddStored(zw, "[Content_Types].xml" as usize, 19, stdBufDataPtr(ct), stdBufLen(ct)) < 0) {
    return -1;
  }
  if (zipWriterAddStored(zw, "_rels/.rels" as usize, 11, stdBufDataPtr(rels), stdBufLen(rels)) < 0) {
    return -1;
  }
  if (zipWriterAddStored(zw, "aasx/aas-spec.json" as usize, 18, specPtr, specLen) < 0) {
    return -1;
  }
  return zipWriterFinish(zw, outZip);
}
