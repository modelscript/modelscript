// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-memory XML parser, streaming SAX-style scanner, splice engine, ranges, CST adapter & schema validator.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CstArena } from "../parse/cst";
import { EditSession, unparseSessionAdd, unparseSessionApply, unparseSessionNew } from "./unparser";

export const XML_EV_START_ELEMENT: i32 = 1;
export const XML_EV_END_ELEMENT: i32 = 2;
export const XML_EV_TEXT: i32 = 3;
export const XML_EV_CDATA: i32 = 4;
export const XML_EV_COMMENT: i32 = 5;
export const XML_EV_PI: i32 = 6;

export const XML_CST_DOCUMENT: i32 = 1;
export const XML_CST_ELEMENT: i32 = 2;
export const XML_CST_ATTRIBUTE: i32 = 3;

export const XML_ATTR_STRING: i32 = 0;
export const XML_ATTR_NUMBER: i32 = 1;
export const XML_ATTR_BOOLEAN: i32 = 2;

export const XML_CARD_ONE: i32 = 0;
export const XML_CARD_OPTIONAL: i32 = 1;
export const XML_CARD_REPEAT: i32 = 2;

export class XmlEventStream {
  kind: i32*;
  nameOff: i32*;
  nameLen: i32*;
  textOff: i32*;
  textLen: i32*;
  start: i32*;
  end: i32*;
  selfClosing: i32*;
  count: i32;
  cap: i32;
}

export function xmlEventStreamNew(cap: i32): XmlEventStream {
  let c: i32 = cap if cap > 8 else 64;
  let s = new XmlEventStream();
  s.count = 0;
  s.cap = c;
  unsafe {
    s.kind = alloc((c as usize) * 4usize) as i32*;
    s.nameOff = alloc((c as usize) * 4usize) as i32*;
    s.nameLen = alloc((c as usize) * 4usize) as i32*;
    s.textOff = alloc((c as usize) * 4usize) as i32*;
    s.textLen = alloc((c as usize) * 4usize) as i32*;
    s.start = alloc((c as usize) * 4usize) as i32*;
    s.end = alloc((c as usize) * 4usize) as i32*;
    s.selfClosing = alloc((c as usize) * 4usize) as i32*;
  }
  return s;
}

export class XmlDoc {
  srcPtr: usize;
  srcLen: i32;

  // Element SoA
  elNameOff: i32*;
  elNameLen: i32*;
  elStart: i32*;
  elEnd: i32*;
  elOpenEnd: i32*;
  elCloseStart: i32*;
  elSelfClosing: i32*;
  elFirstAttr: i32*;
  elLastAttr: i32*;
  elFirstChild: i32*;
  elLastChild: i32*;
  elNextSibling: i32*;
  elParent: i32*;
  elTextOff: i32*;
  elTextLen: i32*;
  elemCount: i32;
  elemCap: i32;

  // Attribute SoA
  atNameOff: i32*;
  atNameLen: i32*;
  atValOff: i32*;
  atValLen: i32*;
  atStart: i32*;
  atEnd: i32*;
  atQuoteCh: i32*;
  atNextAttr: i32*;
  attrCount: i32;
  attrCap: i32;

  rootId: i32;
  errorCount: i32;
}

function xmlIsWs(c: i32): i32 {
  if (c == 32 || c == 9 || c == 10 || c == 13) return 1;
  return 0;
}

function xmlIsNameStart(c: i32): i32 {
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 || c == 58) return 1;
  return 0;
}

function xmlIsNameChar(c: i32): i32 {
  if (xmlIsNameStart(c) != 0) return 1;
  if ((c >= 48 && c <= 57) || c == 45 || c == 46) return 1;
  return 0;
}

function xmlToLowerAscii(c: i32): i32 {
  if (c >= 65 && c <= 90) return c + 32;
  return c;
}

function xmlEqIgnoreCase(p1: usize, l1: i32, p2: usize, l2: i32): bool {
  if (l1 != l2) return false;
  unsafe {
    let a = p1 as u8*;
    let b = p2 as u8*;
    for (let i: i32 = 0; i < l1; i += 1) {
      if (xmlToLowerAscii(a[i] as i32) != xmlToLowerAscii(b[i] as i32)) return false;
    }
  }
  return true;
}

function xmlMatchLitAt(srcPtr: usize, srcLen: i32, pos: i32, lit: u8*, litLen: i32): bool {
  if (pos + litLen > srcLen) return false;
  unsafe {
    let sp = srcPtr as u8*;
    for (let i: i32 = 0; i < litLen; i += 1) {
      if (sp[pos + i] != lit[i]) return false;
    }
  }
  return true;
}

