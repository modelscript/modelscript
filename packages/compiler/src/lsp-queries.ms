// SPDX-License-Identifier: AGPL-3.0-or-later
// Modular LSP query engine (dot-completion, hover, definition, references, highlight, codeAction, signatureHelp).
import {
  alloc,
  host_print,
  sliceEq,
} from "../stage0/arena";
import { cgFindIdentRefs, cgNew } from "../dsl/codegraph";
import { Buf, bufByte, bufBytes, bufI32, bufLen, bufNew, bufStr } from "./buf";
import {
  lspCoreBufJsonBytes,
  lspCoreGetFileBin,
  lspCoreGetFileDiags,
  lspCoreGetFileJson,
  lspCoreGetLastGoodJson,
  lspCoreHasSyntaxErr,
  lspCoreInputPtr,
  lspCoreLineCol,
  lspCoreLineStartOffset,
} from "./lsp-core";

let gProbeBuf: usize = 0;
let gProbeBufCap: i32 = 0;

struct WordInfo {
  wordPtr: usize;
  wordLen: i32;
  dotRecvPtr: usize;
  dotRecvLen: i32;
  dotPrefixPtr: usize;
  dotPrefixLen: i32;
  dotOff: i32;
  cursorOff: i32;
  hoverRecvPtr: usize;
  hoverRecvLen: i32;
  hoverDotOff: i32;
  lineStartOff: i32;
}

function isLspIdentByte(c: i32): bool {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c == 95 || c >= 128;
}

function isLspIdentStartByte(c: i32): bool {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c == 95 || c >= 128;
}

function extractWordInfoAt(srcPtr: usize, srcLen: i32, line1: i32, col0: i32): WordInfo {
  let wi: WordInfo = (alloc(sizeof(WordInfo))) as WordInfo;
  wi.wordPtr = 0;
  wi.wordLen = 0;
  wi.dotRecvPtr = 0;
  wi.dotRecvLen = 0;
  wi.dotPrefixPtr = 0;
  wi.dotPrefixLen = 0;
  wi.dotOff = -1;
  wi.cursorOff = 0;
  wi.hoverRecvPtr = 0;
  wi.hoverRecvLen = 0;
  wi.hoverDotOff = -1;

  let lStart: i32 = lspCoreLineStartOffset(srcPtr, srcLen, line1);
  wi.lineStartOff = lStart;
  let lEnd: i32 = lStart;
  while (lEnd < srcLen) {
    let ch: i32 = load<u8>(srcPtr + (lEnd as usize)) as i32;
    if (ch == 10 || ch == 13) break;
    lEnd += 1;
  }
  let cursor: i32 = lStart + (col0 if col0 > 0 else 0);
  if (cursor > lEnd) cursor = lEnd;
  wi.cursorOff = cursor;

  let s: i32 = cursor;
  while (s > lStart && isLspIdentByte(load<u8>(srcPtr + ((s - 1) as usize)) as i32)) s -= 1;
  let e: i32 = cursor;
  while (e < lEnd && isLspIdentByte(load<u8>(srcPtr + (e as usize)) as i32)) e += 1;
  wi.wordPtr = srcPtr + (s as usize);
  wi.wordLen = e - s;

  if (s > lStart && (load<u8>(srcPtr + ((s - 1) as usize)) as i32) == 46) {
    wi.hoverDotOff = s - 1;
    let rs: i32 = s - 1;
    while (rs > lStart) {
      let prevC: i32 = load<u8>(srcPtr + ((rs - 1) as usize)) as i32;
      if (prevC == 41 || prevC == 93) {
        let closeC: i32 = prevC;
        let openC: i32 = 40 if prevC == 41 else 91;
        let depth: i32 = 1;
        rs -= 1;
        while (rs > lStart && depth > 0) {
          let ch: i32 = load<u8>(srcPtr + ((rs - 1) as usize)) as i32;
          if (ch == closeC) depth += 1;
          else if (ch == openC) depth -= 1;
          rs -= 1;
        }
        while (rs > lStart && ((load<u8>(srcPtr + ((rs - 1) as usize)) as i32) == 32 || (load<u8>(srcPtr + ((rs - 1) as usize)) as i32) == 9)) rs -= 1;
        continue;
      }
      break;
    }
    let rsEnd: i32 = rs;
    while (rs > lStart && isLspIdentByte(load<u8>(srcPtr + ((rs - 1) as usize)) as i32)) rs -= 1;
    let rLen: i32 = rsEnd - rs;
    if (rLen > 0 && isLspIdentStartByte(load<u8>(srcPtr + (rs as usize)) as i32)) {
      wi.hoverRecvPtr = srcPtr + (rs as usize);
      wi.hoverRecvLen = rLen;
    }
  }

  let ps: i32 = cursor;
  while (ps > lStart && isLspIdentByte(load<u8>(srcPtr + ((ps - 1) as usize)) as i32)) ps -= 1;
  if (ps > lStart && (load<u8>(srcPtr + ((ps - 1) as usize)) as i32) == 46) {
    let dotPos: i32 = ps - 1;
    let rs2: i32 = dotPos;
    while (rs2 > lStart) {
      let prevC2: i32 = load<u8>(srcPtr + ((rs2 - 1) as usize)) as i32;
      if (prevC2 == 41 || prevC2 == 93) {
        let closeC2: i32 = prevC2;
        let openC2: i32 = 40 if prevC2 == 41 else 91;
        let depth2: i32 = 1;
        rs2 -= 1;
        while (rs2 > lStart && depth2 > 0) {
          let ch2: i32 = load<u8>(srcPtr + ((rs2 - 1) as usize)) as i32;
          if (ch2 == closeC2) depth2 += 1;
          else if (ch2 == openC2) depth2 -= 1;
          rs2 -= 1;
        }
        while (rs2 > lStart && ((load<u8>(srcPtr + ((rs2 - 1) as usize)) as i32) == 32 || (load<u8>(srcPtr + ((rs2 - 1) as usize)) as i32) == 9)) rs2 -= 1;
        continue;
      }
      break;
    }
    let rs2End: i32 = rs2;
    while (rs2 > lStart && isLspIdentByte(load<u8>(srcPtr + ((rs2 - 1) as usize)) as i32)) rs2 -= 1;
    let rLen2: i32 = rs2End - rs2;
    if (rLen2 > 0 && isLspIdentStartByte(load<u8>(srcPtr + (rs2 as usize)) as i32)) {
      wi.dotRecvPtr = srcPtr + (rs2 as usize);
      wi.dotRecvLen = rLen2;
      wi.dotPrefixPtr = srcPtr + (ps as usize);
      wi.dotPrefixLen = cursor - ps;
      wi.dotOff = dotPos;
    }
  }
  return wi;
}

export function lspCoreProbeBufPtr(): usize {
  return gProbeBuf;
}

export function lspCoreBuildDotProbeBuf(srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  let wi: WordInfo = extractWordInfoAt(srcPtr, srcLen, line1, col0);
  if (wi.dotRecvLen <= 0 || wi.dotOff < 0) return 0;
  if (gProbeBuf == 0 || gProbeBufCap < srcLen + 1) {
    gProbeBufCap = srcLen + 1024;
    gProbeBuf = alloc(gProbeBufCap);
  }
  for (let i: i32 = 0; i < srcLen; i++) {
    store<u8>(gProbeBuf + (i as usize), load<u8>(srcPtr + (i as usize)));
  }
  store<u8>(gProbeBuf + (srcLen as usize), 0);

  let k: i32 = wi.cursorOff;
  while (k < srcLen) {
    let ch: i32 = load<u8>(srcPtr + (k as usize)) as i32;
    if (ch != 32 && ch != 9) break;
    k += 1;
  }
  let useSemi: bool = k >= srcLen;
  if (!useSemi) {
    let nk: i32 = load<u8>(srcPtr + (k as usize)) as i32;
    if (nk == 10 || nk == 13 || nk == 125) useSemi = true;
  }
  store<u8>(gProbeBuf + (wi.dotOff as usize), 59 if useSemi else 32);
  for (let p: i32 = wi.dotOff + 1; p < wi.cursorOff; p++) {
    store<u8>(gProbeBuf + (p as usize), 32);
  }
  return 1;
}

// --- Lightweight JSON scanner ---

function jsonSkipWs(p: usize, len: i32, i: i32): i32 {
  while (i < len) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c != 32 && c != 9 && c != 10 && c != 13) break;
    i += 1;
  }
  return i;
}

function jsonScanStringEnd(p: usize, len: i32, quotePos: i32): i32 {
  let i: i32 = quotePos + 1;
  while (i < len) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 92) { i += 2; continue; }
    if (c == 34) return i;
    i += 1;
  }
  return len;
}

function jsonSkipValue(p: usize, len: i32, i: i32): i32 {
  i = jsonSkipWs(p, len, i);
  if (i >= len) return len;
  let c: i32 = load<u8>(p + (i as usize)) as i32;
  if (c == 34) {
    let e: i32 = jsonScanStringEnd(p, len, i);
    return e + 1 if e < len else len;
  }
  if (c == 123 || c == 91) {
    let depth: i32 = 1;
    i += 1;
    while (i < len && depth > 0) {
      let ch: i32 = load<u8>(p + (i as usize)) as i32;
      if (ch == 34) {
        let e: i32 = jsonScanStringEnd(p, len, i);
        i = e + 1 if e < len else len;
        continue;
      }
      if (ch == 123 || ch == 91) depth += 1;
      else if (ch == 125 || ch == 93) depth -= 1;
      i += 1;
    }
    return i;
  }
  while (i < len) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch == 44 || ch == 125 || ch == 93 || ch == 32 || ch == 9 || ch == 10 || ch == 13) break;
    i += 1;
  }
  return i;
}

function jsonParseInt(p: usize, len: i32, i: i32): i32 {
  i = jsonSkipWs(p, len, i);
  let neg: bool = false;
  if (i < len && (load<u8>(p + (i as usize)) as i32) == 45) {
    neg = true;
    i += 1;
  }
  let v: i32 = 0;
  while (i < len) {
    let ch: i32 = load<u8>(p + (i as usize)) as i32;
    if (ch < 48 || ch > 57) break;
    v = v * 10 + (ch - 48);
    i += 1;
  }
  return -v if neg else v;
}

function jsonFindTopArray(p: usize, len: i32, keyPtr: ptr<u8>, keyLen: i32, outStart: ptr<i32>, outEnd: ptr<i32>): bool {
  let i: i32 = jsonSkipWs(p, len, 0);
  if (i >= len || (load<u8>(p + (i as usize)) as i32) != 123) return false;
  i += 1;
  while (i < len) {
    i = jsonSkipWs(p, len, i);
    if (i >= len || (load<u8>(p + (i as usize)) as i32) == 125) break;
    if ((load<u8>(p + (i as usize)) as i32) == 44) { i += 1; continue; }
    if ((load<u8>(p + (i as usize)) as i32) != 34) break;
    let ks: i32 = i + 1;
    let ke: i32 = jsonScanStringEnd(p, len, i);
    i = jsonSkipWs(p, len, ke + 1);
    if (i < len && (load<u8>(p + (i as usize)) as i32) == 58) i += 1;
    i = jsonSkipWs(p, len, i);
    if (sliceEq(p + (ks as usize), ke - ks, keyPtr as usize, keyLen)) {
      if (i < len && (load<u8>(p + (i as usize)) as i32) == 91) {
        outStart[0] = i;
        outEnd[0] = jsonSkipValue(p, len, i);
        return true;
      }
      return false;
    }
    i = jsonSkipValue(p, len, i);
  }
  return false;
}

