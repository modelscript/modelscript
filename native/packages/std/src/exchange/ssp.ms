// SPDX-License-Identifier: AGPL-3.0-or-later
// System Structure and Parameterization (.ssp) archive builder & inspector (`@modelscript/std/exchange/ssp`).
// Reuses `@modelscript/std/compress/zip` for PKZIP packaging/reading and
// `@modelscript/std/data/xml` for SSD/SSV XML serialization and DOM inspection.

import { ZipReader, ZipWriter } from "../compress/zip";
import { XmlNode, XmlNodeKind, parseXml, stringifyXml } from "../data/xml";
import { ByteBuffer } from "../text/byte-buffer";
import { String } from "../text/string";

export struct SspSummary {
  valid: bool;
  components: i32;
  connections: i32;
  params: i32;
  entryCount: i32;
}

function xmlDeclPrefix(): String {
  let d: String = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n";
  return d;
}

function addXmlDocumentHeader(out: ByteBuffer, root: XmlNode): void {
  out.writeView(xmlDeclPrefix());
  out.writeView(stringifyXml(root));
  out.writeByte(10);
}

function formatF64String(val: f64): String {
  let vb: ByteBuffer = new ByteBuffer(32);
  vb.writeDecimalF64(val, 6);
  return vb.toView();
}

function addEndpointAttrs(connNode: XmlNode, elemKey: String, connKey: String, raw: String, defaultConn: String): void {
  if (raw.len <= 0) return;
  let dot: isize = raw.indexOf(46u8); // '.'
  if (dot > 0 && dot + 1 < raw.len) {
    connNode.addAttr(elemKey, raw.slice(0, dot));
    connNode.addAttr(connKey, raw.slice(dot + 1, raw.len));
  } else {
    connNode.addAttr(elemKey, raw);
    connNode.addAttr(connKey, defaultConn);
  }
}

function makeConnectorNode(name: String, kind: String): XmlNode {
  let kTag: String = "ssd:Connector";
  let kName: String = "name";
  let kKind: String = "kind";
  let kReal: String = "ssc:Real";
  let node: XmlNode = XmlNode.element(kTag);
  node.addAttr(kName, name);
  node.addAttr(kKind, kind);
  node.addChild(XmlNode.element(kReal));
  return node;
}

