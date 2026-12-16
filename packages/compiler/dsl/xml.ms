// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-memory XML parser, streaming SAX-style scanner, and splice engine.
// Ported from packages/dsl/src/xml/{parser.ts,streaming.ts,splices.ts}.
import { alloc } from "../stage0/arena";
import { bufByte, bufBytes, bufLen, bufStr } from "../src/buf";
import { cstAddChild, cstNewArena, cstNewNode } from "./linear-cst";
import { symStrEq } from "./sym";
import { unparseSessionAdd, unparseSessionApply, unparseSessionNew } from "./unparser";

export const XML_EV_START_ELEMENT: i32 = 1;
export const XML_EV_END_ELEMENT: i32 = 2;
export const XML_EV_TEXT: i32 = 3;
export const XML_EV_CDATA: i32 = 4;
export const XML_EV_COMMENT: i32 = 5;
export const XML_EV_PI: i32 = 6;

export struct XmlStreamEvent {
  kind: i32;
  nameOff: i32;
  nameLen: i32;
  textOff: i32;
  textLen: i32;
  start: i32;
  end: i32;
  selfClosing: i32;
}

export struct XmlAttr {
  nameOff: i32;
  nameLen: i32;
  valOff: i32;
  valLen: i32;
  start: i32;
  end: i32;
  quoteCh: i32;
  nextAttr: i32;
}

export struct XmlElem {
  nameOff: i32;
  nameLen: i32;
  start: i32;
  end: i32;
  openEnd: i32;
  closeStart: i32;
  selfClosing: i32;
  firstAttr: i32;
  lastAttr: i32;
  firstChild: i32;
  lastChild: i32;
  nextSibling: i32;
  parent: i32;
  textOff: i32;
  textLen: i32;
}

export struct XmlDoc {
  srcPtr: usize;
  srcLen: i32;
  elemsPtr: usize;
  elemCount: i32;
  elemCap: i32;
  attrsPtr: usize;
  attrCount: i32;
  attrCap: i32;
  rootId: i32;
  errorCount: i32;
}

function isWs(c: i32): i32 {
  if (c == 32 || c == 9 || c == 10 || c == 13) return 1;
  return 0;
}

function isNameStart(c: i32): i32 {
  if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 || c == 58) return 1;
  return 0;
}

function isNameChar(c: i32): i32 {
  if (isNameStart(c) != 0) return 1;
  if ((c >= 48 && c <= 57) || c == 45 || c == 46) return 1;
  return 0;
}

@unsafe
function matchLitAt(srcPtr: usize, srcLen: i32, pos: i32, lit: ptr<u8>, litLen: i32): i32 {
  if (pos + litLen > srcLen) return 0;
  for (let i: i32 = 0; i < litLen; i++) {
    if (load<u8>(srcPtr + ((pos + i) as usize)) != lit[i]) return 0;
  }
  return 1;
}

@unsafe
function findSubstr(srcPtr: usize, srcLen: i32, pos: i32, pat: ptr<u8>, patLen: i32): i32 {
  let limit: i32 = srcLen - patLen;
  let i: i32 = pos;
  while (i <= limit) {
    let ok: i32 = 1;
    for (let j: i32 = 0; j < patLen; j++) {
      if (load<u8>(srcPtr + ((i + j) as usize)) != pat[j]) {
        ok = 0;
        break;
      }
    }
    if (ok != 0) return i;
    i += 1;
  }
  return -1;
}

@unsafe
function emitUtf8Codepoint(outBuf: usize, cp: i32): void {
  if (cp < 0) return;
  if (cp < 128) {
    bufByte(outBuf, cp);
  } else if (cp < 2048) {
    bufByte(outBuf, 192 | (cp >> 6));
    bufByte(outBuf, 128 | (cp & 63));
  } else if (cp < 65536) {
    bufByte(outBuf, 224 | (cp >> 12));
    bufByte(outBuf, 128 | ((cp >> 6) & 63));
    bufByte(outBuf, 128 | (cp & 63));
  } else {
    bufByte(outBuf, 240 | (cp >> 18));
    bufByte(outBuf, 128 | ((cp >> 12) & 63));
    bufByte(outBuf, 128 | ((cp >> 6) & 63));
    bufByte(outBuf, 128 | (cp & 63));
  }
}

