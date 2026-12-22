// SPDX-License-Identifier: AGPL-3.0-or-later
// Closed-Loop LSP Quickfix Synthesis & Structural Validation (WASM32 + x86-64 ELF64).
// Pure GC-free SoA arena implementation reusing `@modelscript/std` arena, bytes, ascii, and ByteBuffer.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import {
  isAsciiDigit,
  isAsciiLower,
  isAsciiSpace,
  isAsciiUpper,
} from "@modelscript/std/text/ascii";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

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
export class ClosedLoopPatch {
  count: i32;
  cap: i32;
  titlePtr: usize*;
  titleLen: i32*;
  startOff: i32*;
  endOff: i32*;
  newTextPtr: usize*;
  newTextLen: i32*;
  verified: i32*;
}

@inline
function isIdentStart(c: i32): bool {
  let b = c as u8;
  return isAsciiUpper(b) || isAsciiLower(b) || c == 95;
}

@inline
function isIdentChar(c: i32): bool {
  let b = c as u8;
  return isIdentStart(c) || isAsciiDigit(b);
}

@inline
function clampI32(v: i32, lo: i32, hi: i32): i32 {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function allocCopyBytes(src: usize, len: i32): usize {
  let n: i32 = len if len > 0 else 0;
  let dst: usize = alloc((n + 1) as usize);
  if (n > 0 && src != 0) {
    copyBytes(dst, src, n as usize);
  }
  unsafe {
    store<u8>(dst + (n as usize), 0u8);
  }
  return dst;
}

export function closedLoopArenaNew(initCap: i32): usize {
  let cap: i32 = initCap if initCap > 4 else 8;
  let ap: usize = alloc(sizeof(ClosedLoopPatch) as usize);
  unsafe {
    let p = ap as ClosedLoopPatch;
    p.count = 0;
    p.cap = cap;
    p.titlePtr = alloc((cap as usize) * (sizeof(usize) as usize)) as usize*;
    p.titleLen = alloc((cap as usize) * 4usize) as i32*;
    p.startOff = alloc((cap as usize) * 4usize) as i32*;
    p.endOff = alloc((cap as usize) * 4usize) as i32*;
    p.newTextPtr = alloc((cap as usize) * (sizeof(usize) as usize)) as usize*;
    p.newTextLen = alloc((cap as usize) * 4usize) as i32*;
    p.verified = alloc((cap as usize) * 4usize) as i32*;
  }
  return ap;
}

function closedLoopArenaGrow(p: ClosedLoopPatch): void {
  let nc: i32 = p.cap * 2 if p.cap > 0 else 8;
  unsafe {
    let nTitlePtr = alloc((nc as usize) * (sizeof(usize) as usize)) as usize*;
    let nTitleLen = alloc((nc as usize) * 4usize) as i32*;
    let nStartOff = alloc((nc as usize) * 4usize) as i32*;
    let nEndOff = alloc((nc as usize) * 4usize) as i32*;
    let nNewPtr = alloc((nc as usize) * (sizeof(usize) as usize)) as usize*;
    let nNewLen = alloc((nc as usize) * 4usize) as i32*;
    let nVer = alloc((nc as usize) * 4usize) as i32*;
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
}

function closedLoopHasDuplicate(
  p: ClosedLoopPatch,
  startOff: i32,
  endOff: i32,
  newTextPtr: usize,
  newTextLen: i32
): bool {
  unsafe {
    for (let i: i32 = 0; i < p.count; i += 1) {
      if (p.startOff[i] == startOff && p.endOff[i] == endOff && p.newTextLen[i] == newTextLen) {
        if (newTextLen == 0 || bytesSliceEqual(p.newTextPtr[i], newTextLen as usize, newTextPtr, newTextLen as usize)) {
          return true;
        }
      }
    }
  }
  return false;
}

function checkDelimScan(
  buf: usize,
  len: i32,
  allowPositiveBraceSlack: bool,
  outOpenB: i32*,
  outCloseB: i32*
): bool {
  let openBrace: i32 = 0;
  let closeBrace: i32 = 0;
  let openParen: i32 = 0;
  let openBrack: i32 = 0;
  let i: i32 = 0;
  unsafe {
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
      if (c == 123) {
        openBrace += 1;
      } else if (c == 125) {
        closeBrace += 1;
        if (closeBrace > openBrace) return false;
      } else if (c == 40) {
        openParen += 1;
      } else if (c == 41) {
        openParen -= 1;
        if (openParen < 0) return false;
      } else if (c == 91) {
        openBrack += 1;
      } else if (c == 93) {
        openBrack -= 1;
        if (openBrack < 0) return false;
      }
      i += 1;
    }
    if ((outOpenB as usize) != 0) outOpenB[0] = openBrace;
    if ((outCloseB as usize) != 0) outCloseB[0] = closeBrace;
  }
  if (openParen != 0 || openBrack != 0) return false;
  if (!allowPositiveBraceSlack && openBrace != closeBrace) return false;
  return true;
}

function countBraces(srcPtr: usize, srcLen: i32, outOpen: i32*, outClose: i32*): void {
  let ob: i32 = 0;
  let cb: i32 = 0;
  let i: i32 = 0;
  unsafe {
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
          if (sc == 92 && i + 1 < srcLen) {
            i += 2;
            continue;
          }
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
}

function isOffsetInsideCommentOrString(srcPtr: usize, srcLen: i32, off: i32): bool {
  let i: i32 = 0;
  unsafe {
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
  }
  return false;
}

@alloc(ManualScratch)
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
  if (spanLen == newTextLen && (newTextLen == 0 || bytesSliceEqual(srcPtr + (startOff as usize), spanLen as usize, newTextPtr, newTextLen as usize))) {
    return 0;
  }

  // Ensure edit does not split inside a comment or string literal
  if (isOffsetInsideCommentOrString(srcPtr, srcLen, startOff)) return 0;

  // For identifier renames, verify resulting token boundaries remain clean
  if (diagCode == 1003 || diagCode == 1004 || diagCode == 1005) {
    if (newTextLen <= 0) return 0;
    unsafe {
      if (!isIdentStart(load<u8>(newTextPtr) as i32)) return 0;
      for (let k: i32 = 1; k < newTextLen; k += 1) {
        if (!isIdentChar(load<u8>(newTextPtr + (k as usize)) as i32)) return 0;
      }
      if (startOff > 0 && isIdentChar(load<u8>(srcPtr + ((startOff - 1) as usize)) as i32)) return 0;
      if (endOff < srcLen && isIdentChar(load<u8>(srcPtr + (endOff as usize)) as i32)) return 0;
    }
  }

  // For semicolon insertion, avoid creating duplicate `;;`
  if (diagCode == 1001 && newTextLen == 1) {
    unsafe {
      if ((load<u8>(newTextPtr) as i32) == 59) {
        if (startOff > 0 && (load<u8>(srcPtr + ((startOff - 1) as usize)) as i32) == 59) return 0;
        let nx: i32 = endOff;
        while (nx < srcLen && isAsciiSpace(load<u8>(srcPtr + (nx as usize)))) nx += 1;
        if (nx < srcLen && (load<u8>(srcPtr + (nx as usize)) as i32) == 59) return 0;
      }
    }
  }

  let scMk: usize = scratchMark();
  let outLen: i32 = srcLen - spanLen + newTextLen;
  let patched: usize = scratchAlloc((outLen + 1) as usize);
  copyBytes(patched, srcPtr, startOff as usize);
  copyBytes(patched + (startOff as usize), newTextPtr, newTextLen as usize);
  copyBytes(patched + ((startOff + newTextLen) as usize), srcPtr + (endOff as usize), (srcLen - endOff) as usize);
  let delimOk: bool = false;
  unsafe {
    store<u8>(patched + (outLen as usize), 0u8);
    let origOpenBox = scratchAlloc(4) as i32*;
    let origCloseBox = scratchAlloc(4) as i32*;
    countBraces(srcPtr, srcLen, origOpenBox, origCloseBox);

    let newOpenBox = scratchAlloc(4) as i32*;
    let newCloseBox = scratchAlloc(4) as i32*;
    delimOk = checkDelimScan(patched, outLen, true, newOpenBox, newCloseBox);

    if (delimOk) {
      if (diagCode == 1001 && newTextLen == 1 && (load<u8>(newTextPtr) as i32) == 125) {
        let origSlack: i32 = origOpenBox[0] - origCloseBox[0];
        let newSlack: i32 = newOpenBox[0] - newCloseBox[0];
        if (newSlack != origSlack - 1 || newSlack < 0) delimOk = false;
      } else if (diagCode != 1001) {
        if (newOpenBox[0] != origOpenBox[0] || newCloseBox[0] != origCloseBox[0]) delimOk = false;
      }
    }
  }
  scratchReset(scMk);
  return 1 if delimOk else 0;
}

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
  unsafe {
    let p = ap as ClosedLoopPatch;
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
  }
  return 1;
}

