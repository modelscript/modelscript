// SPDX-License-Identifier: AGPL-3.0-or-later
// CAE Mesh (Gmsh .msh v2.2 ASCII) & OPC/AASX Digital Twin Package Exchange (`@modelscript/std/exchange/cae-mesh`).
// Reuses `@modelscript/std/compress/zip` for PKZIP packaging/reading and
// `@modelscript/std/data/xml` for OPC/AASX XML document emission.

import { ZipReader, ZipWriter } from "../compress/zip";
import { XmlNode, stringifyXml } from "../data/xml";
import { alloc, arenaMark, arenaReset } from "../mem/arena";
import { bytesSliceEqual } from "../mem/bytes";
import { ByteBuffer } from "../text/byte-buffer";
import { String } from "../text/string";

export struct GmshSummary {
  valid: bool;
  nodes: i32;
  elems: i32;
}

function xmlDeclPrefix(): String {
  let d: String = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n";
  return d;
}

export function gmshExportTetMesh(
  vertCount: i32,
  vx: f64*,
  vy: f64*,
  vz: f64*,
  tetCount: i32,
  t0: i32*,
  t1: i32*,
  t2: i32*,
  t3: i32*,
  out: ByteBuffer
): i32 {
  unsafe {
    if ((out as usize) == 0 || vertCount < 0 || tetCount < 0) return -1;
    if (vertCount > 0 && ((vx as usize) == 0 || (vy as usize) == 0 || (vz as usize) == 0)) return -1;
    if (tetCount > 0 && ((t0 as usize) == 0 || (t1 as usize) == 0 || (t2 as usize) == 0 || (t3 as usize) == 0)) {
      return -1;
    }
  }

  let baseLen: isize = out.len;
  let sFmtOpen: String = "$MeshFormat\n2.2 0 8\n$EndMeshFormat\n";
  let sNodesOpen: String = "$Nodes\n";
  let sNodesClose: String = "$EndNodes\n";
  let sElemsOpen: String = "$Elements\n";
  let sElemsClose: String = "$EndElements\n";
  let sTetTag: String = " 4 2 0 1 ";

  out.writeView(sFmtOpen);

  out.writeView(sNodesOpen);
  out.writeDecimalI32(vertCount);
  out.writeByte(10);
  unsafe {
    for (let i: i32 = 0; i < vertCount; i += 1) {
      out.writeDecimalI32(i + 1);
      out.writeByte(32);
      out.writeDecimalF64(vx[i], 6);
      out.writeByte(32);
      out.writeDecimalF64(vy[i], 6);
      out.writeByte(32);
      out.writeDecimalF64(vz[i], 6);
      out.writeByte(10);
    }
  }
  out.writeView(sNodesClose);

  out.writeView(sElemsOpen);
  out.writeDecimalI32(tetCount);
  out.writeByte(10);
  unsafe {
    for (let i: i32 = 0; i < tetCount; i += 1) {
      out.writeDecimalI32(i + 1);
      out.writeView(sTetTag);
      out.writeDecimalI32(t0[i] + 1);
      out.writeByte(32);
      out.writeDecimalI32(t1[i] + 1);
      out.writeByte(32);
      out.writeDecimalI32(t2[i] + 1);
      out.writeByte(32);
      out.writeDecimalI32(t3[i] + 1);
      out.writeByte(10);
    }
  }
  out.writeView(sElemsClose);

  return (out.len - baseLen) as i32;
}

function isGmshSpace(ch: i32): bool {
  return ch == 32 || ch == 9 || ch == 10 || ch == 13;
}

function parseIntStrict(p: usize, len: isize): i32 {
  if (p == 0 || len <= 0) return -1;
  let acc: i32 = 0;
  unsafe {
    let bytes: u8* = p as u8*;
    for (let i: isize = 0; i < len; i += 1) {
      let ch: i32 = bytes[i] as i32;
      if (ch < 48 || ch > 57) return -1;
      acc = acc * 10 + (ch - 48);
    }
  }
  return acc;
}

function lineEq(lp: usize, ll: isize, lit: String): bool {
  return bytesSliceEqual(lp, ll as usize, lit.data as usize, lit.len as usize);
}