@unsafe
export fn xmlDecodeEntities(srcPtr: usize, srcLen: i32, outBuf: usize): i32 {
  if (srcPtr == 0 || outBuf == 0) return 0;
  let startLen: i32 = bufLen(outBuf);
  let i: i32 = 0;
  while (i < srcLen) {
    let ch: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (ch == 38) { // '&'
      let semi: i32 = i + 1;
      while (semi < srcLen && semi < i + 12) {
        if ((load<u8>(srcPtr + (semi as usize)) as i32) == 59) break;
        semi += 1;
      }
      if (semi < srcLen && (load<u8>(srcPtr + (semi as usize)) as i32) == 59) {
        let entPtr: usize = srcPtr + ((i + 1) as usize);
        let entLen: i32 = semi - (i + 1);
        if (symStrEq(entPtr, entLen, "amp" as usize, 3)) {
          bufByte(outBuf, 38);
          i = semi + 1;
          continue;
        } else if (symStrEq(entPtr, entLen, "lt" as usize, 2)) {
          bufByte(outBuf, 60);
          i = semi + 1;
          continue;
        } else if (symStrEq(entPtr, entLen, "gt" as usize, 2)) {
          bufByte(outBuf, 62);
          i = semi + 1;
          continue;
        } else if (symStrEq(entPtr, entLen, "quot" as usize, 4)) {
          bufByte(outBuf, 34);
          i = semi + 1;
          continue;
        } else if (symStrEq(entPtr, entLen, "apos" as usize, 4)) {
          bufByte(outBuf, 39);
          i = semi + 1;
          continue;
        } else if (entLen >= 2 && (load<u8>(entPtr) as i32) == 35) { // '#'
          let cp: i32 = 0;
          let valid: i32 = 1;
          if (entLen >= 3 && ((load<u8>(entPtr + 1) as i32) == 120 || (load<u8>(entPtr + 1) as i32) == 88)) {
            for (let k: i32 = 2; k < entLen; k++) {
              let d: i32 = load<u8>(entPtr + (k as usize)) as i32;
              if (d >= 48 && d <= 57) cp = cp * 16 + (d - 48);
              else if (d >= 97 && d <= 102) cp = cp * 16 + (d - 87);
              else if (d >= 65 && d <= 70) cp = cp * 16 + (d - 55);
              else { valid = 0; break; }
            }
          } else {
            for (let k: i32 = 1; k < entLen; k++) {
              let d: i32 = load<u8>(entPtr + (k as usize)) as i32;
              if (d >= 48 && d <= 57) cp = cp * 10 + (d - 48);
              else { valid = 0; break; }
            }
          }
          if (valid != 0) {
            emitUtf8Codepoint(outBuf, cp);
            i = semi + 1;
            continue;
          }
        }
      }
    }
    bufByte(outBuf, ch);
    i += 1;
  }
  return bufLen(outBuf) - startLen;
}

@unsafe
export fn xmlEncodeAttr(srcPtr: usize, srcLen: i32, quoteCh: i32, outBuf: usize): i32 {
  if (srcPtr == 0 || outBuf == 0) return 0;
  let startLen: i32 = bufLen(outBuf);
  for (let i: i32 = 0; i < srcLen; i++) {
    let ch: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (ch == 38) bufStr(outBuf, "&amp;");
    else if (ch == 60) bufStr(outBuf, "&lt;");
    else if (ch == 62) bufStr(outBuf, "&gt;");
    else if (ch == 34 && quoteCh != 39) bufStr(outBuf, "&quot;");
    else if (ch == 39 && quoteCh == 39) bufStr(outBuf, "&apos;");
    else bufByte(outBuf, ch);
  }
  return bufLen(outBuf) - startLen;
}

@unsafe
export fn xmlNewDoc(srcPtr: usize, srcLen: i32): usize {
  let dp: usize = alloc(sizeof(XmlDoc));
  let d: XmlDoc = changetype<XmlDoc>(dp);
  d.srcPtr = srcPtr;
  d.srcLen = srcLen > 0 ? srcLen : 0;
  d.elemCap = 64;
  d.elemsPtr = alloc(d.elemCap * sizeof(XmlElem));
  d.elemCount = 0;
  d.attrCap = 128;
  d.attrsPtr = alloc(d.attrCap * sizeof(XmlAttr));
  d.attrCount = 0;
  d.rootId = -1;
  d.errorCount = 0;
  return dp;
}

@unsafe
export fn xmlElemPtr(docPtr: usize, elemId: i32): usize {
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  return d.elemsPtr + ((elemId * sizeof(XmlElem)) as usize);
}

@unsafe
export fn xmlAttrPtr(docPtr: usize, attrId: i32): usize {
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  return d.attrsPtr + ((attrId * sizeof(XmlAttr)) as usize);
}

@unsafe
function allocElem(docPtr: usize): i32 {
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  if (d.elemCount >= d.elemCap) {
    let newCap: i32 = d.elemCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(XmlElem));
    let totalB: i32 = d.elemCount * sizeof(XmlElem);
    let oldB: ptr<u8> = d.elemsPtr as ptr<u8>;
    let newB: ptr<u8> = newBuf as ptr<u8>;
    for (let i: i32 = 0; i < totalB; i++) newB[i] = oldB[i];
    d.elemsPtr = newBuf;
    d.elemCap = newCap;
  }
  let id: i32 = d.elemCount;
  d.elemCount += 1;
  let e: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, id));
  e.nameOff = 0;
  e.nameLen = 0;
  e.start = 0;
  e.end = 0;
  e.openEnd = 0;
  e.closeStart = 0;
  e.selfClosing = 0;
  e.firstAttr = -1;
  e.lastAttr = -1;
  e.firstChild = -1;
  e.lastChild = -1;
  e.nextSibling = -1;
  e.parent = -1;
  e.textOff = 0;
  e.textLen = 0;
  return id;
}

@unsafe
function allocAttr(docPtr: usize): i32 {
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  if (d.attrCount >= d.attrCap) {
    let newCap: i32 = d.attrCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(XmlAttr));
    let totalB: i32 = d.attrCount * sizeof(XmlAttr);
    let oldB: ptr<u8> = d.attrsPtr as ptr<u8>;
    let newB: ptr<u8> = newBuf as ptr<u8>;
    for (let i: i32 = 0; i < totalB; i++) newB[i] = oldB[i];
    d.attrsPtr = newBuf;
    d.attrCap = newCap;
  }
  let id: i32 = d.attrCount;
  d.attrCount += 1;
  let a: XmlAttr = changetype<XmlAttr>(xmlAttrPtr(docPtr, id));
  a.nameOff = 0;
  a.nameLen = 0;
  a.valOff = 0;
  a.valLen = 0;
  a.start = 0;
  a.end = 0;
  a.quoteCh = 34;
  a.nextAttr = -1;
  return id;
}

