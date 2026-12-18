// SPDX-License-Identifier: AGPL-3.0-or-later
// Closed-Loop LSP Quickfix Synthesis & Structural Validation (WASM32 + x86-64 ELF64).
// Pure GC-free SoA arena implementation using std/alloc/arena and std/text/buf.

import { stdAlloc, stdArenaMark, stdArenaReset, stdSliceEq } from "../std/alloc/arena";
import {
  StdBuf as Buf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
} from "../std/text/buf";

export enum ClosedLoopDiagKind {
  Other = 0,
  MissingDelim = 1001,
  DefNaming = 1003,
  UsageNaming = 1004,
  PkgNaming = 1005,
  UnresolvedScalar = 2002,
  InvertedMult = 3004,
}

// SoA arena storing candidate quickfix edits
export struct ClosedLoopPatch {
  count: i32;
  cap: i32;
  titlePtr: ptr<usize>;
  titleLen: ptr<i32>;
  startOff: ptr<i32>;
  endOff: ptr<i32>;
  newTextPtr: ptr<usize>;
  newTextLen: ptr<i32>;
  verified: ptr<i32>;
}

@inline
function isWs(c: i32): bool {
  return c == 32 || c == 9 || c == 10 || c == 13;
}

@inline
function isDigit(c: i32): bool {
  return c >= 48 && c <= 57;
}

@inline
function isUpperAscii(c: i32): bool {
  return c >= 65 && c <= 90;
}

@inline
function isLowerAscii(c: i32): bool {
  return c >= 97 && c <= 122;
}

@inline
function isIdentStart(c: i32): bool {
  return isUpperAscii(c) || isLowerAscii(c) || c == 95;
}

@inline
function isIdentChar(c: i32): bool {
  return isIdentStart(c) || isDigit(c);
}