function jsonFindTopObject(p: usize, len: i32, keyPtr: ptr<u8>, keyLen: i32, outStart: ptr<i32>, outEnd: ptr<i32>): bool {
  let i: i32 = jsonSkipWs(p, len, 0);
  if (i >= len || (load<u8>(p + (i as usize)) as i32) != 123) return false;
  i += 1;
  while (i < len) {
    i = jsonSkipWs(p, len, i);
    if (i >= len || (load<u8>(p + (i as usize)) as i32) == 125) break;
    if ((load<u8>(p + (i as usize)) as i32) == 44) { i += 1; continue; }
    if ((load<u8>(p + (i as usize)) as i32) != 34) break;
    let ks: i32 = i + 1;
    let ke: i32 = jsonScanStringEnd(p, len, i);
    i = jsonSkipWs(p, len, ke + 1);
    if (i < len && (load<u8>(p + (i as usize)) as i32) == 58) i += 1;
    i = jsonSkipWs(p, len, i);
    if (sliceEq(p + (ks as usize), ke - ks, keyPtr as usize, keyLen)) {
      if (i < len && (load<u8>(p + (i as usize)) as i32) == 123) {
        outStart[0] = i;
        outEnd[0] = jsonSkipValue(p, len, i);
        return true;
      }
      return false;
    }
    i = jsonSkipValue(p, len, i);
  }
  return false;
}

struct JsonSpan {
  ptr: usize;
  len: i32;
}

function jsonObjGetStr(p: usize, objEnd: i32, objStart: i32, keyPtr: ptr<u8>, keyLen: i32, out: JsonSpan): bool {
  let i: i32 = jsonSkipWs(p, objEnd, objStart + 1);
  while (i < objEnd) {
    i = jsonSkipWs(p, objEnd, i);
    if (i >= objEnd || (load<u8>(p + (i as usize)) as i32) == 125) break;
    if ((load<u8>(p + (i as usize)) as i32) == 44) { i += 1; continue; }
    if ((load<u8>(p + (i as usize)) as i32) != 34) break;
    let ks: i32 = i + 1;
    let ke: i32 = jsonScanStringEnd(p, objEnd, i);
    i = jsonSkipWs(p, objEnd, ke + 1);
    if (i < objEnd && (load<u8>(p + (i as usize)) as i32) == 58) i += 1;
    i = jsonSkipWs(p, objEnd, i);
    if (sliceEq(p + (ks as usize), ke - ks, keyPtr as usize, keyLen)) {
      if (i < objEnd && (load<u8>(p + (i as usize)) as i32) == 34) {
        let ve: i32 = jsonScanStringEnd(p, objEnd, i);
        out.ptr = p + ((i + 1) as usize);
        out.len = ve - (i + 1);
        return true;
      }
      return false;
    }
    i = jsonSkipValue(p, objEnd, i);
  }
  return false;
}

function jsonObjGetInt(p: usize, objEnd: i32, objStart: i32, keyPtr: ptr<u8>, keyLen: i32, defVal: i32): i32 {
  let i: i32 = jsonSkipWs(p, objEnd, objStart + 1);
  while (i < objEnd) {
    i = jsonSkipWs(p, objEnd, i);
    if (i >= objEnd || (load<u8>(p + (i as usize)) as i32) == 125) break;
    if ((load<u8>(p + (i as usize)) as i32) == 44) { i += 1; continue; }
    if ((load<u8>(p + (i as usize)) as i32) != 34) break;
    let ks: i32 = i + 1;
    let ke: i32 = jsonScanStringEnd(p, objEnd, i);
    i = jsonSkipWs(p, objEnd, ke + 1);
    if (i < objEnd && (load<u8>(p + (i as usize)) as i32) == 58) i += 1;
    i = jsonSkipWs(p, objEnd, i);
    if (sliceEq(p + (ks as usize), ke - ks, keyPtr as usize, keyLen)) {
      return jsonParseInt(p, objEnd, i);
    }
    i = jsonSkipValue(p, objEnd, i);
  }
  return defVal;
}

function jsonObjGetArr(p: usize, objEnd: i32, objStart: i32, keyPtr: ptr<u8>, keyLen: i32, outS: ptr<i32>, outE: ptr<i32>): bool {
  let i: i32 = jsonSkipWs(p, objEnd, objStart + 1);
  while (i < objEnd) {
    i = jsonSkipWs(p, objEnd, i);
    if (i >= objEnd || (load<u8>(p + (i as usize)) as i32) == 125) break;
    if ((load<u8>(p + (i as usize)) as i32) == 44) { i += 1; continue; }
    if ((load<u8>(p + (i as usize)) as i32) != 34) break;
    let ks: i32 = i + 1;
    let ke: i32 = jsonScanStringEnd(p, objEnd, i);
    i = jsonSkipWs(p, objEnd, ke + 1);
    if (i < objEnd && (load<u8>(p + (i as usize)) as i32) == 58) i += 1;
    i = jsonSkipWs(p, objEnd, i);
    if (sliceEq(p + (ks as usize), ke - ks, keyPtr as usize, keyLen)) {
      if (i < objEnd && (load<u8>(p + (i as usize)) as i32) == 91) {
        outS[0] = i;
        outE[0] = jsonSkipValue(p, objEnd, i);
        return true;
      }
      return false;
    }
    i = jsonSkipValue(p, objEnd, i);
  }
  return false;
}

function unwrapPtrSpan(sp: JsonSpan): void {
  if (sp.len > 5 &&
    (load<u8>(sp.ptr) as i32) == 112 &&
    (load<u8>(sp.ptr + 1) as i32) == 116 &&
    (load<u8>(sp.ptr + 2) as i32) == 114 &&
    (load<u8>(sp.ptr + 3) as i32) == 60 &&
    (load<u8>(sp.ptr + ((sp.len - 1) as usize)) as i32) == 62) {
    sp.ptr = sp.ptr + 4;
    sp.len = sp.len - 5;
  }
}

function unwrapIndexSpan(ty: JsonSpan): void {
  unwrapPtrSpan(ty);
  if (ty.len > 2 &&
      (load<u8>(ty.ptr + ((ty.len - 2) as usize)) as i32) == 91 &&
      (load<u8>(ty.ptr + ((ty.len - 1) as usize)) as i32) == 93) {
    ty.len -= 2;
  }
}

// --- Multi-parameter & nested generic type substitution ---

function splitGenericArgs(ty: JsonSpan, baseOut: JsonSpan, argPtrs: ptr<usize>, argLens: ptr<i32>, maxArgs: i32): i32 {
  baseOut.ptr = ty.ptr;
  baseOut.len = ty.len;
  let lt: i32 = -1;
  for (let i: i32 = 0; i < ty.len; i++) {
    if ((load<u8>(ty.ptr + (i as usize)) as i32) == 60) { lt = i; break; }
  }
  if (lt <= 0 || (load<u8>(ty.ptr + ((ty.len - 1) as usize)) as i32) != 62) return 0;
  baseOut.len = lt;
  let cnt: i32 = 0;
  let start: i32 = lt + 1;
  let end: i32 = ty.len - 1;
  let depth: i32 = 0;
  for (let i: i32 = start; i <= end; i++) {
    let ch: i32 = (load<u8>(ty.ptr + (i as usize)) as i32) if i < end else 44;
    if (ch == 60) depth += 1;
    else if (ch == 62 && depth > 0) depth -= 1;
    else if (ch == 44 && depth == 0 && cnt < maxArgs) {
      let s: i32 = start;
      let e: i32 = i;
      while (s < e && (load<u8>(ty.ptr + (s as usize)) as i32) == 32) s += 1;
      while (e > s && (load<u8>(ty.ptr + ((e - 1) as usize)) as i32) == 32) e -= 1;
      argPtrs[cnt] = ty.ptr + (s as usize);
      argLens[cnt] = e - s;
      cnt += 1;
      start = i + 1;
    }
  }
  return cnt;
}

function substituteTypeParams(p: usize, objEnd: i32, objStart: i32, argPtrs: ptr<usize>, argLens: ptr<i32>, argCnt: i32, fieldTy: JsonSpan): void {
  if (argCnt <= 0 || fieldTy.len <= 0) return;
  let tpb: ptr<i32> = alloc(8) as ptr<i32>;
  if (!jsonObjGetArr(p, objEnd, objStart, "typeParams" as ptr<u8>, 10, tpb, (tpb as usize + 4) as ptr<i32>)) return;
  let arrE: i32 = tpb[1];
  let i: i32 = jsonSkipWs(p, arrE, tpb[0] + 1);
  let idx: i32 = 0;
  while (i < arrE && idx < argCnt) {
    i = jsonSkipWs(p, arrE, i);
    if (i >= arrE || (load<u8>(p + (i as usize)) as i32) == 93) break;
    if ((load<u8>(p + (i as usize)) as i32) == 44) { i += 1; continue; }
    if ((load<u8>(p + (i as usize)) as i32) != 34) break;
    let se: i32 = jsonScanStringEnd(p, arrE, i);
    let tpPtr: usize = p + ((i + 1) as usize);
    let tpLen: i32 = se - (i + 1);
    if (sliceEq(fieldTy.ptr, fieldTy.len, tpPtr, tpLen) && argLens[idx] > 0) {
      fieldTy.ptr = argPtrs[idx];
      fieldTy.len = argLens[idx];
      return;
    }
    idx += 1;
    i = se + 1;
  }
}

function findLocalInJson(p: usize, len: i32, namePtr: usize, nameLen: i32, line1: i32, outType: JsonSpan, outKind: JsonSpan, outPos: ptr<i32>): bool {
  let bounds: ptr<i32> = alloc(8) as ptr<i32>;
  if (!jsonFindTopArray(p, len, "locals" as ptr<u8>, 6, bounds, (bounds as usize + 4) as ptr<i32>)) return false;
  let arrE: i32 = bounds[1];
  let i: i32 = jsonSkipWs(p, arrE, bounds[0] + 1);
  let bestSpan: i32 = 0x3fffffff;
  let found: bool = false;
  let nm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
  let ty: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
  let kd: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
  while (i < arrE) {
    i = jsonSkipWs(p, arrE, i);
    if (i >= arrE || (load<u8>(p + (i as usize)) as i32) == 93) break;
    if ((load<u8>(p + (i as usize)) as i32) == 44) { i += 1; continue; }
    if ((load<u8>(p + (i as usize)) as i32) != 123) break;
    let oe: i32 = jsonSkipValue(p, arrE, i);
    if (jsonObjGetStr(p, oe, i, "name" as ptr<u8>, 4, nm) && sliceEq(nm.ptr, nm.len, namePtr, nameLen)) {
      let sL: i32 = jsonObjGetInt(p, oe, i, "startLine" as ptr<u8>, 9, 0);
      let eL: i32 = jsonObjGetInt(p, oe, i, "endLine" as ptr<u8>, 7, 0);
      if (line1 >= sL && line1 <= eL && (eL - sL) < bestSpan) {
        bestSpan = eL - sL;
        found = true;
        if (jsonObjGetStr(p, oe, i, "type" as ptr<u8>, 4, ty)) { outType.ptr = ty.ptr; outType.len = ty.len; }
        else { outType.ptr = 0; outType.len = 0; }
        if (jsonObjGetStr(p, oe, i, "kind" as ptr<u8>, 4, kd)) { outKind.ptr = kd.ptr; outKind.len = kd.len; }
        else { outKind.ptr = 0; outKind.len = 0; }
        if ((outPos as usize) != 0) {
          outPos[0] = jsonObjGetInt(p, oe, i, "line" as ptr<u8>, 4, 1);
          outPos[1] = jsonObjGetInt(p, oe, i, "col" as ptr<u8>, 3, 1);
        }
      }
    }
    i = oe;
  }
  return found;
}