@unsafe
function linkChildElem(docPtr: usize, parentId: i32, childId: i32): void {
  if (parentId < 0 || childId < 0) return;
  let p: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, parentId));
  let c: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, childId));
  c.parent = parentId;
  if (p.firstChild < 0) {
    p.firstChild = childId;
    p.lastChild = childId;
  } else {
    changetype<XmlElem>(xmlElemPtr(docPtr, p.lastChild)).nextSibling = childId;
    p.lastChild = childId;
  }
}

@unsafe
function parseAttributesIntoElem(docPtr: usize, elemId: i32, startPos: i32, tagEnd: i32): void {
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  let src: usize = d.srcPtr;
  let pos: i32 = startPos;
  while (pos < tagEnd) {
    while (pos < tagEnd && isWs(load<u8>(src + (pos as usize)) as i32) != 0) pos += 1;
    if (pos >= tagEnd) break;
    let c: i32 = load<u8>(src + (pos as usize)) as i32;
    if (c == 47 || c == 62) break; // '/' or '>'
    if (isNameStart(c) == 0) {
      pos += 1;
      continue;
    }
    let aStart: i32 = pos;
    let nStart: i32 = pos;
    while (pos < tagEnd && isNameChar(load<u8>(src + (pos as usize)) as i32) != 0) pos += 1;
    let nEnd: i32 = pos;
    while (pos < tagEnd && isWs(load<u8>(src + (pos as usize)) as i32) != 0) pos += 1;
    if (pos >= tagEnd || (load<u8>(src + (pos as usize)) as i32) != 61) continue; // '='
    pos += 1;
    while (pos < tagEnd && isWs(load<u8>(src + (pos as usize)) as i32) != 0) pos += 1;
    if (pos >= tagEnd) break;
    let q: i32 = load<u8>(src + (pos as usize)) as i32;
    if (q != 34 && q != 39) continue;
    pos += 1;
    let vStart: i32 = pos;
    while (pos < tagEnd && (load<u8>(src + (pos as usize)) as i32) != q) pos += 1;
    let vEnd: i32 = pos;
    if (pos < tagEnd) pos += 1;

    let attrId: i32 = allocAttr(docPtr);
    let a: XmlAttr = changetype<XmlAttr>(xmlAttrPtr(docPtr, attrId));
    a.nameOff = nStart;
    a.nameLen = nEnd - nStart;
    a.valOff = vStart;
    a.valLen = vEnd - vStart;
    a.start = aStart;
    a.end = pos;
    a.quoteCh = q;
    a.nextAttr = -1;

    let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
    if (el.firstAttr < 0) {
      el.firstAttr = attrId;
      el.lastAttr = attrId;
    } else {
      changetype<XmlAttr>(xmlAttrPtr(docPtr, el.lastAttr)).nextAttr = attrId;
      el.lastAttr = attrId;
    }
  }
}

@unsafe
export fn xmlParse(docPtr: usize): i32 {
  if (docPtr == 0) return -1;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  let src: usize = d.srcPtr;
  let len: i32 = d.srcLen;
  let stackCap: i32 = 128;
  let stack: ptr<i32> = alloc(stackCap * 4) as ptr<i32>;
  let sp: i32 = 0;

  let pos: i32 = 0;
  while (pos < len) {
    let ch: i32 = load<u8>(src + (pos as usize)) as i32;
    if (ch != 60) { // not '<'
      let tStart: i32 = pos;
      while (pos < len && (load<u8>(src + (pos as usize)) as i32) != 60) pos += 1;
      if (sp > 0) {
        let curId: i32 = stack[sp - 1];
        let curEl: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, curId));
        let sTrim: i32 = tStart;
        let eTrim: i32 = pos;
        while (sTrim < eTrim && isWs(load<u8>(src + (sTrim as usize)) as i32) != 0) sTrim += 1;
        while (eTrim > sTrim && isWs(load<u8>(src + ((eTrim - 1) as usize)) as i32) != 0) eTrim -= 1;
        if (eTrim > sTrim && curEl.textLen == 0) {
          curEl.textOff = sTrim;
          curEl.textLen = eTrim - sTrim;
        }
      }
      continue;
    }

    if (matchLitAt(src, len, pos, "<!--" as ptr<u8>, 4) != 0) {
      let endIdx: i32 = findSubstr(src, len, pos + 4, "-->" as ptr<u8>, 3);
      if (endIdx < 0) { d.errorCount += 1; break; }
      pos = endIdx + 3;
      continue;
    }

    if (matchLitAt(src, len, pos, "<![CDATA[" as ptr<u8>, 9) != 0) {
      let endIdx: i32 = findSubstr(src, len, pos + 9, "]]>" as ptr<u8>, 3);
      if (endIdx < 0) { d.errorCount += 1; break; }
      pos = endIdx + 3;
      continue;
    }

    if (matchLitAt(src, len, pos, "<?" as ptr<u8>, 2) != 0) {
      let endIdx: i32 = findSubstr(src, len, pos + 2, "?>" as ptr<u8>, 2);
      if (endIdx < 0) { d.errorCount += 1; break; }
      pos = endIdx + 2;
      continue;
    }

    if (matchLitAt(src, len, pos, "<!" as ptr<u8>, 2) != 0) {
      let endIdx: i32 = pos + 2;
      while (endIdx < len && (load<u8>(src + (endIdx as usize)) as i32) != 62) endIdx += 1;
      pos = endIdx < len ? endIdx + 1 : len;
      continue;
    }

    if (matchLitAt(src, len, pos, "</" as ptr<u8>, 2) != 0) {
      let cStart: i32 = pos;
      let p: i32 = pos + 2;
      let nStart: i32 = p;
      while (p < len && isNameChar(load<u8>(src + (p as usize)) as i32) != 0) p += 1;
      let nEnd: i32 = p;
      while (p < len && (load<u8>(src + (p as usize)) as i32) != 62) p += 1;
      if (p >= len) {
        d.errorCount += 1;
        break;
      }
      let cEnd: i32 = p + 1;
      if (sp > 0) {
        let topId: i32 = stack[sp - 1];
        let topEl: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, topId));
        if (symStrEq(src + (topEl.nameOff as usize), topEl.nameLen, src + (nStart as usize), nEnd - nStart)) {
          topEl.closeStart = cStart;
          topEl.end = cEnd;
          sp -= 1;
        } else {
          d.errorCount += 1;
        }
      } else {
        d.errorCount += 1;
      }
      pos = cEnd;
      continue;
    }

    // Opening or self-closing tag
    let tagStart: i32 = pos;
    let p: i32 = pos + 1;
    if (p >= len || isNameStart(load<u8>(src + (p as usize)) as i32) == 0) {
      d.errorCount += 1;
      pos += 1;
      continue;
    }
    let nStart: i32 = p;
    while (p < len && isNameChar(load<u8>(src + (p as usize)) as i32) != 0) p += 1;
    let nEnd: i32 = p;

    // Find '>' outside quotes
    let q: i32 = 0;
    while (p < len) {
      let c: i32 = load<u8>(src + (p as usize)) as i32;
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
    if (p > tagStart + 1 && (load<u8>(src + ((p - 1) as usize)) as i32) == 47) {
      selfClose = 1;
    }

    let elemId: i32 = allocElem(docPtr);
    let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
    el.nameOff = nStart;
    el.nameLen = nEnd - nStart;
    el.start = tagStart;
    el.openEnd = tagEnd;
    el.end = tagEnd;
    el.closeStart = tagEnd;
    el.selfClosing = selfClose;

    parseAttributesIntoElem(docPtr, elemId, nEnd, p);

    if (sp > 0) {
      linkChildElem(docPtr, stack[sp - 1], elemId);
    } else if (d.rootId < 0) {
      d.rootId = elemId;
    }

    if (selfClose == 0) {
      if (sp < stackCap) {
        stack[sp] = elemId;
        sp += 1;
      }
    }
    pos = tagEnd;
  }

  if (sp > 0) d.errorCount += sp;
  return d.rootId;
}

