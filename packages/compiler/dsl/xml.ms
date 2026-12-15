// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-memory XML parser, streaming SAX-style scanner, and splice engine.
// Ported from packages/dsl/src/xml/{parser.ts,streaming.ts,splices.ts}.
import { alloc } from "../stage0/arena";
import { bufByte, bufBytes, bufLen, bufStr } from "../src/buf";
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
