// SPDX-License-Identifier: AGPL-3.0-or-later
// Block-Structured & Record-Structured Unparser Convenience Adapters.
import { bufByte, bufBytes, bufLen, bufStr } from "../src/buf";

// Format `<header> {\n<indented lines>\n}\n` into `outBuf`.
export function unparseBlock(
  headerPtr: usize,
  headerLen: i32,
  bodyPtr: usize,
  bodyLen: i32,
  indentSpaces: i32,
  outBuf: usize
): i32 {
  if (outBuf == 0) return 0;
  if (headerPtr != 0 && headerLen > 0) {
    bufBytes(outBuf, headerPtr as ptr<u8>, headerLen);
  }
  bufStr(outBuf, " {\n");

  let bp: ptr<u8> = bodyPtr as ptr<u8>;
  let pos: i32 = 0;
  while (pos < bodyLen) {
    let lineStart: i32 = pos;
    while (pos < bodyLen && (bp[pos] as i32) != 10) pos += 1;
    let lineLen: i32 = pos - lineStart;
    if (lineLen > 0) {
      for (let s: i32 = 0; s < indentSpaces; s++) bufByte(outBuf, 32);
      bufBytes(outBuf, (bodyPtr + (lineStart as usize)) as ptr<u8>, lineLen);
    }
    bufByte(outBuf, 10);
    if (pos < bodyLen && (bp[pos] as i32) == 10) pos += 1;
  }

  bufStr(outBuf, "}\n");
  return bufLen(outBuf);
}

// Format `<name> { k0: v0, k1: v1 }` into `outBuf`.
export function unparseRecord(
  namePtr: usize,
  nameLen: i32,
  keysPtr: ptr<usize>,
  keyLens: ptr<i32>,
  valsPtr: ptr<usize>,
  valLens: ptr<i32>,
  count: i32,
  outBuf: usize
): i32 {
  if (outBuf == 0) return 0;
  if (namePtr != 0 && nameLen > 0) {
    bufBytes(outBuf, namePtr as ptr<u8>, nameLen);
  }
  bufStr(outBuf, " { ");
  for (let i: i32 = 0; i < count; i++) {
    if (i > 0) bufStr(outBuf, ", ");
    if (keysPtr[i] != 0 && keyLens[i] > 0) {
      bufBytes(outBuf, keysPtr[i] as ptr<u8>, keyLens[i]);
    }
    bufStr(outBuf, ": ");
    if (valsPtr[i] != 0 && valLens[i] > 0) {
      bufBytes(outBuf, valsPtr[i] as ptr<u8>, valLens[i]);
    }
  }
  bufStr(outBuf, " }");
  return bufLen(outBuf);
}

// Escape XML attribute value (`&`, `<`, `>`, and matching quote char `"` or `'`) into `outBuf`.
export function encodeXmlAttrValue(
  valPtr: usize,
  valLen: i32,
  quoteCh: i32,
  outBuf: usize
): i32 {
  if (outBuf == 0 || valPtr == 0 || valLen <= 0) return bufLen(outBuf);
  let p: ptr<u8> = valPtr as ptr<u8>;
  for (let i: i32 = 0; i < valLen; i++) {
    let c: i32 = p[i] as i32;
    if (c == 38) bufStr(outBuf, "&amp;");
    else if (c == 60) bufStr(outBuf, "&lt;");
    else if (c == 62) bufStr(outBuf, "&gt;");
    else if (c == 34 && quoteCh != 39) bufStr(outBuf, "&quot;");
    else if (c == 39 && quoteCh == 39) bufStr(outBuf, "&apos;");
    else bufByte(outBuf, c);
  }
  return bufLen(outBuf);
}

// Escape XML text content (`&`, `<`, `>`) into `outBuf`.
export function encodeXmlTextContent(textPtr: usize, textLen: i32, outBuf: usize): i32 {
  if (outBuf == 0 || textPtr == 0 || textLen <= 0) return bufLen(outBuf);
  let p: ptr<u8> = textPtr as ptr<u8>;
  for (let i: i32 = 0; i < textLen; i++) {
    let c: i32 = p[i] as i32;
    if (c == 38) bufStr(outBuf, "&amp;");
    else if (c == 60) bufStr(outBuf, "&lt;");
    else if (c == 62) bufStr(outBuf, "&gt;");
    else bufByte(outBuf, c);
  }
  return bufLen(outBuf);
}

// Format `<tag k0="v0">body</tag>` (or `<tag k0="v0" />` when `bodyLen <= 0`) into `outBuf`.
export function unparseXmlElement(
  tagPtr: usize,
  tagLen: i32,
  attrKeysPtr: ptr<usize>,
  attrKeyLens: ptr<i32>,
  attrValsPtr: ptr<usize>,
  attrValLens: ptr<i32>,
  attrCount: i32,
  bodyPtr: usize,
  bodyLen: i32,
  quoteCh: i32,
  outBuf: usize
): i32 {
  if (outBuf == 0 || tagPtr == 0 || tagLen <= 0) return 0;
  let q: i32 = 39 if quoteCh == 39 else 34;
  bufByte(outBuf, 60);
  bufBytes(outBuf, tagPtr as ptr<u8>, tagLen);
  for (let i: i32 = 0; i < attrCount; i++) {
    bufByte(outBuf, 32);
    if (attrKeysPtr[i] != 0 && attrKeyLens[i] > 0) {
      bufBytes(outBuf, attrKeysPtr[i] as ptr<u8>, attrKeyLens[i]);
    }
    bufByte(outBuf, 61);
    bufByte(outBuf, q);
    encodeXmlAttrValue(attrValsPtr[i], attrValLens[i], q, outBuf);
    bufByte(outBuf, q);
  }
  if (bodyPtr == 0 || bodyLen <= 0) {
    bufStr(outBuf, " />");
  } else {
    bufByte(outBuf, 62);
    bufBytes(outBuf, bodyPtr as ptr<u8>, bodyLen);
    bufStr(outBuf, "</");
    bufBytes(outBuf, tagPtr as ptr<u8>, tagLen);
    bufByte(outBuf, 62);
  }
  return bufLen(outBuf);
}