@unsafe
export fn xmlStreamScan(srcPtr: usize, srcLen: i32, eventsPtr: usize, maxEvents: i32): i32 {
  if (srcPtr == 0 || srcLen <= 0) return 0;
  let count: i32 = 0;
  let pos: i32 = 0;
  while (pos < srcLen) {
    let ch: i32 = load<u8>(srcPtr + (pos as usize)) as i32;
    if (ch != 60) {
      let tStart: i32 = pos;
      while (pos < srcLen && (load<u8>(srcPtr + (pos as usize)) as i32) != 60) pos += 1;
      let sTrim: i32 = tStart;
      let eTrim: i32 = pos;
      while (sTrim < eTrim && isWs(load<u8>(srcPtr + (sTrim as usize)) as i32) != 0) sTrim += 1;
      while (eTrim > sTrim && isWs(load<u8>(srcPtr + ((eTrim - 1) as usize)) as i32) != 0) eTrim -= 1;
      if (eTrim > sTrim) {
        if (eventsPtr != 0 && count < maxEvents) {
          let ev: XmlStreamEvent = changetype<XmlStreamEvent>(eventsPtr + ((count * sizeof(XmlStreamEvent)) as usize));
          ev.kind = XML_EV_TEXT;
          ev.nameOff = 0;
          ev.nameLen = 0;
          ev.textOff = sTrim;
          ev.textLen = eTrim - sTrim;
          ev.start = tStart;
          ev.end = pos;
          ev.selfClosing = 0;
        }
        count += 1;
      }
      continue;
    }

    if (matchLitAt(srcPtr, srcLen, pos, "<!--" as ptr<u8>, 4) != 0) {
      let endIdx: i32 = findSubstr(srcPtr, srcLen, pos + 4, "-->" as ptr<u8>, 3);
      let nextPos: i32 = endIdx >= 0 ? endIdx + 3 : srcLen;
      if (eventsPtr != 0 && count < maxEvents) {
        let ev: XmlStreamEvent = changetype<XmlStreamEvent>(eventsPtr + ((count * sizeof(XmlStreamEvent)) as usize));
        ev.kind = XML_EV_COMMENT;
        ev.nameOff = 0;
        ev.nameLen = 0;
        ev.textOff = pos + 4;
        ev.textLen = (endIdx >= 0 ? endIdx : srcLen) - (pos + 4);
        ev.start = pos;
        ev.end = nextPos;
        ev.selfClosing = 0;
      }
      count += 1;
      pos = nextPos;
      continue;
    }

    if (matchLitAt(srcPtr, srcLen, pos, "<![CDATA[" as ptr<u8>, 9) != 0) {
      let endIdx: i32 = findSubstr(srcPtr, srcLen, pos + 9, "]]>" as ptr<u8>, 3);
      let nextPos: i32 = endIdx >= 0 ? endIdx + 3 : srcLen;
      if (eventsPtr != 0 && count < maxEvents) {
        let ev: XmlStreamEvent = changetype<XmlStreamEvent>(eventsPtr + ((count * sizeof(XmlStreamEvent)) as usize));
        ev.kind = XML_EV_CDATA;
        ev.nameOff = 0;
        ev.nameLen = 0;
        ev.textOff = pos + 9;
        ev.textLen = (endIdx >= 0 ? endIdx : srcLen) - (pos + 9);
        ev.start = pos;
        ev.end = nextPos;
        ev.selfClosing = 0;
      }
      count += 1;
      pos = nextPos;
      continue;
    }

    if (matchLitAt(srcPtr, srcLen, pos, "<?" as ptr<u8>, 2) != 0) {
      let endIdx: i32 = findSubstr(srcPtr, srcLen, pos + 2, "?>" as ptr<u8>, 2);
      let nextPos: i32 = endIdx >= 0 ? endIdx + 2 : srcLen;
      if (eventsPtr != 0 && count < maxEvents) {
        let ev: XmlStreamEvent = changetype<XmlStreamEvent>(eventsPtr + ((count * sizeof(XmlStreamEvent)) as usize));
        ev.kind = XML_EV_PI;
        ev.nameOff = 0;
        ev.nameLen = 0;
        ev.textOff = pos + 2;
        ev.textLen = (endIdx >= 0 ? endIdx : srcLen) - (pos + 2);
        ev.start = pos;
        ev.end = nextPos;
        ev.selfClosing = 0;
      }
      count += 1;
      pos = nextPos;
      continue;
    }

    if (matchLitAt(srcPtr, srcLen, pos, "</" as ptr<u8>, 2) != 0) {
      let p: i32 = pos + 2;
      let nStart: i32 = p;
      while (p < srcLen && isNameChar(load<u8>(srcPtr + (p as usize)) as i32) != 0) p += 1;
      let nEnd: i32 = p;
      while (p < srcLen && (load<u8>(srcPtr + (p as usize)) as i32) != 62) p += 1;
      let nextPos: i32 = p < srcLen ? p + 1 : srcLen;
      if (eventsPtr != 0 && count < maxEvents) {
        let ev: XmlStreamEvent = changetype<XmlStreamEvent>(eventsPtr + ((count * sizeof(XmlStreamEvent)) as usize));
        ev.kind = XML_EV_END_ELEMENT;
        ev.nameOff = nStart;
        ev.nameLen = nEnd - nStart;
        ev.textOff = 0;
        ev.textLen = 0;
        ev.start = pos;
        ev.end = nextPos;
        ev.selfClosing = 0;
      }
      count += 1;
      pos = nextPos;
      continue;
    }

    // Opening / self-closing tag
    let p: i32 = pos + 1;
    let nStart: i32 = p;
    while (p < srcLen && isNameChar(load<u8>(srcPtr + (p as usize)) as i32) != 0) p += 1;
    let nEnd: i32 = p;
    let q: i32 = 0;
    while (p < srcLen) {
      let c: i32 = load<u8>(srcPtr + (p as usize)) as i32;
      if (q != 0) {
        if (c == q) q = 0;
      } else {
        if (c == 34 || c == 39) q = c;
        else if (c == 62) break;
      }
      p += 1;
    }
    let nextPos: i32 = p < srcLen ? p + 1 : srcLen;
    let selfClose: i32 = (p > pos + 1 && p < srcLen && (load<u8>(srcPtr + ((p - 1) as usize)) as i32) == 47) ? 1 : 0;
    if (nEnd > nStart) {
      if (eventsPtr != 0 && count < maxEvents) {
        let ev: XmlStreamEvent = changetype<XmlStreamEvent>(eventsPtr + ((count * sizeof(XmlStreamEvent)) as usize));
        ev.kind = XML_EV_START_ELEMENT;
        ev.nameOff = nStart;
        ev.nameLen = nEnd - nStart;
        ev.textOff = 0;
        ev.textLen = 0;
        ev.start = pos;
        ev.end = nextPos;
        ev.selfClosing = selfClose;
      }
      count += 1;
    }
    pos = nextPos;
  }
  return count;
}