function findSymObjInJson(p: usize, len: i32, namePtr: usize, nameLen: i32, structOnly: bool, outStart: ptr<i32>, outEnd: ptr<i32>): bool {
  let bounds: ptr<i32> = alloc(8) as ptr<i32>;
  if (!jsonFindTopArray(p, len, "symbols" as ptr<u8>, 7, bounds, (bounds as usize + 4) as ptr<i32>)) return false;
  let arrE: i32 = bounds[1];
  let i: i32 = jsonSkipWs(p, arrE, bounds[0] + 1);
  let nm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
  let kd: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
  while (i < arrE) {
    i = jsonSkipWs(p, arrE, i);
    if (i >= arrE || (load<u8>(p + (i as usize)) as i32) == 93) break;
    if ((load<u8>(p + (i as usize)) as i32) == 44) { i += 1; continue; }
    if ((load<u8>(p + (i as usize)) as i32) != 123) break;
    let oe: i32 = jsonSkipValue(p, arrE, i);
    if (jsonObjGetStr(p, oe, i, "name" as ptr<u8>, 4, nm) && sliceEq(nm.ptr, nm.len, namePtr, nameLen)) {
      if (structOnly) {
        if (jsonObjGetStr(p, oe, i, "kind" as ptr<u8>, 4, kd) &&
          (sliceEq(kd.ptr, kd.len, ("struct" as ptr<u8>) as usize, 6) ||
           sliceEq(kd.ptr, kd.len, ("entity" as ptr<u8>) as usize, 6) ||
           sliceEq(kd.ptr, kd.len, ("meta" as ptr<u8>) as usize, 4))) {
          outStart[0] = i;
          outEnd[0] = oe;
          return true;
        }
      } else {
        outStart[0] = i;
        outEnd[0] = oe;
        return true;
      }
    }
    i = oe;
  }
  return false;
}

function resolveTypeInJson(p: usize, len: i32, namePtr: usize, nameLen: i32, line1: i32, outType: JsonSpan): bool {
  let kd: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
  if (findLocalInJson(p, len, namePtr, nameLen, line1, outType, kd, 0 as ptr<i32>)) {
    return outType.len > 0;
  }
  let se: ptr<i32> = alloc(8) as ptr<i32>;
  if (findSymObjInJson(p, len, namePtr, nameLen, false, se, (se as usize + 4) as ptr<i32>)) {
    if (jsonObjGetStr(p, se[1], se[0], "returnType" as ptr<u8>, 10, outType) && outType.len > 0) return true;
    if (jsonObjGetStr(p, se[1], se[0], "detail" as ptr<u8>, 6, outType) && outType.len > 0) return true;
  }
  return false;
}

function findMemberTypeInStructJson(
  p: usize,
  len: i32,
  structNamePtr: usize,
  structNameLen: i32,
  argPtrs: ptr<usize>,
  argLens: ptr<i32>,
  argCnt: i32,
  memberPtr: usize,
  memberLen: i32,
  outType: JsonSpan
): bool {
  let se: ptr<i32> = alloc(8) as ptr<i32>;
  if (!findSymObjInJson(p, len, structNamePtr, structNameLen, true, se, (se as usize + 4) as ptr<i32>)) return false;
  let fb: ptr<i32> = alloc(8) as ptr<i32>;
  let fnm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
  if (jsonObjGetArr(p, se[1], se[0], "fields" as ptr<u8>, 6, fb, (fb as usize + 4) as ptr<i32>)) {
    let arrE: i32 = fb[1];
    let fi: i32 = jsonSkipWs(p, arrE, fb[0] + 1);
    while (fi < arrE) {
      fi = jsonSkipWs(p, arrE, fi);
      if (fi >= arrE || (load<u8>(p + (fi as usize)) as i32) == 93) break;
      if ((load<u8>(p + (fi as usize)) as i32) == 44) { fi += 1; continue; }
      if ((load<u8>(p + (fi as usize)) as i32) != 123) break;
      let foe: i32 = jsonSkipValue(p, arrE, fi);
      if (jsonObjGetStr(p, foe, fi, "name" as ptr<u8>, 4, fnm) && sliceEq(fnm.ptr, fnm.len, memberPtr, memberLen)) {
        if (jsonObjGetStr(p, foe, fi, "type" as ptr<u8>, 4, outType) && outType.len > 0) {
          substituteTypeParams(p, se[1], se[0], argPtrs, argLens, argCnt, outType);
          return true;
        }
        return false;
      }
      fi = foe;
    }
  }
  if (jsonObjGetArr(p, se[1], se[0], "methods" as ptr<u8>, 7, fb, (fb as usize + 4) as ptr<i32>)) {
    let arrE2: i32 = fb[1];
    let mi: i32 = jsonSkipWs(p, arrE2, fb[0] + 1);
    while (mi < arrE2) {
      mi = jsonSkipWs(p, arrE2, mi);
      if (mi >= arrE2 || (load<u8>(p + (mi as usize)) as i32) == 93) break;
      if ((load<u8>(p + (mi as usize)) as i32) == 44) { mi += 1; continue; }
      if ((load<u8>(p + (mi as usize)) as i32) != 123) break;
      let moe: i32 = jsonSkipValue(p, arrE2, mi);
      if (jsonObjGetStr(p, moe, mi, "name" as ptr<u8>, 4, fnm) && sliceEq(fnm.ptr, fnm.len, memberPtr, memberLen)) {
        if (jsonObjGetStr(p, moe, mi, "returnType" as ptr<u8>, 10, outType) && outType.len > 0) {
          substituteTypeParams(p, se[1], se[0], argPtrs, argLens, argCnt, outType);
          return true;
        }
        return false;
      }
      mi = moe;
    }
  }
  return false;
}

function collectChainSegments(
  srcPtr: usize,
  lStart: i32,
  dotOff: i32,
  segPtrs: ptr<usize>,
  segLens: ptr<i32>,
  segIdxFlags: ptr<i32>
): i32 {
  let segCnt: i32 = 0;
  let cur: i32 = dotOff;
  while (cur > lStart && segCnt < 8) {
    let hadIdx: i32 = 0;
    while (cur > lStart) {
      let pc: i32 = load<u8>(srcPtr + ((cur - 1) as usize)) as i32;
      if (pc == 41 || pc == 93) {
        if (pc == 93) hadIdx = 1;
        let closeC: i32 = pc;
        let openC: i32 = 40 if pc == 41 else 91;
        let depth: i32 = 1;
        cur -= 1;
        while (cur > lStart && depth > 0) {
          let ch: i32 = load<u8>(srcPtr + ((cur - 1) as usize)) as i32;
          if (ch == closeC) depth += 1;
          else if (ch == openC) depth -= 1;
          cur -= 1;
        }
        while (cur > lStart && ((load<u8>(srcPtr + ((cur - 1) as usize)) as i32) == 32 || (load<u8>(srcPtr + ((cur - 1) as usize)) as i32) == 9)) cur -= 1;
        continue;
      }
      break;
    }
    let sEnd: i32 = cur;
    while (cur > lStart && isLspIdentByte(load<u8>(srcPtr + ((cur - 1) as usize)) as i32)) cur -= 1;
    let sLen: i32 = sEnd - cur;
    if (sLen <= 0 || !isLspIdentStartByte(load<u8>(srcPtr + (cur as usize)) as i32)) break;
    segPtrs[segCnt] = srcPtr + (cur as usize);
    segLens[segCnt] = sLen;
    segIdxFlags[segCnt] = hadIdx;
    segCnt += 1;
    if (cur > lStart && (load<u8>(srcPtr + ((cur - 1) as usize)) as i32) == 46) {
      cur -= 1;
      continue;
    }
    break;
  }
  return segCnt;
}

function resolveChainTypeInJson(
  p: usize,
  len: i32,
  srcPtr: usize,
  lStart: i32,
  dotOff: i32,
  line1: i32,
  outType: JsonSpan,
  outMissingFromIdx: ptr<i32>
): bool {
  if ((outMissingFromIdx as usize) != 0) outMissingFromIdx[0] = -1;
  if (p == 0 || len <= 0 || dotOff <= lStart) return false;
  let segPtrs: ptr<usize> = alloc(8 * 8) as ptr<usize>;
  let segLens: ptr<i32> = alloc(8 * 4) as ptr<i32>;
  let segIdxFlags: ptr<i32> = alloc(8 * 4) as ptr<i32>;
  let segCnt: i32 = collectChainSegments(srcPtr, lStart, dotOff, segPtrs, segLens, segIdxFlags);
  if (segCnt == 0) return false;

  if (!resolveTypeInJson(p, len, segPtrs[segCnt - 1], segLens[segCnt - 1], line1, outType)) return false;
  if (segIdxFlags[segCnt - 1] != 0) unwrapIndexSpan(outType);

  let baseTy: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
  let argPtrs: ptr<usize> = alloc(8 * 8) as ptr<usize>;
  let argLens: ptr<i32> = alloc(8 * 4) as ptr<i32>;
  for (let i: i32 = segCnt - 2; i >= 0; i--) {
    unwrapPtrSpan(outType);
    let argCnt: i32 = splitGenericArgs(outType, baseTy, argPtrs, argLens, 8);
    if (!findMemberTypeInStructJson(p, len, baseTy.ptr, baseTy.len, argPtrs, argLens, argCnt, segPtrs[i], segLens[i], outType)) {
      if ((outMissingFromIdx as usize) != 0) outMissingFromIdx[0] = i;
      return false;
    }
    if (segIdxFlags[i] != 0) unwrapIndexSpan(outType);
  }
  return outType.len > 0;
}

function startsWithBytes(p: usize, len: i32, prefixPtr: usize, prefixLen: i32): bool {
  if (prefixLen <= 0) return true;
  if (len < prefixLen) return false;
  return sliceEq(p, prefixLen, prefixPtr, prefixLen);
}

function emitMissingStructJson(
  out: usize,
  baseTy: JsonSpan,
  prefixPtr: usize,
  prefixLen: i32,
  fieldPtr: usize,
  fieldLen: i32,
  srcPtr: usize,
  lStart: i32,
  dotOff: i32,
  missIdx: i32
): void {
  bufStr(out, "{\"missingStruct\":");
  lspCoreBufJsonBytes(out, baseTy.ptr, baseTy.len);
  if (fieldLen > 0) {
    bufStr(out, ",\"field\":");
    lspCoreBufJsonBytes(out, fieldPtr, fieldLen);
  } else {
    bufStr(out, ",\"prefix\":");
    if (prefixLen > 0) lspCoreBufJsonBytes(out, prefixPtr, prefixLen);
    else bufStr(out, "\"\"");
  }
  if (missIdx >= 0 && dotOff > lStart) {
    let rPtrs: ptr<usize> = alloc(8 * 8) as ptr<usize>;
    let rLens: ptr<i32> = alloc(8 * 4) as ptr<i32>;
    let rFlags: ptr<i32> = alloc(8 * 4) as ptr<i32>;
    let rCnt: i32 = collectChainSegments(srcPtr, lStart, dotOff, rPtrs, rLens, rFlags);
    bufStr(out, ",\"rest\":[");
    let firstR: i32 = 1;
    for (let ri: i32 = missIdx; ri >= 0 && ri < rCnt; ri--) {
      if (firstR == 0) bufByte(out, 44);
      firstR = 0;
      lspCoreBufJsonBytes(out, rPtrs[ri], rLens[ri]);
    }
    bufByte(out, 93);
  }
  bufStr(out, "}\n");
  host_print((out as Buf).data as usize, bufLen(out));
}