function xmlFindSubstr(srcPtr: usize, srcLen: i32, pos: i32, pat: u8*, patLen: i32): i32 {
  let limit: i32 = srcLen - patLen;
  let i: i32 = pos;
  unsafe {
    let sp = srcPtr as u8*;
    while (i <= limit) {
      let ok: bool = true;
      for (let j: i32 = 0; j < patLen; j += 1) {
        if (sp[i + j] != pat[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return i;
      i += 1;
    }
  }
  return -1;
}

function xmlEmitUtf8Cp(outBuf: ByteBuffer, cp: i32): void {
  if (cp < 0) return;
  if (cp < 128) {
    outBuf.writeByte(cp);
  } else if (cp < 2048) {
    outBuf.writeByte(192 | (cp >> 6));
    outBuf.writeByte(128 | (cp & 63));
  } else if (cp < 65536) {
    outBuf.writeByte(224 | (cp >> 12));
    outBuf.writeByte(128 | ((cp >> 6) & 63));
    outBuf.writeByte(128 | (cp & 63));
  } else {
    outBuf.writeByte(240 | (cp >> 18));
    outBuf.writeByte(128 | ((cp >> 12) & 63));
    outBuf.writeByte(128 | ((cp >> 6) & 63));
    outBuf.writeByte(128 | (cp & 63));
  }
}

export function xmlDecodeEntities(srcPtr: usize, srcLen: i32, outBuf: ByteBuffer): i32 {
  if (srcPtr == 0) return 0;
  let startLen: isize = outBuf.len;
  unsafe {
    let sp = srcPtr as u8*;
    let i: i32 = 0;
    while (i < srcLen) {
      let ch: i32 = sp[i] as i32;
      if (ch == 38) { // '&'
        let semi: i32 = i + 1;
        while (semi < srcLen && semi < i + 12) {
          if ((sp[semi] as i32) == 59) break;
          semi += 1;
        }
        if (semi < srcLen && (sp[semi] as i32) == 59) {
          let entPtr: usize = srcPtr + ((i + 1) as usize);
          let entLen: i32 = semi - (i + 1);
          if (bytesSliceEqual(entPtr, entLen as usize, "amp" as usize, 3usize)) {
            outBuf.writeByte(38);
            i = semi + 1;
            continue;
          } else if (bytesSliceEqual(entPtr, entLen as usize, "lt" as usize, 2usize)) {
            outBuf.writeByte(60);
            i = semi + 1;
            continue;
          } else if (bytesSliceEqual(entPtr, entLen as usize, "gt" as usize, 2usize)) {
            outBuf.writeByte(62);
            i = semi + 1;
            continue;
          } else if (bytesSliceEqual(entPtr, entLen as usize, "quot" as usize, 4usize)) {
            outBuf.writeByte(34);
            i = semi + 1;
            continue;
          } else if (bytesSliceEqual(entPtr, entLen as usize, "apos" as usize, 4usize)) {
            outBuf.writeByte(39);
            i = semi + 1;
            continue;
          } else if (entLen >= 2 && (sp[i + 1] as i32) == 35) { // '#'
            let cp: i32 = 0;
            let valid: bool = true;
            if (entLen >= 3 && ((sp[i + 2] as i32) == 120 || (sp[i + 2] as i32) == 88)) {
              for (let k: i32 = 2; k < entLen; k += 1) {
                let d: i32 = sp[i + 1 + k] as i32;
                if (d >= 48 && d <= 57) cp = cp * 16 + (d - 48);
                else if (d >= 97 && d <= 102) cp = cp * 16 + (d - 87);
                else if (d >= 65 && d <= 70) cp = cp * 16 + (d - 55);
                else {
                  valid = false;
                  break;
                }
              }
            } else {
              for (let k: i32 = 1; k < entLen; k += 1) {
                let d: i32 = sp[i + 1 + k] as i32;
                if (d >= 48 && d <= 57) cp = cp * 10 + (d - 48);
                else {
                  valid = false;
                  break;
                }
              }
            }
            if (valid) {
              xmlEmitUtf8Cp(outBuf, cp);
              i = semi + 1;
              continue;
            }
          }
        }
      }
      outBuf.writeByte(ch);
      i += 1;
    }
  }
  return (outBuf.len - startLen) as i32;
}

export function xmlEncodeAttr(
  srcPtr: usize,
  srcLen: i32,
  quoteCh: i32,
  outBuf: ByteBuffer
): i32 {
  if (srcPtr == 0) return 0;
  let startLen: isize = outBuf.len;
  unsafe {
    let sp = srcPtr as u8*;
    for (let i: i32 = 0; i < srcLen; i += 1) {
      let ch: i32 = sp[i] as i32;
      if (ch == 38) outBuf.writeString("&amp;" as u8*);
      else if (ch == 60) outBuf.writeString("&lt;" as u8*);
      else if (ch == 62) outBuf.writeString("&gt;" as u8*);
      else if (ch == 34 && quoteCh != 39) outBuf.writeString("&quot;" as u8*);
      else if (ch == 39 && quoteCh == 39) outBuf.writeString("&apos;" as u8*);
      else outBuf.writeByte(ch);
    }
  }
  return (outBuf.len - startLen) as i32;
}

export function xmlNewDoc(srcPtr: usize, srcLen: i32): XmlDoc {
  let d = new XmlDoc();
  d.srcPtr = srcPtr;
  d.srcLen = srcLen if srcLen > 0 else 0;
  d.elemCap = 64;
  d.elemCount = 0;
  d.attrCap = 128;
  d.attrCount = 0;
  d.rootId = -1;
  d.errorCount = 0;
  unsafe {
    d.elNameOff = alloc(64usize * 4usize) as i32*;
    d.elNameLen = alloc(64usize * 4usize) as i32*;
    d.elStart = alloc(64usize * 4usize) as i32*;
    d.elEnd = alloc(64usize * 4usize) as i32*;
    d.elOpenEnd = alloc(64usize * 4usize) as i32*;
    d.elCloseStart = alloc(64usize * 4usize) as i32*;
    d.elSelfClosing = alloc(64usize * 4usize) as i32*;
    d.elFirstAttr = alloc(64usize * 4usize) as i32*;
    d.elLastAttr = alloc(64usize * 4usize) as i32*;
    d.elFirstChild = alloc(64usize * 4usize) as i32*;
    d.elLastChild = alloc(64usize * 4usize) as i32*;
    d.elNextSibling = alloc(64usize * 4usize) as i32*;
    d.elParent = alloc(64usize * 4usize) as i32*;
    d.elTextOff = alloc(64usize * 4usize) as i32*;
    d.elTextLen = alloc(64usize * 4usize) as i32*;

    d.atNameOff = alloc(128usize * 4usize) as i32*;
    d.atNameLen = alloc(128usize * 4usize) as i32*;
    d.atValOff = alloc(128usize * 4usize) as i32*;
    d.atValLen = alloc(128usize * 4usize) as i32*;
    d.atStart = alloc(128usize * 4usize) as i32*;
    d.atEnd = alloc(128usize * 4usize) as i32*;
    d.atQuoteCh = alloc(128usize * 4usize) as i32*;
    d.atNextAttr = alloc(128usize * 4usize) as i32*;
  }
  return d;
}

function xmlAllocElem(d: XmlDoc): i32 {
  unsafe {
    if (d.elemCount >= d.elemCap) {
      let nc: i32 = d.elemCap * 2;
      let nsz: usize = (nc as usize) * 4usize;
      let a0 = alloc(nsz) as i32*;
      let a1 = alloc(nsz) as i32*;
      let a2 = alloc(nsz) as i32*;
      let a3 = alloc(nsz) as i32*;
      let a4 = alloc(nsz) as i32*;
      let a5 = alloc(nsz) as i32*;
      let a6 = alloc(nsz) as i32*;
      let a7 = alloc(nsz) as i32*;
      let a8 = alloc(nsz) as i32*;
      let a9 = alloc(nsz) as i32*;
      let a10 = alloc(nsz) as i32*;
      let a11 = alloc(nsz) as i32*;
      let a12 = alloc(nsz) as i32*;
      let a13 = alloc(nsz) as i32*;
      let a14 = alloc(nsz) as i32*;
      for (let i: i32 = 0; i < d.elemCount; i += 1) {
        a0[i] = d.elNameOff[i];
        a1[i] = d.elNameLen[i];
        a2[i] = d.elStart[i];
        a3[i] = d.elEnd[i];
        a4[i] = d.elOpenEnd[i];
        a5[i] = d.elCloseStart[i];
        a6[i] = d.elSelfClosing[i];
        a7[i] = d.elFirstAttr[i];
        a8[i] = d.elLastAttr[i];
        a9[i] = d.elFirstChild[i];
        a10[i] = d.elLastChild[i];
        a11[i] = d.elNextSibling[i];
        a12[i] = d.elParent[i];
        a13[i] = d.elTextOff[i];
        a14[i] = d.elTextLen[i];
      }
      d.elNameOff = a0;
      d.elNameLen = a1;
      d.elStart = a2;
      d.elEnd = a3;
      d.elOpenEnd = a4;
      d.elCloseStart = a5;
      d.elSelfClosing = a6;
      d.elFirstAttr = a7;
      d.elLastAttr = a8;
      d.elFirstChild = a9;
      d.elLastChild = a10;
      d.elNextSibling = a11;
      d.elParent = a12;
      d.elTextOff = a13;
      d.elTextLen = a14;
      d.elemCap = nc;
    }
    let id: i32 = d.elemCount;
    d.elemCount = id + 1;
    d.elNameOff[id] = 0;
    d.elNameLen[id] = 0;
    d.elStart[id] = 0;
    d.elEnd[id] = 0;
    d.elOpenEnd[id] = 0;
    d.elCloseStart[id] = 0;
    d.elSelfClosing[id] = 0;
    d.elFirstAttr[id] = -1;
    d.elLastAttr[id] = -1;
    d.elFirstChild[id] = -1;
    d.elLastChild[id] = -1;
    d.elNextSibling[id] = -1;
    d.elParent[id] = -1;
    d.elTextOff[id] = 0;
    d.elTextLen[id] = 0;
    return id;
  }
}

function xmlAllocAttr(d: XmlDoc): i32 {
  unsafe {
    if (d.attrCount >= d.attrCap) {
      let nc: i32 = d.attrCap * 2;
      let nsz: usize = (nc as usize) * 4usize;
      let b0 = alloc(nsz) as i32*;
      let b1 = alloc(nsz) as i32*;
      let b2 = alloc(nsz) as i32*;
      let b3 = alloc(nsz) as i32*;
      let b4 = alloc(nsz) as i32*;
      let b5 = alloc(nsz) as i32*;
      let b6 = alloc(nsz) as i32*;
      let b7 = alloc(nsz) as i32*;
      for (let i: i32 = 0; i < d.attrCount; i += 1) {
        b0[i] = d.atNameOff[i];
        b1[i] = d.atNameLen[i];
        b2[i] = d.atValOff[i];
        b3[i] = d.atValLen[i];
        b4[i] = d.atStart[i];
        b5[i] = d.atEnd[i];
        b6[i] = d.atQuoteCh[i];
        b7[i] = d.atNextAttr[i];
      }
      d.atNameOff = b0;
      d.atNameLen = b1;
      d.atValOff = b2;
      d.atValLen = b3;
      d.atStart = b4;
      d.atEnd = b5;
      d.atQuoteCh = b6;
      d.atNextAttr = b7;
      d.attrCap = nc;
    }
    let id: i32 = d.attrCount;
    d.attrCount = id + 1;
    d.atNameOff[id] = 0;
    d.atNameLen[id] = 0;
    d.atValOff[id] = 0;
    d.atValLen[id] = 0;
    d.atStart[id] = 0;
    d.atEnd[id] = 0;
    d.atQuoteCh[id] = 34;
    d.atNextAttr[id] = -1;
    return id;
  }
}

function xmlLinkChildElem(d: XmlDoc, parentId: i32, childId: i32): void {
  if (parentId < 0 || childId < 0) return;
  unsafe {
    d.elParent[childId] = parentId;
    if (d.elFirstChild[parentId] < 0) {
      d.elFirstChild[parentId] = childId;
      d.elLastChild[parentId] = childId;
    } else {
      let last: i32 = d.elLastChild[parentId];
      d.elNextSibling[last] = childId;
      d.elLastChild[parentId] = childId;
    }
  }
}

function xmlParseAttrsIntoElem(d: XmlDoc, elemId: i32, startPos: i32, tagEnd: i32): void {
  unsafe {
    let sp = d.srcPtr as u8*;
    let pos: i32 = startPos;
    while (pos < tagEnd) {
      while (pos < tagEnd && xmlIsWs(sp[pos] as i32) != 0) pos += 1;
      if (pos >= tagEnd) break;
      let c: i32 = sp[pos] as i32;
      if (c == 47 || c == 62) break; // '/' or '>'
      if (xmlIsNameStart(c) == 0) {
        pos += 1;
        continue;
      }
      let aStart: i32 = pos;
      let nStart: i32 = pos;
      while (pos < tagEnd && xmlIsNameChar(sp[pos] as i32) != 0) pos += 1;
      let nEnd: i32 = pos;
      while (pos < tagEnd && xmlIsWs(sp[pos] as i32) != 0) pos += 1;
      if (pos >= tagEnd || (sp[pos] as i32) != 61) continue; // '='
      pos += 1;
      while (pos < tagEnd && xmlIsWs(sp[pos] as i32) != 0) pos += 1;
      if (pos >= tagEnd) break;
      let q: i32 = sp[pos] as i32;
      if (q != 34 && q != 39) continue;
      pos += 1;
      let vStart: i32 = pos;
      while (pos < tagEnd && (sp[pos] as i32) != q) pos += 1;
      let vEnd: i32 = pos;
      if (pos < tagEnd) pos += 1;

      let attrId: i32 = xmlAllocAttr(d);
      d.atNameOff[attrId] = nStart;
      d.atNameLen[attrId] = nEnd - nStart;
      d.atValOff[attrId] = vStart;
      d.atValLen[attrId] = vEnd - vStart;
      d.atStart[attrId] = aStart;
      d.atEnd[attrId] = pos;
      d.atQuoteCh[attrId] = q;
      d.atNextAttr[attrId] = -1;

      if (d.elFirstAttr[elemId] < 0) {
        d.elFirstAttr[elemId] = attrId;
        d.elLastAttr[elemId] = attrId;
      } else {
        d.atNextAttr[d.elLastAttr[elemId]] = attrId;
        d.elLastAttr[elemId] = attrId;
      }
    }
  }
}

export function xmlParse(d: XmlDoc): i32 {
  let src: usize = d.srcPtr;
  let len: i32 = d.srcLen;
  if (src == 0 || len <= 0) return -1;
  unsafe {
    let sp = src as u8*;
    let stackCap: i32 = 128;
    let stack = alloc(128usize * 4usize) as i32*;
    let spTop: i32 = 0;

    let pos: i32 = 0;
    while (pos < len) {
      let ch: i32 = sp[pos] as i32;
      if (ch != 60) { // not '<'
        let tStart: i32 = pos;
        while (pos < len && (sp[pos] as i32) != 60) pos += 1;
        if (spTop > 0) {
          let curId: i32 = stack[spTop - 1];
          let sTrim: i32 = tStart;
          let eTrim: i32 = pos;
          while (sTrim < eTrim && xmlIsWs(sp[sTrim] as i32) != 0) sTrim += 1;
          while (eTrim > sTrim && xmlIsWs(sp[eTrim - 1] as i32) != 0) eTrim -= 1;
          if (eTrim > sTrim && d.elTextLen[curId] == 0) {
            d.elTextOff[curId] = sTrim;
            d.elTextLen[curId] = eTrim - sTrim;
          }
        }
        continue;
      }

      if (xmlMatchLitAt(src, len, pos, "<!--" as u8*, 4)) {
        let endIdx: i32 = xmlFindSubstr(src, len, pos + 4, "-->" as u8*, 3);
        if (endIdx < 0) {
          d.errorCount += 1;
          break;
        }
        pos = endIdx + 3;
        continue;
      }

      if (xmlMatchLitAt(src, len, pos, "<![CDATA[" as u8*, 9)) {
        let endIdx: i32 = xmlFindSubstr(src, len, pos + 9, "]]>" as u8*, 3);
        if (endIdx < 0) {
          d.errorCount += 1;
          break;
        }
        pos = endIdx + 3;
        continue;
      }

      if (xmlMatchLitAt(src, len, pos, "<?" as u8*, 2)) {
        let endIdx: i32 = xmlFindSubstr(src, len, pos + 2, "?>" as u8*, 2);
        if (endIdx < 0) {
          d.errorCount += 1;
          break;
        }
        pos = endIdx + 2;
        continue;
      }

      if (xmlMatchLitAt(src, len, pos, "<!" as u8*, 2)) {
        let endIdx: i32 = pos + 2;
        while (endIdx < len && (sp[endIdx] as i32) != 62) endIdx += 1;
        pos = (endIdx + 1) if endIdx < len else len;
        continue;
      }

      if (xmlMatchLitAt(src, len, pos, "</" as u8*, 2)) {
        let cStart: i32 = pos;
        let p: i32 = pos + 2;
        let nStart: i32 = p;
        while (p < len && xmlIsNameChar(sp[p] as i32) != 0) p += 1;
        let nEnd: i32 = p;
        while (p < len && (sp[p] as i32) != 62) p += 1;
        if (p >= len) {
          d.errorCount += 1;
          break;
        }
        let cEnd: i32 = p + 1;
        if (spTop > 0) {
          let topId: i32 = stack[spTop - 1];
          if (
            bytesSliceEqual(
              src + (d.elNameOff[topId] as usize),
              d.elNameLen[topId] as usize,
              src + (nStart as usize),
              (nEnd - nStart) as usize
            )
          ) {
            d.elCloseStart[topId] = cStart;
            d.elEnd[topId] = cEnd;
            spTop -= 1;
          } else {
            d.errorCount += 1;
          }
        } else {
          d.errorCount += 1;
        }
        pos = cEnd;
        continue;
      }

      let tagStart: i32 = pos;
      let p: i32 = pos + 1;
      if (p >= len || xmlIsNameStart(sp[p] as i32) == 0) {
        d.errorCount += 1;
        pos += 1;
        continue;
      }
      let nStart: i32 = p;
      while (p < len && xmlIsNameChar(sp[p] as i32) != 0) p += 1;
      let nEnd: i32 = p;

      let q: i32 = 0;
      while (p < len) {
        let c: i32 = sp[p] as i32;
        if (q != 0) {
          if (c == q) q = 0;
        } else {
          if (c == 34 || c == 39) q = c;
          else if (c == 62) break;
        }
        p += 1;
      }
      if (p >= len) {
        d.errorCount += 1;
        break;
      }
      let tagEnd: i32 = p + 1;
      let selfClose: i32 = 0;
      if (p > tagStart + 1 && (sp[p - 1] as i32) == 47) {
        selfClose = 1;
      }

      let elemId: i32 = xmlAllocElem(d);
      d.elNameOff[elemId] = nStart;
      d.elNameLen[elemId] = nEnd - nStart;
      d.elStart[elemId] = tagStart;
      d.elOpenEnd[elemId] = tagEnd;
      d.elEnd[elemId] = tagEnd;
      d.elCloseStart[elemId] = tagEnd;
      d.elSelfClosing[elemId] = selfClose;

      xmlParseAttrsIntoElem(d, elemId, nEnd, p);

      if (spTop > 0) {
        xmlLinkChildElem(d, stack[spTop - 1], elemId);
      } else if (d.rootId < 0) {
        d.rootId = elemId;
      }

      if (selfClose == 0 && spTop < stackCap) {
        stack[spTop] = elemId;
        spTop += 1;
      }
      pos = tagEnd;
    }

    if (spTop > 0) d.errorCount += spTop;
  }
  return d.rootId;
}

export function xmlStreamScan(srcPtr: usize, srcLen: i32, evs: XmlEventStream): i32 {
  if (srcPtr == 0 || srcLen <= 0) return 0;
  let count: i32 = 0;
  unsafe {
    let sp = srcPtr as u8*;
    let pos: i32 = 0;
    while (pos < srcLen) {
      let ch: i32 = sp[pos] as i32;
      if (ch != 60) {
        let tStart: i32 = pos;
        while (pos < srcLen && (sp[pos] as i32) != 60) pos += 1;
        let sTrim: i32 = tStart;
        let eTrim: i32 = pos;
        while (sTrim < eTrim && xmlIsWs(sp[sTrim] as i32) != 0) sTrim += 1;
        while (eTrim > sTrim && xmlIsWs(sp[eTrim - 1] as i32) != 0) eTrim -= 1;
        if (eTrim > sTrim) {
          if (count < evs.cap) {
            evs.kind[count] = XML_EV_TEXT;
            evs.nameOff[count] = 0;
            evs.nameLen[count] = 0;
            evs.textOff[count] = sTrim;
            evs.textLen[count] = eTrim - sTrim;
            evs.start[count] = tStart;
            evs.end[count] = pos;
            evs.selfClosing[count] = 0;
          }
          count += 1;
        }
        continue;
      }

      if (xmlMatchLitAt(srcPtr, srcLen, pos, "<!--" as u8*, 4)) {
        let endIdx: i32 = xmlFindSubstr(srcPtr, srcLen, pos + 4, "-->" as u8*, 3);
        let nextPos: i32 = (endIdx + 3) if endIdx >= 0 else srcLen;
        if (count < evs.cap) {
          evs.kind[count] = XML_EV_COMMENT;
          evs.nameOff[count] = 0;
          evs.nameLen[count] = 0;
          evs.textOff[count] = pos + 4;
          evs.textLen[count] = (endIdx if endIdx >= 0 else srcLen) - (pos + 4);
          evs.start[count] = pos;
          evs.end[count] = nextPos;
          evs.selfClosing[count] = 0;
        }
        count += 1;
        pos = nextPos;
        continue;
      }

      if (xmlMatchLitAt(srcPtr, srcLen, pos, "<![CDATA[" as u8*, 9)) {
        let endIdx: i32 = xmlFindSubstr(srcPtr, srcLen, pos + 9, "]]>" as u8*, 3);
        let nextPos: i32 = (endIdx + 3) if endIdx >= 0 else srcLen;
        if (count < evs.cap) {
          evs.kind[count] = XML_EV_CDATA;
          evs.nameOff[count] = 0;
          evs.nameLen[count] = 0;
          evs.textOff[count] = pos + 9;
          evs.textLen[count] = (endIdx if endIdx >= 0 else srcLen) - (pos + 9);
          evs.start[count] = pos;
          evs.end[count] = nextPos;
          evs.selfClosing[count] = 0;
        }
        count += 1;
        pos = nextPos;
        continue;
      }

      if (xmlMatchLitAt(srcPtr, srcLen, pos, "<?" as u8*, 2)) {
        let endIdx: i32 = xmlFindSubstr(srcPtr, srcLen, pos + 2, "?>" as u8*, 2);
        let nextPos: i32 = (endIdx + 2) if endIdx >= 0 else srcLen;
        if (count < evs.cap) {
          evs.kind[count] = XML_EV_PI;
          evs.nameOff[count] = 0;
          evs.nameLen[count] = 0;
          evs.textOff[count] = pos + 2;
          evs.textLen[count] = (endIdx if endIdx >= 0 else srcLen) - (pos + 2);
          evs.start[count] = pos;
          evs.end[count] = nextPos;
          evs.selfClosing[count] = 0;
        }
        count += 1;
        pos = nextPos;
        continue;
      }

      if (xmlMatchLitAt(srcPtr, srcLen, pos, "</" as u8*, 2)) {
        let p: i32 = pos + 2;
        let nStart: i32 = p;
        while (p < srcLen && xmlIsNameChar(sp[p] as i32) != 0) p += 1;
        let nEnd: i32 = p;
        while (p < srcLen && (sp[p] as i32) != 62) p += 1;
        let nextPos: i32 = (p + 1) if p < srcLen else srcLen;
        if (count < evs.cap) {
          evs.kind[count] = XML_EV_END_ELEMENT;
          evs.nameOff[count] = nStart;
          evs.nameLen[count] = nEnd - nStart;
          evs.textOff[count] = 0;
          evs.textLen[count] = 0;
          evs.start[count] = pos;
          evs.end[count] = nextPos;
          evs.selfClosing[count] = 0;
        }
        count += 1;
        pos = nextPos;
        continue;
      }

      let p: i32 = pos + 1;
      let nStart: i32 = p;
      while (p < srcLen && xmlIsNameChar(sp[p] as i32) != 0) p += 1;
      let nEnd: i32 = p;
      let q: i32 = 0;
      while (p < srcLen) {
        let c: i32 = sp[p] as i32;
        if (q != 0) {
          if (c == q) q = 0;
        } else {
          if (c == 34 || c == 39) q = c;
          else if (c == 62) break;
        }
        p += 1;
      }
      let nextPos: i32 = (p + 1) if p < srcLen else srcLen;
      let selfClose: i32 = 1 if (p > pos + 1 && p < srcLen && (sp[p - 1] as i32) == 47) else 0;
      if (nEnd > nStart) {
        if (count < evs.cap) {
          evs.kind[count] = XML_EV_START_ELEMENT;
          evs.nameOff[count] = nStart;
          evs.nameLen[count] = nEnd - nStart;
          evs.textOff[count] = 0;
          evs.textLen[count] = 0;
          evs.start[count] = pos;
          evs.end[count] = nextPos;
          evs.selfClosing[count] = selfClose;
        }
        count += 1;
      }
      pos = nextPos;
    }
  }
  evs.count = count if count < evs.cap else evs.cap;
  return count;
}

export function xmlFindChild(d: XmlDoc, parentId: i32, namePtr: usize, nameLen: i32): i32 {
  if (parentId < 0 || parentId >= d.elemCount) return -1;
  unsafe {
    let cur: i32 = d.elFirstChild[parentId];
    while (cur >= 0) {
      if (bytesSliceEqual(d.srcPtr + (d.elNameOff[cur] as usize), d.elNameLen[cur] as usize, namePtr, nameLen as usize)) {
        return cur;
      }
      cur = d.elNextSibling[cur];
    }
  }
  return -1;
}

export function xmlAttrGet(d: XmlDoc, elemId: i32, namePtr: usize, nameLen: i32): i32 {
  if (elemId < 0 || elemId >= d.elemCount) return -1;
  unsafe {
    let cur: i32 = d.elFirstAttr[elemId];
    while (cur >= 0) {
      if (bytesSliceEqual(d.srcPtr + (d.atNameOff[cur] as usize), d.atNameLen[cur] as usize, namePtr, nameLen as usize)) {
        return cur;
      }
      cur = d.atNextAttr[cur];
    }
  }
  return -1;
}

export function xmlAttrGetLocal(d: XmlDoc, elemId: i32, namePtr: usize, nameLen: i32): i32 {
  if (elemId < 0 || elemId >= d.elemCount) return -1;
  unsafe {
    let cur: i32 = d.elFirstAttr[elemId];
    while (cur >= 0) {
      let fullPtr: usize = d.srcPtr + (d.atNameOff[cur] as usize);
      let fullLen: i32 = d.atNameLen[cur];
      if (xmlEqIgnoreCase(fullPtr, fullLen, namePtr, nameLen)) return cur;
      let fp = fullPtr as u8*;
      let colon: i32 = -1;
      for (let i: i32 = 0; i < fullLen; i += 1) {
        if ((fp[i] as i32) == 58) {
          colon = i;
          break;
        }
      }
      if (colon >= 0) {
        let locPtr: usize = fullPtr + ((colon + 1) as usize);
        let locLen: i32 = fullLen - (colon + 1);
        if (xmlEqIgnoreCase(locPtr, locLen, namePtr, nameLen)) return cur;
      }
      cur = d.atNextAttr[cur];
    }
  }
  return -1;
}

export function xmlSpliceNew(srcPtr: usize, srcLen: i32): EditSession {
  return unparseSessionNew(srcPtr, srcLen);
}

export function xmlSpliceAdd(
  sess: EditSession,
  startOff: i32,
  endOff: i32,
  replPtr: usize,
  replLen: i32
): bool {
  return unparseSessionAdd(sess, startOff, endOff, replPtr, replLen);
}

export function xmlSpliceApply(sess: EditSession, outBuf: ByteBuffer): i32 {
  return unparseSessionApply(sess, outBuf);
}

export function xmlGetAttrValueSpan(
  d: XmlDoc,
  elemId: i32,
  namePtr: usize,
  nameLen: i32,
  outStart: i32*,
  outEnd: i32*
): i32 {
  let attrId: i32 = xmlAttrGetLocal(d, elemId, namePtr, nameLen);
  if (attrId < 0) return 0;
  unsafe {
    outStart[0] = d.atValOff[attrId];
    outEnd[0] = d.atValOff[attrId] + d.atValLen[attrId];
  }
  return 1;
}

export function xmlGetTextContentSpan(
  d: XmlDoc,
  elemId: i32,
  outStart: i32*,
  outEnd: i32*
): i32 {
  if (elemId < 0 || elemId >= d.elemCount) return 0;
  unsafe {
    if (d.elSelfClosing[elemId] != 0 || d.elCloseStart[elemId] <= d.elOpenEnd[elemId]) {
      outStart[0] = d.elStart[elemId];
      outEnd[0] = d.elOpenEnd[elemId] if d.elOpenEnd[elemId] > d.elStart[elemId] else d.elEnd[elemId];
      return 1;
    }
    let s: i32 = d.elOpenEnd[elemId];
    let e: i32 = d.elCloseStart[elemId];
    let p = d.srcPtr as u8*;
    while (s < e && xmlIsWs(p[s] as i32) != 0) s += 1;
    while (e > s && xmlIsWs(p[e - 1] as i32) != 0) e -= 1;
    if (s >= e) {
      outStart[0] = d.elOpenEnd[elemId];
      outEnd[0] = d.elCloseStart[elemId];
    } else {
      outStart[0] = s;
      outEnd[0] = e;
    }
  }
  return 1;
}

export function xmlGetOpenTagSpan(
  d: XmlDoc,
  elemId: i32,
  outStart: i32*,
  outEnd: i32*
): i32 {
  if (elemId < 0 || elemId >= d.elemCount) return 0;
  unsafe {
    outStart[0] = d.elStart[elemId];
    outEnd[0] = d.elOpenEnd[elemId] if d.elOpenEnd[elemId] > d.elStart[elemId] else d.elEnd[elemId];
  }
  return 1;
}

// ---------------------------------------------------------------------------
// XML CST Adapter (XmlDoc -> native CstArena)
// ---------------------------------------------------------------------------

function xmlLowerElemToCst(d: XmlDoc, elemId: i32, arena: CstArena): i32 {
  if (elemId < 0) return -1;
  unsafe {
    let nodeId: i32 = arena.newNode(XML_CST_ELEMENT, d.elStart[elemId], d.elEnd[elemId]);
    let attrId: i32 = d.elFirstAttr[elemId];
    while (attrId >= 0) {
      let aNode: i32 = arena.newNode(XML_CST_ATTRIBUTE, d.atStart[attrId], d.atEnd[attrId]);
      arena.addChild(nodeId, aNode);
      attrId = d.atNextAttr[attrId];
    }
    let childId: i32 = d.elFirstChild[elemId];
    while (childId >= 0) {
      let cNode: i32 = xmlLowerElemToCst(d, childId, arena);
      if (cNode >= 0) arena.addChild(nodeId, cNode);
      childId = d.elNextSibling[childId];
    }
    return nodeId;
  }
}

export function xmlDocToCstArena(d: XmlDoc, outRootId: i32*): CstArena {
  let initCap: i32 = d.elemCount + d.attrCount + 8;
  let arena = new CstArena(d.srcPtr, d.srcLen, initCap);
  let docNode: i32 = arena.newNode(XML_CST_DOCUMENT, 0, d.srcLen);
  if (d.rootId >= 0) {
    let rootNode: i32 = xmlLowerElemToCst(d, d.rootId, arena);
    if (rootNode >= 0) arena.addChild(docNode, rootNode);
  }
  unsafe {
    if ((outRootId as usize) != 0) outRootId[0] = docNode;
  }
  return arena;
}

// ---------------------------------------------------------------------------
// XML Schema Validator
// ---------------------------------------------------------------------------

export class XmlElemSchema {
  tagPtr: usize;
  tagLen: i32;
  attrNamePtr: usize*;
  attrNameLen: i32*;
  attrType: i32*;
  attrReq: i32*;
  attrCount: i32;
  attrCap: i32;
  childTagPtr: usize*;
  childTagLen: i32*;
  childCard: i32*;
  childCount: i32;
  childCap: i32;
}

export class XmlLangSchema {
  rootTagPtr: usize;
  rootTagLen: i32;
  elems: usize*; // array of XmlElemSchema handles cast to usize
  elemCount: i32;
  elemCap: i32;
}

export function xmlLangSchemaNew(rootTagPtr: usize, rootTagLen: i32): XmlLangSchema {
  let s = new XmlLangSchema();
  s.rootTagPtr = rootTagPtr;
  s.rootTagLen = rootTagLen;
  s.elemCap = 16;
  s.elemCount = 0;
  unsafe {
    s.elems = alloc(16usize * 8usize) as usize*;
  }
  return s;
}

export function xmlElemSchemaAdd(s: XmlLangSchema, tagPtr: usize, tagLen: i32): i32 {
  let es = new XmlElemSchema();
  es.tagPtr = tagPtr;
  es.tagLen = tagLen;
  es.attrCap = 8;
  es.attrCount = 0;
  es.childCap = 8;
  es.childCount = 0;
  unsafe {
    es.attrNamePtr = alloc(8usize * 8usize) as usize*;
    es.attrNameLen = alloc(8usize * 4usize) as i32*;
    es.attrType = alloc(8usize * 4usize) as i32*;
    es.attrReq = alloc(8usize * 4usize) as i32*;
    es.childTagPtr = alloc(8usize * 8usize) as usize*;
    es.childTagLen = alloc(8usize * 4usize) as i32*;
    es.childCard = alloc(8usize * 4usize) as i32*;
    if (s.elemCount >= s.elemCap) {
      let nc: i32 = s.elemCap * 2;
      let np = alloc((nc as usize) * 8usize) as usize*;
      for (let i: i32 = 0; i < s.elemCount; i += 1) {
        np[i] = s.elems[i];
      }
      s.elems = np;
      s.elemCap = nc;
    }
    let idx: i32 = s.elemCount;
    s.elems[idx] = es as usize;
    s.elemCount = idx + 1;
    return idx;
  }
}

export function xmlElemSchemaAddAttr(
  s: XmlLangSchema,
  elemSchemaIdx: i32,
  namePtr: usize,
  nameLen: i32,
  attrType: i32,
  required: i32
): void {
  if (elemSchemaIdx < 0 || elemSchemaIdx >= s.elemCount) return;
  unsafe {
    let es = s.elems[elemSchemaIdx] as XmlElemSchema;
    if (es.attrCount >= es.attrCap) {
      let nc: i32 = es.attrCap * 2;
      let np = alloc((nc as usize) * 8usize) as usize*;
      let nl = alloc((nc as usize) * 4usize) as i32*;
      let nt = alloc((nc as usize) * 4usize) as i32*;
      let nr = alloc((nc as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < es.attrCount; i += 1) {
        np[i] = es.attrNamePtr[i];
        nl[i] = es.attrNameLen[i];
        nt[i] = es.attrType[i];
        nr[i] = es.attrReq[i];
      }
      es.attrNamePtr = np;
      es.attrNameLen = nl;
      es.attrType = nt;
      es.attrReq = nr;
      es.attrCap = nc;
    }
    let idx: i32 = es.attrCount;
    es.attrNamePtr[idx] = namePtr;
    es.attrNameLen[idx] = nameLen;
    es.attrType[idx] = attrType;
    es.attrReq[idx] = required;
    es.attrCount = idx + 1;
  }
}

export function xmlElemSchemaAddChild(
  s: XmlLangSchema,
  elemSchemaIdx: i32,
  tagPtr: usize,
  tagLen: i32,
  cardinality: i32
): void {
  if (elemSchemaIdx < 0 || elemSchemaIdx >= s.elemCount) return;
  unsafe {
    let es = s.elems[elemSchemaIdx] as XmlElemSchema;
    if (es.childCount >= es.childCap) {
      let nc: i32 = es.childCap * 2;
      let np = alloc((nc as usize) * 8usize) as usize*;
      let nl = alloc((nc as usize) * 4usize) as i32*;
      let cd = alloc((nc as usize) * 4usize) as i32*;
      for (let i: i32 = 0; i < es.childCount; i += 1) {
        np[i] = es.childTagPtr[i];
        nl[i] = es.childTagLen[i];
        cd[i] = es.childCard[i];
      }
      es.childTagPtr = np;
      es.childTagLen = nl;
      es.childCard = cd;
      es.childCap = nc;
    }
    let idx: i32 = es.childCount;
    es.childTagPtr[idx] = tagPtr;
    es.childTagLen[idx] = tagLen;
    es.childCard[idx] = cardinality;
    es.childCount = idx + 1;
  }
}

function xmlIsValidNumBytes(p: u8*, len: i32): bool {
  if (len <= 0) return false;
  let i: i32 = 0;
  let digits: i32 = 0;
  let dots: i32 = 0;
  unsafe {
    if ((p[0] as i32) == 45 || (p[0] as i32) == 43) i = 1;
    if (i >= len) return false;
    while (i < len) {
      let c: i32 = p[i] as i32;
      if (c >= 48 && c <= 57) digits += 1;
      else if (c == 46 && dots == 0) dots = 1;
      else return false;
      i += 1;
    }
  }
  return digits > 0;
}

function xmlIsValidBoolBytes(ptr: usize, len: i32): bool {
  unsafe {
    if (bytesSliceEqual(ptr, len as usize, "true" as usize, 4usize)) return true;
    if (bytesSliceEqual(ptr, len as usize, "false" as usize, 5usize)) return true;
    if (bytesSliceEqual(ptr, len as usize, "1" as usize, 1usize)) return true;
    if (bytesSliceEqual(ptr, len as usize, "0" as usize, 1usize)) return true;
  }
  return false;
}

function xmlValidateElemRec(d: XmlDoc, elemId: i32, s: XmlLangSchema): i32 {
  if (elemId < 0) return 0;
  let errs: i32 = 0;
  unsafe {
    let elemNamePtr: usize = d.srcPtr + (d.elNameOff[elemId] as usize);
    let elemNameLen: i32 = d.elNameLen[elemId];
    for (let i: i32 = 0; i < s.elemCount; i += 1) {
      let es = s.elems[i] as XmlElemSchema;
      if (bytesSliceEqual(elemNamePtr, elemNameLen as usize, es.tagPtr, es.tagLen as usize)) {
        for (let ai: i32 = 0; ai < es.attrCount; ai += 1) {
          let attrId: i32 = xmlAttrGet(d, elemId, es.attrNamePtr[ai], es.attrNameLen[ai]);
          if (attrId < 0) {
            if (es.attrReq[ai] != 0) errs += 1;
          } else {
            let vp: usize = d.srcPtr + (d.atValOff[attrId] as usize);
            let vl: i32 = d.atValLen[attrId];
            if (es.attrType[ai] == XML_ATTR_NUMBER && !xmlIsValidNumBytes(vp as u8*, vl)) errs += 1;
            else if (es.attrType[ai] == XML_ATTR_BOOLEAN && !xmlIsValidBoolBytes(vp, vl)) errs += 1;
          }
        }
        for (let ci: i32 = 0; ci < es.childCount; ci += 1) {
          let cnt: i32 = 0;
          let ch: i32 = d.elFirstChild[elemId];
          while (ch >= 0) {
            if (
              bytesSliceEqual(
                d.srcPtr + (d.elNameOff[ch] as usize),
                d.elNameLen[ch] as usize,
                es.childTagPtr[ci],
                es.childTagLen[ci] as usize
              )
            ) {
              cnt += 1;
            }
            ch = d.elNextSibling[ch];
          }
          if (es.childCard[ci] == XML_CARD_ONE && cnt != 1) errs += 1;
          else if (es.childCard[ci] == XML_CARD_OPTIONAL && cnt > 1) errs += 1;
        }
        break;
      }
    }

    let ch: i32 = d.elFirstChild[elemId];
    while (ch >= 0) {
      errs += xmlValidateElemRec(d, ch, s);
      ch = d.elNextSibling[ch];
    }
  }
  return errs;
}

export function xmlValidateDocAgainstSchema(d: XmlDoc, s: XmlLangSchema): i32 {
  let errs: i32 = d.errorCount;
  if (d.rootId < 0) return errs + 1;
  unsafe {
    if (s.rootTagLen > 0) {
      if (
        !bytesSliceEqual(
          d.srcPtr + (d.elNameOff[d.rootId] as usize),
          d.elNameLen[d.rootId] as usize,
          s.rootTagPtr,
          s.rootTagLen as usize
        )
      ) {
        errs += 1;
      }
    }
  }
  errs += xmlValidateElemRec(d, d.rootId, s);
  return errs;
}