export function sspBuildArchive(
  sysName: String,
  compNames: String*,
  compCount: i32,
  connSrc: String*,
  connDst: String*,
  connCount: i32,
  paramName: String,
  paramVal: f64,
  outZip: ByteBuffer
): i32 {
  unsafe {
    if ((outZip as usize) == 0) return -1;
  }
  let defSys: String = "System";
  let effectiveSys: String = sysName if sysName.len > 0 else defSys;

  // 1. Build SystemStructure.ssd DOM via std/data/xml
  let tRoot: String = "ssd:SystemStructureDescription";
  let tSys: String = "ssd:System";
  let tElems: String = "ssd:Elements";
  let tComp: String = "ssd:Component";
  let tConns: String = "ssd:Connectors";
  let tConnList: String = "ssd:Connections";
  let tConn: String = "ssd:Connection";
  let tBindList: String = "ssd:ParameterBindings";
  let tBind: String = "ssd:ParameterBinding";

  let aVer: String = "version";
  let vVer: String = "1.0";
  let aName: String = "name";
  let aXmlnsSsd: String = "xmlns:ssd";
  let vXmlnsSsd: String = "http://ssp-standard.org/SSP1/SystemStructureDescription";
  let aXmlnsSsc: String = "xmlns:ssc";
  let vXmlnsSsc: String = "http://ssp-standard.org/SSP1/SystemStructureCommon";
  let aType: String = "type";
  let vFmuType: String = "application/x-fmu-sharedlibrary";
  let aSrc: String = "source";
  let vResPrefix: String = "resources/";
  let vFmuExt: String = ".fmu";
  let cU: String = "u";
  let cY: String = "y";
  let kIn: String = "input";
  let kOut: String = "output";
  let aStartElem: String = "startElement";
  let aStartConn: String = "startConnector";
  let aEndElem: String = "endElement";
  let aEndConn: String = "endConnector";
  let vParamType: String = "application/x-ssp-parameter-set";
  let vParamPath: String = "resources/parameters.ssv";

  let ssdRoot: XmlNode = XmlNode.element(tRoot);
  ssdRoot.addAttr(aVer, vVer);
  ssdRoot.addAttr(aName, effectiveSys);
  ssdRoot.addAttr(aXmlnsSsd, vXmlnsSsd);
  ssdRoot.addAttr(aXmlnsSsc, vXmlnsSsc);

  let sysNode: XmlNode = XmlNode.element(tSys);
  sysNode.addAttr(aName, effectiveSys);

  let elemsNode: XmlNode = XmlNode.element(tElems);
  let hasComps: bool = false;
  unsafe {
    hasComps = compCount > 0 && (compNames as usize) != 0;
  }
  if (hasComps) {
    for (let i: i32 = 0; i < compCount; i += 1) {
      let cName: String = String.new(0, 0);
      unsafe {
        cName = compNames[i];
      }
      if (cName.len <= 0) continue;
      let compNode: XmlNode = XmlNode.element(tComp);
      compNode.addAttr(aType, vFmuType);
      compNode.addAttr(aName, cName);
      compNode.addAttr(aSrc, vResPrefix.add(cName).add(vFmuExt));
      let connsNode: XmlNode = XmlNode.element(tConns);
      connsNode.addChild(makeConnectorNode(cU, kIn));
      connsNode.addChild(makeConnectorNode(cY, kOut));
      compNode.addChild(connsNode);
      elemsNode.addChild(compNode);
    }
  }
  sysNode.addChild(elemsNode);

  let connectionsNode: XmlNode = XmlNode.element(tConnList);
  let hasConns: bool = false;
  unsafe {
    hasConns = connCount > 0 && (connSrc as usize) != 0 && (connDst as usize) != 0;
  }
  if (hasConns) {
    for (let i: i32 = 0; i < connCount; i += 1) {
      let src: String = String.new(0, 0);
      let dst: String = String.new(0, 0);
      unsafe {
        src = connSrc[i];
        dst = connDst[i];
      }
      if (src.len <= 0 || dst.len <= 0) continue;
      let connNode: XmlNode = XmlNode.element(tConn);
      addEndpointAttrs(connNode, aStartElem, aStartConn, src, cY);
      addEndpointAttrs(connNode, aEndElem, aEndConn, dst, cU);
      connectionsNode.addChild(connNode);
    }
  }
  sysNode.addChild(connectionsNode);

  let bindingsNode: XmlNode = XmlNode.element(tBindList);
  let bindNode: XmlNode = XmlNode.element(tBind);
  bindNode.addAttr(aType, vParamType);
  bindNode.addAttr(aSrc, vParamPath);
  bindingsNode.addChild(bindNode);
  sysNode.addChild(bindingsNode);

  ssdRoot.addChild(sysNode);

  let ssdBuf: ByteBuffer = new ByteBuffer(1024);
  addXmlDocumentHeader(ssdBuf, ssdRoot);

  // 2. Build resources/parameters.ssv DOM via std/data/xml
  let tPSet: String = "ssv:ParameterSet";
  let tParams: String = "ssv:Parameters";
  let tParam: String = "ssv:Parameter";
  let tSsvReal: String = "ssv:Real";
  let aXmlnsSsv: String = "xmlns:ssv";
  let vXmlnsSsv: String = "http://ssp-standard.org/SSP1/SystemStructureParameterValues";
  let vPSetName: String = "Parameters";
  let aValue: String = "value";

  let ssvRoot: XmlNode = XmlNode.element(tPSet);
  ssvRoot.addAttr(aVer, vVer);
  ssvRoot.addAttr(aName, vPSetName);
  ssvRoot.addAttr(aXmlnsSsv, vXmlnsSsv);

  let paramsNode: XmlNode = XmlNode.element(tParams);
  if (paramName.len > 0) {
    let pNode: XmlNode = XmlNode.element(tParam);
    pNode.addAttr(aName, paramName);
    let rNode: XmlNode = XmlNode.element(tSsvReal);
    rNode.addAttr(aValue, formatF64String(paramVal));
    pNode.addChild(rNode);
    paramsNode.addChild(pNode);
  }
  ssvRoot.addChild(paramsNode);

  let ssvBuf: ByteBuffer = new ByteBuffer(512);
  addXmlDocumentHeader(ssvBuf, ssvRoot);

  // 3. Package via std/compress/zip ZipWriter
  let eSsd: String = "SystemStructure.ssd";
  let eSsv: String = "resources/parameters.ssv";
  let zw: ZipWriter = new ZipWriter();
  zw.addStored(eSsd, ssdBuf.data, ssdBuf.len);
  zw.addStored(eSsv, ssvBuf.data, ssvBuf.len);
  let finished: ByteBuffer = zw.finish();
  outZip.writeBytes(finished.data, finished.len);
  return finished.len as i32;
}