@unsafe
export fn xmlFindChild(docPtr: usize, parentId: i32, namePtr: usize, nameLen: i32): i32 {
  if (docPtr == 0 || parentId < 0) return -1;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  if (parentId >= d.elemCount) return -1;
  let p: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, parentId));
  let cur: i32 = p.firstChild;
  while (cur >= 0) {
    let c: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, cur));
    if (symStrEq(d.srcPtr + (c.nameOff as usize), c.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = c.nextSibling;
  }
  return -1;
}

@unsafe
export fn xmlAttrGet(docPtr: usize, elemId: i32, namePtr: usize, nameLen: i32): i32 {
  if (docPtr == 0 || elemId < 0) return -1;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  if (elemId >= d.elemCount) return -1;
  let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
  let cur: i32 = el.firstAttr;
  while (cur >= 0) {
    let a: XmlAttr = changetype<XmlAttr>(xmlAttrPtr(docPtr, cur));
    if (symStrEq(d.srcPtr + (a.nameOff as usize), a.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = a.nextAttr;
  }
  return -1;
}

export fn xmlSpliceNew(srcPtr: usize, srcLen: i32): usize {
  return unparseSessionNew(srcPtr, srcLen);
}

export fn xmlSpliceAdd(
  splicePtr: usize,
  startOff: i32,
  endOff: i32,
  replPtr: usize,
  replLen: i32
): bool {
  return unparseSessionAdd(splicePtr, startOff, endOff, replPtr, replLen);
}

export fn xmlSpliceApply(splicePtr: usize, outBuf: usize): i32 {
  return unparseSessionApply(splicePtr, outBuf);
}

// ---------------------------------------------------------------------------
// XML Ranges (ported from packages/dsl/src/xml/ranges.ts)
// ---------------------------------------------------------------------------

function toLowerAscii(c: i32): i32 {
  if (c >= 65 && c <= 90) return c + 32;
  return c;
}

function eqIgnoreCase(p1: usize, l1: i32, p2: usize, l2: i32): i32 {
  if (l1 != l2) return 0;
  let a: ptr<u8> = p1 as ptr<u8>;
  let b: ptr<u8> = p2 as ptr<u8>;
  for (let i: i32 = 0; i < l1; i++) {
    if (toLowerAscii(a[i] as i32) != toLowerAscii(b[i] as i32)) return 0;
  }
  return 1;
}

@unsafe
export fn xmlAttrGetLocal(docPtr: usize, elemId: i32, namePtr: usize, nameLen: i32): i32 {
  if (docPtr == 0 || elemId < 0) return -1;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  if (elemId >= d.elemCount) return -1;
  let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
  let cur: i32 = el.firstAttr;
  while (cur >= 0) {
    let a: XmlAttr = changetype<XmlAttr>(xmlAttrPtr(docPtr, cur));
    let fullPtr: usize = d.srcPtr + (a.nameOff as usize);
    if (eqIgnoreCase(fullPtr, a.nameLen, namePtr, nameLen) != 0) return cur;
    let fp: ptr<u8> = fullPtr as ptr<u8>;
    let colon: i32 = -1;
    for (let i: i32 = 0; i < a.nameLen; i++) {
      if ((fp[i] as i32) == 58) { colon = i; break; }
    }
    if (colon >= 0) {
      let locPtr: usize = fullPtr + ((colon + 1) as usize);
      let locLen: i32 = a.nameLen - (colon + 1);
      if (eqIgnoreCase(locPtr, locLen, namePtr, nameLen) != 0) return cur;
    }
    cur = a.nextAttr;
  }
  return -1;
}

@unsafe
export fn xmlGetAttrValueSpan(
  docPtr: usize,
  elemId: i32,
  namePtr: usize,
  nameLen: i32,
  outStart: ptr<i32>,
  outEnd: ptr<i32>
): i32 {
  let attrId: i32 = xmlAttrGetLocal(docPtr, elemId, namePtr, nameLen);
  if (attrId < 0) return 0;
  let a: XmlAttr = changetype<XmlAttr>(xmlAttrPtr(docPtr, attrId));
  outStart[0] = a.valOff;
  outEnd[0] = a.valOff + a.valLen;
  return 1;
}

@unsafe
export fn xmlGetTextContentSpan(
  docPtr: usize,
  elemId: i32,
  outStart: ptr<i32>,
  outEnd: ptr<i32>
): i32 {
  if (docPtr == 0 || elemId < 0) return 0;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  if (elemId >= d.elemCount) return 0;
  let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
  if (el.selfClosing != 0 || el.closeStart <= el.openEnd) {
    outStart[0] = el.start;
    outEnd[0] = el.openEnd > el.start ? el.openEnd : el.end;
    return 1;
  }
  let s: i32 = el.openEnd;
  let e: i32 = el.closeStart;
  let p: ptr<u8> = d.srcPtr as ptr<u8>;
  while (s < e && isWs(p[s] as i32) != 0) s += 1;
  while (e > s && isWs(p[e - 1] as i32) != 0) e -= 1;
  if (s >= e) {
    outStart[0] = el.openEnd;
    outEnd[0] = el.closeStart;
  } else {
    outStart[0] = s;
    outEnd[0] = e;
  }
  return 1;
}

@unsafe
export fn xmlGetOpenTagSpan(
  docPtr: usize,
  elemId: i32,
  outStart: ptr<i32>,
  outEnd: ptr<i32>
): i32 {
  if (docPtr == 0 || elemId < 0) return 0;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  if (elemId >= d.elemCount) return 0;
  let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
  outStart[0] = el.start;
  outEnd[0] = el.openEnd > el.start ? el.openEnd : el.end;
  return 1;
}

// ---------------------------------------------------------------------------
// XML CST Adapter (XmlDoc -> CstArena, ported from packages/dsl/src/xml/cst-adapter.ts)
// ---------------------------------------------------------------------------

export const XML_CST_DOCUMENT: i32 = 1;
export const XML_CST_ELEMENT: i32 = 2;
export const XML_CST_ATTRIBUTE: i32 = 3;

@unsafe
fn xmlLowerElemToCst(docPtr: usize, elemId: i32, arenaPtr: usize): i32 {
  if (elemId < 0) return -1;
  let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
  let nodeId: i32 = cstNewNode(arenaPtr, XML_CST_ELEMENT, el.start, el.end);
  let attrId: i32 = el.firstAttr;
  while (attrId >= 0) {
    let a: XmlAttr = changetype<XmlAttr>(xmlAttrPtr(docPtr, attrId));
    let aNode: i32 = cstNewNode(arenaPtr, XML_CST_ATTRIBUTE, a.start, a.end);
    cstAddChild(arenaPtr, nodeId, aNode);
    attrId = a.nextAttr;
  }
  let childId: i32 = el.firstChild;
  while (childId >= 0) {
    let cNode: i32 = xmlLowerElemToCst(docPtr, childId, arenaPtr);
    if (cNode >= 0) cstAddChild(arenaPtr, nodeId, cNode);
    let cEl: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, childId));
    childId = cEl.nextSibling;
  }
  return nodeId;
}