@inline
function clampI32(v: i32, lo: i32, hi: i32): i32 {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

@unsafe
function copyBytesLoop(dst: usize, src: usize, len: i32): void {
  if (dst == 0 || src == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

@unsafe
function allocCopyBytes(src: usize, len: i32): usize {
  let n: i32 = len if len > 0 else 0;
  let dst: usize = stdAlloc(n + 1);
  if (n > 0 && src != 0) copyBytesLoop(dst, src, n);
  store<u8>(dst + (n as usize), 0u8);
  return dst;
}

@unsafe
export function closedLoopArenaNew(initCap: i32): usize {
  let cap: i32 = initCap if initCap > 4 else 8;
  let ap: usize = stdAlloc(sizeof(ClosedLoopPatch));
  let p: ClosedLoopPatch = ap as ClosedLoopPatch;
  p.count = 0;
  p.cap = cap;
  p.titlePtr = stdAlloc(cap * sizeof(usize)) as ptr<usize>;
  p.titleLen = stdAlloc(cap * 4) as ptr<i32>;
  p.startOff = stdAlloc(cap * 4) as ptr<i32>;
  p.endOff = stdAlloc(cap * 4) as ptr<i32>;
  p.newTextPtr = stdAlloc(cap * sizeof(usize)) as ptr<usize>;
  p.newTextLen = stdAlloc(cap * 4) as ptr<i32>;
  p.verified = stdAlloc(cap * 4) as ptr<i32>;
  return ap;
}

@unsafe
function closedLoopArenaGrow(p: ClosedLoopPatch): void {
  let nc: i32 = p.cap * 2 if p.cap > 0 else 8;
  let nTitlePtr: ptr<usize> = stdAlloc(nc * sizeof(usize)) as ptr<usize>;
  let nTitleLen: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nStartOff: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nEndOff: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nNewPtr: ptr<usize> = stdAlloc(nc * sizeof(usize)) as ptr<usize>;
  let nNewLen: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  let nVer: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
  for (let i: i32 = 0; i < p.count; i += 1) {
    nTitlePtr[i] = p.titlePtr[i];
    nTitleLen[i] = p.titleLen[i];
    nStartOff[i] = p.startOff[i];
    nEndOff[i] = p.endOff[i];
    nNewPtr[i] = p.newTextPtr[i];
    nNewLen[i] = p.newTextLen[i];
    nVer[i] = p.verified[i];
  }
  p.titlePtr = nTitlePtr;
  p.titleLen = nTitleLen;
  p.startOff = nStartOff;
  p.endOff = nEndOff;
  p.newTextPtr = nNewPtr;
  p.newTextLen = nNewLen;
  p.verified = nVer;
  p.cap = nc;
}

@unsafe
function closedLoopHasDuplicate(
  p: ClosedLoopPatch,
  startOff: i32,
  endOff: i32,
  newTextPtr: usize,
  newTextLen: i32
): bool {
  for (let i: i32 = 0; i < p.count; i += 1) {
    if (p.startOff[i] == startOff && p.endOff[i] == endOff && p.newTextLen[i] == newTextLen) {
      if (newTextLen == 0 || stdSliceEq(p.newTextPtr[i], newTextLen, newTextPtr, newTextLen)) {
        return true;
      }
    }
  }
  return false;
}

@unsafe
function checkDelimScan(buf: usize, len: i32, allowPositiveBraceSlack: bool, outOpenB: ptr<i32>, outCloseB: ptr<i32>): bool {
  let openBrace: i32 = 0;
  let closeBrace: i32 = 0;
  let openParen: i32 = 0;
  let openBrack: i32 = 0;
  let i: i32 = 0;
  while (i < len) {
    let c: i32 = load<u8>(buf + (i as usize)) as i32;
    if (c == 47 && i + 1 < len) {
      let c1: i32 = load<u8>(buf + ((i + 1) as usize)) as i32;
      if (c1 == 47) {
        i += 2;
        while (i < len && (load<u8>(buf + (i as usize)) as i32) != 10) i += 1;
        continue;
      }
      if (c1 == 42) {
        i += 2;
        let closedCmt: bool = false;
        while (i + 1 < len) {
          if ((load<u8>(buf + (i as usize)) as i32) == 42 && (load<u8>(buf + ((i + 1) as usize)) as i32) == 47) {
            i += 2;
            closedCmt = true;
            break;
          }
          i += 1;
        }
        if (!closedCmt) return false;
        continue;
      }
    }
    if (c == 34 || c == 39) {
      let q: i32 = c;
      i += 1;
      let closedStr: bool = false;
      while (i < len) {
        let sc: i32 = load<u8>(buf + (i as usize)) as i32;
        if (sc == 92 && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sc == q) {
          i += 1;
          closedStr = true;
          break;
        }
        if (q == 34 && sc == 10) return false;
        i += 1;
      }
      if (!closedStr) return false;
      continue;
    }
    if (c == 123) openBrace += 1;
    else if (c == 125) {
      closeBrace += 1;
      if (closeBrace > openBrace) return false;
    } else if (c == 40) openParen += 1;
    else if (c == 41) {
      openParen -= 1;
      if (openParen < 0) return false;
    } else if (c == 91) openBrack += 1;
    else if (c == 93) {
      openBrack -= 1;
      if (openBrack < 0) return false;
    }
    i += 1;
  }
  if ((outOpenB as usize) != 0) outOpenB[0] = openBrace;
  if ((outCloseB as usize) != 0) outCloseB[0] = closeBrace;
  if (openParen != 0 || openBrack != 0) return false;
  if (!allowPositiveBraceSlack && openBrace != closeBrace) return false;
  return true;
}

@unsafe
function countBraces(srcPtr: usize, srcLen: i32, outOpen: ptr<i32>, outClose: ptr<i32>): void {
  let ob: i32 = 0;
  let cb: i32 = 0;
  let i: i32 = 0;
  while (i < srcLen) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c == 47 && i + 1 < srcLen) {
      let c1: i32 = load<u8>(srcPtr + ((i + 1) as usize)) as i32;
      if (c1 == 47) {
        i += 2;
        while (i < srcLen && (load<u8>(srcPtr + (i as usize)) as i32) != 10) i += 1;
        continue;
      }
      if (c1 == 42) {
        i += 2;
        while (i + 1 < srcLen) {
          if ((load<u8>(srcPtr + (i as usize)) as i32) == 42 && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 47) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
    }
    if (c == 34 || c == 39) {
      let q: i32 = c;
      i += 1;
      while (i < srcLen) {
        let sc: i32 = load<u8>(srcPtr + (i as usize)) as i32;
        if (sc == 92 && i + 1 < srcLen) { i += 2; continue; }
        i += 1;
        if (sc == q) break;
      }
      continue;
    }
    if (c == 123) ob += 1;
    else if (c == 125) cb += 1;
    i += 1;
  }
  outOpen[0] = ob;
  outClose[0] = cb;
}

@unsafe
function isOffsetInsideCommentOrString(srcPtr: usize, srcLen: i32, off: i32): bool {
  let i: i32 = 0;
  while (i < srcLen && i < off) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c == 47 && i + 1 < srcLen) {
      let c1: i32 = load<u8>(srcPtr + ((i + 1) as usize)) as i32;
      if (c1 == 47) {
        i += 2;
        while (i < srcLen && (load<u8>(srcPtr + (i as usize)) as i32) != 10) {
          if (i == off) return true;
          i += 1;
        }
        if (off < i) return true;
        continue;
      }
      if (c1 == 42) {
        let startC: i32 = i;
        i += 2;
        while (i + 1 < srcLen) {
          if ((load<u8>(srcPtr + (i as usize)) as i32) == 42 && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 47) {
            i += 2;
            break;
          }
          i += 1;
        }
        if (off > startC && off < i) return true;
        continue;
      }
    }
    if (c == 34 || c == 39) {
      let q: i32 = c;
      let startS: i32 = i;
      i += 1;
      while (i < srcLen) {
        let sc: i32 = load<u8>(srcPtr + (i as usize)) as i32;
        if (sc == 92 && i + 1 < srcLen) {
          if (off == i + 1) return true;
          i += 2;
          continue;
        }
        i += 1;
        if (sc == q) break;
      }
      if (off > startS && off < i) return true;
      continue;
    }
    i += 1;
  }
  return false;
}

@unsafe
export function closedLoopValidatePatch(
  srcPtr: usize,
  srcLen: i32,
  diagCode: i32,
  startOff: i32,
  endOff: i32,
  newTextPtr: usize,
  newTextLen: i32
): i32 {
  if (srcPtr == 0 || srcLen <= 0 || newTextPtr == 0 || newTextLen < 0) return 0;
  if (startOff < 0 || endOff < startOff || endOff > srcLen) return 0;

  let spanLen: i32 = endOff - startOff;
  if (spanLen == newTextLen && (newTextLen == 0 || stdSliceEq(srcPtr + (startOff as usize), spanLen, newTextPtr, newTextLen))) {
    return 0;
  }

  // Ensure edit does not split inside a comment or string literal
  if (isOffsetInsideCommentOrString(srcPtr, srcLen, startOff)) return 0;

  // For identifier renames, verify resulting token boundaries remain clean
  if (diagCode == 1003 || diagCode == 1004 || diagCode == 1005) {
    if (newTextLen <= 0) return 0;
    if (!isIdentStart(load<u8>(newTextPtr) as i32)) return 0;
    for (let k: i32 = 1; k < newTextLen; k += 1) {
      if (!isIdentChar(load<u8>(newTextPtr + (k as usize)) as i32)) return 0;
    }
    if (startOff > 0 && isIdentChar(load<u8>(srcPtr + ((startOff - 1) as usize)) as i32)) return 0;
    if (endOff < srcLen && isIdentChar(load<u8>(srcPtr + (endOff as usize)) as i32)) return 0;
  }

  // For semicolon insertion, avoid creating duplicate `;;`
  if (diagCode == 1001 && newTextLen == 1 && (load<u8>(newTextPtr) as i32) == 59) {
    if (startOff > 0 && (load<u8>(srcPtr + ((startOff - 1) as usize)) as i32) == 59) return 0;
    let nx: i32 = endOff;
    while (nx < srcLen && isWs(load<u8>(srcPtr + (nx as usize)) as i32)) nx += 1;
    if (nx < srcLen && (load<u8>(srcPtr + (nx as usize)) as i32) == 59) return 0;
  }

  let mark: usize = stdArenaMark();
  let outLen: i32 = srcLen - spanLen + newTextLen;
  let patched: usize = stdAlloc(outLen + 1);
  copyBytesLoop(patched, srcPtr, startOff);
  copyBytesLoop(patched + (startOff as usize), newTextPtr, newTextLen);
  copyBytesLoop(patched + ((startOff + newTextLen) as usize), srcPtr + (endOff as usize), srcLen - endOff);
  store<u8>(patched + (outLen as usize), 0u8);

  let origOpenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let origCloseBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  countBraces(srcPtr, srcLen, origOpenBox, origCloseBox);

  let newOpenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let newCloseBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let delimOk: bool = checkDelimScan(patched, outLen, true, newOpenBox, newCloseBox);

  if (delimOk) {
    if (diagCode == 1001 && newTextLen == 1 && (load<u8>(newTextPtr) as i32) == 125) {
      let origSlack: i32 = origOpenBox[0] - origCloseBox[0];
      let newSlack: i32 = newOpenBox[0] - newCloseBox[0];
      if (newSlack != origSlack - 1 || newSlack < 0) delimOk = false;
    } else if (diagCode != 1001) {
      if (newOpenBox[0] != origOpenBox[0] || newCloseBox[0] != origCloseBox[0]) delimOk = false;
    }
  }

  stdArenaReset(mark);
  return 1 if delimOk else 0;
}

@unsafe
function closedLoopPushPatch(
  ap: usize,
  srcPtr: usize,
  srcLen: i32,
  diagCode: i32,
  titlePtr: usize,
  titleLen: i32,
  startOff: i32,
  endOff: i32,
  newTextPtr: usize,
  newTextLen: i32
): i32 {
  let p: ClosedLoopPatch = ap as ClosedLoopPatch;
  if (closedLoopHasDuplicate(p, startOff, endOff, newTextPtr, newTextLen)) return 0;
  let ok: i32 = closedLoopValidatePatch(srcPtr, srcLen, diagCode, startOff, endOff, newTextPtr, newTextLen);
  if (ok == 0) return 0;

  if (p.count >= p.cap) closedLoopArenaGrow(p);
  let idx: i32 = p.count;
  p.titlePtr[idx] = allocCopyBytes(titlePtr, titleLen);
  p.titleLen[idx] = titleLen;
  p.startOff[idx] = startOff;
  p.endOff[idx] = endOff;
  p.newTextPtr[idx] = allocCopyBytes(newTextPtr, newTextLen);
  p.newTextLen[idx] = newTextLen;
  p.verified[idx] = ok;
  p.count = idx + 1;
  return 1;
}

function isSysmlDeclPrefixKw(p: usize, len: i32): bool {
  if (len <= 0) return false;
  return (
    stdSliceEq(p, len, "package" as usize, 7) ||
    stdSliceEq(p, len, "library" as usize, 7) ||
    stdSliceEq(p, len, "standard" as usize, 8) ||
    stdSliceEq(p, len, "private" as usize, 7) ||
    stdSliceEq(p, len, "public" as usize, 6) ||
    stdSliceEq(p, len, "protected" as usize, 9) ||
    stdSliceEq(p, len, "abstract" as usize, 8) ||
    stdSliceEq(p, len, "variation" as usize, 9) ||
    stdSliceEq(p, len, "variant" as usize, 7) ||
    stdSliceEq(p, len, "individual" as usize, 10) ||
    stdSliceEq(p, len, "readonly" as usize, 8) ||
    stdSliceEq(p, len, "derived" as usize, 7) ||
    stdSliceEq(p, len, "end" as usize, 3) ||
    stdSliceEq(p, len, "ref" as usize, 3) ||
    stdSliceEq(p, len, "in" as usize, 2) ||
    stdSliceEq(p, len, "out" as usize, 3) ||
    stdSliceEq(p, len, "inout" as usize, 5) ||
    stdSliceEq(p, len, "return" as usize, 6) ||
    stdSliceEq(p, len, "def" as usize, 3) ||
    stdSliceEq(p, len, "part" as usize, 4) ||
    stdSliceEq(p, len, "port" as usize, 4) ||
    stdSliceEq(p, len, "attribute" as usize, 9) ||
    stdSliceEq(p, len, "action" as usize, 6) ||
    stdSliceEq(p, len, "state" as usize, 5) ||
    stdSliceEq(p, len, "requirement" as usize, 11) ||
    stdSliceEq(p, len, "constraint" as usize, 10) ||
    stdSliceEq(p, len, "calc" as usize, 4) ||
    stdSliceEq(p, len, "item" as usize, 4) ||
    stdSliceEq(p, len, "connection" as usize, 10) ||
    stdSliceEq(p, len, "interface" as usize, 9) ||
    stdSliceEq(p, len, "allocation" as usize, 10) ||
    stdSliceEq(p, len, "flow" as usize, 4) ||
    stdSliceEq(p, len, "occurrence" as usize, 10) ||
    stdSliceEq(p, len, "enum" as usize, 4) ||
    stdSliceEq(p, len, "datatype" as usize, 8) ||
    stdSliceEq(p, len, "class" as usize, 5) ||
    stdSliceEq(p, len, "struct" as usize, 6) ||
    stdSliceEq(p, len, "assoc" as usize, 5) ||
    stdSliceEq(p, len, "behavior" as usize, 8) ||
    stdSliceEq(p, len, "function" as usize, 8) ||
    stdSliceEq(p, len, "feature" as usize, 7) ||
    stdSliceEq(p, len, "step" as usize, 4) ||
    stdSliceEq(p, len, "expr" as usize, 4) ||
    stdSliceEq(p, len, "predicate" as usize, 9) ||
    stdSliceEq(p, len, "metadata" as usize, 8) ||
    stdSliceEq(p, len, "view" as usize, 4) ||
    stdSliceEq(p, len, "viewpoint" as usize, 9) ||
    stdSliceEq(p, len, "rendering" as usize, 9) ||
    stdSliceEq(p, len, "concern" as usize, 7) ||
    stdSliceEq(p, len, "stakeholder" as usize, 11) ||
    stdSliceEq(p, len, "use" as usize, 3) ||
    stdSliceEq(p, len, "case" as usize, 4) ||
    stdSliceEq(p, len, "analysis" as usize, 8) ||
    stdSliceEq(p, len, "verification" as usize, 12) ||
    stdSliceEq(p, len, "subject" as usize, 7) ||
    stdSliceEq(p, len, "actor" as usize, 5) ||
    stdSliceEq(p, len, "objective" as usize, 9) ||
    stdSliceEq(p, len, "alias" as usize, 5) ||
    stdSliceEq(p, len, "assert" as usize, 6) ||
    stdSliceEq(p, len, "require" as usize, 7) ||
    stdSliceEq(p, len, "assume" as usize, 6) ||
    stdSliceEq(p, len, "perform" as usize, 7) ||
    stdSliceEq(p, len, "exhibit" as usize, 7) ||
    stdSliceEq(p, len, "include" as usize, 7)
  );
}

@unsafe
function isSysmlStmtStartKw(p: usize, len: i32): bool {
  if (isSysmlDeclPrefixKw(p, len)) return true;
  return (
    stdSliceEq(p, len, "import" as usize, 6) ||
    stdSliceEq(p, len, "doc" as usize, 3) ||
    stdSliceEq(p, len, "comment" as usize, 7) ||
    stdSliceEq(p, len, "satisfy" as usize, 7) ||
    stdSliceEq(p, len, "verify" as usize, 6) ||
    stdSliceEq(p, len, "bind" as usize, 4) ||
    stdSliceEq(p, len, "connect" as usize, 7) ||
    stdSliceEq(p, len, "allocate" as usize, 8) ||
    stdSliceEq(p, len, "first" as usize, 5) ||
    stdSliceEq(p, len, "then" as usize, 4) ||
    stdSliceEq(p, len, "transition" as usize, 10) ||
    stdSliceEq(p, len, "entry" as usize, 5) ||
    stdSliceEq(p, len, "do" as usize, 2) ||
    stdSliceEq(p, len, "exit" as usize, 4)
  );
}

@unsafe
function findDeclIdentSpan(
  srcPtr: usize,
  srcLen: i32,
  s0: i32,
  e0: i32,
  targetNamePtr: usize,
  targetNameLen: i32,
  outStart: ptr<i32>,
  outEnd: ptr<i32>
): bool {
  let lo: i32 = clampI32(s0, 0, srcLen);
  let hi: i32 = clampI32(e0, lo, srcLen);
  if (hi <= lo) {
    hi = lo;
    while (hi < srcLen) {
      let ch: i32 = load<u8>(srcPtr + (hi as usize)) as i32;
      if (ch == 59 || ch == 123 || ch == 10) break;
      hi += 1;
    }
  }

  // Exact match on whole span
  if (targetNamePtr != 0 && targetNameLen > 0) {
    if (hi - lo == targetNameLen && stdSliceEq(srcPtr + (lo as usize), targetNameLen, targetNamePtr, targetNameLen)) {
      outStart[0] = lo;
      outEnd[0] = hi;
      return true;
    }
  }

  // Scan tokens in declaration header up to `{` or `;` or `:` or `=`
  let i: i32 = lo;
  while (i < hi) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (isWs(c)) { i += 1; continue; }
    if (c == 47 && i + 1 < hi) {
      let c1: i32 = load<u8>(srcPtr + ((i + 1) as usize)) as i32;
      if (c1 == 47) {
        i += 2;
        while (i < hi && (load<u8>(srcPtr + (i as usize)) as i32) != 10) i += 1;
        continue;
      }
      if (c1 == 42) {
        i += 2;
        while (i + 1 < hi) {
          if ((load<u8>(srcPtr + (i as usize)) as i32) == 42 && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 47) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
    }
    // Skip short name `<...>`
    if (c == 60) {
      i += 1;
      while (i < hi && (load<u8>(srcPtr + (i as usize)) as i32) != 62) i += 1;
      if (i < hi) i += 1;
      continue;
    }
    // Stop at body or typing/value delimiters when finding declared name
    if (c == 123 || c == 59 || c == 58 || c == 61 || c == 91) break;
    if (isIdentStart(c)) {
      let ts: i32 = i;
      i += 1;
      while (i < hi && isIdentChar(load<u8>(srcPtr + (i as usize)) as i32)) i += 1;
      let tl: i32 = i - ts;
      if (targetNamePtr != 0 && targetNameLen > 0) {
        if (tl == targetNameLen && stdSliceEq(srcPtr + (ts as usize), tl, targetNamePtr, targetNameLen)) {
          outStart[0] = ts;
          outEnd[0] = i;
          return true;
        }
      } else if (!isSysmlDeclPrefixKw(srcPtr + (ts as usize), tl)) {
        outStart[0] = ts;
        outEnd[0] = i;
        return true;
      }
      continue;
    }
    i += 1;
  }

  // Fallback search for targetName anywhere in [lo, hi)
  if (targetNamePtr != 0 && targetNameLen > 0) {
    let k: i32 = lo;
    while (k + targetNameLen <= hi) {
      let prevOk: bool = k == 0 || !isIdentChar(load<u8>(srcPtr + ((k - 1) as usize)) as i32);
      let nextOk: bool = k + targetNameLen >= srcLen || !isIdentChar(load<u8>(srcPtr + ((k + targetNameLen) as usize)) as i32);
      if (prevOk && nextOk && stdSliceEq(srcPtr + (k as usize), targetNameLen, targetNamePtr, targetNameLen)) {
        outStart[0] = k;
        outEnd[0] = k + targetNameLen;
        return true;
      }
      k += 1;
    }
  }
  return false;
}

@unsafe
function suggestNamingFix(
  ap: usize,
  srcPtr: usize,
  srcLen: i32,
  diagCode: i32,
  startOff: i32,
  endOff: i32,
  targetNamePtr: usize,
  targetNameLen: i32
): void {
  let idStartBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let idEndBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  if (!findDeclIdentSpan(srcPtr, srcLen, startOff, endOff, targetNamePtr, targetNameLen, idStartBox, idEndBox)) {
    return;
  }
  let idStart: i32 = idStartBox[0];
  let idEnd: i32 = idEndBox[0];
  let idLen: i32 = idEnd - idStart;
  if (idLen <= 0) return;

  let c0: i32 = load<u8>(srcPtr + (idStart as usize)) as i32;
  let wantUpper: bool = diagCode == 1003 || diagCode == 1005;
  if (wantUpper && !isLowerAscii(c0)) return;
  if (!wantUpper && !isUpperAscii(c0)) return;

  let newBuf: usize = allocCopyBytes(srcPtr + (idStart as usize), idLen);
  store<u8>(newBuf, ((c0 - 32) if wantUpper else (c0 + 32)) as u8);

  let titleB: StdBuf = stdBufNew(64);
  if (diagCode == 1003) stdBufStr(titleB, "Capitalize definition name to '" as ptr<u8>);
  else if (diagCode == 1005) stdBufStr(titleB, "Capitalize package name to '" as ptr<u8>);
  else stdBufStr(titleB, "Lowercase usage name to '" as ptr<u8>);
  stdBufSlice(titleB, newBuf, idLen);
  stdBufByte(titleB, 39);

  closedLoopPushPatch(
    ap,
    srcPtr,
    srcLen,
    diagCode,
    stdBufDataPtr(titleB),
    stdBufLen(titleB),
    idStart,
    idEnd,
    newBuf,
    idLen
  );
}

@unsafe
function parseUnsignedDigits(p: usize, len: i32, outVal: ptr<i32>): bool {
  if (p == 0 || len <= 0) return false;
  let acc: i64 = 0;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (!isDigit(c)) return false;
    acc = acc * (10i64) + ((c - 48) as i64);
    if (acc > (2147483647i64)) return false;
  }
  outVal[0] = acc as i32;
  return true;
}

@unsafe
function suggestMultiplicityFix(
  ap: usize,
  srcPtr: usize,
  srcLen: i32,
  startOff: i32,
  endOff: i32
): void {
  let lo: i32 = clampI32(startOff, 0, srcLen);
  let hi: i32 = clampI32(endOff, lo, srcLen);
  if (hi <= lo) {
    hi = lo;
    while (hi < srcLen) {
      let ch: i32 = load<u8>(srcPtr + (hi as usize)) as i32;
      if (ch == 59 || ch == 123 || ch == 10) break;
      hi += 1;
    }
  }

  let lBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let rBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let i: i32 = lo;
  while (i < hi) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c == 34 || c == 39) {
      let q: i32 = c;
      i += 1;
      while (i < hi) {
        let sc: i32 = load<u8>(srcPtr + (i as usize)) as i32;
        if (sc == 92 && i + 1 < hi) { i += 2; continue; }
        i += 1;
        if (sc == q) break;
      }
      continue;
    }
    if (c == 91) {
      let bOpen: i32 = i;
      let bClose: i32 = -1;
      let dots: i32 = -1;
      let j: i32 = bOpen + 1;
      while (j < hi) {
        let cj: i32 = load<u8>(srcPtr + (j as usize)) as i32;
        if (cj == 46 && j + 1 < hi && (load<u8>(srcPtr + ((j + 1) as usize)) as i32) == 46) {
          if (dots < 0) dots = j;
          j += 2;
          continue;
        }
        if (cj == 93) {
          bClose = j;
          break;
        }
        if (cj == 59 || cj == 123 || cj == 125) break;
        j += 1;
      }
      if (dots > bOpen && bClose > dots + 1) {
        let ls: i32 = bOpen + 1;
        let le: i32 = dots;
        while (ls < le && isWs(load<u8>(srcPtr + (ls as usize)) as i32)) ls += 1;
        while (le > ls && isWs(load<u8>(srcPtr + ((le - 1) as usize)) as i32)) le -= 1;

        let rs: i32 = dots + 2;
        let re: i32 = bClose;
        while (rs < re && isWs(load<u8>(srcPtr + (rs as usize)) as i32)) rs += 1;
        while (re > rs && isWs(load<u8>(srcPtr + ((re - 1) as usize)) as i32)) re -= 1;

        let lLen: i32 = le - ls;
        let rLen: i32 = re - rs;
        if (lLen > 0 && rLen > 0) {
          let lIsInt: bool = parseUnsignedDigits(srcPtr + (ls as usize), lLen, lBox);
          let rIsInt: bool = parseUnsignedDigits(srcPtr + (rs as usize), rLen, rBox);
          let lIsStar: bool = lLen == 1 && (load<u8>(srcPtr + (ls as usize)) as i32) == 42;
          let rIsStar: bool = rLen == 1 && (load<u8>(srcPtr + (rs as usize)) as i32) == 42;
          let inverted: bool = false;
          if (lIsInt && rIsInt) {
            inverted = lBox[0] > rBox[0];
          } else if (lIsStar && !rIsStar) {
            inverted = true;
          } else if (!rIsStar && !stdSliceEq(srcPtr + (ls as usize), lLen, srcPtr + (rs as usize), rLen)) {
            inverted = true;
          }
          if (inverted) {
            let newB: StdBuf = stdBufNew(lLen + rLen + 4);
            stdBufSlice(newB, srcPtr + (rs as usize), rLen);
            stdBufStr(newB, ".." as ptr<u8>);
            stdBufSlice(newB, srcPtr + (ls as usize), lLen);

            let titleB: StdBuf = stdBufNew(64);
            stdBufStr(titleB, "Swap multiplicity bounds to [" as ptr<u8>);
            stdBufSlice(titleB, stdBufDataPtr(newB), stdBufLen(newB));
            stdBufByte(titleB, 93);

            closedLoopPushPatch(
              ap,
              srcPtr,
              srcLen,
              3004,
              stdBufDataPtr(titleB),
              stdBufLen(titleB),
              ls,
              re,
              stdBufDataPtr(newB),
              stdBufLen(newB)
            );
            return;
          }
        }
      }
    }
    i += 1;
  }
}

