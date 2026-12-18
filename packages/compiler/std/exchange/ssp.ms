// SPDX-License-Identifier: AGPL-3.0-or-later
// OMG / Modelica System Structure and Parameterization (.ssp) binary ZIP builder & inspector.

import { stdSliceEq } from "../alloc/arena";
import { floorF64 } from "../math/ad/dual-unboxed";
import {
  StdBuf as Buf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufReset,
  stdBufSlice,
  stdBufStr,
} from "../text/buf";
import {
  zipReaderCount,
  zipReaderExtract,
  zipReaderNameLen,
  zipReaderNamePtr,
  zipReaderOpen,
  zipWriterAddStored,
  zipWriterFinish,
  zipWriterNew,
} from "./zip";

@inline
function emitQuote(b: usize): void {
  stdBufByte(b, 34);
}

@inline
function emitNl(b: usize): void {
  stdBufByte(b, 10);
}

function emitXmlEscaped(b: usize, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(ptr + (i as usize)) as i32;
    if (c == 38) stdBufStr(b, "&amp;" as ptr<u8>);
    else if (c == 60) stdBufStr(b, "&lt;" as ptr<u8>);
    else if (c == 62) stdBufStr(b, "&gt;" as ptr<u8>);
    else if (c == 34) stdBufStr(b, "&quot;" as ptr<u8>);
    else if (c == 39) stdBufStr(b, "&apos;" as ptr<u8>);
    else if (c >= 32) stdBufByte(b, c);
  }
}

function emitAttrLit(b: usize, key: ptr<u8>, val: ptr<u8>): void {
  stdBufByte(b, 32);
  stdBufStr(b, key);
  stdBufByte(b, 61);
  emitQuote(b);
  stdBufStr(b, val);
  emitQuote(b);
}

function emitAttrSlice(b: usize, key: ptr<u8>, valPtr: usize, valLen: i32): void {
  stdBufByte(b, 32);
  stdBufStr(b, key);
  stdBufByte(b, 61);
  emitQuote(b);
  emitXmlEscaped(b, valPtr, valLen);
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
        let d: i32 = (fPart / div) % 10;
        stdBufByte(buf, 48 + d);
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
    let d: i32 = (scaled / div) % 10;
    stdBufByte(buf, 48 + d);
    if (scaled % div == 0) break;
    div /= 10;
  }
}

function findDot(p: usize, len: i32): i32 {
  for (let i: i32 = 0; i < len; i += 1) {
    if ((load<u8>(p + (i as usize)) as i32) == 46) return i;
  }
  return -1;
}

function emitEndpointAttrs(
  b: usize,
  elemKey: ptr<u8>,
  connKey: ptr<u8>,
  rawPtr: usize,
  rawLen: i32,
  defaultConnPtr: ptr<u8>
): void {
  if (rawPtr == 0 || rawLen <= 0) return;
  let dot: i32 = findDot(rawPtr, rawLen);
  if (dot > 0 && dot + 1 < rawLen) {
    emitAttrSlice(b, elemKey, rawPtr, dot);
    emitAttrSlice(b, connKey, rawPtr + ((dot + 1) as usize), rawLen - dot - 1);
  } else {
    emitAttrSlice(b, elemKey, rawPtr, rawLen);
    emitAttrLit(b, connKey, defaultConnPtr);
  }
}