@unsafe
export fn xmlDocToCstArena(docPtr: usize, outRootId: ptr<i32>): usize {
  if (docPtr == 0) return 0;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  let initCap: i32 = d.elemCount + d.attrCount + 8;
  let arenaPtr: usize = cstNewArena(d.srcPtr, d.srcLen, initCap);
  let docNode: i32 = cstNewNode(arenaPtr, XML_CST_DOCUMENT, 0, d.srcLen);
  if (d.rootId >= 0) {
    let rootNode: i32 = xmlLowerElemToCst(docPtr, d.rootId, arenaPtr);
    if (rootNode >= 0) cstAddChild(arenaPtr, docNode, rootNode);
  }
  if (outRootId != (0 as ptr<i32>)) outRootId[0] = docNode;
  return arenaPtr;
}

// ---------------------------------------------------------------------------
// XML Schema Validator (ported from packages/dsl/src/xml/schema.ts)
// ---------------------------------------------------------------------------

export const XML_ATTR_STRING: i32 = 0;
export const XML_ATTR_NUMBER: i32 = 1;
export const XML_ATTR_BOOLEAN: i32 = 2;

export const XML_CARD_ONE: i32 = 0;
export const XML_CARD_OPTIONAL: i32 = 1;
export const XML_CARD_REPEAT: i32 = 2;