@inline
function canEndStatementByte(c: i32): bool {
  return isIdentChar(c) || c == 41 || c == 93 || c == 34 || c == 39;
}

@unsafe
function skipWsAndCommentsBack(srcPtr: usize, pos: i32): i32 {
  let i: i32 = pos;
  while (i > 0) {
    let c: i32 = load<u8>(srcPtr + ((i - 1) as usize)) as i32;
    if (isWs(c)) {
      i -= 1;
      continue;
    }
    if (c == 47 && i >= 2 && (load<u8>(srcPtr + ((i - 2) as usize)) as i32) == 42) {
      let j: i32 = i - 2;
      while (j >= 2) {
        if ((load<u8>(srcPtr + ((j - 2) as usize)) as i32) == 47 && (load<u8>(srcPtr + ((j - 1) as usize)) as i32) == 42) {
          i = j - 2;
          break;
        }
        j -= 1;
      }
      if (j < 2) break;
      continue;
    }
    break;
  }
  return i;
}

@unsafe
function suggestMissingDelimFix(
  ap: usize,
  srcPtr: usize,
  srcLen: i32,
  startOff: i32,
  endOff: i32
): void {
  let s0: i32 = clampI32(startOff, 0, srcLen);
  let e0: i32 = clampI32(endOff, s0, srcLen);

  let obBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let cbBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  countBraces(srcPtr, srcLen, obBox, cbBox);
  let braceSlack: i32 = obBox[0] - cbBox[0];

  // 1. Check token before s0 for missing ';' on previous statement
  let prevEnd: i32 = skipWsAndCommentsBack(srcPtr, s0);
  if (prevEnd > 0) {
    let prevCh: i32 = load<u8>(srcPtr + ((prevEnd - 1) as usize)) as i32;
    if (canEndStatementByte(prevCh)) {
      let hasNewlineBetween: bool = false;
      for (let k: i32 = prevEnd; k < s0; k += 1) {
        if ((load<u8>(srcPtr + (k as usize)) as i32) == 10) {
          hasNewlineBetween = true;
          break;
        }
      }
      let nx: i32 = s0;
      while (nx < srcLen && isWs(load<u8>(srcPtr + (nx as usize)) as i32)) nx += 1;
      let atCloseBrace: bool = nx < srcLen && (load<u8>(srcPtr + (nx as usize)) as i32) == 125;
      let atStmtKw: bool = false;
      if (nx < srcLen && isIdentStart(load<u8>(srcPtr + (nx as usize)) as i32)) {
        let te: i32 = nx + 1;
        while (te < srcLen && isIdentChar(load<u8>(srcPtr + (te as usize)) as i32)) te += 1;
        atStmtKw = isSysmlStmtStartKw(srcPtr + (nx as usize), te - nx);
      }
      if (hasNewlineBetween || atCloseBrace || atStmtKw || nx >= srcLen) {
        closedLoopPushPatch(
          ap,
          srcPtr,
          srcLen,
          1001,
          "Insert missing ';'" as usize,
          18,
          prevEnd,
          prevEnd,
          ";" as usize,
          1
        );
      }
    }
  }

  // 2. Scan inside [s0, e0) (or line starting at s0) for statement lacking trailing ';'
  let lineEnd: i32 = s0;
  let limit: i32 = e0 if e0 > s0 else srcLen;
  while (lineEnd < limit) {
    let ch: i32 = load<u8>(srcPtr + (lineEnd as usize)) as i32;
    if (ch == 10 || ch == 125 || ch == 59 || ch == 123) break;
    lineEnd += 1;
  }
  let stmtEnd: i32 = skipWsAndCommentsBack(srcPtr, lineEnd);
  if (stmtEnd > s0) {
    let lastCh: i32 = load<u8>(srcPtr + ((stmtEnd - 1) as usize)) as i32;
    if (canEndStatementByte(lastCh)) {
      let afterStmt: i32 = stmtEnd;
      while (afterStmt < srcLen && isWs(load<u8>(srcPtr + (afterStmt as usize)) as i32)) afterStmt += 1;
      let nextIsDelim: bool = afterStmt < srcLen && (
        (load<u8>(srcPtr + (afterStmt as usize)) as i32) == 59 ||
        (load<u8>(srcPtr + (afterStmt as usize)) as i32) == 123
      );
      if (!nextIsDelim) {
        closedLoopPushPatch(
          ap,
          srcPtr,
          srcLen,
          1001,
          "Insert missing ';'" as usize,
          18,
          stmtEnd,
          stmtEnd,
          ";" as usize,
          1
        );
      }
    }
  }

  // 3. Missing closing '}' when braces are unclosed
  if (braceSlack > 0) {
    let tailNonWs: i32 = skipWsAndCommentsBack(srcPtr, srcLen);
    if (tailNonWs > 0) {
      let tailCh: i32 = load<u8>(srcPtr + ((tailNonWs - 1) as usize)) as i32;
      if (canEndStatementByte(tailCh) && tailNonWs > prevEnd) {
        closedLoopPushPatch(
          ap,
          srcPtr,
          srcLen,
          1001,
          "Insert missing ';'" as usize,
          18,
          tailNonWs,
          tailNonWs,
          ";" as usize,
          1
        );
      }
    }
    closedLoopPushPatch(
      ap,
      srcPtr,
      srcLen,
      1001,
      "Insert missing '}'" as usize,
      18,
      srcLen,
      srcLen,
      "}" as usize,
      1
    );
  }
}