export function sspBuildArchive(
  sysNamePtr: usize,
  sysNameLen: i32,
  compCount: i32,
  compNamesPtr: ptr<usize>,
  compNameLens: ptr<i32>,
  connCount: i32,
  connSrc: ptr<usize>,
  connSrcLens: ptr<i32>,
  connDst: ptr<usize>,
  connDstLens: ptr<i32>,
  paramNamePtr: usize,
  paramNameLen: i32,
  paramVal: f64,
  outZip: ptr<Buf>
): i32 {
  if ((outZip as usize) == 0) return -1;

  let sNamePtr: usize = sysNamePtr if sysNamePtr != 0 && sysNameLen > 0 else ("System" as usize);
  let sNameLen: i32 = sysNameLen if sysNamePtr != 0 && sysNameLen > 0 else 6;

  // 1. Build SystemStructure.ssd
  let ssd: StdBuf = stdBufNew(2048);
  stdBufStr(ssd, "<?xml version=" as ptr<u8>);
  emitQuote(ssd);
  stdBufStr(ssd, "1.0" as ptr<u8>);
  emitQuote(ssd);
  emitAttrLit(ssd, "encoding" as ptr<u8>, "UTF-8" as ptr<u8>);
  stdBufStr(ssd, "?>" as ptr<u8>);
  emitNl(ssd);

  stdBufStr(ssd, "<ssd:SystemStructureDescription" as ptr<u8>);
  emitAttrLit(ssd, "version" as ptr<u8>, "1.0" as ptr<u8>);
  emitAttrSlice(ssd, "name" as ptr<u8>, sNamePtr, sNameLen);
  emitAttrLit(ssd, "xmlns:ssd" as ptr<u8>, "http://ssp-standard.org/SSP1/SystemStructureDescription" as ptr<u8>);
  emitAttrLit(ssd, "xmlns:ssc" as ptr<u8>, "http://ssp-standard.org/SSP1/SystemStructureCommon" as ptr<u8>);
  stdBufByte(ssd, 62);
  emitNl(ssd);

  stdBufStr(ssd, "  <ssd:System" as ptr<u8>);
  emitAttrSlice(ssd, "name" as ptr<u8>, sNamePtr, sNameLen);
  stdBufByte(ssd, 62);
  emitNl(ssd);

  stdBufStr(ssd, "    <ssd:Elements>" as ptr<u8>);
  emitNl(ssd);
  if (compCount > 0 && (compNamesPtr as usize) != 0 && (compNameLens as usize) != 0) {
    for (let i: i32 = 0; i < compCount; i += 1) {
      let cPtr: usize = compNamesPtr[i];
      let cLen: i32 = compNameLens[i];
      if (cPtr == 0 || cLen <= 0) continue;
      stdBufStr(ssd, "      <ssd:Component" as ptr<u8>);
      emitAttrLit(ssd, "type" as ptr<u8>, "application/x-fmu-sharedlibrary" as ptr<u8>);
      emitAttrSlice(ssd, "name" as ptr<u8>, cPtr, cLen);
      stdBufStr(ssd, " source=" as ptr<u8>);
      emitQuote(ssd);
      stdBufStr(ssd, "resources/" as ptr<u8>);
      emitXmlEscaped(ssd, cPtr, cLen);
      stdBufStr(ssd, ".fmu" as ptr<u8>);
      emitQuote(ssd);
      stdBufByte(ssd, 62);
      emitNl(ssd);
      stdBufStr(ssd, "        <ssd:Connectors>" as ptr<u8>);
      emitNl(ssd);
      stdBufStr(ssd, "          <ssd:Connector" as ptr<u8>);
      emitAttrLit(ssd, "name" as ptr<u8>, "u" as ptr<u8>);
      emitAttrLit(ssd, "kind" as ptr<u8>, "input" as ptr<u8>);
      stdBufStr(ssd, "><ssc:Real/></ssd:Connector>" as ptr<u8>);
      emitNl(ssd);
      stdBufStr(ssd, "          <ssd:Connector" as ptr<u8>);
      emitAttrLit(ssd, "name" as ptr<u8>, "y" as ptr<u8>);
      emitAttrLit(ssd, "kind" as ptr<u8>, "output" as ptr<u8>);
      stdBufStr(ssd, "><ssc:Real/></ssd:Connector>" as ptr<u8>);
      emitNl(ssd);
      stdBufStr(ssd, "        </ssd:Connectors>" as ptr<u8>);
      emitNl(ssd);
      stdBufStr(ssd, "      </ssd:Component>" as ptr<u8>);
      emitNl(ssd);
    }
  }
  stdBufStr(ssd, "    </ssd:Elements>" as ptr<u8>);
  emitNl(ssd);

  stdBufStr(ssd, "    <ssd:Connections>" as ptr<u8>);
  emitNl(ssd);
  if (
    connCount > 0 &&
    (connSrc as usize) != 0 &&
    (connSrcLens as usize) != 0 &&
    (connDst as usize) != 0 &&
    (connDstLens as usize) != 0
  ) {
    for (let i: i32 = 0; i < connCount; i += 1) {
      let sp: usize = connSrc[i];
      let sl: i32 = connSrcLens[i];
      let dp: usize = connDst[i];
      let dl: i32 = connDstLens[i];
      if (sp == 0 || sl <= 0 || dp == 0 || dl <= 0) continue;
      stdBufStr(ssd, "      <ssd:Connection" as ptr<u8>);
      emitEndpointAttrs(ssd, "startElement" as ptr<u8>, "startConnector" as ptr<u8>, sp, sl, "y" as ptr<u8>);
      emitEndpointAttrs(ssd, "endElement" as ptr<u8>, "endConnector" as ptr<u8>, dp, dl, "u" as ptr<u8>);
      stdBufStr(ssd, "/>" as ptr<u8>);
      emitNl(ssd);
    }
  }
  stdBufStr(ssd, "    </ssd:Connections>" as ptr<u8>);
  emitNl(ssd);

  stdBufStr(ssd, "    <ssd:ParameterBindings>" as ptr<u8>);
  emitNl(ssd);
  stdBufStr(ssd, "      <ssd:ParameterBinding" as ptr<u8>);
  emitAttrLit(ssd, "type" as ptr<u8>, "application/x-ssp-parameter-set" as ptr<u8>);
  emitAttrLit(ssd, "source" as ptr<u8>, "resources/parameters.ssv" as ptr<u8>);
  stdBufStr(ssd, "/>" as ptr<u8>);
  emitNl(ssd);
  stdBufStr(ssd, "    </ssd:ParameterBindings>" as ptr<u8>);
  emitNl(ssd);

  stdBufStr(ssd, "  </ssd:System>" as ptr<u8>);
  emitNl(ssd);
  stdBufStr(ssd, "</ssd:SystemStructureDescription>" as ptr<u8>);
  emitNl(ssd);

  // 2. Build resources/parameters.ssv
  let ssv: StdBuf = stdBufNew(512);
  stdBufStr(ssv, "<?xml version=" as ptr<u8>);
  emitQuote(ssv);
  stdBufStr(ssv, "1.0" as ptr<u8>);
  emitQuote(ssv);
  emitAttrLit(ssv, "encoding" as ptr<u8>, "UTF-8" as ptr<u8>);
  stdBufStr(ssv, "?>" as ptr<u8>);
  emitNl(ssv);

  stdBufStr(ssv, "<ssv:ParameterSet" as ptr<u8>);
  emitAttrLit(ssv, "version" as ptr<u8>, "1.0" as ptr<u8>);
  emitAttrLit(ssv, "name" as ptr<u8>, "Parameters" as ptr<u8>);
  emitAttrLit(ssv, "xmlns:ssv" as ptr<u8>, "http://ssp-standard.org/SSP1/SystemStructureParameterValues" as ptr<u8>);
  stdBufByte(ssv, 62);
  emitNl(ssv);

  stdBufStr(ssv, "  <ssv:Parameters>" as ptr<u8>);
  emitNl(ssv);
  if (paramNamePtr != 0 && paramNameLen > 0) {
    stdBufStr(ssv, "    <ssv:Parameter" as ptr<u8>);
    emitAttrSlice(ssv, "name" as ptr<u8>, paramNamePtr, paramNameLen);
    stdBufByte(ssv, 62);
    emitNl(ssv);
    stdBufStr(ssv, "      <ssv:Real value=" as ptr<u8>);
    emitQuote(ssv);
    emitF64(ssv, paramVal);
    emitQuote(ssv);
    stdBufStr(ssv, "/>" as ptr<u8>);
    emitNl(ssv);
    stdBufStr(ssv, "    </ssv:Parameter>" as ptr<u8>);
    emitNl(ssv);
  }
  stdBufStr(ssv, "  </ssv:Parameters>" as ptr<u8>);
  emitNl(ssv);
  stdBufStr(ssv, "</ssv:ParameterSet>" as ptr<u8>);
  emitNl(ssv);

  // 3. Package via ZipWriter
  let zw: usize = zipWriterNew(8);
  if (zw == 0) return -1;
  if (zipWriterAddStored(zw, "SystemStructure.ssd" as usize, 19, stdBufDataPtr(ssd), stdBufLen(ssd)) < 0) {
    return -1;
  }
  if (zipWriterAddStored(zw, "resources/parameters.ssv" as usize, 24, stdBufDataPtr(ssv), stdBufLen(ssv)) < 0) {
    return -1;
  }
  return zipWriterFinish(zw, outZip);
}