function countTagsRecursive(node: XmlNode, tagA: String, tagB: String): i32 {
  let cnt: i32 = 0;
  if (node.kind == XmlNodeKind.Element) {
    if (node.tag.equals(tagA) || node.tag.equals(tagB)) {
      cnt += 1;
    }
    for (let i: isize = 0; i < node.children.len; i += 1) {
      cnt += countTagsRecursive(node.children.get(i), tagA, tagB);
    }
  }
  return cnt;
}

export function sspInspectSummary(zipData: u8*, zipLen: isize): SspSummary {
  let bad: SspSummary = SspSummary {
    valid: false,
    components: 0,
    connections: 0,
    params: 0,
    entryCount: 0,
  };
  unsafe {
    if ((zipData as usize) == 0 || zipLen <= 0) return bad;
  }

  let reader: ZipReader = ZipReader.open(zipData, zipLen) catch (e) {
    return bad;
  };
  let entries = reader.entries() catch (e) {
    return bad;
  };
  if (entries.len <= 0) return bad;

  let extSsd: String = ".ssd";
  let extSsv: String = ".ssv";
  let tagSsdRoot: String = "SystemStructureDescription";
  let tCompA: String = "ssd:Component";
  let tCompB: String = "Component";
  let tConnA: String = "ssd:Connection";
  let tConnB: String = "Connection";
  let tParamA: String = "ssv:Parameter";
  let tParamB: String = "Parameter";

  let hasSsd: bool = false;
  let comps: i32 = 0;
  let conns: i32 = 0;
  let params: i32 = 0;

  for (let i: isize = 0; i < entries.len; i += 1) {
    let entry = entries.get(i);
    let eName: String = entry.name;
    if (eName.len <= 0) continue;
    let lastByte: u8 = 0u8;
    unsafe {
      lastByte = eName.data[eName.len - 1];
    }
    if (lastByte == 47u8) continue; // skip directories

    let isSsd: bool = eName.endsWith(extSsd);
    let isSsv: bool = eName.endsWith(extSsv);
    if (!isSsd && !isSsv) continue;

    let payload: ByteBuffer = reader.extractEntry(entry) catch (e) {
      return bad;
    };
    let doc: XmlNode = parseXml(payload.toView()) catch (e) {
      return bad;
    };

    if (isSsd) {
      if (doc.tag.contains(tagSsdRoot)) {
        hasSsd = true;
      }
      comps += countTagsRecursive(doc, tCompA, tCompB);
      conns += countTagsRecursive(doc, tConnA, tConnB);
    } else if (isSsv) {
      params += countTagsRecursive(doc, tParamA, tParamB);
    }
  }

  if (!hasSsd) return bad;
  return SspSummary {
    valid: true,
    components: comps,
    connections: conns,
    params: params,
    entryCount: entries.len as i32,
  };
}

export function sspInspectArchive(
  zipData: u8*,
  zipLen: isize,
  outComponents: i32*,
  outConnections: i32*,
  outParams: i32*
): i32 {
  let summary: SspSummary = sspInspectSummary(zipData, zipLen);
  if (!summary.valid) return -1;
  unsafe {
    if ((outComponents as usize) != 0) outComponents[0] = summary.components;
    if ((outConnections as usize) != 0) outConnections[0] = summary.connections;
    if ((outParams as usize) != 0) outParams[0] = summary.params;
  }
  return 1;
}