@unsafe
function isScalarValuesTypeName(p: usize, len: i32): bool {
  if (p == 0 || len <= 0) return false;
  return (
    stdSliceEq(p, len, "Real" as usize, 4) ||
    stdSliceEq(p, len, "Integer" as usize, 7) ||
    stdSliceEq(p, len, "Boolean" as usize, 7) ||
    stdSliceEq(p, len, "String" as usize, 6) ||
    stdSliceEq(p, len, "Natural" as usize, 7) ||
    stdSliceEq(p, len, "Positive" as usize, 8) ||
    stdSliceEq(p, len, "Rational" as usize, 8) ||
    stdSliceEq(p, len, "Complex" as usize, 7) ||
    stdSliceEq(p, len, "Number" as usize, 6) ||
    stdSliceEq(p, len, "NumericalValue" as usize, 14) ||
    stdSliceEq(p, len, "ScalarValue" as usize, 11) ||
    stdSliceEq(p, len, "UnlimitedNatural" as usize, 16)
  );
}

@unsafe
function headerHasPackageKw(srcPtr: usize, braceIdx: i32): bool {
  let i: i32 = braceIdx;
  while (i > 0) {
    let c: i32 = load<u8>(srcPtr + ((i - 1) as usize)) as i32;
    if (c == 59 || c == 123 || c == 125) break;
    i -= 1;
  }
  while (i < braceIdx) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (isIdentStart(c)) {
      let ts: i32 = i;
      i += 1;
      while (i < braceIdx && isIdentChar(load<u8>(srcPtr + (i as usize)) as i32)) i += 1;
      if (stdSliceEq(srcPtr + (ts as usize), i - ts, "package" as usize, 7)) return true;
      continue;
    }
    i += 1;
  }
  return false;
}