function isSysmlDeclPrefixKw(p: usize, len: i32): bool {
  if (len <= 0) return false;
  let l = len as usize;
  return (
    bytesSliceEqual(p, l, "package" as usize, 7) ||
    bytesSliceEqual(p, l, "library" as usize, 7) ||
    bytesSliceEqual(p, l, "standard" as usize, 8) ||
    bytesSliceEqual(p, l, "private" as usize, 7) ||
    bytesSliceEqual(p, l, "public" as usize, 6) ||
    bytesSliceEqual(p, l, "protected" as usize, 9) ||
    bytesSliceEqual(p, l, "abstract" as usize, 8) ||
    bytesSliceEqual(p, l, "variation" as usize, 9) ||
    bytesSliceEqual(p, l, "variant" as usize, 7) ||
    bytesSliceEqual(p, l, "individual" as usize, 10) ||
    bytesSliceEqual(p, l, "readonly" as usize, 8) ||
    bytesSliceEqual(p, l, "derived" as usize, 7) ||
    bytesSliceEqual(p, l, "end" as usize, 3) ||
    bytesSliceEqual(p, l, "ref" as usize, 3) ||
    bytesSliceEqual(p, l, "in" as usize, 2) ||
    bytesSliceEqual(p, l, "out" as usize, 3) ||
    bytesSliceEqual(p, l, "inout" as usize, 5) ||
    bytesSliceEqual(p, l, "return" as usize, 6) ||
    bytesSliceEqual(p, l, "def" as usize, 3) ||
    bytesSliceEqual(p, l, "part" as usize, 4) ||
    bytesSliceEqual(p, l, "port" as usize, 4) ||
    bytesSliceEqual(p, l, "attribute" as usize, 9) ||
    bytesSliceEqual(p, l, "action" as usize, 6) ||
    bytesSliceEqual(p, l, "state" as usize, 5) ||
    bytesSliceEqual(p, l, "requirement" as usize, 11) ||
    bytesSliceEqual(p, l, "constraint" as usize, 10) ||
    bytesSliceEqual(p, l, "calc" as usize, 4) ||
    bytesSliceEqual(p, l, "item" as usize, 4) ||
    bytesSliceEqual(p, l, "connection" as usize, 10) ||
    bytesSliceEqual(p, l, "interface" as usize, 9) ||
    bytesSliceEqual(p, l, "allocation" as usize, 10) ||
    bytesSliceEqual(p, l, "flow" as usize, 4) ||
    bytesSliceEqual(p, l, "occurrence" as usize, 10) ||
    bytesSliceEqual(p, l, "enum" as usize, 4) ||
    bytesSliceEqual(p, l, "datatype" as usize, 8) ||
    bytesSliceEqual(p, l, "class" as usize, 5) ||
    bytesSliceEqual(p, l, "struct" as usize, 6) ||
    bytesSliceEqual(p, l, "assoc" as usize, 5) ||
    bytesSliceEqual(p, l, "behavior" as usize, 8) ||
    bytesSliceEqual(p, l, "function" as usize, 8) ||
    bytesSliceEqual(p, l, "feature" as usize, 7) ||
    bytesSliceEqual(p, l, "step" as usize, 4) ||
    bytesSliceEqual(p, l, "expr" as usize, 4) ||
    bytesSliceEqual(p, l, "predicate" as usize, 9) ||
    bytesSliceEqual(p, l, "metadata" as usize, 8) ||
    bytesSliceEqual(p, l, "view" as usize, 4) ||
    bytesSliceEqual(p, l, "viewpoint" as usize, 9) ||
    bytesSliceEqual(p, l, "rendering" as usize, 9) ||
    bytesSliceEqual(p, l, "concern" as usize, 7) ||
    bytesSliceEqual(p, l, "stakeholder" as usize, 11) ||
    bytesSliceEqual(p, l, "use" as usize, 3) ||
    bytesSliceEqual(p, l, "case" as usize, 4) ||
    bytesSliceEqual(p, l, "analysis" as usize, 8) ||
    bytesSliceEqual(p, l, "verification" as usize, 12) ||
    bytesSliceEqual(p, l, "subject" as usize, 7) ||
    bytesSliceEqual(p, l, "actor" as usize, 5) ||
    bytesSliceEqual(p, l, "objective" as usize, 9) ||
    bytesSliceEqual(p, l, "alias" as usize, 5) ||
    bytesSliceEqual(p, l, "assert" as usize, 6) ||
    bytesSliceEqual(p, l, "require" as usize, 7) ||
    bytesSliceEqual(p, l, "assume" as usize, 6) ||
    bytesSliceEqual(p, l, "perform" as usize, 7) ||
    bytesSliceEqual(p, l, "exhibit" as usize, 7) ||
    bytesSliceEqual(p, l, "include" as usize, 7)
  );
}