@inline
function isTagBoundary(ch: i32): bool {
  return ch == 32 || ch == 9 || ch == 10 || ch == 13 || ch == 62 || ch == 47;
}

function endsWithAscii(p: usize, len: i32, sfx: usize, sfxLen: i32): bool {
  if (p == 0 || len < sfxLen) return false;
  return stdSliceEq(p + ((len - sfxLen) as usize), sfxLen, sfx, sfxLen);
}

function containsBytes(hay: usize, hayLen: i32, needle: usize, nLen: i32): bool {
  if (hay == 0 || needle == 0 || nLen <= 0 || hayLen < nLen) return false;
  let lim: i32 = hayLen - nLen;
  for (let i: i32 = 0; i <= lim; i += 1) {
    if (stdSliceEq(hay + (i as usize), nLen, needle, nLen)) return true;
  }
  return false;
}

function countXmlTag(xmlPtr: usize, xmlLen: i32, tagPtr: usize, tagLen: i32): i32 {
  if (xmlPtr == 0 || xmlLen <= tagLen) return 0;
  let cnt: i32 = 0;
  let lim: i32 = xmlLen - tagLen - 1;
  for (let i: i32 = 0; i <= lim; i += 1) {
    if ((load<u8>(xmlPtr + (i as usize)) as i32) != 60) continue;
    if (stdSliceEq(xmlPtr + ((i + 1) as usize), tagLen, tagPtr, tagLen)) {
      let nextCh: i32 = load<u8>(xmlPtr + ((i + 1 + tagLen) as usize)) as i32;
      if (isTagBoundary(nextCh)) cnt += 1;
    }
  }
  return cnt;
}