export function lspCoreComplete(
  fileId: i32,
  srcPtr: usize,
  srcLen: i32,
  line1: i32,
  col0: i32,
  probeJsonPtr: usize,
  probeJsonLen: i32
): i32 {
  let wi: WordInfo = extractWordInfoAt(srcPtr, srcLen, line1, col0);
  let curPtrSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let curLenSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let hasCur: bool = lspCoreGetFileJson(fileId, curPtrSlot, curLenSlot);
  let goodPtrSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let goodLenSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let hasGood: bool = lspCoreGetLastGoodJson(fileId, goodPtrSlot, goodLenSlot);
  let hadErr: bool = lspCoreHasSyntaxErr(fileId) != 0;

  let out: usize = bufNew(4096);

  if (wi.dotRecvLen > 0) {
    let recvTy: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    recvTy.ptr = 0;
    recvTy.len = 0;

    let tmpTy: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    let missIdxSlot: ptr<i32> = alloc(4) as ptr<i32>;
    let bestMissIdx: i32 = -1;
    missIdxSlot[0] = -1;
    if (probeJsonLen > 0 && resolveChainTypeInJson(probeJsonPtr, probeJsonLen, srcPtr, wi.lineStartOff, wi.dotOff, line1, tmpTy, missIdxSlot)) {
      if (!sliceEq(tmpTy.ptr, tmpTy.len, ("any" as ptr<u8>) as usize, 3)) { recvTy.ptr = tmpTy.ptr; recvTy.len = tmpTy.len; }
      else if (recvTy.len == 0) { recvTy.ptr = tmpTy.ptr; recvTy.len = tmpTy.len; }
    } else if (missIdxSlot[0] >= 0 && tmpTy.len > 0) {
      recvTy.ptr = tmpTy.ptr; recvTy.len = tmpTy.len; bestMissIdx = missIdxSlot[0];
    }
    if ((recvTy.len == 0 || sliceEq(recvTy.ptr, recvTy.len, ("any" as ptr<u8>) as usize, 3)) &&
        hasCur && !hadErr && resolveChainTypeInJson(curPtrSlot[0], curLenSlot[0], srcPtr, wi.lineStartOff, wi.dotOff, line1, tmpTy, missIdxSlot)) {
      recvTy.ptr = tmpTy.ptr; recvTy.len = tmpTy.len; bestMissIdx = -1;
    } else if (bestMissIdx < 0 && missIdxSlot[0] >= 0 && tmpTy.len > 0 && hasCur && !hadErr) {
      recvTy.ptr = tmpTy.ptr; recvTy.len = tmpTy.len; bestMissIdx = missIdxSlot[0];
    }
    if ((recvTy.len == 0 || sliceEq(recvTy.ptr, recvTy.len, ("any" as ptr<u8>) as usize, 3)) &&
        hasGood && resolveChainTypeInJson(goodPtrSlot[0], goodLenSlot[0], srcPtr, wi.lineStartOff, wi.dotOff, line1, tmpTy, missIdxSlot)) {
      recvTy.ptr = tmpTy.ptr; recvTy.len = tmpTy.len; bestMissIdx = -1;
    } else if (bestMissIdx < 0 && missIdxSlot[0] >= 0 && tmpTy.len > 0 && hasGood) {
      recvTy.ptr = tmpTy.ptr; recvTy.len = tmpTy.len; bestMissIdx = missIdxSlot[0];
    }
    if (recvTy.len == 0 && hasCur && resolveChainTypeInJson(curPtrSlot[0], curLenSlot[0], srcPtr, wi.lineStartOff, wi.dotOff, line1, tmpTy, missIdxSlot)) {
      recvTy.ptr = tmpTy.ptr; recvTy.len = tmpTy.len; bestMissIdx = -1;
    } else if (bestMissIdx < 0 && missIdxSlot[0] >= 0 && tmpTy.len > 0 && hasCur) {
      recvTy.ptr = tmpTy.ptr; recvTy.len = tmpTy.len; bestMissIdx = missIdxSlot[0];
    }

    unwrapPtrSpan(recvTy);
    if (recvTy.len == 0 || sliceEq(recvTy.ptr, recvTy.len, ("any" as ptr<u8>) as usize, 3)) {
      bufStr(out, "[]\n");
      host_print((out as Buf).data as usize, bufLen(out));
      return 0;
    }

    let baseTy: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    let argPtrs: ptr<usize> = alloc(8 * 8) as ptr<usize>;
    let argLens: ptr<i32> = alloc(8 * 4) as ptr<i32>;
    let argCnt: i32 = splitGenericArgs(recvTy, baseTy, argPtrs, argLens, 8);

    let se: ptr<i32> = alloc(8) as ptr<i32>;
    let stJsonPtr: usize = 0;
    let stJsonLen: i32 = 0;
    if (bestMissIdx < 0) {
      if (probeJsonLen > 0 && findSymObjInJson(probeJsonPtr, probeJsonLen, baseTy.ptr, baseTy.len, true, se, (se as usize + 4) as ptr<i32>)) {
        stJsonPtr = probeJsonPtr; stJsonLen = probeJsonLen;
      } else if (hasCur && !hadErr && findSymObjInJson(curPtrSlot[0], curLenSlot[0], baseTy.ptr, baseTy.len, true, se, (se as usize + 4) as ptr<i32>)) {
        stJsonPtr = curPtrSlot[0]; stJsonLen = curLenSlot[0];
      } else if (hasGood && findSymObjInJson(goodPtrSlot[0], goodLenSlot[0], baseTy.ptr, baseTy.len, true, se, (se as usize + 4) as ptr<i32>)) {
        stJsonPtr = goodPtrSlot[0]; stJsonLen = goodLenSlot[0];
      } else if (hasCur && findSymObjInJson(curPtrSlot[0], curLenSlot[0], baseTy.ptr, baseTy.len, true, se, (se as usize + 4) as ptr<i32>)) {
        stJsonPtr = curPtrSlot[0]; stJsonLen = curLenSlot[0];
      }
    }

    if (stJsonPtr == 0) {
      emitMissingStructJson(out, baseTy, wi.dotPrefixPtr, wi.dotPrefixLen, 0, 0, srcPtr, wi.lineStartOff, wi.dotOff, bestMissIdx);
      return 1;
    }

    let fb: ptr<i32> = alloc(8) as ptr<i32>;
    bufByte(out, 91); // '['
    let firstItem: i32 = 1;
    let fnm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    let fty: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    if (jsonObjGetArr(stJsonPtr, se[1], se[0], "fields" as ptr<u8>, 6, fb, (fb as usize + 4) as ptr<i32>)) {
      let arrE: i32 = fb[1];
      let fi: i32 = jsonSkipWs(stJsonPtr, arrE, fb[0] + 1);
      while (fi < arrE) {
        fi = jsonSkipWs(stJsonPtr, arrE, fi);
        if (fi >= arrE || (load<u8>(stJsonPtr + (fi as usize)) as i32) == 93) break;
        if ((load<u8>(stJsonPtr + (fi as usize)) as i32) == 44) { fi += 1; continue; }
        if ((load<u8>(stJsonPtr + (fi as usize)) as i32) != 123) break;
        let foe: i32 = jsonSkipValue(stJsonPtr, arrE, fi);
        if (jsonObjGetStr(stJsonPtr, foe, fi, "name" as ptr<u8>, 4, fnm) &&
            startsWithBytes(fnm.ptr, fnm.len, wi.dotPrefixPtr, wi.dotPrefixLen)) {
          if (firstItem == 0) bufByte(out, 44);
          firstItem = 0;
          bufStr(out, "{\"label\":");
          lspCoreBufJsonBytes(out, fnm.ptr, fnm.len);
          bufStr(out, ",\"kind\":5");
          if (jsonObjGetStr(stJsonPtr, foe, fi, "type" as ptr<u8>, 4, fty)) {
            substituteTypeParams(stJsonPtr, se[1], se[0], argPtrs, argLens, argCnt, fty);
            bufStr(out, ",\"detail\":");
            lspCoreBufJsonBytes(out, fty.ptr, fty.len);
          }
          bufByte(out, 125);
        }
        fi = foe;
      }
    }
    if (jsonObjGetArr(stJsonPtr, se[1], se[0], "methods" as ptr<u8>, 7, fb, (fb as usize + 4) as ptr<i32>)) {
      let arrE2: i32 = fb[1];
      let mi: i32 = jsonSkipWs(stJsonPtr, arrE2, fb[0] + 1);
      while (mi < arrE2) {
        mi = jsonSkipWs(stJsonPtr, arrE2, mi);
        if (mi >= arrE2 || (load<u8>(stJsonPtr + (mi as usize)) as i32) == 93) break;
        if ((load<u8>(stJsonPtr + (mi as usize)) as i32) == 44) { mi += 1; continue; }
        if ((load<u8>(stJsonPtr + (mi as usize)) as i32) != 123) break;
        let moe: i32 = jsonSkipValue(stJsonPtr, arrE2, mi);
        if (jsonObjGetStr(stJsonPtr, moe, mi, "name" as ptr<u8>, 4, fnm) &&
            startsWithBytes(fnm.ptr, fnm.len, wi.dotPrefixPtr, wi.dotPrefixLen)) {
          if (firstItem == 0) bufByte(out, 44);
          firstItem = 0;
          bufStr(out, "{\"label\":");
          lspCoreBufJsonBytes(out, fnm.ptr, fnm.len);
          bufStr(out, ",\"kind\":2");
          if (jsonObjGetStr(stJsonPtr, moe, mi, "signature" as ptr<u8>, 9, fty) ||
              jsonObjGetStr(stJsonPtr, moe, mi, "returnType" as ptr<u8>, 10, fty)) {
            bufStr(out, ",\"detail\":");
            lspCoreBufJsonBytes(out, fty.ptr, fty.len);
          }
          bufByte(out, 125);
        }
        mi = moe;
      }
    }
    bufStr(out, "]\n");
    host_print((out as Buf).data as usize, bufLen(out));
    return 0;
  }

  let srcJsonPtr: usize = 0;
  let srcJsonLen: i32 = 0;
  if (hasCur && !hadErr) { srcJsonPtr = curPtrSlot[0]; srcJsonLen = curLenSlot[0]; }
  else if (hasGood) { srcJsonPtr = goodPtrSlot[0]; srcJsonLen = goodLenSlot[0]; }
  else if (hasCur) { srcJsonPtr = curPtrSlot[0]; srcJsonLen = curLenSlot[0]; }
  else if (probeJsonLen > 0) { srcJsonPtr = probeJsonPtr; srcJsonLen = probeJsonLen; }

  bufByte(out, 91); // '['
  let firstC: i32 = 1;
  if (srcJsonPtr != 0) {
    let bnd: ptr<i32> = alloc(8) as ptr<i32>;
    let nm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    let ty: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    let kd: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;

    if (jsonFindTopArray(srcJsonPtr, srcJsonLen, "locals" as ptr<u8>, 6, bnd, (bnd as usize + 4) as ptr<i32>)) {
      let arrE: i32 = bnd[1];
      let i: i32 = jsonSkipWs(srcJsonPtr, arrE, bnd[0] + 1);
      while (i < arrE) {
        i = jsonSkipWs(srcJsonPtr, arrE, i);
        if (i >= arrE || (load<u8>(srcJsonPtr + (i as usize)) as i32) == 93) break;
        if ((load<u8>(srcJsonPtr + (i as usize)) as i32) == 44) { i += 1; continue; }
        if ((load<u8>(srcJsonPtr + (i as usize)) as i32) != 123) break;
        let oe: i32 = jsonSkipValue(srcJsonPtr, arrE, i);
        let sL: i32 = jsonObjGetInt(srcJsonPtr, oe, i, "startLine" as ptr<u8>, 9, 0);
        let eL: i32 = jsonObjGetInt(srcJsonPtr, oe, i, "endLine" as ptr<u8>, 7, 0);
        if (line1 >= sL && line1 <= eL && jsonObjGetStr(srcJsonPtr, oe, i, "name" as ptr<u8>, 4, nm)) {
          if (firstC == 0) bufByte(out, 44);
          firstC = 0;
          bufStr(out, "{\"label\":");
          lspCoreBufJsonBytes(out, nm.ptr, nm.len);
          bufStr(out, ",\"kind\":6");
          if (jsonObjGetStr(srcJsonPtr, oe, i, "type" as ptr<u8>, 4, ty)) {
            bufStr(out, ",\"detail\":");
            lspCoreBufJsonBytes(out, ty.ptr, ty.len);
          }
          bufByte(out, 125);
        }
        i = oe;
      }
    }

    if (jsonFindTopArray(srcJsonPtr, srcJsonLen, "symbols" as ptr<u8>, 7, bnd, (bnd as usize + 4) as ptr<i32>)) {
      let arrE: i32 = bnd[1];
      let i: i32 = jsonSkipWs(srcJsonPtr, arrE, bnd[0] + 1);
      while (i < arrE) {
        i = jsonSkipWs(srcJsonPtr, arrE, i);
        if (i >= arrE || (load<u8>(srcJsonPtr + (i as usize)) as i32) == 93) break;
        if ((load<u8>(srcJsonPtr + (i as usize)) as i32) == 44) { i += 1; continue; }
        if ((load<u8>(srcJsonPtr + (i as usize)) as i32) != 123) break;
        let oe: i32 = jsonSkipValue(srcJsonPtr, arrE, i);
        if (jsonObjGetStr(srcJsonPtr, oe, i, "name" as ptr<u8>, 4, nm)) {
          let kindNum: i32 = 6;
          if (jsonObjGetStr(srcJsonPtr, oe, i, "kind" as ptr<u8>, 4, kd)) {
            if (sliceEq(kd.ptr, kd.len, ("fn" as ptr<u8>) as usize, 2)) kindNum = 3;
            else if (sliceEq(kd.ptr, kd.len, ("struct" as ptr<u8>) as usize, 6) ||
                     sliceEq(kd.ptr, kd.len, ("entity" as ptr<u8>) as usize, 6)) kindNum = 22;
          }
          if (firstC == 0) bufByte(out, 44);
          firstC = 0;
          bufStr(out, "{\"label\":");
          lspCoreBufJsonBytes(out, nm.ptr, nm.len);
          bufStr(out, ",\"kind\":");
          bufI32(out, kindNum);
          if (jsonObjGetStr(srcJsonPtr, oe, i, "signature" as ptr<u8>, 9, ty) ||
              jsonObjGetStr(srcJsonPtr, oe, i, "detail" as ptr<u8>, 6, ty)) {
            bufStr(out, ",\"detail\":");
            lspCoreBufJsonBytes(out, ty.ptr, ty.len);
          }
          bufByte(out, 125);
        }
        i = oe;
      }
    }

    if (jsonFindTopArray(srcJsonPtr, srcJsonLen, "completions" as ptr<u8>, 11, bnd, (bnd as usize + 4) as ptr<i32>)) {
      let arrE: i32 = bnd[1];
      let i: i32 = jsonSkipWs(srcJsonPtr, arrE, bnd[0] + 1);
      while (i < arrE) {
        i = jsonSkipWs(srcJsonPtr, arrE, i);
        if (i >= arrE || (load<u8>(srcJsonPtr + (i as usize)) as i32) == 93) break;
        if ((load<u8>(srcJsonPtr + (i as usize)) as i32) == 44) { i += 1; continue; }
        if ((load<u8>(srcJsonPtr + (i as usize)) as i32) != 34) break;
        let se: i32 = jsonScanStringEnd(srcJsonPtr, arrE, i);
        if (firstC == 0) bufByte(out, 44);
        firstC = 0;
        bufStr(out, "{\"label\":");
        lspCoreBufJsonBytes(out, srcJsonPtr + ((i + 1) as usize), se - (i + 1));
        bufStr(out, ",\"kind\":14}");
        i = se + 1;
      }
    }
  }
  bufStr(out, "]\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

function getBestJsonForFile(fileId: i32, outPtr: ptr<usize>, outLen: ptr<i32>): bool {
  if (lspCoreGetFileJson(fileId, outPtr, outLen)) return true;
  return lspCoreGetLastGoodJson(fileId, outPtr, outLen);
}

export function lspCoreHover(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  let wi: WordInfo = extractWordInfoAt(srcPtr, srcLen, line1, col0);
  let jpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let jlSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let hasJ: bool = getBestJsonForFile(fileId, jpSlot, jlSlot);
  let jp: usize = jpSlot[0] if hasJ else 0;
  let jl: i32 = jlSlot[0] if hasJ else 0;

  let out: usize = bufNew(1024);
  if (jp != 0 && wi.wordLen > 0) {
    if (wi.hoverRecvLen > 0) {
      let recvTy: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
      let missIdxSlot: ptr<i32> = alloc(4) as ptr<i32>;
      missIdxSlot[0] = -1;
      let okChain: bool = resolveChainTypeInJson(jp, jl, srcPtr, wi.lineStartOff, wi.hoverDotOff, line1, recvTy, missIdxSlot);
      if (okChain || (missIdxSlot[0] >= 0 && recvTy.len > 0)) {
        unwrapPtrSpan(recvTy);
        let baseTy: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
        let argPtrs: ptr<usize> = alloc(8 * 8) as ptr<usize>;
        let argLens: ptr<i32> = alloc(8 * 4) as ptr<i32>;
        let argCnt: i32 = splitGenericArgs(recvTy, baseTy, argPtrs, argLens, 8);
        let se: ptr<i32> = alloc(8) as ptr<i32>;
        if (okChain && findSymObjInJson(jp, jl, baseTy.ptr, baseTy.len, true, se, (se as usize + 4) as ptr<i32>)) {
          let fb: ptr<i32> = alloc(8) as ptr<i32>;
          if (jsonObjGetArr(jp, se[1], se[0], "fields" as ptr<u8>, 6, fb, (fb as usize + 4) as ptr<i32>)) {
            let arrE: i32 = fb[1];
            let fi: i32 = jsonSkipWs(jp, arrE, fb[0] + 1);
            let fnm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
            let fty: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
            while (fi < arrE) {
              fi = jsonSkipWs(jp, arrE, fi);
              if (fi >= arrE || (load<u8>(jp + (fi as usize)) as i32) == 93) break;
              if ((load<u8>(jp + (fi as usize)) as i32) == 44) { fi += 1; continue; }
              if ((load<u8>(jp + (fi as usize)) as i32) != 123) break;
              let foe: i32 = jsonSkipValue(jp, arrE, fi);
              if (jsonObjGetStr(jp, foe, fi, "name" as ptr<u8>, 4, fnm) && sliceEq(fnm.ptr, fnm.len, wi.wordPtr, wi.wordLen)) {
                jsonObjGetStr(jp, foe, fi, "type" as ptr<u8>, 4, fty);
                substituteTypeParams(jp, se[1], se[0], argPtrs, argLens, argCnt, fty);
                let val: usize = bufNew(256);
                bufStr(val, "```modelscript\n");
                bufBytes(val, baseTy.ptr as ptr<u8>, baseTy.len);
                bufByte(val, 46);
                bufBytes(val, fnm.ptr as ptr<u8>, fnm.len);
                bufStr(val, ": ");
                if (fty.len > 0) bufBytes(val, fty.ptr as ptr<u8>, fty.len);
                bufStr(val, "\n```");
                bufStr(out, "{\"contents\":{\"kind\":\"markdown\",\"value\":");
                lspCoreBufJsonBytes(out, (val as Buf).data as usize, bufLen(val));
                bufStr(out, "}}\n");
                host_print((out as Buf).data as usize, bufLen(out));
                return 0;
              }
              fi = foe;
            }
          }
        } else if (baseTy.len > 0 && !sliceEq(baseTy.ptr, baseTy.len, ("any" as ptr<u8>) as usize, 3)) {
          emitMissingStructJson(out, baseTy, 0, 0, wi.wordPtr, wi.wordLen, srcPtr, wi.lineStartOff, wi.hoverDotOff, missIdxSlot[0]);
          return 1;
        }
      }
    }

    let lty: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    let lkd: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    if (findLocalInJson(jp, jl, wi.wordPtr, wi.wordLen, line1, lty, lkd, 0 as ptr<i32>)) {
      let val: usize = bufNew(256);
      bufStr(val, "```modelscript\n(");
      if (lkd.len > 0) bufBytes(val, lkd.ptr as ptr<u8>, lkd.len);
      bufStr(val, ") ");
      bufBytes(val, wi.wordPtr as ptr<u8>, wi.wordLen);
      bufStr(val, ": ");
      if (lty.len > 0) bufBytes(val, lty.ptr as ptr<u8>, lty.len);
      bufStr(val, "\n```");
      bufStr(out, "{\"contents\":{\"kind\":\"markdown\",\"value\":");
      lspCoreBufJsonBytes(out, (val as Buf).data as usize, bufLen(val));
      bufStr(out, "}}\n");
      host_print((out as Buf).data as usize, bufLen(out));
      return 0;
    }

    let se2: ptr<i32> = alloc(8) as ptr<i32>;
    if (findSymObjInJson(jp, jl, wi.wordPtr, wi.wordLen, false, se2, (se2 as usize + 4) as ptr<i32>)) {
      let sig: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
      let val: usize = bufNew(256);
      bufStr(val, "```modelscript\n");
      if (jsonObjGetStr(jp, se2[1], se2[0], "signature" as ptr<u8>, 9, sig) && sig.len > 0) {
        bufBytes(val, sig.ptr as ptr<u8>, sig.len);
      } else {
        let skd: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
        let sdet: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
        if (jsonObjGetStr(jp, se2[1], se2[0], "kind" as ptr<u8>, 4, skd)) bufBytes(val, skd.ptr as ptr<u8>, skd.len);
        bufByte(val, 32);
        bufBytes(val, wi.wordPtr as ptr<u8>, wi.wordLen);
        bufStr(val, ": ");
        if (jsonObjGetStr(jp, se2[1], se2[0], "detail" as ptr<u8>, 6, sdet)) bufBytes(val, sdet.ptr as ptr<u8>, sdet.len);
      }
      bufStr(val, "\n```");
      bufStr(out, "{\"contents\":{\"kind\":\"markdown\",\"value\":");
      lspCoreBufJsonBytes(out, (val as Buf).data as usize, bufLen(val));
      bufStr(out, "}}\n");
      host_print((out as Buf).data as usize, bufLen(out));
      return 0;
    }
    if (wi.hoverRecvLen <= 0) {
      bufStr(out, "{\"missingSymbol\":");
      lspCoreBufJsonBytes(out, wi.wordPtr, wi.wordLen);
      bufStr(out, "}\n");
      host_print((out as Buf).data as usize, bufLen(out));
      return 1;
    }
  }
  bufStr(out, "null\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

export function lspCoreDefinition(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  let wi: WordInfo = extractWordInfoAt(srcPtr, srcLen, line1, col0);
  let jpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let jlSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let hasJ: bool = getBestJsonForFile(fileId, jpSlot, jlSlot);
  let jp: usize = jpSlot[0] if hasJ else 0;
  let jl: i32 = jlSlot[0] if hasJ else 0;

  let out: usize = bufNew(256);
  if (jp != 0 && wi.wordLen > 0) {
    if (wi.hoverRecvLen > 0) {
      let recvTy: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
      let missIdxSlot: ptr<i32> = alloc(4) as ptr<i32>;
      missIdxSlot[0] = -1;
      let okChain: bool = resolveChainTypeInJson(jp, jl, srcPtr, wi.lineStartOff, wi.hoverDotOff, line1, recvTy, missIdxSlot);
      if (okChain || (missIdxSlot[0] >= 0 && recvTy.len > 0)) {
        unwrapPtrSpan(recvTy);
        let baseTy: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
        let argPtrs: ptr<usize> = alloc(8 * 8) as ptr<usize>;
        let argLens: ptr<i32> = alloc(8 * 4) as ptr<i32>;
        splitGenericArgs(recvTy, baseTy, argPtrs, argLens, 8);
        let se: ptr<i32> = alloc(8) as ptr<i32>;
        if (okChain && findSymObjInJson(jp, jl, baseTy.ptr, baseTy.len, true, se, (se as usize + 4) as ptr<i32>)) {
          let fb: ptr<i32> = alloc(8) as ptr<i32>;
          if (jsonObjGetArr(jp, se[1], se[0], "fields" as ptr<u8>, 6, fb, (fb as usize + 4) as ptr<i32>)) {
            let arrE: i32 = fb[1];
            let fi: i32 = jsonSkipWs(jp, arrE, fb[0] + 1);
            let fnm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
            while (fi < arrE) {
              fi = jsonSkipWs(jp, arrE, fi);
              if (fi >= arrE || (load<u8>(jp + (fi as usize)) as i32) == 93) break;
              if ((load<u8>(jp + (fi as usize)) as i32) == 44) { fi += 1; continue; }
              if ((load<u8>(jp + (fi as usize)) as i32) != 123) break;
              let foe: i32 = jsonSkipValue(jp, arrE, fi);
              if (jsonObjGetStr(jp, foe, fi, "name" as ptr<u8>, 4, fnm) && sliceEq(fnm.ptr, fnm.len, wi.wordPtr, wi.wordLen)) {
                let fl: i32 = jsonObjGetInt(jp, foe, fi, "line" as ptr<u8>, 4, 1);
                let fc: i32 = jsonObjGetInt(jp, foe, fi, "col" as ptr<u8>, 3, 1);
                bufStr(out, "{\"line\":"); bufI32(out, fl);
                bufStr(out, ",\"col\":"); bufI32(out, fc);
                bufStr(out, ",\"len\":"); bufI32(out, fnm.len);
                bufStr(out, "}\n");
                host_print((out as Buf).data as usize, bufLen(out));
                return 0;
              }
              fi = foe;
            }
          }
        } else if (baseTy.len > 0 && !sliceEq(baseTy.ptr, baseTy.len, ("any" as ptr<u8>) as usize, 3)) {
          emitMissingStructJson(out, baseTy, 0, 0, wi.wordPtr, wi.wordLen, srcPtr, wi.lineStartOff, wi.hoverDotOff, missIdxSlot[0]);
          return 1;
        }
      }
    }

    let lty: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    let lkd: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
    let lpos: ptr<i32> = alloc(8) as ptr<i32>;
    if (findLocalInJson(jp, jl, wi.wordPtr, wi.wordLen, line1, lty, lkd, lpos)) {
      bufStr(out, "{\"line\":"); bufI32(out, lpos[0]);
      bufStr(out, ",\"col\":"); bufI32(out, lpos[1]);
      bufStr(out, ",\"len\":"); bufI32(out, wi.wordLen);
      bufStr(out, "}\n");
      host_print((out as Buf).data as usize, bufLen(out));
      return 0;
    }

    let se2: ptr<i32> = alloc(8) as ptr<i32>;
    if (findSymObjInJson(jp, jl, wi.wordPtr, wi.wordLen, false, se2, (se2 as usize + 4) as ptr<i32>)) {
      let sl: i32 = jsonObjGetInt(jp, se2[1], se2[0], "line" as ptr<u8>, 4, 1);
      let sc: i32 = jsonObjGetInt(jp, se2[1], se2[0], "col" as ptr<u8>, 3, 1);
      bufStr(out, "{\"line\":"); bufI32(out, sl);
      bufStr(out, ",\"col\":"); bufI32(out, sc);
      bufStr(out, ",\"len\":"); bufI32(out, wi.wordLen);
      bufStr(out, "}\n");
      host_print((out as Buf).data as usize, bufLen(out));
      return 0;
    }
    if (wi.hoverRecvLen <= 0) {
      bufStr(out, "{\"missingSymbol\":");
      lspCoreBufJsonBytes(out, wi.wordPtr, wi.wordLen);
      bufStr(out, "}\n");
      host_print((out as Buf).data as usize, bufLen(out));
      return 1;
    }
  }
  bufStr(out, "null\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

export function lspCoreDocumentSymbols(fileId: i32): i32 {
  let bpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let blSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let out: usize = bufNew(2048);
  bufByte(out, 91); // '['
  if (lspCoreGetFileBin(fileId, bpSlot, blSlot)) {
    let bp: usize = bpSlot[0];
    let hdr: ptr<i32> = bp as ptr<i32>;
    if (hdr[0] == 0x4C535042) {
      let symCnt: i32 = hdr[1];
      let recOff: i32 = hdr[2];
      let strOff: i32 = hdr[3];
      for (let i: i32 = 0; i < symCnt; i++) {
        let rec: ptr<i32> = (bp + ((recOff + i * 36) as usize)) as ptr<i32>;
        if (i > 0) bufByte(out, 44);
        bufStr(out, "{\"name\":");
        lspCoreBufJsonBytes(out, bp + ((strOff + rec[0]) as usize), rec[1]);
        if (rec[8] > 0) {
          bufStr(out, ",\"detail\":");
          lspCoreBufJsonBytes(out, bp + ((strOff + rec[7]) as usize), rec[8]);
        } else if (rec[6] > 0) {
          bufStr(out, ",\"detail\":");
          lspCoreBufJsonBytes(out, bp + ((strOff + rec[5]) as usize), rec[6]);
        }
        bufStr(out, ",\"kind\":"); bufI32(out, rec[2]);
        bufStr(out, ",\"line\":"); bufI32(out, rec[3]);
        bufStr(out, ",\"col\":"); bufI32(out, rec[4]);
        bufStr(out, ",\"len\":"); bufI32(out, rec[1]);
        bufByte(out, 125);
      }
      bufStr(out, "]\n");
      host_print((out as Buf).data as usize, bufLen(out));
      return 0;
    }
  }
  let jpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let jlSlot: ptr<i32> = alloc(4) as ptr<i32>;
  if (getBestJsonForFile(fileId, jpSlot, jlSlot)) {
    let jp: usize = jpSlot[0];
    let jl: i32 = jlSlot[0];
    let bnd: ptr<i32> = alloc(8) as ptr<i32>;
    if (jsonFindTopArray(jp, jl, "symbols" as ptr<u8>, 7, bnd, (bnd as usize + 4) as ptr<i32>)) {
      let arrE: i32 = bnd[1];
      let i: i32 = jsonSkipWs(jp, arrE, bnd[0] + 1);
      let nm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
      let kd: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
      let det: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
      let first: i32 = 1;
      while (i < arrE) {
        i = jsonSkipWs(jp, arrE, i);
        if (i >= arrE || (load<u8>(jp + (i as usize)) as i32) == 93) break;
        if ((load<u8>(jp + (i as usize)) as i32) == 44) { i += 1; continue; }
        if ((load<u8>(jp + (i as usize)) as i32) != 123) break;
        let oe: i32 = jsonSkipValue(jp, arrE, i);
        if (jsonObjGetStr(jp, oe, i, "name" as ptr<u8>, 4, nm)) {
          let kindNum: i32 = 13;
          if (jsonObjGetStr(jp, oe, i, "kind" as ptr<u8>, 4, kd)) {
            if (sliceEq(kd.ptr, kd.len, ("fn" as ptr<u8>) as usize, 2)) kindNum = 12;
            else if (sliceEq(kd.ptr, kd.len, ("struct" as ptr<u8>) as usize, 6) ||
                     sliceEq(kd.ptr, kd.len, ("entity" as ptr<u8>) as usize, 6)) kindNum = 23;
          }
          let sl: i32 = jsonObjGetInt(jp, oe, i, "line" as ptr<u8>, 4, 1);
          let sc: i32 = jsonObjGetInt(jp, oe, i, "col" as ptr<u8>, 3, 1);
          if (first == 0) bufByte(out, 44);
          first = 0;
          bufStr(out, "{\"name\":");
          lspCoreBufJsonBytes(out, nm.ptr, nm.len);
          if (jsonObjGetStr(jp, oe, i, "signature" as ptr<u8>, 9, det) ||
              jsonObjGetStr(jp, oe, i, "detail" as ptr<u8>, 6, det)) {
            bufStr(out, ",\"detail\":");
            lspCoreBufJsonBytes(out, det.ptr, det.len);
          }
          bufStr(out, ",\"kind\":"); bufI32(out, kindNum);
          bufStr(out, ",\"line\":"); bufI32(out, sl);
          bufStr(out, ",\"col\":"); bufI32(out, sc);
          bufStr(out, ",\"len\":"); bufI32(out, nm.len);
          bufByte(out, 125);
        }
        i = oe;
      }
    }
  }
  bufStr(out, "]\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

export function lspCoreFoldingRanges(fileId: i32): i32 {
  let jpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let jlSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let out: usize = bufNew(1024);
  bufByte(out, 91); // '['
  if (getBestJsonForFile(fileId, jpSlot, jlSlot)) {
    let jp: usize = jpSlot[0];
    let jl: i32 = jlSlot[0];
    let bnd: ptr<i32> = alloc(8) as ptr<i32>;
    if (jsonFindTopArray(jp, jl, "foldingRanges" as ptr<u8>, 13, bnd, (bnd as usize + 4) as ptr<i32>)) {
      let arrE: i32 = bnd[1];
      let i: i32 = jsonSkipWs(jp, arrE, bnd[0] + 1);
      let first: i32 = 1;
      while (i < arrE) {
        i = jsonSkipWs(jp, arrE, i);
        if (i >= arrE || (load<u8>(jp + (i as usize)) as i32) == 93) break;
        if ((load<u8>(jp + (i as usize)) as i32) == 44) { i += 1; continue; }
        if ((load<u8>(jp + (i as usize)) as i32) != 123) break;
        let oe: i32 = jsonSkipValue(jp, arrE, i);
        let sl: i32 = jsonObjGetInt(jp, oe, i, "startLine" as ptr<u8>, 9, 1);
        let el: i32 = jsonObjGetInt(jp, oe, i, "endLine" as ptr<u8>, 7, 1);
        let s0: i32 = sl - 1 if sl > 1 else 0;
        let e0: i32 = el - 1 if el > 1 else 0;
        if (first == 0) bufByte(out, 44);
        first = 0;
        bufStr(out, "{\"startLine\":"); bufI32(out, s0);
        bufStr(out, ",\"endLine\":"); bufI32(out, e0);
        bufStr(out, ",\"kind\":\"region\"}");
        i = oe;
      }
    }
  }
  bufStr(out, "]\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

export function lspCoreInlayHints(fileId: i32, startLine0: i32, endLine0: i32): i32 {
  let jpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let jlSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let out: usize = bufNew(1024);
  bufByte(out, 91); // '['
  if (getBestJsonForFile(fileId, jpSlot, jlSlot)) {
    let jp: usize = jpSlot[0];
    let jl: i32 = jlSlot[0];
    let bnd: ptr<i32> = alloc(8) as ptr<i32>;
    if (jsonFindTopArray(jp, jl, "inlayHints" as ptr<u8>, 10, bnd, (bnd as usize + 4) as ptr<i32>)) {
      let arrE: i32 = bnd[1];
      let i: i32 = jsonSkipWs(jp, arrE, bnd[0] + 1);
      let lbl: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
      let first: i32 = 1;
      while (i < arrE) {
        i = jsonSkipWs(jp, arrE, i);
        if (i >= arrE || (load<u8>(jp + (i as usize)) as i32) == 93) break;
        if ((load<u8>(jp + (i as usize)) as i32) == 44) { i += 1; continue; }
        if ((load<u8>(jp + (i as usize)) as i32) != 123) break;
        let oe: i32 = jsonSkipValue(jp, arrE, i);
        let hl: i32 = jsonObjGetInt(jp, oe, i, "line" as ptr<u8>, 4, 1);
        let hc: i32 = jsonObjGetInt(jp, oe, i, "col" as ptr<u8>, 3, 1);
        let l0: i32 = hl - 1 if hl > 1 else 0;
        let c0: i32 = hc - 1 if hc > 1 else 0;
        if ((endLine0 < 0 || (l0 >= startLine0 && l0 <= endLine0)) &&
            jsonObjGetStr(jp, oe, i, "label" as ptr<u8>, 5, lbl)) {
          if (first == 0) bufByte(out, 44);
          first = 0;
          bufStr(out, "{\"position\":{\"line\":"); bufI32(out, l0);
          bufStr(out, ",\"character\":"); bufI32(out, c0);
          bufStr(out, "},\"label\":"); lspCoreBufJsonBytes(out, lbl.ptr, lbl.len);
          bufStr(out, ",\"kind\":1}");
        }
        i = oe;
      }
    }
  }
  bufStr(out, "]\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

export function lspCoreSignatureHelp(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  let lStart: i32 = lspCoreLineStartOffset(srcPtr, srcLen, line1);
  let lEnd: i32 = lStart;
  while (lEnd < srcLen) {
    let ch: i32 = load<u8>(srcPtr + (lEnd as usize)) as i32;
    if (ch == 10 || ch == 13) break;
    lEnd += 1;
  }
  let cursor: i32 = lStart + (col0 if col0 > 0 else 0);
  if (cursor > lEnd) cursor = lEnd;

  let depth: i32 = 0;
  let commas: i32 = 0;
  let openPos: i32 = -1;
  let k: i32 = cursor - 1;
  while (k >= lStart) {
    let ch: i32 = load<u8>(srcPtr + (k as usize)) as i32;
    if (ch == 41) depth += 1;
    else if (ch == 40) {
      if (depth == 0) { openPos = k; break; }
      depth -= 1;
    } else if (ch == 44 && depth == 0) {
      commas += 1;
    }
    k -= 1;
  }

  let out: usize = bufNew(1024);
  if (openPos > lStart) {
    let ce: i32 = openPos;
    while (ce > lStart && ((load<u8>(srcPtr + ((ce - 1) as usize)) as i32) == 32 || (load<u8>(srcPtr + ((ce - 1) as usize)) as i32) == 9)) ce -= 1;
    let cs: i32 = ce;
    while (cs > lStart && isLspIdentByte(load<u8>(srcPtr + ((cs - 1) as usize)) as i32)) cs -= 1;
    let cLen: i32 = ce - cs;
    if (cLen > 0) {
      let jpSlot: ptr<usize> = alloc(8) as ptr<usize>;
      let jlSlot: ptr<i32> = alloc(4) as ptr<i32>;
      if (getBestJsonForFile(fileId, jpSlot, jlSlot)) {
        let jp: usize = jpSlot[0];
        let jl: i32 = jlSlot[0];
        let se: ptr<i32> = alloc(8) as ptr<i32>;
        if (findSymObjInJson(jp, jl, srcPtr + (cs as usize), cLen, false, se, (se as usize + 4) as ptr<i32>)) {
          let kd: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
          if (jsonObjGetStr(jp, se[1], se[0], "kind" as ptr<u8>, 4, kd) && sliceEq(kd.ptr, kd.len, ("fn" as ptr<u8>) as usize, 2)) {
            let sig: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
            bufStr(out, "{\"signatures\":[{\"label\":");
            if (jsonObjGetStr(jp, se[1], se[0], "signature" as ptr<u8>, 9, sig) && sig.len > 0) {
              lspCoreBufJsonBytes(out, sig.ptr, sig.len);
            } else {
              let fb: usize = bufNew(64);
              bufBytes(fb, (srcPtr + (cs as usize)) as ptr<u8>, cLen);
              bufStr(fb, "(...)");
              lspCoreBufJsonBytes(out, (fb as Buf).data as usize, bufLen(fb));
            }
            bufStr(out, ",\"parameters\":[");
            let pb: ptr<i32> = alloc(8) as ptr<i32>;
            let paramCount: i32 = 0;
            if (jsonObjGetArr(jp, se[1], se[0], "paramDetails" as ptr<u8>, 12, pb, (pb as usize + 4) as ptr<i32>)) {
              let arrE: i32 = pb[1];
              let pi: i32 = jsonSkipWs(jp, arrE, pb[0] + 1);
              let pnm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
              let pty: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
              while (pi < arrE) {
                pi = jsonSkipWs(jp, arrE, pi);
                if (pi >= arrE || (load<u8>(jp + (pi as usize)) as i32) == 93) break;
                if ((load<u8>(jp + (pi as usize)) as i32) == 44) { pi += 1; continue; }
                if ((load<u8>(jp + (pi as usize)) as i32) != 123) break;
                let poe: i32 = jsonSkipValue(jp, arrE, pi);
                if (jsonObjGetStr(jp, poe, pi, "name" as ptr<u8>, 4, pnm)) {
                  if (paramCount > 0) bufByte(out, 44);
                  paramCount += 1;
                  let pl: usize = bufNew(64);
                  bufBytes(pl, pnm.ptr as ptr<u8>, pnm.len);
                  bufStr(pl, ": ");
                  if (jsonObjGetStr(jp, poe, pi, "type" as ptr<u8>, 4, pty)) bufBytes(pl, pty.ptr as ptr<u8>, pty.len);
                  bufStr(out, "{\"label\":");
                  lspCoreBufJsonBytes(out, (pl as Buf).data as usize, bufLen(pl));
                  bufByte(out, 125);
                }
                pi = poe;
              }
            }
            let activeParam: i32 = paramCount - 1 if paramCount > 0 && commas >= paramCount else commas;
            bufStr(out, "]}],\"activeSignature\":0,\"activeParameter\":");
            bufI32(out, activeParam);
            bufStr(out, "}\n");
            host_print((out as Buf).data as usize, bufLen(out));
            return 0;
          }
        }
      }
    }
  }
  bufStr(out, "null\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

function collectScopedRefs(
  fileId: i32,
  wi: WordInfo,
  line1: i32,
  out: usize,
  withKind: bool,
  outIsLocal: ptr<i32>
): void {
  let jpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let jlSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let hasJ: bool = getBestJsonForFile(fileId, jpSlot, jlSlot);
  let isLocal: bool = false;
  let locStart: i32 = 0;
  let locEnd: i32 = 0;
  if (hasJ) {
    let jp: usize = jpSlot[0];
    let jl: i32 = jlSlot[0];
    let bnd: ptr<i32> = alloc(8) as ptr<i32>;
    if (jsonFindTopArray(jp, jl, "locals" as ptr<u8>, 6, bnd, (bnd as usize + 4) as ptr<i32>)) {
      let arrE: i32 = bnd[1];
      let i: i32 = jsonSkipWs(jp, arrE, bnd[0] + 1);
      let bestSpan: i32 = 0x3fffffff;
      let nm: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
      while (i < arrE) {
        i = jsonSkipWs(jp, arrE, i);
        if (i >= arrE || (load<u8>(jp + (i as usize)) as i32) == 93) break;
        if ((load<u8>(jp + (i as usize)) as i32) == 44) { i += 1; continue; }
        if ((load<u8>(jp + (i as usize)) as i32) != 123) break;
        let oe: i32 = jsonSkipValue(jp, arrE, i);
        if (jsonObjGetStr(jp, oe, i, "name" as ptr<u8>, 4, nm) && sliceEq(nm.ptr, nm.len, wi.wordPtr, wi.wordLen)) {
          let sL: i32 = jsonObjGetInt(jp, oe, i, "startLine" as ptr<u8>, 9, 0);
          let eL: i32 = jsonObjGetInt(jp, oe, i, "endLine" as ptr<u8>, 7, 0);
          if (line1 >= sL && line1 <= eL && (eL - sL) < bestSpan) {
            bestSpan = eL - sL;
            isLocal = true;
            locStart = sL;
            locEnd = eL;
          }
        }
        i = oe;
      }
    }
    if ((outIsLocal as usize) != 0) outIsLocal[0] = 1 if isLocal else 0;

    let rob: ptr<i32> = alloc(8) as ptr<i32>;
    if (jsonFindTopObject(jp, jl, "references" as ptr<u8>, 10, rob, (rob as usize + 4) as ptr<i32>)) {
      let rb: ptr<i32> = alloc(8) as ptr<i32>;
      if (jsonObjGetArr(jp, rob[1], rob[0], wi.wordPtr as ptr<u8>, wi.wordLen, rb, (rb as usize + 4) as ptr<i32>)) {
        let arrE: i32 = rb[1];
        let i: i32 = jsonSkipWs(jp, arrE, rb[0] + 1);
        let first: i32 = 1;
        while (i < arrE) {
          i = jsonSkipWs(jp, arrE, i);
          if (i >= arrE || (load<u8>(jp + (i as usize)) as i32) == 93) break;
          if ((load<u8>(jp + (i as usize)) as i32) == 44) { i += 1; continue; }
          if ((load<u8>(jp + (i as usize)) as i32) != 123) break;
          let oe: i32 = jsonSkipValue(jp, arrE, i);
          let rl: i32 = jsonObjGetInt(jp, oe, i, "line" as ptr<u8>, 4, 1);
          let rc: i32 = jsonObjGetInt(jp, oe, i, "col" as ptr<u8>, 3, 1);
          let rec: i32 = jsonObjGetInt(jp, oe, i, "endCol" as ptr<u8>, 6, rc + wi.wordLen);
          if (!isLocal || (rl >= locStart && rl <= locEnd)) {
            if (first == 0) bufByte(out, 44);
            first = 0;
            bufStr(out, "{\"line\":"); bufI32(out, rl);
            bufStr(out, ",\"col\":"); bufI32(out, rc);
            bufStr(out, ",\"endCol\":"); bufI32(out, rec);
            if (withKind) bufStr(out, ",\"kind\":1");
            bufByte(out, 125);
          }
          i = oe;
        }
      }
    }
  }
}

export function lspCoreReferences(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  let wi: WordInfo = extractWordInfoAt(srcPtr, srcLen, line1, col0);
  let out: usize = bufNew(1024);
  if (wi.wordLen <= 0) {
    bufStr(out, "{\"scope\":\"none\",\"ranges\":[]}\n");
    host_print((out as Buf).data as usize, bufLen(out));
    return 0;
  }
  let arrBuf: usize = bufNew(512);
  let isLocSlot: ptr<i32> = alloc(4) as ptr<i32>;
  isLocSlot[0] = 0;
  collectScopedRefs(fileId, wi, line1, arrBuf, false, isLocSlot);

  bufStr(out, "{\"scope\":\"");
  bufStr(out, "local" if isLocSlot[0] != 0 else "global");
  bufStr(out, "\",\"word\":");
  lspCoreBufJsonBytes(out, wi.wordPtr, wi.wordLen);
  bufStr(out, ",\"ranges\":[");
  if (bufLen(arrBuf) > 0) bufBytes(out, (arrBuf as Buf).data as ptr<u8>, bufLen(arrBuf));
  bufStr(out, "]}\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

export function lspCoreDocumentHighlight(fileId: i32, srcPtr: usize, srcLen: i32, line1: i32, col0: i32): i32 {
  let wi: WordInfo = extractWordInfoAt(srcPtr, srcLen, line1, col0);
  let out: usize = bufNew(1024);
  bufByte(out, 91); // '['
  if (wi.wordLen > 0) {
    collectScopedRefs(fileId, wi, line1, out, true, 0 as ptr<i32>);
  }
  bufStr(out, "]\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

export function lspCoreCodeAction(fileId: i32, startLine1: i32, endLine1: i32): i32 {
  let out: usize = bufNew(1024);
  bufByte(out, 91); // '['
  let first: i32 = 1;

  // 1. Diagnostic-driven quick fixes (e.g. removing stray '.' from `Unexpected '.'`)
  let dpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let dlSlot: ptr<i32> = alloc(4) as ptr<i32>;
  if (lspCoreGetFileDiags(fileId, dpSlot, dlSlot)) {
    let dp: usize = dpSlot[0];
    let dl: i32 = dlSlot[0];
    let pos: i32 = 0;
    while (pos < dl) {
      let lineEnd: i32 = pos;
      while (lineEnd < dl && (load<u8>(dp + (lineEnd as usize)) as i32) != 10) lineEnd += 1;
      // Parse `L1:C1-L2:C2: ...`
      let sl: i32 = 0;
      let sc: i32 = 0;
      let el: i32 = 0;
      let ec: i32 = 0;
      let p: i32 = pos;
      while (p < lineEnd && (load<u8>(dp + (p as usize)) as i32) >= 48 && (load<u8>(dp + (p as usize)) as i32) <= 57) {
        sl = sl * 10 + ((load<u8>(dp + (p as usize)) as i32) - 48); p += 1;
      }
      if (p < lineEnd && (load<u8>(dp + (p as usize)) as i32) == 58) {
        p += 1;
        while (p < lineEnd && (load<u8>(dp + (p as usize)) as i32) >= 48 && (load<u8>(dp + (p as usize)) as i32) <= 57) {
          sc = sc * 10 + ((load<u8>(dp + (p as usize)) as i32) - 48); p += 1;
        }
      }
      if (p < lineEnd && (load<u8>(dp + (p as usize)) as i32) == 45) {
        p += 1;
        while (p < lineEnd && (load<u8>(dp + (p as usize)) as i32) >= 48 && (load<u8>(dp + (p as usize)) as i32) <= 57) {
          el = el * 10 + ((load<u8>(dp + (p as usize)) as i32) - 48); p += 1;
        }
        if (p < lineEnd && (load<u8>(dp + (p as usize)) as i32) == 58) {
          p += 1;
          while (p < lineEnd && (load<u8>(dp + (p as usize)) as i32) >= 48 && (load<u8>(dp + (p as usize)) as i32) <= 57) {
            ec = ec * 10 + ((load<u8>(dp + (p as usize)) as i32) - 48); p += 1;
          }
        }
      }
      if (sl >= startLine1 && sl <= endLine1 && sc > 0 && ec > sc) {
        // Check if diagnostic ends with `'.'`
        if (lineEnd - pos >= 4 &&
            (load<u8>(dp + ((lineEnd - 3) as usize)) as i32) == 39 &&
            (load<u8>(dp + ((lineEnd - 2) as usize)) as i32) == 46 &&
            (load<u8>(dp + ((lineEnd - 1) as usize)) as i32) == 39) {
          if (first == 0) bufByte(out, 44);
          first = 0;
          bufStr(out, "{\"title\":\"Remove unexpected '.'\",\"kind\":\"quickfix\",\"line\":"); bufI32(out, sl);
          bufStr(out, ",\"col\":"); bufI32(out, sc);
          bufStr(out, ",\"endLine\":"); bufI32(out, el if el > 0 else sl);
          bufStr(out, ",\"endCol\":"); bufI32(out, ec);
          bufStr(out, ",\"newText\":\"\"}");
        }
      }
      pos = lineEnd + 1;
    }
    if (first == 1 && dl > 0) {
      let sp: usize = lspCoreInputPtr(fileId);
      if (sp != 0) {
        let slen: i32 = 0;
        while ((load<u8>(sp + (slen as usize)) as i32) != 0) slen += 1;
        for (let ln: i32 = startLine1; ln <= endLine1; ln++) {
          let ls: i32 = lspCoreLineStartOffset(sp, slen, ln);
          if (ls >= 0 && ls < slen) {
            let le: i32 = ls;
            while (le < slen && (load<u8>(sp + (le as usize)) as i32) != 10 && (load<u8>(sp + (le as usize)) as i32) != 13) le += 1;
            let k: i32 = le - 1;
            while (k >= ls && ((load<u8>(sp + (k as usize)) as i32) == 32 || (load<u8>(sp + (k as usize)) as i32) == 9)) k -= 1;
            if (k >= ls && (load<u8>(sp + (k as usize)) as i32) == 46 && (k == ls || (load<u8>(sp + ((k - 1) as usize)) as i32) != 46)) {
              let dc: i32 = (k - ls) + 1;
              if (first == 0) bufByte(out, 44);
              first = 0;
              bufStr(out, "{\"title\":\"Remove unexpected '.'\",\"kind\":\"quickfix\",\"line\":"); bufI32(out, ln);
              bufStr(out, ",\"col\":"); bufI32(out, dc);
              bufStr(out, ",\"endLine\":"); bufI32(out, ln);
              bufStr(out, ",\"endCol\":"); bufI32(out, dc + 1);
              bufStr(out, ",\"newText\":\"\"}");
              break;
            }
          }
        }
      }
    }
  }

  // 2. Type-inference quick fixes from inlayHints
  let jpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let jlSlot: ptr<i32> = alloc(4) as ptr<i32>;
  if (getBestJsonForFile(fileId, jpSlot, jlSlot)) {
    let jp: usize = jpSlot[0];
    let jl: i32 = jlSlot[0];
    let bnd: ptr<i32> = alloc(8) as ptr<i32>;
    if (jsonFindTopArray(jp, jl, "inlayHints" as ptr<u8>, 10, bnd, (bnd as usize + 4) as ptr<i32>)) {
      let arrE: i32 = bnd[1];
      let i: i32 = jsonSkipWs(jp, arrE, bnd[0] + 1);
      let lbl: JsonSpan = (alloc(sizeof(JsonSpan))) as JsonSpan;
      while (i < arrE) {
        i = jsonSkipWs(jp, arrE, i);
        if (i >= arrE || (load<u8>(jp + (i as usize)) as i32) == 93) break;
        if ((load<u8>(jp + (i as usize)) as i32) == 44) { i += 1; continue; }
        if ((load<u8>(jp + (i as usize)) as i32) != 123) break;
        let oe: i32 = jsonSkipValue(jp, arrE, i);
        let hl: i32 = jsonObjGetInt(jp, oe, i, "line" as ptr<u8>, 4, 1);
        let hc: i32 = jsonObjGetInt(jp, oe, i, "col" as ptr<u8>, 3, 1);
        if (hl >= startLine1 && hl <= endLine1 && jsonObjGetStr(jp, oe, i, "label" as ptr<u8>, 5, lbl) && lbl.len > 0) {
          if (first == 0) bufByte(out, 44);
          first = 0;
          let title: usize = bufNew(96);
          bufStr(title, "Add explicit type ");
          bufBytes(title, lbl.ptr as ptr<u8>, lbl.len);
          bufStr(out, "{\"title\":");
          lspCoreBufJsonBytes(out, (title as Buf).data as usize, bufLen(title));
          bufStr(out, ",\"kind\":\"quickfix\",\"line\":"); bufI32(out, hl);
          bufStr(out, ",\"col\":"); bufI32(out, hc);
          bufStr(out, ",\"newText\":"); lspCoreBufJsonBytes(out, lbl.ptr, lbl.len);
          bufByte(out, 125);
        }
        i = oe;
      }
    }
  }
  bufStr(out, "]\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

export function lspCoreSemanticTokens(fileId: i32): i32 {
  let jpSlot: ptr<usize> = alloc(8) as ptr<usize>;
  let jlSlot: ptr<i32> = alloc(4) as ptr<i32>;
  let out: usize = bufNew(2048);
  bufStr(out, "{\"data\":");
  let wrote: bool = false;
  if (getBestJsonForFile(fileId, jpSlot, jlSlot)) {
    let jp: usize = jpSlot[0];
    let jl: i32 = jlSlot[0];
    let bnd: ptr<i32> = alloc(8) as ptr<i32>;
    if (jsonFindTopArray(jp, jl, "semanticTokens" as ptr<u8>, 14, bnd, (bnd as usize + 4) as ptr<i32>)) {
      bufBytes(out, (jp + (bnd[0] as usize)) as ptr<u8>, bnd[1] - bnd[0]);
      wrote = true;
    }
  }
  if (!wrote) bufStr(out, "[]");
  bufStr(out, "}\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}

export function lspCoreFindIdentRefs(arena: usize, root: i32, srcBuf: usize, wordPtr: usize, wordLen: i32): i32 {
  let out: usize = bufNew(1024);
  bufByte(out, 91); // '['
  if (arena != 0 && root >= 0 && wordLen > 0) {
    let cgPtr: usize = cgNew(arena, root);
    if (cgPtr != 0) {
      let rStarts: ptr<i32> = alloc(128 * 4) as ptr<i32>;
      let rEnds: ptr<i32> = alloc(128 * 4) as ptr<i32>;
      let rCnt: i32 = cgFindIdentRefs(cgPtr, wordPtr, wordLen, rStarts, rEnds, 128);
      let rlAddr: usize = alloc(8);
      let rlPtr: ptr<i32> = rlAddr as ptr<i32>;
      let rcPtr: ptr<i32> = (rlAddr + 4) as ptr<i32>;
      for (let ri: i32 = 0; ri < rCnt; ri++) {
        if (ri > 0) bufByte(out, 44);
        lspCoreLineCol(srcBuf, rStarts[ri], rlPtr, rcPtr);
        let rcEnd: i32 = rcPtr[0] + (rEnds[ri] - rStarts[ri]);
        bufStr(out, "{\"line\":"); bufI32(out, rlPtr[0]);
        bufStr(out, ",\"col\":"); bufI32(out, rcPtr[0]);
        bufStr(out, ",\"endCol\":"); bufI32(out, rcEnd);
        bufByte(out, 125);
      }
    }
  }
  bufStr(out, "]\n");
  host_print((out as Buf).data as usize, bufLen(out));
  return 0;
}