function isSysmlStmtStartKw(p: usize, len: i32): bool {
  if (isSysmlDeclPrefixKw(p, len)) return true;
  let l = len as usize;
  return (
    bytesSliceEqual(p, l, "import" as usize, 6) ||
    bytesSliceEqual(p, l, "doc" as usize, 3) ||
    bytesSliceEqual(p, l, "comment" as usize, 7) ||
    bytesSliceEqual(p, l, "satisfy" as usize, 7) ||
    bytesSliceEqual(p, l, "verify" as usize, 6) ||
    bytesSliceEqual(p, l, "bind" as usize, 4) ||
    bytesSliceEqual(p, l, "connect" as usize, 7) ||
    bytesSliceEqual(p, l, "allocate" as usize, 8) ||
    bytesSliceEqual(p, l, "first" as usize, 5) ||
    bytesSliceEqual(p, l, "then" as usize, 4) ||
    bytesSliceEqual(p, l, "transition" as usize, 10) ||
    bytesSliceEqual(p, l, "entry" as usize, 5) ||
    bytesSliceEqual(p, l, "do" as usize, 2) ||
    bytesSliceEqual(p, l, "exit" as usize, 4)
  );
}

function findDeclIdentSpan(
  srcPtr: usize,
  srcLen: i32,
  s0: i32,
  e0: i32,
  targetNamePtr: usize,
  targetNameLen: i32,
  outStart: i32*,
  outEnd: i32*
): bool {
  let lo: i32 = clampI32(s0, 0, srcLen);
  let hi: i32 = clampI32(e0, lo, srcLen);
  unsafe {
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
      if (hi - lo == targetNameLen && bytesSliceEqual(srcPtr + (lo as usize), targetNameLen as usize, targetNamePtr, targetNameLen as usize)) {
        outStart[0] = lo;
        outEnd[0] = hi;
        return true;
      }
    }

    // Scan tokens in declaration header up to `{`, `;`, `:`, `=`, or `[`
    let i: i32 = lo;
    while (i < hi) {
      let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
      if (isAsciiSpace(c as u8)) {
        i += 1;
        continue;
      }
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
      if (c == 123 || c == 59 || c == 58 || c == 61 || c == 91) break;
      if (isIdentStart(c)) {
        let ts: i32 = i;
        i += 1;
        while (i < hi && isIdentChar(load<u8>(srcPtr + (i as usize)) as i32)) i += 1;
        let tl: i32 = i - ts;
        if (targetNamePtr != 0 && targetNameLen > 0) {
          if (tl == targetNameLen && bytesSliceEqual(srcPtr + (ts as usize), tl as usize, targetNamePtr, targetNameLen as usize)) {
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
        if (prevOk && nextOk && bytesSliceEqual(srcPtr + (k as usize), targetNameLen as usize, targetNamePtr, targetNameLen as usize)) {
          outStart[0] = k;
          outEnd[0] = k + targetNameLen;
          return true;
        }
        k += 1;
      }
    }
  }
  return false;
}

@alloc(ManualScratch)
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
  let scMk: usize = scratchMark();
  let idStart: i32 = 0;
  let idEnd: i32 = 0;
  let found: bool = false;
  unsafe {
    let idStartBox = scratchAlloc(4) as i32*;
    let idEndBox = scratchAlloc(4) as i32*;
    found = findDeclIdentSpan(srcPtr, srcLen, startOff, endOff, targetNamePtr, targetNameLen, idStartBox, idEndBox);
    if (found) {
      idStart = idStartBox[0];
      idEnd = idEndBox[0];
    }
  }
  scratchReset(scMk);
  if (!found) return;

  let idLen: i32 = idEnd - idStart;
  if (idLen <= 0) return;

  let c0: i32 = 0;
  unsafe {
    c0 = load<u8>(srcPtr + (idStart as usize)) as i32;
  }
  let wantUpper: bool = diagCode == 1003 || diagCode == 1005;
  if (wantUpper && !isAsciiLower(c0 as u8)) return;
  if (!wantUpper && !isAsciiUpper(c0 as u8)) return;

  let newBuf: usize = allocCopyBytes(srcPtr + (idStart as usize), idLen);
  unsafe {
    store<u8>(newBuf, ((c0 - 32) if wantUpper else (c0 + 32)) as u8);
  }

  let titleB = new ByteBuffer(64);
  unsafe {
    if (diagCode == 1003) titleB.writeString("Capitalize definition name to '" as u8*);
    else if (diagCode == 1005) titleB.writeString("Capitalize package name to '" as u8*);
    else titleB.writeString("Lowercase usage name to '" as u8*);
    titleB.writeBytes(newBuf as u8*, idLen as isize);
  }
  titleB.writeByte(39);

  closedLoopPushPatch(
    ap,
    srcPtr,
    srcLen,
    diagCode,
    titleB.data as usize,
    titleB.len as i32,
    idStart,
    idEnd,
    newBuf,
    idLen
  );
}