export function sspInspectArchive(
  zipPtr: usize,
  zipLen: i32,
  outComponents: ptr<i32>,
  outConnections: ptr<i32>,
  outParams: ptr<i32>
): i32 {
  let zr: usize = zipReaderOpen(zipPtr, zipLen);
  if (zr == 0) return -1;

  let count: i32 = zipReaderCount(zr);
  if (count <= 0) return -1;

  let tmpBuf: StdBuf = stdBufNew(2048);
  let hasSsd: bool = false;
  let comps: i32 = 0;
  let conns: i32 = 0;
  let params: i32 = 0;

  for (let i: i32 = 0; i < count; i += 1) {
    let nPtr: usize = zipReaderNamePtr(zr, i);
    let nLen: i32 = zipReaderNameLen(zr, i);
    if (nPtr == 0 || nLen <= 0) continue;
    if ((load<u8>(nPtr + ((nLen - 1) as usize)) as i32) == 47) continue;

    let isSsd: bool = endsWithAscii(nPtr, nLen, ".ssd" as usize, 4);
    let isSsv: bool = endsWithAscii(nPtr, nLen, ".ssv" as usize, 4);
    if (!isSsd && !isSsv) continue;

    stdBufReset(tmpBuf);
    let decLen: i32 = zipReaderExtract(zr, i, tmpBuf as ptr<Buf>);
    if (decLen < 0) return -1;

    let dp: usize = stdBufDataPtr(tmpBuf);
    if (isSsd) {
      if (containsBytes(dp, decLen, "SystemStructureDescription" as usize, 26)) {
        hasSsd = true;
      }
      comps += countXmlTag(dp, decLen, "ssd:Component" as usize, 13);
      comps += countXmlTag(dp, decLen, "Component" as usize, 9);
      conns += countXmlTag(dp, decLen, "ssd:Connection" as usize, 14);
      conns += countXmlTag(dp, decLen, "Connection" as usize, 10);
    } else if (isSsv) {
      params += countXmlTag(dp, decLen, "ssv:Parameter" as usize, 13);
      params += countXmlTag(dp, decLen, "Parameter" as usize, 9);
    }
  }

  if (!hasSsd) return -1;

  if ((outComponents as usize) != 0) outComponents[0] = comps;
  if ((outConnections as usize) != 0) outConnections[0] = conns;
  if ((outParams as usize) != 0) outParams[0] = params;
  return 1;
}