export struct XmlAttrRule {
  namePtr: usize;
  nameLen: i32;
  attrType: i32;
  required: i32;
}

export struct XmlChildRule {
  tagPtr: usize;
  tagLen: i32;
  cardinality: i32;
}

export struct XmlElemSchema {
  tagPtr: usize;
  tagLen: i32;
  attrsPtr: usize;
  attrCount: i32;
  attrCap: i32;
  childrenPtr: usize;
  childCount: i32;
  childCap: i32;
}

export struct XmlLangSchema {
  rootTagPtr: usize;
  rootTagLen: i32;
  elemsPtr: usize;
  elemCount: i32;
  elemCap: i32;
}

export fn xmlLangSchemaNew(rootTagPtr: usize, rootTagLen: i32): usize {
  let p: usize = alloc(sizeof(XmlLangSchema));
  let s: XmlLangSchema = changetype<XmlLangSchema>(p);
  s.rootTagPtr = rootTagPtr;
  s.rootTagLen = rootTagLen;
  s.elemCap = 16;
  s.elemsPtr = alloc(s.elemCap * sizeof(XmlElemSchema));
  s.elemCount = 0;
  return p;
}

export fn xmlElemSchemaAdd(schemaPtr: usize, tagPtr: usize, tagLen: i32): i32 {
  if (schemaPtr == 0) return -1;
  let s: XmlLangSchema = changetype<XmlLangSchema>(schemaPtr);
  if (s.elemCount >= s.elemCap) {
    let nc: i32 = s.elemCap * 2;
    let np: usize = alloc(nc * sizeof(XmlElemSchema));
    let bytes: i32 = s.elemCount * sizeof(XmlElemSchema);
    for (let i: i32 = 0; i < bytes; i++) store<u8>(np + (i as usize), load<u8>(s.elemsPtr + (i as usize)));
    s.elemsPtr = np;
    s.elemCap = nc;
  }
  let idx: i32 = s.elemCount;
  let es: XmlElemSchema = changetype<XmlElemSchema>(s.elemsPtr + ((idx * sizeof(XmlElemSchema)) as usize));
  es.tagPtr = tagPtr;
  es.tagLen = tagLen;
  es.attrCap = 8;
  es.attrsPtr = alloc(es.attrCap * sizeof(XmlAttrRule));
  es.attrCount = 0;
  es.childCap = 8;
  es.childrenPtr = alloc(es.childCap * sizeof(XmlChildRule));
  es.childCount = 0;
  s.elemCount = idx + 1;
  return idx;
}

export fn xmlElemSchemaAddAttr(
  schemaPtr: usize,
  elemSchemaIdx: i32,
  namePtr: usize,
  nameLen: i32,
  attrType: i32,
  required: i32
): void {
  if (schemaPtr == 0 || elemSchemaIdx < 0) return;
  let s: XmlLangSchema = changetype<XmlLangSchema>(schemaPtr);
  if (elemSchemaIdx >= s.elemCount) return;
  let es: XmlElemSchema = changetype<XmlElemSchema>(s.elemsPtr + ((elemSchemaIdx * sizeof(XmlElemSchema)) as usize));
  if (es.attrCount >= es.attrCap) {
    let nc: i32 = es.attrCap * 2;
    let np: usize = alloc(nc * sizeof(XmlAttrRule));
    let bytes: i32 = es.attrCount * sizeof(XmlAttrRule);
    for (let i: i32 = 0; i < bytes; i++) store<u8>(np + (i as usize), load<u8>(es.attrsPtr + (i as usize)));
    es.attrsPtr = np;
    es.attrCap = nc;
  }
  let r: XmlAttrRule = changetype<XmlAttrRule>(es.attrsPtr + ((es.attrCount * sizeof(XmlAttrRule)) as usize));
  r.namePtr = namePtr;
  r.nameLen = nameLen;
  r.attrType = attrType;
  r.required = required;
  es.attrCount += 1;
}