function parseUnsignedDigits(p: usize, len: i32, outVal: i32*): bool {
  if (p == 0 || len <= 0) return false;
  let acc: i64 = 0;
  unsafe {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (!isAsciiDigit(c as u8)) return false;
      acc = acc * 10i64 + ((c - 48) as i64);
      if (acc > 2147483647i64) return false;
    }
    outVal[0] = acc as i32;
  }
  return true;
}

@alloc(ManualScratch)
function suggestMultiplicityFix(
  ap: usize,
  srcPtr: usize,
  srcLen: i32,
  startOff: i32,
  endOff: i32
): void {
  let lo: i32 = clampI32(startOff, 0, srcLen);
  let hi: i32 = clampI32(endOff, lo, srcLen);
  let scMk: usize = scratchMark();
  unsafe {
    if (hi <= lo) {
      hi = lo;
      while (hi < srcLen) {
        let ch: i32 = load<u8>(srcPtr + (hi as usize)) as i32;
        if (ch == 59 || ch == 123 || ch == 10) break;
        hi += 1;
      }
    }

    let lBox = scratchAlloc(4) as i32*;
    let rBox = scratchAlloc(4) as i32*;

    let i: i32 = lo;
    while (i < hi) {
      let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
      if (c == 34 || c == 39) {
        let q: i32 = c;
        i += 1;
        while (i < hi) {
          let sc: i32 = load<u8>(srcPtr + (i as usize)) as i32;
          if (sc == 92 && i + 1 < hi) {
            i += 2;
            continue;
          }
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
          while (ls < le && isAsciiSpace(load<u8>(srcPtr + (ls as usize)))) ls += 1;
          while (le > ls && isAsciiSpace(load<u8>(srcPtr + ((le - 1) as usize)))) le -= 1;

          let rs: i32 = dots + 2;
          let re: i32 = bClose;
          while (rs < re && isAsciiSpace(load<u8>(srcPtr + (rs as usize)))) rs += 1;
          while (re > rs && isAsciiSpace(load<u8>(srcPtr + ((re - 1) as usize)))) re -= 1;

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
            } else if (!rIsStar && !bytesSliceEqual(srcPtr + (ls as usize), lLen as usize, srcPtr + (rs as usize), rLen as usize)) {
              inverted = true;
            }
            if (inverted) {
              let newB = new ByteBuffer((lLen + rLen + 4) as isize);
              newB.writeBytes((srcPtr + (rs as usize)) as u8*, rLen as isize);
              newB.writeString(".." as u8*);
              newB.writeBytes((srcPtr + (ls as usize)) as u8*, lLen as isize);

              let titleB = new ByteBuffer(64);
              titleB.writeString("Swap multiplicity bounds to [" as u8*);
              titleB.writeBytes(newB.data, newB.len);
              titleB.writeByte(93);

              scratchReset(scMk);
              closedLoopPushPatch(
                ap,
                srcPtr,
                srcLen,
                3004,
                titleB.data as usize,
                titleB.len as i32,
                ls,
                re,
                newB.data as usize,
                newB.len as i32
              );
              return;
            }
          }
        }
      }
      i += 1;
    }
  }
  scratchReset(scMk);
}