@unsafe
function sliceContainsScalarImport(srcPtr: usize, lo: i32, hi: i32): bool {
  let needle: usize = "ScalarValues::*" as usize;
  let nLen: i32 = 15;
  let s: i32 = 0 if lo < 0 else lo;
  for (let i: i32 = s; i + nLen <= hi; i += 1) {
    if (stdSliceEq(srcPtr + (i as usize), nLen, needle, nLen)) return true;
  }
  return false;
}

@unsafe
function suggestScalarImportFix(
  ap: usize,
  srcPtr: usize,
  srcLen: i32,
  startOff: i32,
  endOff: i32,
  targetNamePtr: usize,
  targetNameLen: i32
): void {
  let s0: i32 = clampI32(startOff, 0, srcLen);
  let e0: i32 = clampI32(endOff, s0, srcLen);
  if (e0 <= s0) {
    e0 = s0;
    while (e0 < srcLen) {
      let ch: i32 = load<u8>(srcPtr + (e0 as usize)) as i32;
      if (ch == 59 || ch == 123 || ch == 10) break;
      e0 += 1;
    }
  }

  let isScalar: bool = false;
  if (targetNamePtr != 0 && targetNameLen > 0) {
    isScalar = isScalarValuesTypeName(targetNamePtr, targetNameLen);
  } else {
    let k: i32 = s0;
    while (k < e0) {
      let c: i32 = load<u8>(srcPtr + (k as usize)) as i32;
      if (isIdentStart(c)) {
        let ts: i32 = k;
        k += 1;
        while (k < e0 && isIdentChar(load<u8>(srcPtr + (k as usize)) as i32)) k += 1;
        if (isScalarValuesTypeName(srcPtr + (ts as usize), k - ts)) {
          isScalar = true;
          break;
        }
        continue;
      }
      k += 1;
    }
  }
  if (!isScalar) return;

  // Walk [0, s0) tracking open `{` stack to locate enclosing package body
  let maxDepth: i32 = 64;
  let stkOff: ptr<i32> = stdAlloc(maxDepth * 4) as ptr<i32>;
  let stkPkg: ptr<i32> = stdAlloc(maxDepth * 4) as ptr<i32>;
  let sp: i32 = 0;

  let i: i32 = 0;
  while (i < s0) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c == 47 && i + 1 < s0) {
      let c1: i32 = load<u8>(srcPtr + ((i + 1) as usize)) as i32;
      if (c1 == 47) {
        i += 2;
        while (i < s0 && (load<u8>(srcPtr + (i as usize)) as i32) != 10) i += 1;
        continue;
      }
      if (c1 == 42) {
        i += 2;
        while (i + 1 < s0) {
          if ((load<u8>(srcPtr + (i as usize)) as i32) == 42 && (load<u8>(srcPtr + ((i + 1) as usize)) as i32) == 47) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
    }
    if (c == 34 || c == 39) {
      let q: i32 = c;
      i += 1;
      while (i < s0) {
        let sc: i32 = load<u8>(srcPtr + (i as usize)) as i32;
        if (sc == 92 && i + 1 < s0) { i += 2; continue; }
        i += 1;
        if (sc == q) break;
      }
      continue;
    }
    if (c == 123) {
      if (sp < maxDepth) {
        stkOff[sp] = i;
        stkPkg[sp] = 1 if headerHasPackageKw(srcPtr, i) else 0;
        sp += 1;
      }
    } else if (c == 125 && sp > 0) {
      sp -= 1;
    }
    i += 1;
  }

  let pkgBrace: i32 = -1;
  for (let d: i32 = sp - 1; d >= 0; d -= 1) {
    if (stkPkg[d] != 0) {
      pkgBrace = stkOff[d];
      break;
    }
  }
  if (pkgBrace < 0 && sp > 0) pkgBrace = stkOff[sp - 1];

  if (pkgBrace >= 0) {
    if (sliceContainsScalarImport(srcPtr, pkgBrace + 1, s0)) return;
    let insOff: i32 = pkgBrace + 1;
    let editB: StdBuf = stdBufNew(48);
    let pAfter: i32 = insOff;
    let hasNl: bool = false;
    while (pAfter < srcLen) {
      let ch: i32 = load<u8>(srcPtr + (pAfter as usize)) as i32;
      if (ch == 32 || ch == 9) { pAfter += 1; continue; }
      if (ch == 13 || ch == 10) hasNl = true;
      break;
    }
    if (hasNl) {
      // Detect indentation of next line
      let nlPos: i32 = pAfter;
      if (nlPos < srcLen && (load<u8>(srcPtr + (nlPos as usize)) as i32) == 13) nlPos += 1;
      if (nlPos < srcLen && (load<u8>(srcPtr + (nlPos as usize)) as i32) == 10) nlPos += 1;
      let indStart: i32 = nlPos;
      let indEnd: i32 = nlPos;
      while (indEnd < srcLen) {
        let ic: i32 = load<u8>(srcPtr + (indEnd as usize)) as i32;
        if (ic == 32 || ic == 9) indEnd += 1;
        else break;
      }
      stdBufByte(editB, 10);
      if (indEnd > indStart && indEnd - indStart <= 16) {
        stdBufSlice(editB, srcPtr + (indStart as usize), indEnd - indStart);
      } else {
        stdBufStr(editB, "  " as ptr<u8>);
      }
      stdBufStr(editB, "import ScalarValues::*;" as ptr<u8>);
    } else {
      stdBufStr(editB, " import ScalarValues::*;" as ptr<u8>);
      if (insOff < srcLen && !isWs(load<u8>(srcPtr + (insOff as usize)) as i32)) {
        stdBufByte(editB, 32);
      }
    }
    closedLoopPushPatch(
      ap,
      srcPtr,
      srcLen,
      2002,
      "Import ScalarValues::*" as usize,
      22,
      insOff,
      insOff,
      stdBufDataPtr(editB),
      stdBufLen(editB)
    );
    return;
  }

  if (sliceContainsScalarImport(srcPtr, 0, s0)) return;
  closedLoopPushPatch(
    ap,
    srcPtr,
    srcLen,
    2002,
    "Import ScalarValues::*" as usize,
    22,
    0,
    0,
    "import ScalarValues::*;\n" as usize,
    24
  );
}