export fn xmlElemSchemaAddChild(
  schemaPtr: usize,
  elemSchemaIdx: i32,
  tagPtr: usize,
  tagLen: i32,
  cardinality: i32
): void {
  if (schemaPtr == 0 || elemSchemaIdx < 0) return;
  let s: XmlLangSchema = changetype<XmlLangSchema>(schemaPtr);
  if (elemSchemaIdx >= s.elemCount) return;
  let es: XmlElemSchema = changetype<XmlElemSchema>(s.elemsPtr + ((elemSchemaIdx * sizeof(XmlElemSchema)) as usize));
  if (es.childCount >= es.childCap) {
    let nc: i32 = es.childCap * 2;
    let np: usize = alloc(nc * sizeof(XmlChildRule));
    let bytes: i32 = es.childCount * sizeof(XmlChildRule);
    for (let i: i32 = 0; i < bytes; i++) store<u8>(np + (i as usize), load<u8>(es.childrenPtr + (i as usize)));
    es.childrenPtr = np;
    es.childCap = nc;
  }
  let r: XmlChildRule = changetype<XmlChildRule>(es.childrenPtr + ((es.childCount * sizeof(XmlChildRule)) as usize));
  r.tagPtr = tagPtr;
  r.tagLen = tagLen;
  r.cardinality = cardinality;
  es.childCount += 1;
}

fn isValidNumBytes(p: ptr<u8>, len: i32): i32 {
  if (len <= 0) return 0;
  let i: i32 = 0;
  if ((p[0] as i32) == 45 || (p[0] as i32) == 43) i = 1;
  if (i >= len) return 0;
  let digits: i32 = 0;
  let dots: i32 = 0;
  while (i < len) {
    let c: i32 = p[i] as i32;
    if (c >= 48 && c <= 57) digits += 1;
    else if (c == 46 && dots == 0) dots = 1;
    else return 0;
    i += 1;
  }
  return digits > 0 ? 1 : 0;
}

fn isValidBoolBytes(ptr: usize, len: i32): i32 {
  if (symStrEq(ptr, len, "true" as usize, 4)) return 1;
  if (symStrEq(ptr, len, "false" as usize, 5)) return 1;
  if (symStrEq(ptr, len, "1" as usize, 1)) return 1;
  if (symStrEq(ptr, len, "0" as usize, 1)) return 1;
  return 0;
}

@unsafe
fn validateElemRec(docPtr: usize, elemId: i32, schemaPtr: usize): i32 {
  if (elemId < 0) return 0;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  let el: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, elemId));
  let s: XmlLangSchema = changetype<XmlLangSchema>(schemaPtr);
  let errs: i32 = 0;

  let elemNamePtr: usize = d.srcPtr + (el.nameOff as usize);
  for (let i: i32 = 0; i < s.elemCount; i++) {
    let es: XmlElemSchema = changetype<XmlElemSchema>(s.elemsPtr + ((i * sizeof(XmlElemSchema)) as usize));
    if (symStrEq(elemNamePtr, el.nameLen, es.tagPtr, es.tagLen)) {
      for (let ai: i32 = 0; ai < es.attrCount; ai++) {
        let ar: XmlAttrRule = changetype<XmlAttrRule>(es.attrsPtr + ((ai * sizeof(XmlAttrRule)) as usize));
        let attrId: i32 = xmlAttrGet(docPtr, elemId, ar.namePtr, ar.nameLen);
        if (attrId < 0) {
          if (ar.required != 0) errs += 1;
        } else {
          let a: XmlAttr = changetype<XmlAttr>(xmlAttrPtr(docPtr, attrId));
          let vp: usize = d.srcPtr + (a.valOff as usize);
          if (ar.attrType == XML_ATTR_NUMBER && isValidNumBytes(vp as ptr<u8>, a.valLen) == 0) errs += 1;
          else if (ar.attrType == XML_ATTR_BOOLEAN && isValidBoolBytes(vp, a.valLen) == 0) errs += 1;
        }
      }
      for (let ci: i32 = 0; ci < es.childCount; ci++) {
        let cr: XmlChildRule = changetype<XmlChildRule>(es.childrenPtr + ((ci * sizeof(XmlChildRule)) as usize));
        let cnt: i32 = 0;
        let ch: i32 = el.firstChild;
        while (ch >= 0) {
          let cel: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, ch));
          if (symStrEq(d.srcPtr + (cel.nameOff as usize), cel.nameLen, cr.tagPtr, cr.tagLen)) cnt += 1;
          ch = cel.nextSibling;
        }
        if (cr.cardinality == XML_CARD_ONE && cnt != 1) errs += 1;
        else if (cr.cardinality == XML_CARD_OPTIONAL && cnt > 1) errs += 1;
      }
      break;
    }
  }

  let ch: i32 = el.firstChild;
  while (ch >= 0) {
    errs += validateElemRec(docPtr, ch, schemaPtr);
    let cel: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, ch));
    ch = cel.nextSibling;
  }
  return errs;
}

@unsafe
export fn xmlValidateDocAgainstSchema(docPtr: usize, schemaPtr: usize): i32 {
  if (docPtr == 0 || schemaPtr == 0) return 1;
  let d: XmlDoc = changetype<XmlDoc>(docPtr);
  let s: XmlLangSchema = changetype<XmlLangSchema>(schemaPtr);
  let errs: i32 = d.errorCount;
  if (d.rootId < 0) return errs + 1;
  let rootEl: XmlElem = changetype<XmlElem>(xmlElemPtr(docPtr, d.rootId));
  if (s.rootTagLen > 0) {
    if (!symStrEq(d.srcPtr + (rootEl.nameOff as usize), rootEl.nameLen, s.rootTagPtr, s.rootTagLen)) {
      errs += 1;
    }
  }
  errs += validateElemRec(docPtr, d.rootId, schemaPtr);
  return errs;
}