@inline
function canEndStatementByte(c: i32): bool {
  return isIdentChar(c) || c == 41 || c == 93 || c == 34 || c == 39;
}

function skipWsAndCommentsBack(srcPtr: usize, pos: i32): i32 {
  let i: i32 = pos;
  unsafe {
    while (i > 0) {
      let c: i32 = load<u8>(srcPtr + ((i - 1) as usize)) as i32;
      if (isAsciiSpace(c as u8)) {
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
  }
  return i;
}

@alloc(ManualScratch)
function suggestMissingDelimFix(
  ap: usize,
  srcPtr: usize,
  srcLen: i32,
  startOff: i32,
  endOff: i32
): void {
  let s0: i32 = clampI32(startOff, 0, srcLen);
  let e0: i32 = clampI32(endOff, s0, srcLen);

  let scMk: usize = scratchMark();
  let braceSlack: i32 = 0;
  unsafe {
    let obBox = scratchAlloc(4) as i32*;
    let cbBox = scratchAlloc(4) as i32*;
    countBraces(srcPtr, srcLen, obBox, cbBox);
    braceSlack = obBox[0] - cbBox[0];
  }
  scratchReset(scMk);

  // 1. Check token before s0 for missing ';' on previous statement
  let prevEnd: i32 = skipWsAndCommentsBack(srcPtr, s0);
  unsafe {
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
        while (nx < srcLen && isAsciiSpace(load<u8>(srcPtr + (nx as usize)))) nx += 1;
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
        while (afterStmt < srcLen && isAsciiSpace(load<u8>(srcPtr + (afterStmt as usize)))) afterStmt += 1;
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
}

function isScalarValuesTypeName(p: usize, len: i32): bool {
  if (p == 0 || len <= 0) return false;
  let l = len as usize;
  return (
    bytesSliceEqual(p, l, "Real" as usize, 4) ||
    bytesSliceEqual(p, l, "Integer" as usize, 7) ||
    bytesSliceEqual(p, l, "Boolean" as usize, 7) ||
    bytesSliceEqual(p, l, "String" as usize, 6) ||
    bytesSliceEqual(p, l, "Natural" as usize, 7) ||
    bytesSliceEqual(p, l, "Positive" as usize, 8) ||
    bytesSliceEqual(p, l, "Rational" as usize, 8) ||
    bytesSliceEqual(p, l, "Complex" as usize, 7) ||
    bytesSliceEqual(p, l, "Number" as usize, 6) ||
    bytesSliceEqual(p, l, "NumericalValue" as usize, 14) ||
    bytesSliceEqual(p, l, "ScalarValue" as usize, 11) ||
    bytesSliceEqual(p, l, "UnlimitedNatural" as usize, 16)
  );
}

function headerHasPackageKw(srcPtr: usize, braceIdx: i32): bool {
  let i: i32 = braceIdx;
  unsafe {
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
        if (bytesSliceEqual(srcPtr + (ts as usize), (i - ts) as usize, "package" as usize, 7)) return true;
        continue;
      }
      i += 1;
    }
  }
  return false;
}

function sliceContainsScalarImport(srcPtr: usize, lo: i32, hi: i32): bool {
  let needle: usize = "ScalarValues::*" as usize;
  let nLen: i32 = 15;
  let s: i32 = 0 if lo < 0 else lo;
  for (let i: i32 = s; i + nLen <= hi; i += 1) {
    if (bytesSliceEqual(srcPtr + (i as usize), nLen as usize, needle, nLen as usize)) return true;
  }
  return false;
}

@alloc(ManualScratch)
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
  unsafe {
    if (e0 <= s0) {
      e0 = s0;
      while (e0 < srcLen) {
        let ch: i32 = load<u8>(srcPtr + (e0 as usize)) as i32;
        if (ch == 59 || ch == 123 || ch == 10) break;
        e0 += 1;
      }
    }
  }

  let isScalar: bool = false;
  if (targetNamePtr != 0 && targetNameLen > 0) {
    isScalar = isScalarValuesTypeName(targetNamePtr, targetNameLen);
  } else {
    let k: i32 = s0;
    unsafe {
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
  }
  if (!isScalar) return;

  // Walk [0, s0) tracking open `{` stack to locate enclosing package body
  let maxDepth: i32 = 64;
  let scMk: usize = scratchMark();
  let pkgBrace: i32 = -1;
  unsafe {
    let stkOff = scratchAlloc((maxDepth as usize) * 4usize) as i32*;
    let stkPkg = scratchAlloc((maxDepth as usize) * 4usize) as i32*;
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
          if (sc == 92 && i + 1 < s0) {
            i += 2;
            continue;
          }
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

    for (let d: i32 = sp - 1; d >= 0; d -= 1) {
      if (stkPkg[d] != 0) {
        pkgBrace = stkOff[d];
        break;
      }
    }
    if (pkgBrace < 0 && sp > 0) pkgBrace = stkOff[sp - 1];
  }
  scratchReset(scMk);

  if (pkgBrace >= 0) {
    if (sliceContainsScalarImport(srcPtr, pkgBrace + 1, s0)) return;
    let insOff: i32 = pkgBrace + 1;
    let editB = new ByteBuffer(48);
    let pAfter: i32 = insOff;
    let hasNl: bool = false;
    unsafe {
      while (pAfter < srcLen) {
        let ch: i32 = load<u8>(srcPtr + (pAfter as usize)) as i32;
        if (ch == 32 || ch == 9) {
          pAfter += 1;
          continue;
        }
        if (ch == 13 || ch == 10) hasNl = true;
        break;
      }
      if (hasNl) {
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
        editB.writeByte(10);
        if (indEnd > indStart && indEnd - indStart <= 16) {
          editB.writeBytes((srcPtr + (indStart as usize)) as u8*, (indEnd - indStart) as isize);
        } else {
          editB.writeString("  " as u8*);
        }
        editB.writeString("import ScalarValues::*;" as u8*);
      } else {
        editB.writeString(" import ScalarValues::*;" as u8*);
        if (insOff < srcLen && !isAsciiSpace(load<u8>(srcPtr + (insOff as usize)))) {
          editB.writeByte(32);
        }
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
      editB.data as usize,
      editB.len as i32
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

function emitJsonStr(out: ByteBuffer, p: usize, len: i32): void {
  out.writeByte(34);
  if (p != 0 && len > 0) {
    unsafe {
      for (let i: i32 = 0; i < len; i += 1) {
        let c: i32 = load<u8>(p + (i as usize)) as i32;
        if (c == 34 || c == 92) {
          out.writeByte(92);
          out.writeByte(c);
        } else if (c == 10) {
          out.writeByte(92);
          out.writeByte(110);
        } else if (c == 13) {
          out.writeByte(92);
          out.writeByte(114);
        } else if (c == 9) {
          out.writeByte(92);
          out.writeByte(116);
        } else if (c >= 32) {
          out.writeByte(c);
        }
      }
    }
  }
  out.writeByte(34);
}

function emitJsonKey(out: ByteBuffer, key: u8*): void {
  out.writeByte(34);
  out.writeString(key);
  out.writeByte(34);
  out.writeByte(58);
}

export function closedLoopSuggestFixes(
  srcPtr: usize,
  srcLen: i32,
  diagCode: i32,
  startOff: i32,
  endOff: i32,
  targetNamePtr: usize,
  targetNameLen: i32,
  out: ByteBuffer
): i32 {
  if ((out as usize) == 0) return 0;
  if (srcPtr == 0 || srcLen <= 0) {
    unsafe { out.writeString("[]" as u8*); }
    return 0;
  }

  let ap: usize = closedLoopArenaNew(8);
  if (diagCode == 1003 || diagCode == 1004 || diagCode == 1005) {
    suggestNamingFix(ap, srcPtr, srcLen, diagCode, startOff, endOff, targetNamePtr, targetNameLen);
  } else if (diagCode == 3004) {
    suggestMultiplicityFix(ap, srcPtr, srcLen, startOff, endOff);
  } else if (diagCode == 1001) {
    suggestMissingDelimFix(ap, srcPtr, srcLen, startOff, endOff);
  } else if (diagCode == 2002) {
    suggestScalarImportFix(ap, srcPtr, srcLen, startOff, endOff, targetNamePtr, targetNameLen);
  }

  let emitted: i32 = 0;
  out.writeByte(91);
  unsafe {
    let p = ap as ClosedLoopPatch;
    for (let i: i32 = 0; i < p.count; i += 1) {
      if (p.verified[i] == 0) continue;
      if (emitted > 0) out.writeByte(44);
      emitted += 1;
      out.writeByte(123);
      emitJsonKey(out, "title" as u8*);
      emitJsonStr(out, p.titlePtr[i], p.titleLen[i]);
      out.writeByte(44);
      emitJsonKey(out, "start" as u8*);
      out.writeDecimalI32(p.startOff[i]);
      out.writeByte(44);
      emitJsonKey(out, "end" as u8*);
      out.writeDecimalI32(p.endOff[i]);
      out.writeByte(44);
      emitJsonKey(out, "newText" as u8*);
      emitJsonStr(out, p.newTextPtr[i], p.newTextLen[i]);
      out.writeByte(125);
    }
  }
  out.writeByte(93);
  return emitted;
}