@unsafe
function emitJsonStr(out: usize, p: usize, len: i32): void {
  stdBufByte(out, 34);
  if (p != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c == 34 || c == 92) {
        stdBufByte(out, 92);
        stdBufByte(out, c);
      } else if (c == 10) {
        stdBufByte(out, 92);
        stdBufByte(out, 110);
      } else if (c == 13) {
        stdBufByte(out, 92);
        stdBufByte(out, 114);
      } else if (c == 9) {
        stdBufByte(out, 92);
        stdBufByte(out, 116);
      } else if (c >= 32) {
        stdBufByte(out, c);
      }
    }
  }
  stdBufByte(out, 34);
}

@unsafe
function emitJsonKey(out: usize, key: ptr<u8>): void {
  stdBufByte(out, 34);
  stdBufStr(out, key);
  stdBufByte(out, 34);
  stdBufByte(out, 58);
}

@unsafe
export function closedLoopSuggestFixes(
  srcPtr: usize,
  srcLen: i32,
  diagCode: i32,
  startOff: i32,
  endOff: i32,
  targetNamePtr: usize,
  targetNameLen: i32,
  out: ptr<Buf>
): i32 {
  let outAddr: usize = out as usize;
  if (outAddr == 0) return 0;
  if (srcPtr == 0 || srcLen <= 0) {
    stdBufStr(outAddr, "[]" as ptr<u8>);
    return 0;
  }

  let ap: usize = closedLoopArenaNew(8);
  let kind: ClosedLoopDiagKind = ClosedLoopDiagKind.Other;
  if (diagCode == 1001) kind = ClosedLoopDiagKind.MissingDelim;
  else if (diagCode == 1003) kind = ClosedLoopDiagKind.DefNaming;
  else if (diagCode == 1004) kind = ClosedLoopDiagKind.UsageNaming;
  else if (diagCode == 1005) kind = ClosedLoopDiagKind.PkgNaming;
  else if (diagCode == 2002) kind = ClosedLoopDiagKind.UnresolvedScalar;
  else if (diagCode == 3004) kind = ClosedLoopDiagKind.InvertedMult;

  switch (kind) {
    DefNaming => {
      suggestNamingFix(ap, srcPtr, srcLen, diagCode, startOff, endOff, targetNamePtr, targetNameLen);
    }
    UsageNaming => {
      suggestNamingFix(ap, srcPtr, srcLen, diagCode, startOff, endOff, targetNamePtr, targetNameLen);
    }
    PkgNaming => {
      suggestNamingFix(ap, srcPtr, srcLen, diagCode, startOff, endOff, targetNamePtr, targetNameLen);
    }
    InvertedMult => {
      suggestMultiplicityFix(ap, srcPtr, srcLen, startOff, endOff);
    }
    MissingDelim => {
      suggestMissingDelimFix(ap, srcPtr, srcLen, startOff, endOff);
    }
    UnresolvedScalar => {
      suggestScalarImportFix(ap, srcPtr, srcLen, startOff, endOff, targetNamePtr, targetNameLen);
    }
    _ => {}
  }

  let p: ClosedLoopPatch = ap as ClosedLoopPatch;
  stdBufByte(outAddr, 91);
  let emitted: i32 = 0;
  for (let i: i32 = 0; i < p.count; i += 1) {
    if (p.verified[i] == 0) continue;
    if (emitted > 0) stdBufByte(outAddr, 44);
    emitted += 1;
    stdBufByte(outAddr, 123);
    emitJsonKey(outAddr, "title" as ptr<u8>);
    emitJsonStr(outAddr, p.titlePtr[i], p.titleLen[i]);
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "start" as ptr<u8>);
    stdBufI32(outAddr, p.startOff[i]);
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "end" as ptr<u8>);
    stdBufI32(outAddr, p.endOff[i]);
    stdBufByte(outAddr, 44);
    emitJsonKey(outAddr, "newText" as ptr<u8>);
    emitJsonStr(outAddr, p.newTextPtr[i], p.newTextLen[i]);
    stdBufByte(outAddr, 125);
  }
  stdBufByte(outAddr, 93);
  return emitted;
}