export function gmshParseSummary(
  mshData: u8*,
  mshLen: isize,
  outNodes: i32*,
  outElems: i32*
): i32 {
  unsafe {
    if ((mshData as usize) == 0 || mshLen <= 0) return -1;
  }

  let sFmt: String = "$MeshFormat";
  let sEndFmt: String = "$EndMeshFormat";
  let sNodes: String = "$Nodes";
  let sEndNodes: String = "$EndNodes";
  let sElems: String = "$Elements";
  let sEndElems: String = "$EndElements";

  let hasFormat: bool = false;
  let hasNodes: bool = false;
  let hasElems: bool = false;
  let declaredNodes: i32 = -1;
  let declaredElems: i32 = -1;
  let actualNodes: i32 = 0;
  let actualElems: i32 = 0;

  // section: 0=none, 1=MeshFormat, 2=NodesCount, 3=NodesBody, 4=ElemsCount, 5=ElemsBody
  let sec: i32 = 0;
  let pos: isize = 0;
  let baseAddr: usize = 0;
  unsafe {
    baseAddr = mshData as usize;
  }

  while (pos < mshLen) {
    let lineStart: isize = pos;
    unsafe {
      while (pos < mshLen && (mshData[pos] as i32) != 10) {
        pos += 1;
      }
    }
    let lineEnd: isize = pos;
    unsafe {
      if (pos < mshLen && (mshData[pos] as i32) == 10) {
        pos += 1;
      }
      while (lineStart < lineEnd && isGmshSpace(mshData[lineStart] as i32)) {
        lineStart += 1;
      }
      while (lineEnd > lineStart && isGmshSpace(mshData[lineEnd - 1] as i32)) {
        lineEnd -= 1;
      }
    }
    let ll: isize = lineEnd - lineStart;
    if (ll <= 0) continue;
    let lp: usize = baseAddr + (lineStart as usize);

    if (sec == 0) {
      if (lineEq(lp, ll, sFmt)) sec = 1;
      else if (lineEq(lp, ll, sNodes)) sec = 2;
      else if (lineEq(lp, ll, sElems)) sec = 4;
    } else if (sec == 1) {
      if (lineEq(lp, ll, sEndFmt)) {
        hasFormat = true;
        sec = 0;
      }
    } else if (sec == 2) {
      declaredNodes = parseIntStrict(lp, ll);
      if (declaredNodes < 0) return -1;
      sec = 3;
    } else if (sec == 3) {
      if (lineEq(lp, ll, sEndNodes)) {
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
      if (lineEq(lp, ll, sEndElems)) {
        hasElems = true;
        sec = 0;
      } else {
        actualElems += 1;
      }
    }
  }

  if (!hasFormat || !hasNodes || !hasElems) return -1;
  if (actualNodes != declaredNodes || actualElems != declaredElems) return -1;

  unsafe {
    if ((outNodes as usize) != 0) outNodes[0] = declaredNodes;
    if ((outElems as usize) != 0) outElems[0] = declaredElems;
  }
  return 0;
}

// Exports a tetrahedral Gmsh .msh v2.2 ASCII payload packaged inside a ZIP archive via std/compress/zip.
export function gmshExportTetMeshZip(
  entryName: String,
  vertCount: i32,
  vx: f64*,
  vy: f64*,
  vz: f64*,
  tetCount: i32,
  t0: i32*,
  t1: i32*,
  t2: i32*,
  t3: i32*,
  outZip: ByteBuffer
): i32 {
  unsafe {
    if ((outZip as usize) == 0) return -1;
  }
  let mshBuf: ByteBuffer = new ByteBuffer(512);
  let rc: i32 = gmshExportTetMesh(vertCount, vx, vy, vz, tetCount, t0, t1, t2, t3, mshBuf);
  if (rc < 0) return -1;

  let defName: String = "mesh.msh";
  let effectiveName: String = entryName if entryName.len > 0 else defName;
  let zw: ZipWriter = new ZipWriter();
  zw.addFile(effectiveName, mshBuf.data, mshBuf.len);
  let finished: ByteBuffer = zw.finish();
  outZip.writeBytes(finished.data, finished.len);
  return finished.len as i32;
}

// Opens a ZIP archive via std/compress/zip and parses the first `.msh` entry with gmshParseSummary.
export function gmshInspectZip(zipData: u8*, zipLen: isize): GmshSummary {
  let bad: GmshSummary = GmshSummary { valid: false, nodes: 0, elems: 0 };
  unsafe {
    if ((zipData as usize) == 0 || zipLen <= 0) return bad;
  }
  let reader: ZipReader = ZipReader.open(zipData, zipLen) catch (e) {
    return bad;
  };
  let entries = reader.entries() catch (e) {
    return bad;
  };
  let extMsh: String = ".msh";
  for (let i: isize = 0; i < entries.len; i += 1) {
    let e = entries.get(i);
    if (!e.name.endsWith(extMsh)) continue;
    let payload: ByteBuffer = reader.extractEntry(e) catch (err) {
      return bad;
    };
    let savedPos: usize = arenaMark();
    let nNodes: i32 = 0;
    let nElems: i32 = 0;
    let rc: i32 = 0;
    unsafe {
      let outPair: i32* = alloc(8usize) as i32*;
      rc = gmshParseSummary(payload.data, payload.len, outPair, ((outPair as usize) + 4usize) as i32*);
      if (rc == 0) {
        nNodes = outPair[0];
        nElems = outPair[1];
      }
    }
    arenaReset(savedPos);
    if (rc != 0) return bad;
    return GmshSummary { valid: true, nodes: nNodes, elems: nElems };
  }
  return bad;
}

function writeJsonEscaped(b: ByteBuffer, s: String): void {
  unsafe {
    for (let i: isize = 0; i < s.len; i += 1) {
      let c: i32 = s.data[i] as i32;
      if (c == 34 || c == 92) {
        b.writeByte(92);
        b.writeByte(c);
      } else if (c >= 32) {
        b.writeByte(c);
      }
    }
  }
}

function makeDefaultTypeEntry(ext: String, contentType: String): XmlNode {
  let tDefault: String = "Default";
  let aExt: String = "Extension";
  let aCt: String = "ContentType";
  let n: XmlNode = XmlNode.element(tDefault);
  n.addAttr(aExt, ext);
  n.addAttr(aCt, contentType);
  return n;
}

export function aasxBuildPackage(
  assetId: String,
  aasJson: String,
  outZip: ByteBuffer
): i32 {
  unsafe {
    if ((outZip as usize) == 0) return -1;
  }
  let defId: String = "urn:aas:default";
  let effectiveId: String = assetId if assetId.len > 0 else defId;

  // 1. [Content_Types].xml via std/data/xml
  let tTypes: String = "Types";
  let aXmlns: String = "xmlns";
  let vCtNs: String = "http://schemas.openxmlformats.org/package/2006/content-types";
  let eRels: String = "rels";
  let cRels: String = "application/vnd.openxmlformats-package.relationships+xml";
  let eXml: String = "xml";
  let cXml: String = "application/xml";
  let eJson: String = "json";
  let cJson: String = "application/json";

  let ctRoot: XmlNode = XmlNode.element(tTypes);
  ctRoot.addAttr(aXmlns, vCtNs);
  ctRoot.addChild(makeDefaultTypeEntry(eRels, cRels));
  ctRoot.addChild(makeDefaultTypeEntry(eXml, cXml));
  ctRoot.addChild(makeDefaultTypeEntry(eJson, cJson));

  let ctBuf: ByteBuffer = new ByteBuffer(512);
  ctBuf.writeView(xmlDeclPrefix());
  ctBuf.writeView(stringifyXml(ctRoot));
  ctBuf.writeByte(10);

  // 2. _rels/.rels via std/data/xml
  let sanBuf: ByteBuffer = new ByteBuffer(effectiveId.len + 16);
  let pAsset: String = " assetId: ";
  sanBuf.writeView(pAsset);
  unsafe {
    for (let i: isize = 0; i < effectiveId.len; i += 1) {
      let ch: i32 = effectiveId.data[i] as i32;
      if (ch >= 32 && ch != 45) sanBuf.writeByte(ch);
      else if (ch == 45) sanBuf.writeByte(95);
    }
  }
  sanBuf.writeByte(32);

  let tRels: String = "Relationships";
  let vRelsNs: String = "http://schemas.openxmlformats.org/package/2006/relationships";
  let tRel: String = "Relationship";
  let aType: String = "Type";
  let vAasxType: String = "http://admin-shell.io/aasx/relationships/aasx-origin";
  let aTarget: String = "Target";
  let vTarget: String = "/aasx/aas-spec.json";
  let aId: String = "Id";
  let vR1: String = "R1";

  let relsRoot: XmlNode = XmlNode.element(tRels);
  relsRoot.addAttr(aXmlns, vRelsNs);
  let relNode: XmlNode = XmlNode.element(tRel);
  relNode.addAttr(aType, vAasxType);
  relNode.addAttr(aTarget, vTarget);
  relNode.addAttr(aId, vR1);
  relsRoot.addChild(relNode);

  let relsBuf: ByteBuffer = new ByteBuffer(512);
  relsBuf.writeView(xmlDeclPrefix());
  relsBuf.writeView(stringifyXml(XmlNode.comment(sanBuf.toView())));
  relsBuf.writeByte(10);
  relsBuf.writeView(stringifyXml(relsRoot));
  relsBuf.writeByte(10);

  // 3. aasx/aas-spec.json
  let specBuf: ByteBuffer = new ByteBuffer(256);
  if (aasJson.len > 0) {
    specBuf.writeView(aasJson);
  } else {
    let jHead: String = "{\"assetAdministrationShells\":[{\"id\":\"";
    let jTail: String = "\"}]}\n";
    specBuf.writeView(jHead);
    writeJsonEscaped(specBuf, effectiveId);
    specBuf.writeView(jTail);
  }

  let eCtPath: String = "[Content_Types].xml";
  let eRelsPath: String = "_rels/.rels";
  let eSpecPath: String = "aasx/aas-spec.json";
  let zw: ZipWriter = new ZipWriter();
  zw.addStored(eCtPath, ctBuf.data, ctBuf.len);
  zw.addStored(eRelsPath, relsBuf.data, relsBuf.len);
  zw.addStored(eSpecPath, specBuf.data, specBuf.len);
  let finished: ByteBuffer = zw.finish();
  outZip.writeBytes(finished.data, finished.len);
  return finished.len as i32;
}
